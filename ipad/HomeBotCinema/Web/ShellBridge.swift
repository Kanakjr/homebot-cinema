import Foundation
import MediaPlayer
import UIKit
import WebKit

/// Port of `desktop/src-tauri/src/shell.rs` for iPadOS (sections 5.1–5.8).
/// Routes validated Stremio v5 shell protocol messages between `WKWebView` and `PlayerEngine`.
final class ShellBridge: NSObject, WKScriptMessageHandler {
    static let shellVersion = "5.0.0"

    static let allowedProps: Set<String> = [
        "sub-ass-override", "hwdec", "vo", "osc", "input-default-bindings", "input-vo-keyboard",
        "pause", "speed", "aid", "sid", "mute", "volume", "time-pos", "keepaspect", "panscan",
        "sub-ass-force-margins", "sub-scale", "sub-pos", "sub-delay", "sub-color",
        "sub-back-color", "sub-border-color",
    ]

    static let transientProps: Set<String> = [
        "path", "duration", "time-pos", "demuxer-cache-time", "paused-for-cache", "seeking",
        "eof-reached", "video-params", "track-list", "metadata", "aid", "vid", "sid",
    ]

    let engine: PlayerEngine
    weak var webView: WKWebView?
    var allowedConfig: ServerConfig?
    var onFullscreenChanged: ((Bool) -> Void)?
    var onMetadata: (([String: Any]) -> Void)?
    var onEngineProperty: ((String, Any?) -> Void)?

    private let coalescer: PropertyCoalescer
    private let lock = NSLock()
    private var observed = Set<String>()
    private var lastValues: [String: Any] = [:]
    private var lastVisibility: (Bool, Bool, Bool)?
    private var isFullscreen = false
    private var isSceneVisible = true
    private var loadedAt: (Date, String)?
    private let metalFXSupported: Bool

    init(
        engine: PlayerEngine,
        coalescer: PropertyCoalescer = PropertyCoalescer(),
        metalFXSupported: Bool = MetalFXRenderer.isDeviceSupported
    ) {
        self.engine = engine
        self.coalescer = coalescer
        self.metalFXSupported = metalFXSupported
        super.init()

        engine.onProperty = { [weak self] name, value in
            self?.handleEngineProperty(name: name, value: value)
        }
        engine.onEnded = { [weak self] reason in
            self?.handleEngineEnded(reason)
        }

        // Now Playing always observes these even if the page hasn't asked yet (section 5.8).
        for prop in NowPlayingTracker.observedProps {
            observe(prop)
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "shell" else { return }
        guard message.frameInfo.isMainFrame else { return }
        let sec = message.frameInfo.securityOrigin
        if let cfg = allowedConfig {
            let okPublic = URL(string: cfg.public).map {
                ServerConfig.sameOrigin(scheme: sec.protocol, host: sec.host, port: sec.port, against: $0)
            } ?? false
            let okLocal = !cfg.local.isEmpty && (URL(string: cfg.local).map {
                ServerConfig.sameOrigin(scheme: sec.protocol, host: sec.host, port: sec.port, against: $0)
            } ?? false)
            guard okPublic || okLocal else {
                return
            }
        } else {
            return
        }

        guard let text = message.body as? String else { return }
        var comps = URLComponents()
        comps.scheme = sec.protocol
        comps.host = sec.host
        if sec.port > 0 { comps.port = sec.port }
        let frameOrigin = comps.url ?? message.frameInfo.webView?.url
        handle(rawMessage: text, pageURL: frameOrigin)
    }

    // MARK: - Incoming messages

    func handle(rawMessage: String, pageURL: URL?) {
        guard let data = rawMessage.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            print("[shell] message is not JSON")
            return
        }
        let type = (obj["type"] as? NSNumber)?.intValue
        switch type {
        case 3:
            sendInit()
        case 6:
            guard let args = obj["args"] as? [Any],
                  let method = args.first as? String else { return }
            invoke(method: method, args: Array(args.dropFirst()), pageURL: pageURL)
        default:
            print("[shell] unhandled message type \(String(describing: type))")
        }
    }

