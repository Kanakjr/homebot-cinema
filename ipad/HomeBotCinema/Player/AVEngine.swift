import AVFoundation
import AVKit
import CoreMedia
import Foundation
import UIKit

/// Track entry emitted in `AVEngine`'s emulated mpv `track-list` property.
struct AVTrackOption: Equatable {
    let id: Int
    let type: String // "audio" or "sub"
    let lang: String?
    let title: String?
    let codec: String?
    let isDefault: Bool
    var isSelected: Bool
    var isSidecar: Bool = false

    var mpvDict: [String: Any] {
        var dict: [String: Any] = [
            "id": id,
            "type": type,
            "default": isDefault,
            "selected": isSelected,
        ]
        if let lang, !lang.isEmpty { dict["lang"] = lang }
        if let title, !title.isEmpty { dict["title"] = title }
        if let codec, !codec.isEmpty { dict["codec"] = codec }
        if isSidecar { dict["external"] = true }
        return dict
    }
}

/// Callbacks emitted by an `AVPlayerBacking` implementation to `AVEngine`.
enum AVBackingEvent {
    case readyToPlay(duration: Double?, width: Int, height: Int, audioTracks: [AVTrackOption], subTracks: [AVTrackOption])
    case timeUpdate(position: Double, bufferedEnd: Double?)
    case pauseChanged(isPaused: Bool, isWaiting: Bool, rate: Double)
    case videoSizeChanged(width: Int, height: Int)
    case durationChanged(Double?)
    case eof
    case failed(code: Int, message: String)
    case pipChanged(Bool)
    case externalPlaybackChanged(Bool)
}

/// Abstraction over `AVPlayer` so `AVEngine` property emulation can be tested deterministically.
protocol AVPlayerBacking: AnyObject {
    var view: UIView { get }
    var isExternalPlaybackActive: Bool { get }
    var isPiPActive: Bool { get }
    var isPiPStarting: Bool { get }
    var canTogglePiP: Bool { get }
    var onEvent: ((AVBackingEvent) -> Void)? { get set }

    func load(url: URL, headers: [String: String], startAt: Double?)
    func stop()
    func play()
    func pause()
    func seek(to seconds: Double, completion: @escaping (Bool) -> Void)
    func setRate(_ rate: Double)
    func setVolume(_ volume: Float)
    func setMuted(_ muted: Bool)
    func selectAudio(id: Int?)
    func selectSub(id: Int?)
    func togglePiP()
    /// Aspect ratio button: fit, crop or stretch.
    func setVideoGravity(_ gravity: AVLayerVideoGravity)
}

extension AVPlayerBacking {
    func setVideoGravity(_ gravity: AVLayerVideoGravity) {}
}

/// `PlayerEngine` backed by `AVPlayer` + `AVPlayerLayer`, emulating the mpv properties the web player expects (section 6.5).
final class AVEngine: PlayerEngine {
    static let emulatedMPVVersion = "0.40.0"

    let layerView: UIView
    var onProperty: ((String, Any?) -> Void)?
    var onEnded: ((EndReason) -> Void)?
    var onFallbackToMPV: ((URL, Double?) -> Void)?
    var onExternalPlaybackChanged: ((Bool) -> Void)?

    private let backing: AVPlayerBacking
    private let containerView = UIView()
    private let subtitleOverlay = SubtitleOverlayView()
    private let lock = NSLock()
    private var observed = Set<String>()

    private var currentURL: URL?
    private var currentPath: String?
    private var currentDuration: Double?
    private var currentPos: Double = 0.0
    private var bufferedEnd: Double?
    private var isPausedState = true
    private var isWaitingState = false
    private var isSeekingState = false
    private var isEOF = false
    private var keepAspect = true
    private var panscan = 0.0
    private var currentSpeed: Double = 1.0
    private var currentVolume: Double = 100.0
    private var isMutedState = false
    private var videoWidth = 0
    private var videoHeight = 0
    private var audioTracks: [AVTrackOption] = []
    private var subTracks: [AVTrackOption] = []
    private var sidecarSubs: [(option: AVTrackOption, url: URL)] = []
    private var selectedAudioID: Int?
    private var selectedSubID: Int?
    private var readyTimer: DispatchWorkItem?
    private var reachedReady = false
    private var fallbackFired = false
    private let readyTimeoutSeconds: TimeInterval

