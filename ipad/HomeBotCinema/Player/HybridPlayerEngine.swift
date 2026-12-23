import AVFoundation
import AVKit
import Foundation
import UIKit

/// Coordinates `MPVEngine` and `AVEngine` behind a single `PlayerEngine` surface (Phase 4):
/// - Chooses `AVPlayer` for server-probed H.264/HEVC MP4/M4V/MOV library files, `mpv` for everything else.
/// - Automatically falls back from `AVPlayer` to `mpv` once on 5 s timeout or pre-ready failure.
/// - Owns PiP toggle and programmatic `AVRoutePickerView` AirPlay picker.
/// - Switches an active `mpv` stream to the server's HLS URL in `AVPlayer` when AirPlay is selected.
final class HybridPlayerEngine: NSObject, PlayerEngine, AVRoutePickerViewDelegate {
    let mpv: MPVEngine
    let av: AVEngine
    let layerView: UIView

    var onProperty: ((String, Any?) -> Void)?
    var onEnded: ((EndReason) -> Void)?

    private let container = UIView()
    private let lock = NSLock()
    private var activeKind: SelectedEngine = .mpv
    private var loadGeneration: UInt64 = 0
    private var lastURL: URL?
    private var lastHeaders: [String: String] = [:]
    private var lastPageURL: URL?
    private var lastPosition: Double = 0
    private var savedProps: [String: Any] = [:]
    private var triedMPVFallbackForURL: URL?
    private var hlsFallbackActive = false
    private var routePicker: AVRoutePickerView?
    private var routeObserver: NSObjectProtocol?

    var currentEngineKind: SelectedEngine {
        lock.lock()
        defer { lock.unlock() }
        return activeKind
    }

    var isPlaying: Bool {
        currentEngineKind == .avPlayer ? av.isPlaying : mpv.isPlaying
    }

    var hasLoadedPath: Bool {
        mpv.hasLoadedPath || av.hasLoadedPath
    }

    var isPiPActive: Bool {
        av.isPiPActive || mpv.isPiPActive
    }

    var isPiPStarting: Bool {
        av.isPiPStarting || mpv.isPiPStarting
    }

    var canAutoStartPiP: Bool {
        currentEngineKind == .avPlayer ? av.canAutoStartPiP : mpv.canAutoStartPiP
    }

    var isExternalPlaybackActive: Bool {
        av.isExternalPlaybackActive || Self.routeHasAirPlayOutput()
    }

    var shouldKeepPlayingInBackground: Bool {
        isPiPActive || isPiPStarting || isExternalPlaybackActive
    }

    func setAppInBackground(_ bg: Bool) {
        mpv.setAppInBackground(bg)
    }

    var isMetalFXEnabled: Bool { mpv.isMetalFXEnabled }
    func setMetalFXEnabled(_ enabled: Bool) { mpv.setMetalFXEnabled(enabled) }
    func metalFXStatus() -> MetalFXStatus { mpv.metalFXStatus() }
    func setUpscaleSharpness(_ value: Float) { mpv.setUpscaleSharpness(value) }