    private func invoke(method: String, args: [Any], pageURL: URL?) {
        switch method {
        case "mpv-command":
            guard let list = args.first as? [Any] else { return }
            let strs = list.map(Self.toMPVString)
            guard let validated = Self.validateCommand(strs) else {
                print("[shell] REFUSED mpv-command \(strs.first ?? "nil")")
                return
            }
            if validated.first == "stop" {
                clearTransientState()
                print("[shell] mpv-command stop")
                engine.stop()
                return
            }
            // loadfile
            clearTransientState()
            var finalArgs = validated
            let rewritten = Self.directPlayURL(finalArgs[1], pageURL: pageURL)
            finalArgs[1] = rewritten
            let streamURL = URL(string: rewritten)
            let via = streamURL?.host ?? ""
            lock.lock()
            loadedAt = (Date(), via)
            lock.unlock()
            print("[shell] mpv-command \(Self.redact(finalArgs))")

            let shouldSendCookie = streamURL.map { Self.shouldAttachCookie(streamURL: $0, pageURL: pageURL) } ?? false
            if shouldSendCookie, let pageOrigin = pageURL.flatMap(ServerConfig.originURL(of:)) {
                AccessCookie.current(for: pageOrigin) { [weak self] token in
                    guard let self else { return }
                    let header = token.map { "Cookie: \(AccessCookie.cookieName)=\($0)" } ?? ""
                    let headers = token.map { ["Cookie": "\(AccessCookie.cookieName)=\($0)"] } ?? [:]
                    if !header.isEmpty {
                        print("[shell] same-origin stream: passing CF_Authorization to player")
                    }
                    if let hybrid = self.engine as? HybridPlayerEngine, let url = streamURL {
                        hybrid.loadWithChooser(url: url, headers: headers, mpvHeaderString: header, pageURL: pageURL, args: finalArgs)
                    } else if let mpv = self.engine as? MPVEngine {
                        mpv.loadWithHeaders(header, args: finalArgs)
                    } else if let url = streamURL {
                        let start = Self.extractStartSeconds(from: finalArgs)
                        try? self.engine.load(url: url, headers: headers, startAt: start)
                    }
                }
            } else {
                if let hybrid = engine as? HybridPlayerEngine, let url = streamURL {
                    hybrid.loadWithChooser(url: url, headers: [:], mpvHeaderString: "", pageURL: pageURL, args: finalArgs)
                } else if let mpv = engine as? MPVEngine {
                    mpv.loadWithHeaders("", args: finalArgs)
                } else if let url = streamURL {
                    let start = Self.extractStartSeconds(from: finalArgs)
                    try? engine.load(url: url, headers: [:], startAt: start)
                }
            }

        case "mpv-set-prop":
            guard let pair = args.first as? [Any],
                  pair.count >= 2,
                  let name = pair[0] as? String else { return }
            guard Self.allowedProps.contains(name) else {
                print("[shell] REFUSED mpv-set-prop \(name)")
                return
            }
            setProp(name: name, value: pair[1])

        case "mpv-observe-prop":
            guard let name = args.first as? String else { return }
            observe(name)

        case "win-set-visibility":
            if let dict = args.first as? [String: Any],
               let fs = dict["fullscreen"] as? Bool {
                print("[shell] win-set-visibility fullscreen=\(fs)")
                lock.lock()
                isFullscreen = fs
                lock.unlock()
                DispatchQueue.main.async { [weak self] in
                    self?.onFullscreenChanged?(fs)
                    self?.reportWindowState()
                }
            }

        case "media.metadata":
            if let meta = args.first as? [String: Any] {
                print("[shell] media.metadata title=\((meta["title"] as? String) ?? "")")
                onMetadata?(meta)
            }

        case "ipad-volume":
            if let raw = Self.unitDouble(args.first) {
                DispatchQueue.main.async { [weak self] in
                    Self.setSystemVolume(Float(raw), hostWindow: self?.webView?.window)
                }
            }

        case "ipad-brightness":
            if let raw = Self.unitDouble(args.first) {
                let value = CGFloat(raw)
                DispatchQueue.main.async { [weak self] in
                    self?.webView?.window?.windowScene?.screen.brightness = value
                }
            }

        case "ipad-pip-toggle":
            DispatchQueue.main.async { [weak self] in
                (self?.engine as? HybridPlayerEngine)?.togglePiP()
            }

        case "ipad-airplay-pick":
            DispatchQueue.main.async { [weak self] in
                (self?.engine as? HybridPlayerEngine)?.pickAirPlay(from: self?.webView?.window)
            }

        case "offline-add":
            let payload = args.first as? [String: Any]
            Task { @MainActor in
                OfflineStore.shared.add(fromPage: payload)
            }

        case "offline-sync":
            Task { @MainActor in
                OfflineStore.shared.syncFromPage()
            }

        case "offline-cancel":
            if let dict = args.first as? [String: Any], let id = dict["id"] as? String {
                Task { @MainActor in
                    OfflineStore.shared.cancel(id: id)
                }
            }

        case "offline-open":
            Task { @MainActor in
                OfflineStore.shared.openLibrary()
            }

        case "metalfx-set-upscale", "mpv-set-gpu-video-processing":
            let enabled = Self.parseBool(args.first)
            if let hybrid = engine as? HybridPlayerEngine {
                hybrid.setMetalFXEnabled(enabled)
                emit("gpu-video-processing-changed", arg: ["enabled": hybrid.isMetalFXEnabled])
                emit("metalfx-status-changed", arg: hybrid.metalFXStatus().payload)
            } else if let mpv = engine as? MPVEngine {
                mpv.setMetalFXEnabled(enabled)
                emit("gpu-video-processing-changed", arg: ["enabled": mpv.isMetalFXEnabled])
                emit("metalfx-status-changed", arg: mpv.metalFXStatus().payload)
            } else {
                emit("gpu-video-processing-changed", arg: ["enabled": false])
                emit("metalfx-status-changed", arg: MetalFXStatus(metalfxSupported: metalFXSupported).payload)
            }

        case "metalfx-set-sharpness":
            let value = (args.first as? NSNumber)?.floatValue ?? Float(args.first as? String ?? "") ?? 0.2
            if let hybrid = engine as? HybridPlayerEngine {
                hybrid.setUpscaleSharpness(value)
                emit("metalfx-status-changed", arg: hybrid.metalFXStatus().payload)
            } else if let mpv = engine as? MPVEngine {
                mpv.setUpscaleSharpness(value)
                emit("metalfx-status-changed", arg: mpv.metalFXStatus().payload)
            }

        case "metalfx-get-status":
            if let hybrid = engine as? HybridPlayerEngine {
                emit("metalfx-status-changed", arg: hybrid.metalFXStatus().payload)
            } else if let mpv = engine as? MPVEngine {
                emit("metalfx-status-changed", arg: mpv.metalFXStatus().payload)
            } else {
                emit("metalfx-status-changed", arg: MetalFXStatus(metalfxSupported: metalFXSupported).payload)
            }

        case "app-ready":
            print("[shell] app-ready")

        case "quit":
            // Apps do not quit themselves on iPadOS.
            break

        case "media.status", "win-set-interface-scale", "autoupdater-notif-clicked", "pick-cache-directory":
            // Never echo `media.status` back: the page treats it as a play/pause toggle.
            break

        default:
            print("[shell] unhandled method \(method)")
        }
    }