    var isPlaying: Bool {
        lock.lock()
        defer { lock.unlock() }
        return currentPath != nil && !isPausedState
    }

    var hasLoadedPath: Bool {
        lock.lock()
        defer { lock.unlock() }
        return currentPath != nil
    }

    var isPiPActive: Bool { backing.isPiPActive }
    var isPiPStarting: Bool { backing.isPiPStarting }
    var isExternalPlaybackActive: Bool { backing.isExternalPlaybackActive }
    var canTogglePiP: Bool { backing.canTogglePiP }
    var canAutoStartPiP: Bool { backing.canTogglePiP }

    init(
        backing: AVPlayerBacking = SystemAVPlayerBacking(),
        readyTimeoutSeconds: TimeInterval = 5.0
    ) {
        self.backing = backing
        self.readyTimeoutSeconds = readyTimeoutSeconds
        self.layerView = containerView

        containerView.backgroundColor = .black
        let pv = backing.view
        pv.translatesAutoresizingMaskIntoConstraints = false
        subtitleOverlay.translatesAutoresizingMaskIntoConstraints = false
        containerView.addSubview(pv)
        containerView.addSubview(subtitleOverlay)
        NSLayoutConstraint.activate([
            pv.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            pv.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            pv.topAnchor.constraint(equalTo: containerView.topAnchor),
            pv.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
            subtitleOverlay.leadingAnchor.constraint(equalTo: containerView.leadingAnchor),
            subtitleOverlay.trailingAnchor.constraint(equalTo: containerView.trailingAnchor),
            subtitleOverlay.topAnchor.constraint(equalTo: containerView.topAnchor),
            subtitleOverlay.bottomAnchor.constraint(equalTo: containerView.bottomAnchor),
        ])

        backing.onEvent = { [weak self] event in
            self?.handleBackingEvent(event)
        }
    }

    deinit {
        cancelReadyTimer()
        backing.stop()
    }

    func togglePiP() {
        backing.togglePiP()
    }

    /// Loads optional sidecar `.srt`/`.vtt` subtitles for offline playback (section 6.7).
    func setSidecarSubtitles(_ files: [(lang: String, title: String, url: URL)]) {
        lock.lock()
        sidecarSubs = files.enumerated().map { idx, entry in
            let opt = AVTrackOption(
                id: 100 + idx + 1,
                type: "sub",
                lang: entry.lang,
                title: entry.title,
                codec: entry.url.pathExtension.lowercased(),
                isDefault: false,
                isSelected: false,
                isSidecar: true
            )
            return (opt, entry.url)
        }
        rebuildAndEmitTrackListLocked()
        lock.unlock()
    }

    // MARK: - PlayerEngine

    func load(url: URL, headers: [String: String], startAt: Double?) throws {
        activateAudioSession()
        cancelReadyTimer()

        lock.lock()
        currentURL = url
        currentPath = url.absoluteString
        currentDuration = nil
        currentPos = max(0, startAt ?? 0)
        bufferedEnd = nil
        isPausedState = false
        isWaitingState = true
        isSeekingState = false
        isEOF = false
        videoWidth = 0
        videoHeight = 0
        audioTracks = []
        subTracks = []
        selectedAudioID = nil
        selectedSubID = nil
        reachedReady = false
        fallbackFired = false
        lock.unlock()

        subtitleOverlay.setEnabled(false)
        emit("path", url.absoluteString)
        emit("pause", false)
        emit("paused-for-cache", true)
        emit("eof-reached", false)
        emit("speed", currentSpeed)
        emit("volume", currentVolume)
        emit("mute", isMutedState)

        scheduleReadyTimeout(for: url, startAt: startAt)
        backing.load(url: url, headers: headers, startAt: startAt)
    }

