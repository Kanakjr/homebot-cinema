import AVFoundation
import Foundation
import MediaPlayer
import UIKit

/// Pure state machine and command router ported from `desktop/src-tauri/src/nowplaying.rs` (section 10.1).
enum NowPlayingCommand: Equatable {
    case play
    case pause
    case toggle
    case next
    case skipForward(Double)
    case skipBackward(Double)
    case seekTo(Double)

    enum Route: Equatable {
        case page(String)
        case mpvSeek(value: Double, relative: Bool)
    }

    static func fromRaw(cmd: Int, value: Double) -> NowPlayingCommand? {
        let secs = (value.isFinite && value >= 0) ? value : nil
        switch cmd {
        case 1: return .play
        case 2: return .pause
        case 3: return .toggle
        case 4: return .next
        case 5: return secs.flatMap { $0 > 0 ? .skipForward($0) : nil }
        case 6: return secs.flatMap { $0 > 0 ? .skipBackward($0) : nil }
        case 7: return secs.map(NowPlayingCommand.seekTo)
        default: return nil
        }
    }

    var route: Route {
        switch self {
        case .play: return .page("play")
        case .pause: return .page("pause")
        case .toggle: return .page("play-pause")
        case .next: return .page("next-track")
        case .skipForward(let s): return .mpvSeek(value: s, relative: true)
        case .skipBackward(let s): return .mpvSeek(value: -s, relative: true)
        case .seekTo(let p): return .mpvSeek(value: p, relative: false)
        }
    }
}

struct NowPlayingInfo: Equatable {
    var title: String
    var artist: String?
    var duration: Double?
    var elapsed: Double
    var rate: Double
    var playing: Bool
}

enum NowPlayingAction: Equatable {
    case show(NowPlayingInfo)
    case clear
}

struct NowPlayingTracker {
    static let observedProps = ["path", "pause", "paused-for-cache", "time-pos", "duration", "speed"]
    static let driftSeconds: Double = 1.0

    private var title: String?
    private var artist: String?
    private var path: String?
    private var pos: Double?
    private var duration: Double?
    private var pause = false
    private var buffering = false
    private var speed: Double = 1.0
    private var active = false
    private var shown: (NowPlayingInfo, Double)?

    var isShown: Bool { shown != nil }

    mutating func prop(name: String, value: Any?, now: Double) -> NowPlayingAction? {
        switch name {
        case "path":
            let next = (value as? String).flatMap { $0.isEmpty ? nil : $0 }
            if next != path {
                pos = nil
                duration = nil
            }
            path = next
        case "pause":
            pause = Self.boolValue(value) ?? false
        case "paused-for-cache":
            buffering = Self.boolValue(value) ?? false
        case "time-pos":
            guard let p = Self.doubleValue(value), p.isFinite else { return nil }
            pos = max(0.0, p)
        case "duration":
            guard let d = Self.doubleValue(value), d.isFinite, d > 0 else { return nil }
            duration = d
        case "speed":
            if let s = Self.doubleValue(value), s.isFinite, s > 0 {
                speed = s
            } else {
                speed = 1.0
            }
        default:
            return nil
        }
        return evaluate(now: now)
    }

    mutating func metadata(_ meta: [String: Any], now: Double) -> NowPlayingAction? {
        func text(_ key: String) -> String? {
            guard let raw = meta[key] as? String else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }
        guard let title = text("title") else { return nil }
        self.title = title
        self.artist = text("artist")
        return evaluate(now: now)
    }

    private mutating func evaluate(now: Double) -> NowPlayingAction? {
        if path == nil {
            active = false
        } else if pos != nil {
            active = true
        }
        if !active {
            guard shown != nil else { return nil }
            shown = nil
            return .clear
        }
        let playing = !pause && !buffering
        let info = NowPlayingInfo(
            title: title ?? "",
            artist: artist,
            duration: duration,
            elapsed: pos ?? 0.0,
            rate: playing ? speed : 0.0,
            playing: playing
        )
        if let (last, at) = shown {
            let same = last.title == info.title
                && last.artist == info.artist
                && last.duration == info.duration
                && last.rate == info.rate
                && last.playing == info.playing
            let expected = last.elapsed + max(0.0, now - at) * last.rate
            if same && abs(info.elapsed - expected) <= Self.driftSeconds {
                return nil
            }
        }
        shown = (info, now)
        return .show(info)
    }

    private static func boolValue(_ value: Any?) -> Bool? {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() { return n.boolValue }
        return nil
    }

    private static func doubleValue(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.doubleValue }
        return nil
    }
}

/// System `MPNowPlayingInfoCenter` + `MPRemoteCommandCenter` controller for iPadOS.
final class NowPlaying {
    static let shared = NowPlaying()
    private static let skipSeconds: TimeInterval = 10.0

    private var tracker = NowPlayingTracker()
    private let lock = NSLock()
    private var commandTokens: [(MPRemoteCommand, Any)] = []
    private var artworkURL: String?
    private var artwork: MPMediaItemArtwork?
    private let epoch = Date()
    private weak var engine: PlayerEngine?
    private weak var bridge: ShellBridge?