    init(mpv: MPVEngine = MPVEngine(), av: AVEngine = AVEngine()) {
        self.mpv = mpv
        self.av = av
        self.layerView = container
        super.init()

        container.backgroundColor = .black
        for sub in [mpv.layerView, av.layerView] {
            sub.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(sub)
            NSLayoutConstraint.activate([
                sub.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                sub.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                sub.topAnchor.constraint(equalTo: container.topAnchor),
                sub.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            ])
        }
        av.layerView.isHidden = true

        mpv.onProperty = { [weak self] name, value in
            self?.forwardProperty(from: .mpv, name: name, value: value)
        }
        mpv.onEnded = { [weak self] reason in
            self?.forwardEnded(from: .mpv, reason: reason)
        }
        av.onProperty = { [weak self] name, value in
            self?.forwardProperty(from: .avPlayer, name: name, value: value)
        }
        av.onEnded = { [weak self] reason in
            self?.forwardEnded(from: .avPlayer, reason: reason)
        }
        av.onFallbackToMPV = { [weak self] url, pos in
            self?.fallbackFromAVToMPV(url: url, startAt: pos)
        }

        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.maybeSwitchMPVToAirPlayHLS()
        }
    }

    deinit {
        if let routeObserver {
            NotificationCenter.default.removeObserver(routeObserver)
        }
    }

    // MARK: - Loading with EngineChooser

    func load(url: URL, headers: [String: String], startAt: Double?) throws {
        var args = ["loadfile", url.absoluteString, "replace"]
        if let startAt, startAt > 0 {
            args.append("-1")
            args.append("start=+\(Int(startAt))")
        }
        let headerString = headers
            .sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value)" }
            .joined(separator: ",")
        loadWithChooser(url: url, headers: headers, mpvHeaderString: headerString, pageURL: nil, args: args)
    }

    func loadWithChooser(
        url: URL,
        headers: [String: String],
        mpvHeaderString: String,
        pageURL: URL?,
        args: [String]
    ) {
        let startAt = ShellBridge.extractStartSeconds(from: args)

        lock.lock()
        loadGeneration &+= 1
        let gen = loadGeneration
        lastURL = url
        lastHeaders = headers
        lastPageURL = pageURL
        lastPosition = startAt ?? 0
        triedMPVFallbackForURL = nil
        hlsFallbackActive = false
        lock.unlock()

        if EngineChooser.isLibraryStream(url) {
            Task { [weak self] in
                let choice = await EngineChooser.choose(url: url, headers: headers)
                guard let self else { return }
                self.lock.lock()
                let stillCurrent = (self.loadGeneration == gen)
                self.lock.unlock()
                guard stillCurrent else { return }
                self.startPlayback(
                    engine: choice,
                    url: url,
                    headers: headers,
                    mpvHeaderString: mpvHeaderString,
                    args: args,
                    startAt: startAt
                )
            }
        } else {
            let choice = EngineChooser.chooseWithoutProbe(url: url)
            startPlayback(
                engine: choice,
                url: url,
                headers: headers,
                mpvHeaderString: mpvHeaderString,
                args: args,
                startAt: startAt
            )
        }
    }

    private func startPlayback(
        engine: SelectedEngine,
        url: URL,
        headers: [String: String],
        mpvHeaderString: String,
        args: [String],
        startAt: Double?
    ) {
        let finalEngine: SelectedEngine
        if engine == .mpv && Self.routeHasAirPlayOutput(), let hls = hlsURLForCurrentStream(url: url) {
            finalEngine = .avPlayer
            lock.lock()
            hlsFallbackActive = true
            lock.unlock()
            activate(engine: finalEngine)
            applySavedProps(to: av)
            try? av.load(url: hls, headers: headers, startAt: startAt)
            return
        } else {
            finalEngine = engine
        }

        activate(engine: finalEngine)
        if finalEngine == .avPlayer {
            mpv.stop()
            applySavedProps(to: av)
            try? av.load(url: url, headers: headers, startAt: startAt)
        } else {
            av.stop()
            applySavedProps(to: mpv)
            mpv.loadWithHeaders(mpvHeaderString, args: args)
        }
    }

    private func fallbackFromAVToMPV(url: URL, startAt: Double?) {
        lock.lock()
        guard triedMPVFallbackForURL != url else {
            lock.unlock()
            onEnded?(.error(code: 2, message: "Playback failed in both AVPlayer and mpv"))
            return
        }
        triedMPVFallbackForURL = url
        let origURL = lastURL ?? url
        let headers = lastHeaders
        hlsFallbackActive = false
        lock.unlock()

        let headerString = headers
            .sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value)" }
            .joined(separator: ",")
        var args = ["loadfile", origURL.absoluteString, "replace"]
        if let startAt, startAt >= 1 {
            args.append("-1")
            args.append("start=+\(Int(startAt))")
        }
        print("[hybrid] switching \(origURL.host ?? "stream") to mpv fallback")
        activate(engine: .mpv)
        applySavedProps(to: mpv)
        mpv.loadWithHeaders(headerString, args: args)
    }

    private func activate(engine: SelectedEngine) {
        lock.lock()
        let changed = (activeKind != engine)
        activeKind = engine
        lock.unlock()

        let apply = {
            self.mpv.layerView.isHidden = (engine != .mpv)
            self.av.layerView.isHidden = (engine != .avPlayer)
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
        if changed {
            print("[hybrid] active engine -> \(engine == .avPlayer ? "AVPlayer" : "mpv")")
        }
    }

    private func applySavedProps(to target: PlayerEngine) {
        lock.lock()
        let props = savedProps
        lock.unlock()
        for (k, v) in props {
            if k == "pause" || k == "time-pos" || k == "aid" || k == "sid" { continue }
            target.setProperty(k, v)
        }
    }

    // MARK: - PlayerEngine forwarding

    func stop() {
        lock.lock()
        loadGeneration &+= 1
        lastURL = nil
        lastHeaders = [:]
        lastPageURL = nil
        lastPosition = 0
        triedMPVFallbackForURL = nil
        hlsFallbackActive = false
        lock.unlock()
        av.stop()
        mpv.stop()
    }

    func command(_ args: [String]) {
        if args.first == "stop" {
            stop()
        } else {
            let target: PlayerEngine = currentEngineKind == .avPlayer ? av : mpv
            target.command(args)
        }
    }

    func setProperty(_ name: String, _ value: Any) {
        lock.lock()
        savedProps[name] = value
        let kind = activeKind
        lock.unlock()
        if kind == .avPlayer {
            av.setProperty(name, value)
        } else {
            mpv.setProperty(name, value)
        }
    }

    func observe(_ name: String) {
        av.observe(name)
        mpv.observe(name)
    }

    private func forwardProperty(from source: SelectedEngine, name: String, value: Any?) {
        lock.lock()
        let active = activeKind
        if source == active, name == "time-pos", let n = value as? NSNumber {
            lastPosition = max(0, n.doubleValue)
        }
        lock.unlock()
        guard source == active else { return }
        onProperty?(name, value)
    }

    private func forwardEnded(from source: SelectedEngine, reason: EndReason) {
        guard source == currentEngineKind else { return }
        onEnded?(reason)
    }

    // MARK: - PiP & AirPlay

    func togglePiP() {
        if currentEngineKind == .avPlayer {
            av.togglePiP()
        } else {
            mpv.togglePiP()
        }
    }

    @MainActor
    func pickAirPlay(from hostWindow: UIWindow?) {
        let picker: AVRoutePickerView
        if let existing = routePicker {
            picker = existing
        } else {
            picker = AVRoutePickerView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
            picker.alpha = 0.01
            picker.prioritizesVideoDevices = true
            picker.delegate = self
            routePicker = picker
        }
        if picker.superview == nil, let hostWindow {
            hostWindow.addSubview(picker)
        }
        if let btn = picker.subviews.first(where: { $0 is UIButton }) as? UIButton {
            btn.sendActions(for: .touchUpInside)
        }
    }

    func routePickerViewDidEndPresentingRoutes(_ routePickerView: AVRoutePickerView) {
        maybeSwitchMPVToAirPlayHLS()
    }

    private func maybeSwitchMPVToAirPlayHLS() {
        guard Self.routeHasAirPlayOutput() else { return }
        lock.lock()
        guard activeKind == .mpv, !hlsFallbackActive, let url = lastURL else {
            lock.unlock()
            return
        }
        let pos = lastPosition
        let headers = lastHeaders
        let pageURL = lastPageURL
        guard let hlsURL = EngineChooser.hlsFallbackURL(for: url, pageURL: pageURL) else {
            lock.unlock()
            return
        }
        hlsFallbackActive = true
        lock.unlock()

        print("[hybrid] AirPlay active on mpv stream -> switching to server HLS in AVPlayer at \(Int(pos))s")
        mpv.stop()
        activate(engine: .avPlayer)
        applySavedProps(to: av)
        try? av.load(url: hlsURL, headers: headers, startAt: pos > 1 ? pos : nil)
    }

    private func hlsURLForCurrentStream(url: URL) -> URL? {
        lock.lock()
        let pageURL = lastPageURL
        lock.unlock()
        return EngineChooser.hlsFallbackURL(for: url, pageURL: pageURL)
    }

    static func routeHasAirPlayOutput() -> Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .airPlay }
    }
}