    func stop() {
        cancelReadyTimer()
        lock.lock()
        let hadPath = currentPath != nil
        currentURL = nil
        currentPath = nil
        currentDuration = nil
        currentPos = 0
        bufferedEnd = nil
        isPausedState = true
        isWaitingState = false
        isSeekingState = false
        isEOF = false
        videoWidth = 0
        videoHeight = 0
        audioTracks = []
        subTracks = []
        sidecarSubs = []
        selectedAudioID = nil
        selectedSubID = nil
        reachedReady = false
        fallbackFired = false
        lock.unlock()

        backing.stop()
        DispatchQueue.main.async { [weak self] in
            self?.subtitleOverlay.clear()
        }
        emit("path", nil)
        emit("duration", nil)
        emit("time-pos", nil)
        emit("demuxer-cache-time", nil)
        emit("video-params", nil)
        emit("track-list", nil)
        emit("aid", nil)
        emit("sid", nil)
        emit("pause", true)
        emit("paused-for-cache", false)
        if hadPath {
            onEnded?(.stop)
        }
    }

    func command(_ args: [String]) {
        guard let first = args.first else { return }
        switch first {
        case "stop":
            stop()
        case "loadfile":
            guard args.count >= 2, let url = URL(string: args[1]) else { return }
            let start = ShellBridge.extractStartSeconds(from: args)
            try? load(url: url, headers: [:], startAt: start)
        default:
            break
        }
    }

    func setProperty(_ name: String, _ value: Any) {
        switch name {
        case "pause":
            let shouldPause = ShellBridge.parseBool(value)
            if shouldPause {
                backing.pause()
            } else {
                activateAudioSession()
                backing.play()
                if currentSpeed != 1.0 {
                    backing.setRate(currentSpeed)
                }
            }
            lock.lock()
            isPausedState = shouldPause
            lock.unlock()
            emit("pause", shouldPause)

        case "time-pos":
            guard let target = SubtitleStyle.doubleValue(value), target.isFinite else { return }
            let clamped = max(0, target)
            lock.lock()
            isSeekingState = true
            isEOF = false
            lock.unlock()
            emit("seeking", true)
            emit("eof-reached", false)
            backing.seek(to: clamped) { [weak self] finished in
                guard let self else { return }
                self.lock.lock()
                self.isSeekingState = false
                if finished { self.currentPos = clamped }
                self.lock.unlock()
                self.emit("seeking", false)
                self.emit("time-pos", clamped)
                DispatchQueue.main.async {
                    self.subtitleOverlay.update(time: clamped)
                }
            }

        case "keepaspect", "panscan":
            lock.lock()
            if name == "keepaspect" {
                keepAspect = ShellBridge.parseBool(value)
            } else {
                panscan = SubtitleStyle.doubleValue(value) ?? 0
            }
            let gravity: AVLayerVideoGravity = !keepAspect ? .resize : panscan > 0.5 ? .resizeAspectFill : .resizeAspect
            lock.unlock()
            backing.setVideoGravity(gravity)

        case "speed":
            guard let rate = SubtitleStyle.doubleValue(value), rate.isFinite, rate > 0 else { return }
            let clamped = max(0.25, min(4.0, rate))
            lock.lock()
            currentSpeed = clamped
            let playing = !isPausedState
            lock.unlock()
            if playing {
                backing.setRate(clamped)
            }
            emit("speed", clamped)

        case "volume":
            guard let vol = SubtitleStyle.doubleValue(value), vol.isFinite else { return }
            let clamped = max(0.0, min(100.0, vol))
            lock.lock()
            currentVolume = clamped
            lock.unlock()
            backing.setVolume(Float(clamped / 100.0))
            emit("volume", clamped)

        case "mute":
            let muted = ShellBridge.parseBool(value)
            lock.lock()
            isMutedState = muted
            lock.unlock()
            backing.setMuted(muted)
            emit("mute", muted)

        case "aid":
            let id = Self.parseTrackID(value)
            backing.selectAudio(id: id)
            lock.lock()
            selectedAudioID = id
            for i in audioTracks.indices {
                audioTracks[i].isSelected = (audioTracks[i].id == id)
            }
            let list = combinedTrackListLocked()
            lock.unlock()
            emit("aid", id ?? "no")
            emit("track-list", list)

        case "sid":
            let id = Self.parseTrackID(value)
            lock.lock()
            selectedSubID = id
            let sidecarMatch = sidecarSubs.first { $0.option.id == id }
            for i in subTracks.indices {
                subTracks[i].isSelected = (subTracks[i].id == id)
            }
            for i in sidecarSubs.indices {
                sidecarSubs[i].option.isSelected = (sidecarSubs[i].option.id == id)
            }
            let list = combinedTrackListLocked()
            let pos = currentPos
            lock.unlock()
            if let sidecarMatch {
                backing.selectSub(id: nil)
                DispatchQueue.main.async { [weak self] in
                    self?.subtitleOverlay.loadFile(url: sidecarMatch.url)
                    self?.subtitleOverlay.setEnabled(true)
                    self?.subtitleOverlay.update(time: pos)
                }
            } else {
                backing.selectSub(id: id)
                DispatchQueue.main.async { [weak self] in
                    self?.subtitleOverlay.setEnabled(false)
                }
            }
            emit("sid", id ?? "no")
            emit("track-list", list)

        case "sub-scale", "sub-pos", "sub-delay", "sub-color", "sub-back-color", "sub-border-color":
            DispatchQueue.main.async { [weak self] in
                self?.subtitleOverlay.applyStyle(name: name, value: value)
            }

        default:
            break
        }
    }