    private init() {}

    func bind(engine: PlayerEngine, bridge: ShellBridge) {
        self.engine = engine
        self.bridge = bridge
        bridge.onEngineProperty = { [weak self] name, value in
            self?.onProperty(name: name, value: value)
        }
        bridge.onMetadata = { [weak self] meta in
            self?.onMetadata(meta)
        }
    }

    func onProperty(name: String, value: Any?) {
        guard NowPlayingTracker.observedProps.contains(name) else { return }
        let now = Date().timeIntervalSince(epoch)
        lock.lock()
        let action = tracker.prop(name: name, value: value, now: now)
        let art = artwork
        lock.unlock()
        apply(action, artwork: art)
    }

    func onMetadata(_ meta: [String: Any]) {
        if let rawArt = (meta["artUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawArt.isEmpty,
           let url = URL(string: rawArt),
           url.scheme?.lowercased() == "https" {
            fetchArtworkIfNeeded(url)
        } else {
            lock.lock()
            artworkURL = nil
            artwork = nil
            lock.unlock()
        }
        let now = Date().timeIntervalSince(epoch)
        lock.lock()
        let action = tracker.metadata(meta, now: now)
        let art = artwork
        lock.unlock()
        apply(action, artwork: art)
    }

    private func fetchArtworkIfNeeded(_ url: URL) {
        let key = url.absoluteString
        let host = url.host ?? "unknown"
        let skip = lock.withLock { () -> Bool in
            if artworkURL == key { return true }
            artworkURL = key
            artwork = nil
            return false
        }
        if skip { return }

        Task.detached(priority: .utility) { [weak self] in
            guard let (data, resp) = try? await URLSession.shared.data(from: url),
                  let http = resp as? HTTPURLResponse, http.statusCode == 200,
                  data.count <= 4 * 1024 * 1024,
                  let rawImg = UIImage(data: data) else {
                print("[nowplaying] artwork fetch failed host=\(host)")
                return
            }
            let img = Self.prepareArtworkImage(rawImg)
            print("[nowplaying] artwork loaded host=\(host) bytes=\(data.count) src=\(Int(rawImg.size.width))x\(Int(rawImg.size.height)) out=\(Int(img.size.width))x\(Int(img.size.height))")
            guard let self else { return }
            let accepted = self.lock.withLock { () -> Bool in
                guard self.artworkURL == key else { return false }
                self.artwork = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
                return true
            }
            guard accepted else { return }
            await MainActor.run {
                let center = MPNowPlayingInfoCenter.default()
                if var info = center.nowPlayingInfo {
                    info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
                    center.nowPlayingInfo = info
                }
            }
        }
    }

    /// Composites downloaded artwork onto an opaque dark background so transparent PNGs never
    /// show white bars in Control Center / Lock Screen, and crops normal episode stills/posters
    /// cleanly to a crisp square tile while fitting ultra-wide logos.
    static func prepareArtworkImage(_ image: UIImage, targetSize: CGFloat = 512) -> UIImage {
        let srcW = image.size.width
        let srcH = image.size.height
        guard srcW > 0, srcH > 0 else { return image }

        let px = max(2, Int(targetSize.rounded()))
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: px,
            height: px,
            bitsPerComponent: 8,
            bytesPerRow: px * 4,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return image
        }

        // Fill opaque dark cinema tile background (#0A0D12).
        ctx.setFillColor(red: 10.0 / 255.0, green: 13.0 / 255.0, blue: 18.0 / 255.0, alpha: 1.0)
        ctx.fill(CGRect(x: 0, y: 0, width: px, height: px))

        // Flip into UIKit top-down coords so UIImage.draw renders right-side up.
        UIGraphicsPushContext(ctx)
        ctx.translateBy(x: 0, y: CGFloat(px))
        ctx.scaleBy(x: 1, y: -1)

        let ratio = srcW / srcH
        let drawRect: CGRect
        if ratio >= 0.5 && ratio <= 2.3 {
            // Aspect-fill for episode thumbnails (16:9), backdrops, and posters (2:3).
            let scale = max(CGFloat(px) / srcW, CGFloat(px) / srcH)
            let dw = srcW * scale
            let dh = srcH * scale
            drawRect = CGRect(x: (CGFloat(px) - dw) * 0.5, y: (CGFloat(px) - dh) * 0.5, width: dw, height: dh)
        } else {
            // Aspect-fit with padding for ultra-wide title logos.
            let pad = CGFloat(px) * 0.1
            let maxSide = CGFloat(px) - pad * 2
            let scale = min(maxSide / srcW, maxSide / srcH)
            let dw = srcW * scale
            let dh = srcH * scale
            drawRect = CGRect(x: (CGFloat(px) - dw) * 0.5, y: (CGFloat(px) - dh) * 0.5, width: dw, height: dh)
        }
        image.draw(in: drawRect)
        UIGraphicsPopContext()

        guard let cg = ctx.makeImage() else { return image }
        return UIImage(cgImage: cg, scale: 1.0, orientation: .up)
    }

    private func ensureAudioSessionActive() {
        let session = AVAudioSession.sharedInstance()
        do {
            if session.category != .playback || session.mode != .moviePlayback || session.categoryOptions.contains(.mixWithOthers) {
                try session.setCategory(.playback, mode: .moviePlayback, options: [])
            }
            try session.setActive(true)
        } catch {
            print("[nowplaying] AVAudioSession setup failed: \(error.localizedDescription)")
        }
    }

    private func apply(_ action: NowPlayingAction?, artwork: MPMediaItemArtwork?) {
        guard let action else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            let center = MPNowPlayingInfoCenter.default()
            switch action {
            case .show(let info):
                // Re-assert .playback without .mixWithOthers so Control Center & Lock Screen claim this app.
                self.ensureAudioSessionActive()
                UIApplication.shared.beginReceivingRemoteControlEvents()
                self.registerCommandsIfNeeded()
                let seekable = (info.duration ?? 0) > 0
                let cc = MPRemoteCommandCenter.shared()
                cc.changePlaybackPositionCommand.isEnabled = seekable
                cc.skipForwardCommand.isEnabled = seekable
                cc.skipBackwardCommand.isEnabled = seekable

                var dict: [String: Any] = [
                    MPMediaItemPropertyTitle: info.title.isEmpty ? "HomeBot Cinema" : info.title,
                    MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
                    MPNowPlayingInfoPropertyElapsedPlaybackTime: max(0, info.elapsed),
                    MPNowPlayingInfoPropertyPlaybackRate: info.rate,
                    MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
                ]
                if let artist = info.artist, !artist.isEmpty {
                    dict[MPMediaItemPropertyArtist] = artist
                }
                if let duration = info.duration, duration > 0 {
                    dict[MPMediaItemPropertyPlaybackDuration] = duration
                } else {
                    dict[MPNowPlayingInfoPropertyIsLiveStream] = true
                }
                if let artwork {
                    dict[MPMediaItemPropertyArtwork] = artwork
                }
                center.nowPlayingInfo = dict
                center.playbackState = info.playing ? .playing : .paused
                let cat = AVAudioSession.sharedInstance().category.rawValue
                let mode = AVAudioSession.sharedInstance().mode.rawValue
                print("[nowplaying] show title=\"\(info.title)\" elapsed=\(Int(info.elapsed)) dur=\(Int(info.duration ?? 0)) rate=\(info.rate) playing=\(info.playing) cat=\(cat) mode=\(mode)")

            case .clear:
                center.playbackState = .stopped
                center.nowPlayingInfo = nil
                self.unregisterCommands()
                UIApplication.shared.endReceivingRemoteControlEvents()
                print("[nowplaying] clear")
            }
        }
    }