    private func setProp(name: String, value: Any) {
        if name == "vo" || name == "osc" { return }
        let normalized: Any
        if name == "hwdec" {
            let s = value as? String
            normalized = (s == "no") ? "no" : "videotoolbox"
        } else {
            normalized = value
        }
        print("[shell] mpv-set-prop \(name)=\(Self.toMPVString(normalized))")
        engine.setProperty(name, normalized)
    }

    private func observe(_ name: String) {
        lock.lock()
        let first = observed.insert(name).inserted
        let cached = lastValues[name]
        lock.unlock()
        if first {
            engine.observe(name)
        } else if let cached {
            emitProp(name: name, data: cached)
        }
    }

    private func clearTransientState() {
        lock.lock()
        for k in Self.transientProps {
            lastValues.removeValue(forKey: k)
        }
        lock.unlock()
        coalescer.clear(names: Self.transientProps)
    }

    // MARK: - Outgoing messages

    private func sendInit() {
        let gpu = metalFXSupported ? "true" : "false"
        let props: [[Any]] = [
            [0, "shellVersion", [], Self.shellVersion],
            [1, "gpuVideoProcessing", [], gpu],
            [2, "metalfx", [], gpu],
            [3, "nativeAssSubtitles", [], "false"],
            [4, "cacheDirectoryPicker", [], "false"],
            [5, "nativeInterfaceScale", [], "false"],
        ]
        dispatchRaw([
            "id": 0,
            "type": 3,
            "data": ["transport": ["properties": props]],
        ])
        print("[shell] INIT answered (gpuVideoProcessing=\(gpu), metalfx=\(gpu))")
        reportWindowState()
    }