    func observe(_ name: String) {
        lock.lock()
        observed.insert(name)
        let cached = snapshotValueLocked(for: name)
        lock.unlock()
        if let cached {
            onProperty?(name, cached)
        }
    }

    // MARK: - Event handling

    private func handleBackingEvent(_ event: AVBackingEvent) {
        switch event {
        case .readyToPlay(let duration, let w, let h, let aud, let sub):
            cancelReadyTimer()
            lock.lock()
            reachedReady = true
            isWaitingState = false
            currentDuration = (duration?.isFinite == true && (duration ?? 0) > 0) ? duration : nil
            videoWidth = w
            videoHeight = h
            audioTracks = aud
            subTracks = sub
            selectedAudioID = aud.first(where: { $0.isSelected })?.id
            selectedSubID = sub.first(where: { $0.isSelected })?.id
            let dur = currentDuration
            let list = combinedTrackListLocked()
            let aid: Any = selectedAudioID ?? "no"
            let sid: Any = selectedSubID ?? "no"
            lock.unlock()

            emit("paused-for-cache", false)
            if let dur { emit("duration", dur) }
            if w > 0 && h > 0 { emit("video-params", ["w": w, "h": h]) }
            emit("track-list", list)
            emit("aid", aid)
            emit("sid", sid)

        case .timeUpdate(let pos, let buf):
            lock.lock()
            currentPos = max(0, pos)
            bufferedEnd = buf
            lock.unlock()
            emit("time-pos", max(0, pos))
            if let buf { emit("demuxer-cache-time", buf) }
            DispatchQueue.main.async { [weak self] in
                self?.subtitleOverlay.update(time: max(0, pos))
            }

        case .pauseChanged(let paused, let waiting, let rate):
            lock.lock()
            isPausedState = paused
            isWaitingState = waiting
            if rate > 0 { currentSpeed = rate }
            lock.unlock()
            emit("pause", paused)
            emit("paused-for-cache", waiting)
            if rate > 0 { emit("speed", rate) }

        case .videoSizeChanged(let w, let h):
            lock.lock()
            videoWidth = w
            videoHeight = h
            lock.unlock()
            if w > 0 && h > 0 {
                emit("video-params", ["w": w, "h": h])
            }

        case .durationChanged(let duration):
            let valid = (duration?.isFinite == true && (duration ?? 0) > 0) ? duration : nil
            lock.lock()
            currentDuration = valid
            lock.unlock()
            emit("duration", valid)

        case .eof:
            cancelReadyTimer()
            lock.lock()
            isEOF = true
            isPausedState = true
            lock.unlock()
            emit("eof-reached", true)
            emit("pause", true)
            onEnded?(.eof)

        case .failed(let code, let message):
            cancelReadyTimer()
            lock.lock()
            let canFallback = !reachedReady && !fallbackFired && currentURL != nil && onFallbackToMPV != nil
            let url = currentURL
            let pos = currentPos > 0 ? currentPos : nil
            if canFallback { fallbackFired = true }
            lock.unlock()
            if canFallback, let url {
                print("[avengine] failed before ready (\(message)); falling back to mpv")
                backing.stop()
                onFallbackToMPV?(url, pos)
            } else {
                onEnded?(.error(code: code, message: message))
            }

        case .pipChanged(let active):
            print("[avengine] PiP active=\(active)")

        case .externalPlaybackChanged(let active):
            print("[avengine] AirPlay externalPlayback active=\(active)")
            onExternalPlaybackChanged?(active)
        }
    }