    private func registerCommandsIfNeeded() {
        guard commandTokens.isEmpty else { return }
        let cc = MPRemoteCommandCenter.shared()
        func add(_ cmd: MPRemoteCommand, handler: @escaping (MPRemoteCommandEvent) -> MPRemoteCommandHandlerStatus) {
            let token = cmd.addTarget(handler: handler)
            cmd.isEnabled = true
            commandTokens.append((cmd, token))
        }
        add(cc.playCommand) { [weak self] _ in self?.dispatch(.play) ?? .commandFailed }
        add(cc.pauseCommand) { [weak self] _ in self?.dispatch(.pause) ?? .commandFailed }
        add(cc.togglePlayPauseCommand) { [weak self] _ in self?.dispatch(.toggle) ?? .commandFailed }
        add(cc.nextTrackCommand) { [weak self] _ in self?.dispatch(.next) ?? .commandFailed }
        cc.skipForwardCommand.preferredIntervals = [NSNumber(value: Self.skipSeconds)]
        cc.skipBackwardCommand.preferredIntervals = [NSNumber(value: Self.skipSeconds)]
        add(cc.skipForwardCommand) { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipSeconds
            return self?.dispatch(.skipForward(interval > 0 ? interval : Self.skipSeconds)) ?? .commandFailed
        }
        add(cc.skipBackwardCommand) { [weak self] event in
            let interval = (event as? MPSkipIntervalCommandEvent)?.interval ?? Self.skipSeconds
            return self?.dispatch(.skipBackward(interval > 0 ? interval : Self.skipSeconds)) ?? .commandFailed
        }
        add(cc.changePlaybackPositionCommand) { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            return self?.dispatch(.seekTo(posEvent.positionTime)) ?? .commandFailed
        }
        cc.previousTrackCommand.isEnabled = false
    }

    private func unregisterCommands() {
        for (cmd, token) in commandTokens {
            cmd.removeTarget(token)
            cmd.isEnabled = false
        }
        commandTokens.removeAll()
    }

    private func dispatch(_ command: NowPlayingCommand) -> MPRemoteCommandHandlerStatus {
        switch command.route {
        case .page(let key):
            bridge?.emit("media-key", arg: key)
        case .mpvSeek(let value, let relative):
            if relative {
                engine?.command(["seek", "\(value)", "relative"])
            } else {
                engine?.setProperty("time-pos", value)
            }
        }
        return .success
    }
}