    func reportSceneVisibility(visible: Bool) {
        lock.lock()
        isSceneVisible = visible
        lock.unlock()
        reportWindowState()
    }

    func reportWindowState() {
        lock.lock()
        let triple = (isFullscreen, !isSceneVisible, isSceneVisible)
        if let prev = lastVisibility, prev == triple {
            lock.unlock()
            return
        }
        lastVisibility = triple
        lock.unlock()

        let (fullscreen, _, visible) = triple
        let visibility = !visible ? 0 : (fullscreen ? 5 : 2)
        emit("win-visibility-changed", arg: [
            "visible": visible,
            "visibility": visibility,
            "isFullscreen": fullscreen,
        ])
        emit("win-state-changed", arg: [
            "state": !visible ? 9 : 0,
        ])
    }

    func emit(_ method: String, arg: Any) {
        dispatchRaw([
            "id": 0,
            "type": 1,
            "args": [method, arg],
        ])
    }

    private func emitProp(name: String, data: Any) {
        emit("mpv-prop-change", arg: ["name": name, "data": data])
    }

    private func dispatchRaw(_ msg: [String: Any]) {
        guard let msgData = try? JSONSerialization.data(withJSONObject: msg),
              let msgString = String(data: msgData, encoding: .utf8),
              let literalData = try? JSONSerialization.data(withJSONObject: [msgString]),
              let wrapped = String(data: literalData, encoding: .utf8) else {
            return
        }
        // Extract the double-encoded JSON string literal from the 1-element JSON array.
        let literal = String(wrapped.dropFirst().dropLast())
        let js = "window.__shellDispatch&&window.__shellDispatch(\(literal))"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - Engine callbacks

    private func handleEngineProperty(name: String, value: Any?) {
        if name == "__tick__" {
            for (k, v) in coalescer.flushDue() {
                emitProp(name: k, data: v)
            }
            return
        }

        if let value {
            if name == "time-pos", (value as? NSNumber) != nil {
                lock.lock()
                let started = loadedAt
                loadedAt = nil
                lock.unlock()
                if let (t0, via) = started {
                    let ms = Int(Date().timeIntervalSince(t0) * 1000)
                    print("[shell] start latency: \(ms) ms from loadfile to first playback position (via \(via))")
                }
            }
            lock.lock()
            lastValues[name] = value
            lock.unlock()
            onEngineProperty?(name, value)
            for (k, v) in coalescer.push(name: name, value: value) {
                emitProp(name: k, data: v)
            }
        } else {
            lock.lock()
            lastValues.removeValue(forKey: name)
            lock.unlock()
            _ = coalescer.push(name: name, value: nil)
            onEngineProperty?(name, nil)
        }
    }

    private func handleEngineEnded(_ reason: EndReason) {
        print("[shell] mpv end-file \(reason)")
        emit("mpv-event-ended", arg: reason.payload)
    }

    // MARK: - Pure validation & rewrite helpers (unit-tested in ShellBridgeTests)

    static func validateCommand(_ args: [String]) -> [String]? {
        guard let first = args.first else { return nil }
        switch first {
        case "stop":
            return args.count == 1 ? args : nil
        case "loadfile":
            guard args.count >= 2, args.count <= 5 else { return nil }
            guard allowedStreamURL(args[1]) else { return nil }
            let optsOk = args.dropFirst(2).allSatisfy { $0 == "replace" || $0 == "-1" || isStartOption($0) }
            return optsOk ? args : nil
        default:
            return nil
        }
    }

    static func allowedStreamURL(_ raw: String) -> Bool {
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              let host = url.host, !host.isEmpty else {
            return false
        }
        return true
    }

    static func isStartOption(_ arg: String) -> Bool {
        guard arg.hasPrefix("start=+") else { return false }
        let digits = arg.dropFirst("start=+".count)
        return !digits.isEmpty && digits.allSatisfy { $0.isASCII && $0.isNumber }
    }

    static func extractStartSeconds(from args: [String]) -> Double? {
        for arg in args.dropFirst(2) where isStartOption(arg) {
            return Double(arg.dropFirst("start=+".count))
        }
        return nil
    }

    static func shouldAttachCookie(streamURL: URL, pageURL: URL?) -> Bool {
        guard let pageURL else { return false }
        return ServerConfig.sameOrigin(streamURL, pageURL)
    }

    /// Port of `direct_play_url` in `shell.rs` (section 5.6).
    static func directPlayURL(_ rawStreamURL: String, pageURL: URL?) -> String {
        guard let pageURL,
              let streamURL = URL(string: rawStreamURL),
              ServerConfig.sameOrigin(streamURL, pageURL),
              var comps = URLComponents(url: streamURL, resolvingAgainstBaseURL: false),
              comps.path.hasPrefix("/api/downloads/stream/") else {
            return rawStreamURL
        }
        let items = comps.queryItems ?? []
        if items.contains(where: { $0.name == "direct" }) {
            return rawStreamURL
        }
        if !comps.path.hasSuffix("/") {
            comps.path += "/"
        }
        comps.queryItems = items + [URLQueryItem(name: "direct", value: "1")]
        return comps.url?.absoluteString ?? rawStreamURL
    }

    /// Port of `redact` in `shell.rs`. Keeps tokens and query strings out of logs.
    static func redact(_ args: [String]) -> String {
        args.map { item in
            if let u = URL(string: item), let scheme = u.scheme, let host = u.host, !host.isEmpty {
                return "\(scheme)://\(host)/…"
            }
            return item
        }.joined(separator: " ")
    }

    static func parseBool(_ value: Any?) -> Bool {
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return n.boolValue
            }
            return n.doubleValue != 0
        }
        if let b = value as? Bool { return b }
        if let s = value as? String {
            switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "true", "1", "yes", "on": return true
            default: return false
            }
        }
        return false
    }

    static func unitDouble(_ value: Any?) -> Double? {
        guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            return nil
        }
        let d = num.doubleValue
        guard d.isFinite else { return nil }
        return max(0.0, min(1.0, d))
    }

    private static var volumeView: MPVolumeView = {
        let v = MPVolumeView(frame: CGRect(x: -2000, y: -2000, width: 1, height: 1))
        v.alpha = 0.01
        v.isUserInteractionEnabled = false
        return v
    }()

    @MainActor
    private static func setSystemVolume(_ level: Float, hostWindow: UIWindow?) {
        if volumeView.superview == nil, let hostWindow {
            hostWindow.addSubview(volumeView)
        }
        if let slider = volumeView.subviews.first(where: { $0 is UISlider }) as? UISlider {
            slider.value = max(0, min(1, level))
            slider.sendActions(for: .valueChanged)
        }
    }

    static func toMPVString(_ value: Any) -> String {
        if let s = value as? String { return s }
        // Check NSNumber + CFBoolean BEFORE `as? Bool`: in Swift bridging, NSNumber(0)/NSNumber(1)
        // match `as? Bool` and would wrongly serialize numeric `speed=1`/`panscan=0` as "yes"/"no".
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return n.boolValue ? "yes" : "no"
            }
            return n.stringValue
        }
        if let b = value as? Bool { return b ? "yes" : "no" }
        return String(describing: value)
    }
}