    private func scheduleReadyTimeout(for url: URL, startAt: Double?) {
        guard readyTimeoutSeconds > 0 else { return }
        let item = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let timedOut = !self.reachedReady && !self.fallbackFired && self.currentURL == url
            if timedOut { self.fallbackFired = true }
            self.lock.unlock()
            guard timedOut else { return }
            if let onFallback = self.onFallbackToMPV {
                print("[avengine] did not reach readyToPlay in \(self.readyTimeoutSeconds)s; falling back to mpv")
                self.backing.stop()
                onFallback(url, startAt)
            } else {
                self.onEnded?(.error(code: 2, message: "Timed out waiting for AVPlayer"))
            }
        }
        lock.lock()
        readyTimer = item
        lock.unlock()
        DispatchQueue.main.asyncAfter(deadline: .now() + readyTimeoutSeconds, execute: item)
    }

    private func cancelReadyTimer() {
        lock.lock()
        let timer = readyTimer
        readyTimer = nil
        lock.unlock()
        timer?.cancel()
    }

    private func emit(_ name: String, _ value: Any?) {
        onProperty?(name, value)
    }

    private func snapshotValueLocked(for name: String) -> Any? {
        switch name {
        case "mpv-version": return Self.emulatedMPVVersion
        case "path": return currentPath
        case "duration": return currentDuration
        case "time-pos": return currentPath == nil ? nil : currentPos
        case "pause": return isPausedState
        case "paused-for-cache": return isWaitingState
        case "seeking": return isSeekingState
        case "demuxer-cache-time": return bufferedEnd
        case "eof-reached": return isEOF
        case "speed": return currentSpeed
        case "volume": return currentVolume
        case "mute": return isMutedState
        case "video-params": return (videoWidth > 0 && videoHeight > 0) ? ["w": videoWidth, "h": videoHeight] : nil
        case "track-list": return currentPath == nil ? nil : combinedTrackListLocked()
        case "aid": return currentPath == nil ? nil : (selectedAudioID ?? "no")
        case "sid": return currentPath == nil ? nil : (selectedSubID ?? "no")
        default: return nil
        }
    }

    private func combinedTrackListLocked() -> [[String: Any]] {
        let all = audioTracks + subTracks + sidecarSubs.map(\.option)
        return all.map(\.mpvDict)
    }

    private func rebuildAndEmitTrackListLocked() {
        guard currentPath != nil else { return }
        let list = combinedTrackListLocked()
        DispatchQueue.main.async { [weak self] in
            self?.emit("track-list", list)
        }
    }

    private func activateAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [])
            try session.setActive(true)
        } catch {
            print("[avengine] AVAudioSession setup failed: \(error.localizedDescription)")
        }
    }

    static func parseTrackID(_ value: Any) -> Int? {
        if let s = value as? String {
            let trimmed = s.trimmingCharacters(in: .whitespaces).lowercased()
            if trimmed.isEmpty || trimmed == "no" || trimmed == "false" || trimmed == "0" {
                return nil
            }
            return Int(trimmed)
        }
        if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            let i = n.intValue
            return i > 0 ? i : nil
        }
        return nil
    }
}

// MARK: - Production AVPlayer + AVPlayerLayer + PiP backing

private final class AVPlayerLayerHostView: UIView {
    override class var layerClass: AnyClass { AVPlayerLayer.self }
    var playerLayer: AVPlayerLayer { layer as! AVPlayerLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        playerLayer.videoGravity = .resizeAspect
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        backgroundColor = .black
        playerLayer.videoGravity = .resizeAspect
    }
}

final class SystemAVPlayerBacking: NSObject, AVPlayerBacking, AVPictureInPictureControllerDelegate {
    var view: UIView { hostView }

    func setVideoGravity(_ gravity: AVLayerVideoGravity) {
        DispatchQueue.main.async { [weak self] in
            (self?.hostView.layer as? AVPlayerLayer)?.videoGravity = gravity
        }
    }
    var onEvent: ((AVBackingEvent) -> Void)?

    private let hostView = AVPlayerLayerHostView()
    private let player = AVPlayer()
    private var pipController: AVPictureInPictureController?
    private var timeObserver: Any?
    private var statusObs: NSKeyValueObservation?
    private var timeControlObs: NSKeyValueObservation?
    private var sizeObs: NSKeyValueObservation?
    private var durationObs: NSKeyValueObservation?
    private var externalObs: NSKeyValueObservation?
    private var eofObserver: NSObjectProtocol?

    private var audioOptions: [AVMediaSelectionOption] = []
    private var subOptions: [AVMediaSelectionOption] = []
    private var didEmitReady = false
    private var pipStarting = false

    var isExternalPlaybackActive: Bool { player.isExternalPlaybackActive }
    var isPiPActive: Bool { pipController?.isPictureInPictureActive ?? false }
    var isPiPStarting: Bool { pipStarting }
    var canTogglePiP: Bool { AVPictureInPictureController.isPictureInPictureSupported() && pipController != nil }

    override init() {
        super.init()
        player.allowsExternalPlayback = true
        player.usesExternalPlaybackWhileExternalScreenIsActive = true
        hostView.playerLayer.player = player

        if AVPictureInPictureController.isPictureInPictureSupported() {
            let pip = AVPictureInPictureController(playerLayer: hostView.playerLayer)
            pip?.canStartPictureInPictureAutomaticallyFromInline = true
            pip?.delegate = self
            self.pipController = pip
        }

        timeControlObs = player.observe(\.timeControlStatus, options: [.new]) { [weak self] p, _ in
            guard let self else { return }
            let paused = (p.timeControlStatus == .paused)
            let waiting = (p.timeControlStatus == .waitingToPlayAtSpecifiedRate)
            self.onEvent?(.pauseChanged(isPaused: paused, isWaiting: waiting, rate: Double(p.rate)))
        }
        externalObs = player.observe(\.isExternalPlaybackActive, options: [.new]) { [weak self] p, _ in
            self?.onEvent?(.externalPlaybackChanged(p.isExternalPlaybackActive))
        }
        timeObserver = player.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
            queue: .main
        ) { [weak self] time in
            guard let self, let item = self.player.currentItem else { return }
            let pos = time.seconds.isFinite ? max(0, time.seconds) : 0
            let buf = item.loadedTimeRanges.last.map { rangeVal -> Double in
                let r = rangeVal.timeRangeValue
                return CMTimeGetSeconds(r.start) + CMTimeGetSeconds(r.duration)
            }
            self.onEvent?(.timeUpdate(position: pos, bufferedEnd: (buf?.isFinite == true) ? buf : nil))
        }
    }

    deinit {
        if let timeObserver {
            player.removeTimeObserver(timeObserver)
        }
        clearItemObservers()
    }

    func load(url: URL, headers: [String: String], startAt: Double?) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.clearItemObservers()
            self.didEmitReady = false

            // Use public AVURLAssetHTTPCookiesKey scoped strictly to the exact URL host so
            // AVFoundation never leaks auth cookies across redirects (no private HTTPHeaderFields key).
            var options: [String: Any] = [:]
            if let cookieHeader = headers.first(where: { $0.key.caseInsensitiveCompare("Cookie") == .orderedSame })?.value {
                let cookies = Self.makeCookies(fromHeader: cookieHeader, for: url)
                if !cookies.isEmpty {
                    options[AVURLAssetHTTPCookiesKey] = cookies
                }
            }
            let asset = AVURLAsset(url: url, options: options.isEmpty ? nil : options)
            let item = AVPlayerItem(asset: asset)
            item.preferredForwardBufferDuration = 30

            self.statusObs = item.observe(\.status, options: [.new, .initial]) { [weak self] it, _ in
                guard let self else { return }
                switch it.status {
                case .readyToPlay:
                    guard !self.didEmitReady else { return }
                    self.didEmitReady = true
                    self.emitReadyMetadata(for: it, asset: asset, startAt: startAt)
                case .failed:
                    let msg = it.error?.localizedDescription ?? "AVPlayer item failed"
                    let code = (it.error as NSError?)?.code ?? 2
                    self.onEvent?(.failed(code: code, message: msg))
                default:
                    break
                }
            }
            self.sizeObs = item.observe(\.presentationSize, options: [.new]) { [weak self] it, _ in
                let sz = it.presentationSize
                if sz.width > 0 && sz.height > 0 {
                    self?.onEvent?(.videoSizeChanged(width: Int(sz.width), height: Int(sz.height)))
                }
            }
            self.durationObs = item.observe(\.duration, options: [.new]) { [weak self] it, _ in
                let sec = it.duration.seconds
                self?.onEvent?(.durationChanged(sec.isFinite && sec > 0 ? sec : nil))
            }
            self.eofObserver = NotificationCenter.default.addObserver(
                forName: .AVPlayerItemDidPlayToEndTime,
                object: item,
                queue: .main
            ) { [weak self] _ in
                self?.onEvent?(.eof)
            }

            self.player.replaceCurrentItem(with: item)
            if let startAt, startAt > 0 {
                let target = CMTime(seconds: startAt, preferredTimescale: 600)
                self.player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
                    self?.player.play()
                }
            } else {
                self.player.play()
            }
        }
    }

    private func emitReadyMetadata(for item: AVPlayerItem, asset: AVURLAsset, startAt: Double?) {
        Task { [weak self] in
            guard let self else { return }
            let audGroup = try? await asset.loadMediaSelectionGroup(for: .audible)
            let legGroup = try? await asset.loadMediaSelectionGroup(for: .legible)
            let selAud = audGroup.map { item.currentMediaSelection.selectedMediaOption(in: $0) } ?? nil
            let selLeg = legGroup.map { item.currentMediaSelection.selectedMediaOption(in: $0) } ?? nil

            let audList = audGroup?.options ?? []
            let legList = legGroup?.options ?? []
            let mappedAud = audList.enumerated().map { idx, opt in
                AVTrackOption(
                    id: idx + 1,
                    type: "audio",
                    lang: opt.extendedLanguageTag ?? opt.locale?.language.languageCode?.identifier,
                    title: opt.displayName,
                    codec: nil,
                    isDefault: idx == 0,
                    isSelected: selAud == opt || (selAud == nil && idx == 0)
                )
            }
            let mappedSub = legList.enumerated().map { idx, opt in
                AVTrackOption(
                    id: idx + 1,
                    type: "sub",
                    lang: opt.extendedLanguageTag ?? opt.locale?.language.languageCode?.identifier,
                    title: opt.displayName,
                    codec: nil,
                    isDefault: false,
                    isSelected: selLeg == opt
                )
            }
            let dur = item.duration.seconds
            let sz = item.presentationSize
            await MainActor.run {
                self.audioOptions = audList
                self.subOptions = legList
                self.onEvent?(.readyToPlay(
                    duration: dur.isFinite && dur > 0 ? dur : nil,
                    width: Int(sz.width),
                    height: Int(sz.height),
                    audioTracks: mappedAud,
                    subTracks: mappedSub
                ))
            }
        }
    }

    func stop() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.clearItemObservers()
            self.player.pause()
            self.player.replaceCurrentItem(with: nil)
            self.audioOptions = []
            self.subOptions = []
            self.didEmitReady = false
        }
    }

    func play() {
        DispatchQueue.main.async { [weak self] in self?.player.play() }
    }

    func pause() {
        DispatchQueue.main.async { [weak self] in self?.player.pause() }
    }

    func seek(to seconds: Double, completion: @escaping (Bool) -> Void) {
        let cm = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero, completionHandler: completion)
        }
    }

    func setRate(_ rate: Double) {
        DispatchQueue.main.async { [weak self] in self?.player.rate = Float(rate) }
    }

    func setVolume(_ volume: Float) {
        DispatchQueue.main.async { [weak self] in self?.player.volume = max(0, min(1, volume)) }
    }

    func setMuted(_ muted: Bool) {
        DispatchQueue.main.async { [weak self] in self?.player.isMuted = muted }
    }

    func selectAudio(id: Int?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let item = self.player.currentItem else { return }
            Task {
                guard let group = try? await item.asset.loadMediaSelectionGroup(for: .audible) else { return }
                let opt = id.flatMap { i in (i >= 1 && i <= self.audioOptions.count) ? self.audioOptions[i - 1] : nil }
                await MainActor.run { item.select(opt, in: group) }
            }
        }
    }

    func selectSub(id: Int?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let item = self.player.currentItem else { return }
            Task {
                guard let group = try? await item.asset.loadMediaSelectionGroup(for: .legible) else { return }
                let opt = id.flatMap { i in (i >= 1 && i <= self.subOptions.count) ? self.subOptions[i - 1] : nil }
                await MainActor.run { item.select(opt, in: group) }
            }
        }
    }

    func togglePiP() {
        DispatchQueue.main.async { [weak self] in
            guard let pip = self?.pipController else { return }
            if pip.isPictureInPictureActive {
                pip.stopPictureInPicture()
            } else if pip.isPictureInPicturePossible {
                pip.startPictureInPicture()
            }
        }
    }

    func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        pipStarting = true
        onEvent?(.pipChanged(true))
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        pipStarting = false
        onEvent?(.pipChanged(true))
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        pipStarting = false
        onEvent?(.pipChanged(false))
        print("[avengine] PiP failedToStart: \(error.localizedDescription)")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        pipStarting = false
        onEvent?(.pipChanged(false))
    }

    private func clearItemObservers() {
        statusObs?.invalidate()
        statusObs = nil
        sizeObs?.invalidate()
        sizeObs = nil
        durationObs?.invalidate()
        durationObs = nil
        if let eofObserver {
            NotificationCenter.default.removeObserver(eofObserver)
            self.eofObserver = nil
        }
    }

    static func makeCookies(fromHeader header: String, for url: URL) -> [HTTPCookie] {
        guard let host = url.host, !host.isEmpty else { return [] }
        let isSecure = url.scheme?.lowercased() == "https"
        return header.split(separator: ";").compactMap { pair -> HTTPCookie? in
            let parts = pair.split(separator: "=", maxSplits: 1)
            guard parts.count == 2 else { return nil }
            let name = parts[0].trimmingCharacters(in: .whitespaces)
            let value = parts[1].trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty, !value.isEmpty else { return nil }
            var props: [HTTPCookiePropertyKey: Any] = [
                .name: name,
                .value: value,
                .domain: host,
                .path: "/",
            ]
            if isSecure {
                props[.secure] = "TRUE"
            }
            return HTTPCookie(properties: props)
        }
    }
}
