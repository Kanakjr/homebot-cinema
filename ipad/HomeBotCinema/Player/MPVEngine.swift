import AVFoundation
import Foundation
import UIKit
import Libmpv

/// CAMetalLayer subclass carrying the MoltenVK/HDR workarounds from MPVKit Demo-iOS.
final class CinemaMetalLayer: CAMetalLayer {
    // MoltenVK briefly sets drawableSize to 1x1 to force presentation (mpv-player/mpv#13651).
    override var drawableSize: CGSize {
        get { super.drawableSize }
        set {
            if Int(newValue.width) > 1 && Int(newValue.height) > 1 {
                super.drawableSize = newValue
            }
        }
    }

    // EDR activation must happen on the main thread.
    override var wantsExtendedDynamicRangeContent: Bool {
        get { super.wantsExtendedDynamicRangeContent }
        set {
            if Thread.isMainThread {
                super.wantsExtendedDynamicRangeContent = newValue
            } else {
                DispatchQueue.main.sync {
                    super.wantsExtendedDynamicRangeContent = newValue
                }
            }
        }
    }
}

/// UIView backed by `CinemaMetalLayer`, hosting libmpv's MoltenVK/gpu-next video output.
final class MPVRenderView: UIView {
    override class var layerClass: AnyClass { CinemaMetalLayer.self }
    var metalLayer: CinemaMetalLayer { layer as! CinemaMetalLayer }

    var onWindowAttached: ((CinemaMetalLayer) -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.framebufferOnly = true
        metalLayer.contentsScale = traitCollection.displayScale > 0 ? traitCollection.displayScale : 2.0
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        backgroundColor = .black
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.framebufferOnly = true
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard let window else { return }
        if window.screen.nativeScale > 0 {
            metalLayer.contentsScale = window.screen.nativeScale
        }
        onWindowAttached?(metalLayer)
    }
}

/// Container hosting both the MoltenVK (`vo=gpu-next`) and MetalFX (`vo=libmpv` + `MTLFXSpatialScaler`)
/// render views so each backend owns a clean `CAMetalLayer`.
final class DualRenderContainerView: UIView {
    let moltenVKView = MPVRenderView()
    let metalFXView = MetalFXRenderView()
    var onLayout: (() -> Void)?

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        for sub in [moltenVKView, metalFXView] {
            sub.translatesAutoresizingMaskIntoConstraints = false
            addSubview(sub)
            NSLayoutConstraint.activate([
                sub.leadingAnchor.constraint(equalTo: leadingAnchor),
                sub.trailingAnchor.constraint(equalTo: trailingAnchor),
                sub.topAnchor.constraint(equalTo: topAnchor),
                sub.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
        }
        metalFXView.isHidden = true
    }

    func attachPiPView(_ pipView: UIView) {
        pipView.translatesAutoresizingMaskIntoConstraints = false
        insertSubview(pipView, belowSubview: metalFXView)
        NSLayoutConstraint.activate([
            pipView.leadingAnchor.constraint(equalTo: leadingAnchor),
            pipView.trailingAnchor.constraint(equalTo: trailingAnchor),
            pipView.topAnchor.constraint(equalTo: topAnchor),
            pipView.bottomAnchor.constraint(equalTo: bottomAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }

    func showBackend(_ backend: MPVEngine.RenderBackend) {
        let apply = {
            self.moltenVKView.isHidden = (backend != .moltenVK)
            self.metalFXView.isHidden = (backend != .metalFX)
        }
        if Thread.isMainThread {
            apply()
        } else {
            DispatchQueue.main.async(execute: apply)
        }
    }
}

/// Full libmpv `PlayerEngine` using `MPVKitLocal` (mpv v0.42.0):
/// - Default (`.moltenVK`): `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=moltenvk` (4K Dolby Vision / HDR10+).
/// - MetalFX ON (`.metalFX`): `vo=libmpv` (OpenGL ES 3.0) -> `CVPixelBuffer` (`IOSurface`) -> `MTLFXSpatialScaler`.
/// Automatically bypasses MetalFX for native 4K streams or if GLES rendering fails on a stream.
/// Threading rules (matching `shell.rs`): all libmpv calls stay off the main thread on `cmdQueue` / `eventQueue`.
final class MPVEngine: PlayerEngine {
    enum RenderBackend: Equatable {
        case moltenVK
        case metalFX
    }

    let layerView: UIView

    var onProperty: ((String, Any?) -> Void)?
    var onEnded: ((EndReason) -> Void)?

    private let containerView = DualRenderContainerView()
    private let metalFXRenderer: MetalFXRenderer?
    private let pipController = MPVPiPController()
    private let cmdQueue = DispatchQueue(label: "dev.homebot.cinema.mpv.cmd", qos: .userInitiated)
    private let eventQueue = DispatchQueue(label: "dev.homebot.cinema.mpv.events", qos: .utility)

    private final class EventLoopToken {
        private let lock = NSLock()
        private var cancelled = false
        let done = DispatchSemaphore(value: 0)

        var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return cancelled
        }

        func cancel() {
            lock.lock()
            cancelled = true
            lock.unlock()
        }
    }

    private var handle: OpaquePointer?
    private var eventLoopToken: EventLoopToken?
    private var instanceID: UInt64 = 0
    private var initStarted = false
    private var currentBackend: RenderBackend = .moltenVK
    private var pendingWork: [(OpaquePointer) -> Void] = []
    private var observed = Set<String>()
    private var stateLock = NSLock()
    private var currentPath: String?
    private var isPaused = true
    private var retainedMoltenLayer: CinemaMetalLayer?

    // Saved playback state for seamless backend switches.
    private var metalFXRequested = false
    private var metalFXFailedForURL: String?
    private var lastLoadArgs: [String]?
    private var lastLoadHeaders: String = ""
    private var lastTimePos: Double = 0.0
    private var lastDuration: Double?
    private var savedProps: [String: Any] = [:]
    private var videoW: UInt32 = 0
    private var videoH: UInt32 = 0
    private var videoAspect: Double = 0.0
    private var isHDR: Bool = false
    private var isDolbyVision: Bool = false
    private var panscan: Double = 0.0
    private var keepAspect = true
    private var switchingBackend = false
    private var backendSwitchCount = 0

    var currentBackendForTesting: RenderBackend {
        stateLock.lock()
        defer { stateLock.unlock() }
        return currentBackend
    }

    var backendSwitchCountForTesting: Int {
        stateLock.lock()
        defer { stateLock.unlock() }
        return backendSwitchCount
    }

    var isPlaying: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return currentPath != nil && !isPaused
    }

    var hasLoadedPath: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return currentPath != nil
    }

    var isMetalFXEnabled: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return metalFXRequested
    }

    var isPiPActive: Bool { pipController.isPiPActive }
    var isPiPStarting: Bool { pipController.isPiPStarting }
    var canAutoStartPiP: Bool {
        stateLock.lock()
        let onFX = (currentBackend == .metalFX && currentPath != nil)
        stateLock.unlock()
        return onFX && pipController.canAutoStartPiP
    }

    func togglePiP() {
        pipController.togglePiP()
    }

    func setAppInBackground(_ bg: Bool) {
        metalFXRenderer?.setAppInBackground(bg)
    }

    init() {
        self.layerView = containerView
        self.metalFXRenderer = MetalFXRenderer(renderView: containerView.metalFXView)
        containerView.attachPiPView(pipController.hostView)
        pipController.onSetPlaying = { [weak self] playing in
            self?.setProperty("pause", !playing)
        }
        pipController.onIsPaused = { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.isPaused
        }
        pipController.onDuration = { [weak self] in
            guard let self else { return nil }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.lastDuration
        }
        pipController.onSkipBy = { [weak self] delta, done in
            guard let self else { done(); return }
            self.stateLock.lock()
            let next = max(0, self.lastTimePos + delta)
            self.stateLock.unlock()
            self.setProperty("time-pos", next)
            done()
        }
        metalFXRenderer?.allowBackgroundRendering = { [weak self] in
            guard let self else { return false }
            return self.pipController.isPiPActive || self.pipController.isPiPStarting
        }
        metalFXRenderer?.onFramePixelBuffer = { [weak self] pb, hdr in
            guard let self else { return }
            self.stateLock.lock()
            let pos = self.lastTimePos
            let hasPath = (self.currentPath != nil)
            self.stateLock.unlock()
            guard hasPath else { return }
            self.pipController.pushPixelBuffer(pb, timeSeconds: pos, isHDR: hdr)
        }
        containerView.onLayout = { [weak self] in
            self?.metalFXRenderer?.updateLayerSize()
        }
        metalFXRenderer?.onRenderError = { [weak self] rc in
            guard let self else { return }
            print("[metalfx] render error (\(rc)); falling back to gpu-next/MoltenVK")
            self.fallbackToMoltenVKForCurrentStream()
        }
        containerView.moltenVKView.onWindowAttached = { [weak self] layer in
            self?.initializeIfNeeded(layer: layer)
        }
    }

    deinit {
        let h = handle
        let token = eventLoopToken
        let fx = metalFXRenderer
        let layer = retainedMoltenLayer
        handle = nil
        eventLoopToken = nil
        if let h {
            cmdQueue.async {
                token?.cancel()
                mpv_wakeup(h)
                token?.done.wait()
                fx?.detach()
                withExtendedLifetime(layer) {
                    mpv_terminate_destroy(h)
                }
            }
        }
    }

    private func initializeIfNeeded(layer: CinemaMetalLayer) {
        stateLock.lock()
        if initStarted {
            stateLock.unlock()
            return
        }
        initStarted = true
        retainedMoltenLayer = layer
        // Boot straight into libmpv/MetalFX (passthrough when OFF) so toggling AI upscaling is instant
        // with zero reload or Vulkan teardown — matching desktop/src-tauri/src/metalview.rs.
        // Dolby Vision Profile 5 streams still auto-switch to gpu-next/MoltenVK for libdovi reshaping.
        let useMetalFXHost = (metalFXRenderer != nil && MetalFXRenderer.isDeviceSupported)
        stateLock.unlock()

        let backend: RenderBackend = useMetalFXHost ? .metalFX : .moltenVK
        cmdQueue.async { [weak self] in
            self?.setupMPV(backend: backend, layer: layer)
        }
    }

    private func setupMPV(backend: RenderBackend, layer: CinemaMetalLayer) {
        guard let mpv = mpv_create() else {
            print("[mpv] mpv_create failed")
            return
        }
        // Hardened options matching desktop/src-tauri/src/main.rs (section 5.6).
        // Never set `log-file` because it would record Cookie headers.
        if backend == .moltenVK {
            var layerID = Int64(Int(bitPattern: Unmanaged.passUnretained(layer).toOpaque()))
            mpv_set_option(mpv, "wid", MPV_FORMAT_INT64, &layerID)
            setOption(mpv, "vo", "gpu-next")
            setOption(mpv, "gpu-api", "vulkan")
            setOption(mpv, "gpu-context", "moltenvk")
        } else {
            setOption(mpv, "vo", "libmpv")
        }
        #if targetEnvironment(simulator)
        setOption(mpv, "hwdec", "no")
        #else
        // Under OpenGL ES (vo=libmpv), zero-copy hwdec_vt corrupts NV12/P010 colors; videotoolbox-copy uses
        // the hardware decoder and uploads planes cleanly to GLES3 textures.
        setOption(mpv, "hwdec", backend == .metalFX ? "videotoolbox-copy" : "videotoolbox")
        #endif
        setOption(mpv, "idle", "yes")
        setOption(mpv, "keep-open", "no")
        setOption(mpv, "input-default-bindings", "no")
        setOption(mpv, "input-vo-keyboard", "no")
        setOption(mpv, "msg-level", "all=warn")
        setOption(mpv, "load-scripts", "no")
        // Generous RAM cache + keyframe seeks so ±10 s and scrub jumps over remote HTTPS stay instant.
        setOption(mpv, "cache", "yes")
        setOption(mpv, "demuxer-max-bytes", "256MiB")
        setOption(mpv, "demuxer-max-back-bytes", "128MiB")
        setOption(mpv, "demuxer-readahead-secs", "60")
        setOption(mpv, "hr-seek", "no")
        // MPVKit's iOS build omits Lua (osc/ytdl return "option not found"); ignore cleanly if absent.
        _ = mpv_set_option_string(mpv, "osc", "no")
        _ = mpv_set_option_string(mpv, "ytdl", "no")

        let rc = mpv_initialize(mpv)
        if rc < 0 {
            let msg = String(cString: mpv_error_string(rc))
            print("[mpv] mpv_initialize failed (\(backend)): \(msg)")
            mpv_terminate_destroy(mpv)
            if backend == .metalFX {
                setupMPV(backend: .moltenVK, layer: layer)
            }
            return
        }

        if backend == .metalFX {
            guard let fx = metalFXRenderer, fx.attach(mpv: mpv) else {
                print("[metalfx] failed to attach GLES/MetalFX context; falling back to gpu-next/MoltenVK")
                mpv_terminate_destroy(mpv)
                setupMPV(backend: .moltenVK, layer: layer)
                return
            }
            syncMetalFXConfig()
        }

        mpv_request_log_messages(mpv, "warn")

        let token = EventLoopToken()
        stateLock.lock()
        self.instanceID &+= 1
        let myID = self.instanceID
        self.handle = mpv
        self.eventLoopToken = token
        self.currentBackend = backend
        let toObserve = Array(self.observed)
        let queued = self.pendingWork
        self.pendingWork.removeAll()
        stateLock.unlock()

        containerView.showBackend(backend)

        for name in toObserve {
            _ = mpv_observe_property(mpv, 0, name, MPV_FORMAT_NODE)
        }
        startEventLoop(mpv, instanceID: myID, token: token)

        let version = stringProp(mpv, "mpv-version").map(Self.cleanVersion) ?? "unknown"
        let label = backend == .metalFX ? "libmpv/MetalFX" : "gpu-next/moltenvk"
        print("[mpv] ready (mpv \(version), \(label))")
        for work in queued {
            work(mpv)
        }
    }

    // MARK: - MetalFX controls & seamless backend switching

    func setMetalFXEnabled(_ enabled: Bool) {
        let supported = (metalFXRenderer != nil && MetalFXRenderer.isDeviceSupported)
        let targetEnabled = enabled && supported

        stateLock.lock()
        let prev = metalFXRequested
        metalFXRequested = targetEnabled
        if prev == targetEnabled {
            stateLock.unlock()
            syncMetalFXConfig()
            return
        }
        let native4K = Self.isNative4K(width: videoW, height: videoH)
        let dv = isDolbyVision
        let activeBackend = currentBackend
        if !targetEnabled {
            metalFXFailedForURL = nil
        }
        stateLock.unlock()

        print("[metalfx] toggled=\(targetEnabled) (supported=\(supported), backend=\(activeBackend), native4K=\(native4K), dv=\(dv))")
        // Instant single-boolean flip on the active MetalFX host (zero mpv restart, zero reload).
        syncMetalFXConfig()
    }

    func setUpscaleSharpness(_ value: Float) {
        metalFXRenderer?.setSharpness(value)
    }

    func metalFXStatus() -> MetalFXStatus {
        stateLock.lock()
        let w = videoW
        let h = videoH
        let backend = currentBackend
        let hdr = isHDR
        stateLock.unlock()

        if backend == .metalFX, let fx = metalFXRenderer {
            var s = fx.currentStatus()
            if w > 0 { s.inWidth = w }
            if h > 0 { s.inHeight = h }
            return s
        }
        let drawable = containerView.moltenVKView.metalLayer.drawableSize
        return MetalFXStatus(
            inWidth: w,
            inHeight: h,
            outWidth: UInt32(max(0, drawable.width.rounded())),
            outHeight: UInt32(max(0, drawable.height.rounded())),
            metalfxSupported: MetalFXRenderer.isDeviceSupported,
            metalfxActive: false,
            lastGpuTimeMs: 0.0,
            hdrActive: hdr
        )
    }

    private func fallbackToMoltenVKForCurrentStream() {
        stateLock.lock()
        guard currentBackend == .metalFX, !switchingBackend else {
            stateLock.unlock()
            return
        }
        metalFXFailedForURL = lastLoadArgs?.count ?? 0 >= 2 ? lastLoadArgs?[1] : nil
        let hasFile = (currentPath != nil && lastLoadArgs != nil)
        stateLock.unlock()
        switchBackend(to: .moltenVK, preservePosition: hasFile)
    }

    private func switchBackend(to target: RenderBackend, preservePosition: Bool) {
        cmdQueue.async { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            if self.currentBackend == target || self.switchingBackend {
                self.stateLock.unlock()
                return
            }
            guard let layer = self.retainedMoltenLayer else {
                self.stateLock.unlock()
                return
            }
            self.switchingBackend = true
            self.backendSwitchCount += 1
            let oldHandle = self.handle
            let oldToken = self.eventLoopToken
            let oldBackend = self.currentBackend
            let savedArgs = self.lastLoadArgs
            let savedHeaders = self.lastLoadHeaders
            let savedPos = self.lastTimePos
            let savedPause = self.isPaused
            let propsSnapshot = self.savedProps
            self.handle = nil
            self.eventLoopToken = nil
            // Bump instanceID before tearing down so any pending events from the old handle are ignored.
            self.instanceID &+= 1
            self.stateLock.unlock()

            if let oldHandle {
                // Stop the event loop before freeing libmpv; calling mpv_terminate_destroy concurrently
                // with mpv_wait_event causes SIGSEGV.
                oldToken?.cancel()
                mpv_wakeup(oldHandle)
                oldToken?.done.wait()
                if oldBackend == .metalFX {
                    self.metalFXRenderer?.detach()
                }
                withExtendedLifetime(layer) {
                    mpv_terminate_destroy(oldHandle)
                }
            }

            print("[metalfx] switching backend \(oldBackend) -> \(target) (preservePos=\(preservePosition), pos=\(Int(savedPos))s)")
            self.setupMPV(backend: target, layer: layer)

            self.stateLock.lock()
            let newHandle = self.handle
            self.switchingBackend = false
            self.stateLock.unlock()

            guard let newHandle else { return }

            for (k, v) in propsSnapshot {
                if k == "pause" { continue }
                var str = Self.toMPVString(v)
                if k == "hwdec" && str != "no" {
                    str = (target == .metalFX) ? "videotoolbox-copy" : "videotoolbox"
                }
                _ = mpv_set_property_string(newHandle, k, str)
            }

            if preservePosition, let args = savedArgs, args.count >= 2 {
                if !savedHeaders.isEmpty {
                    _ = mpv_set_property_string(newHandle, "http-header-fields", savedHeaders)
                }
                var reload = ["loadfile", args[1], "replace"]
                if savedPos >= 1.0 {
                    reload.append("-1")
                    reload.append("start=+\(Int(savedPos))")
                }
                if savedPause {
                    _ = mpv_set_property_string(newHandle, "pause", "yes")
                }
                self.runCommand(newHandle, reload)
            }
        }
    }

    private func syncMetalFXConfig() {
        stateLock.lock()
        let enabled = metalFXRequested && !Self.isNative4K(width: videoW, height: videoH)
        let w = videoW
        let h = videoH
        let aspect = videoAspect
        let pan = panscan
        let keep = keepAspect
        let hdr = isHDR
        stateLock.unlock()
        // Smooth out colour banding before upscaling and sharpening make it more visible.
        cmdQueue.async { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            let mpv = self.handle
            self.stateLock.unlock()
            guard let mpv else { return }
            // SDR only: HDR playback is left exactly as it was.
            mpv_set_property_string(mpv, "deband", enabled && !hdr ? "yes" : "no")
            let fps = self.stringProp(mpv, "container-fps").flatMap(Double.init) ?? 0
            self.metalFXRenderer?.setFrameRate(fps)
        }
        metalFXRenderer?.setConfig(enabled: enabled, videoW: w, videoH: h, aspect: aspect, panscan: pan, keepAspect: keep, hdr: hdr)
    }

    static func isNative4K(width: UInt32, height: UInt32) -> Bool {
        width >= 3800 || height >= 2000
    }

    // MARK: - PlayerEngine

    private func setOption(_ mpv: OpaquePointer, _ name: String, _ value: String) {
        let rc = mpv_set_option_string(mpv, name, value)
        if rc < 0 {
            print("[mpv] option \(name) failed: \(String(cString: mpv_error_string(rc)))")
        }
    }

    private func stringProp(_ mpv: OpaquePointer, _ name: String) -> String? {
        guard let cstr = mpv_get_property_string(mpv, name) else { return nil }
        defer { mpv_free(cstr) }
        return String(cString: cstr)
    }

    private func withMPV(_ work: @escaping (OpaquePointer) -> Void) {
        cmdQueue.async { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            let mpv = self.handle
            if mpv == nil {
                self.pendingWork.append(work)
                self.stateLock.unlock()
                return
            }
            self.stateLock.unlock()
            work(mpv!)
        }
    }

    private func activateAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [])
            try session.setActive(true)
        } catch {
            print("[mpv] AVAudioSession activation failed: \(error.localizedDescription)")
        }
    }

    func load(url: URL, headers: [String: String], startAt: Double?) throws {
        let headerString = headers
            .sorted(by: { $0.key < $1.key })
            .map { "\($0.key): \($0.value)" }
            .joined(separator: ",")
        var args = ["loadfile", url.absoluteString, "replace"]
        if let startAt, startAt > 0 {
            args.append("-1")
            args.append("start=+\(Int(startAt))")
        }
        loadWithHeaders(headerString, args: args)
    }

    /// Plays a downloaded local file with zero HTTP auth headers and fuzzy sidecar subtitle loading.
    func loadLocalFile(path: String, options: String) {
        activateAudioSession()
        stateLock.lock()
        var args = ["loadfile", path, "replace"]
        if !options.isEmpty {
            args.append("-1")
            args.append(options)
        }
        lastLoadArgs = args
        lastLoadHeaders = ""
        lastTimePos = Self.extractStartSeconds(from: args) ?? 0.0
        videoW = 0
        videoH = 0
        videoAspect = 0
        isHDR = false
        isDolbyVision = false
        stateLock.unlock()

        withMPV { [weak self] mpv in
            _ = mpv_set_property_string(mpv, "http-header-fields", "")
            _ = mpv_set_property_string(mpv, "sub-auto", "fuzzy")
            self?.runCommand(mpv, args)
        }
    }

    func stop() {
        stateLock.lock()
        lastLoadArgs = nil
        lastLoadHeaders = ""
        lastTimePos = 0
        lastDuration = nil
        videoW = 0
        videoH = 0
        videoAspect = 0
        isHDR = false
        isDolbyVision = false
        metalFXFailedForURL = nil
        stateLock.unlock()
        pipController.reset()
        syncMetalFXConfig()
        withMPV { [weak self] mpv in
            self?.runCommand(mpv, ["stop"])
        }
    }

    func command(_ args: [String]) {
        guard !args.isEmpty else { return }
        if args.first == "loadfile" {
            activateAudioSession()
        }
        withMPV { [weak self] mpv in
            self?.runCommand(mpv, args)
        }
    }

    func setProperty(_ name: String, _ value: Any) {
        var effectiveValue = value
        stateLock.lock()
        savedProps[name] = value
        if name == "hwdec" {
            let s = value as? String
            if s != "no" {
                effectiveValue = (currentBackend == .metalFX) ? "videotoolbox-copy" : "videotoolbox"
            }
        }
        if name == "panscan", let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            panscan = max(0.0, min(1.0, n.doubleValue))
        }
        let stringVal = Self.toMPVString(effectiveValue)
        if name == "keepaspect" {
            keepAspect = stringVal != "no"
        }
        if name == "pause" {
            isPaused = (value as? Bool) ?? (stringVal == "yes")
        }
        stateLock.unlock()
        if name == "panscan" || name == "keepaspect" {
            syncMetalFXConfig()
        }
        withMPV { mpv in
            let rc = mpv_set_property_string(mpv, name, stringVal)
            if rc < 0 {
                print("[mpv] set-prop \(name) failed: \(String(cString: mpv_error_string(rc)))")
            }
        }
    }

    func observe(_ name: String) {
        stateLock.lock()
        let inserted = observed.insert(name).inserted
        stateLock.unlock()
        guard inserted else { return }
        withMPV { mpv in
            let rc = mpv_observe_property(mpv, 0, name, MPV_FORMAT_NODE)
            if rc < 0 {
                print("[mpv] observe \(name) failed: \(String(cString: mpv_error_string(rc)))")
            }
        }
    }

    /// Sets `http-header-fields` directly (used by `ShellBridge` before `loadfile`).
    func setHTTPHeaders(_ headers: String) {
        stateLock.lock()
        lastLoadHeaders = headers
        stateLock.unlock()
        withMPV { mpv in
            let rc = mpv_set_property_string(mpv, "http-header-fields", headers)
            if rc < 0 {
                print("[mpv] http-header-fields failed: \(String(cString: mpv_error_string(rc)))")
            }
        }
    }

    /// Atomic header + command sequencing on `cmdQueue` so `http-header-fields` always precedes `loadfile`.
    func loadWithHeaders(_ headerString: String, args: [String]) {
        activateAudioSession()
        stateLock.lock()
        lastLoadArgs = args
        lastLoadHeaders = headerString
        lastTimePos = Self.extractStartSeconds(from: args) ?? 0.0
        videoW = 0
        videoH = 0
        videoAspect = 0
        isHDR = false
        isDolbyVision = false
        let failed = (args.count >= 2 && metalFXFailedForURL == args[1])
        let canUseMetalFXHost = (!failed && metalFXRenderer != nil && MetalFXRenderer.isDeviceSupported)
        let desiredBackend: RenderBackend = canUseMetalFXHost ? .metalFX : .moltenVK
        let needSwitch = initStarted && currentBackend != desiredBackend
        stateLock.unlock()

        if needSwitch {
            switchBackend(to: desiredBackend, preservePosition: true)
            return
        }

        withMPV { [weak self] mpv in
            let rc = mpv_set_property_string(mpv, "http-header-fields", headerString)
            if rc < 0 {
                print("[mpv] http-header-fields failed: \(String(cString: mpv_error_string(rc)))")
            }
            self?.runCommand(mpv, args)
        }
    }

    private func runCommand(_ mpv: OpaquePointer, _ args: [String]) {
        var cStrings: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) }
        cStrings.append(nil)
        defer {
            for ptr in cStrings where ptr != nil {
                free(ptr)
            }
        }
        let rc = cStrings.withUnsafeMutableBufferPointer { buf -> Int32 in
            buf.baseAddress!.withMemoryRebound(to: UnsafePointer<CChar>?.self, capacity: buf.count) { ptr in
                mpv_command(mpv, ptr)
            }
        }
        if rc < 0 {
            print("[mpv] command \(args.first ?? "?") failed: \(String(cString: mpv_error_string(rc)))")
        }
    }

    private func startEventLoop(_ mpv: OpaquePointer, instanceID myID: UInt64, token: EventLoopToken) {
        eventQueue.async { [weak self] in
            defer { token.done.signal() }
            while let self, !token.isCancelled {
                guard let event = mpv_wait_event(mpv, 0.1) else { continue }
                if token.isCancelled || event.pointee.event_id == MPV_EVENT_SHUTDOWN {
                    return
                }
                self.stateLock.lock()
                let isCurrent = (self.instanceID == myID)
                self.stateLock.unlock()
                if !isCurrent {
                    return
                }

                switch event.pointee.event_id {
                case MPV_EVENT_PROPERTY_CHANGE:
                    guard let data = event.pointee.data else { continue }
                    let prop = data.assumingMemoryBound(to: mpv_event_property.self).pointee
                    guard let namePtr = prop.name else { continue }
                    let name = String(cString: namePtr)
                    if prop.format == MPV_FORMAT_NODE, let nodePtr = prop.data {
                        var value = Self.nodeToValue(nodePtr.assumingMemoryBound(to: mpv_node.self))
                        if name == "mpv-version", let s = value as? String {
                            value = Self.cleanVersion(s)
                        }
                        self.updateInternalState(name: name, value: value)
                        self.onProperty?(name, value)
                    } else {
                        self.updateInternalState(name: name, value: nil)
                        self.onProperty?(name, nil)
                    }
                case MPV_EVENT_END_FILE:
                    guard let data = event.pointee.data else { continue }
                    let ef = data.assumingMemoryBound(to: mpv_event_end_file.self).pointee
                    let reason: EndReason
                    switch ef.reason {
                    case MPV_END_FILE_REASON_EOF: reason = .eof
                    case MPV_END_FILE_REASON_STOP: reason = .stop
                    case MPV_END_FILE_REASON_QUIT: reason = .quit
                    case MPV_END_FILE_REASON_REDIRECT: reason = .redirect
                    case MPV_END_FILE_REASON_ERROR:
                        let text = String(cString: mpv_error_string(ef.error))
                        reason = .error(code: 2, message: text)
                    default: reason = .other
                    }
                    if case .error(_, let msg) = reason {
                        print("[mpv] end-file error: \(msg)")
                    }
                    self.onEnded?(reason)
                case MPV_EVENT_LOG_MESSAGE:
                    guard let data = event.pointee.data else { continue }
                    let log = data.assumingMemoryBound(to: mpv_event_log_message.self).pointee
                    let prefix = log.prefix.map { String(cString: $0) } ?? "mpv"
                    let text = (log.text.map { String(cString: $0) } ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    let safe = Self.redactLog(text)
                    if !safe.isEmpty {
                        print("[mpv:\(prefix)] \(safe)")
                    }
                default:
                    // Periodic wake so property coalescers flush even when no new events arrive.
                    self.onProperty?("__tick__", nil)
                }
            }
        }
    }

    private func updateInternalState(name: String, value: Any?) {
        var shouldSyncFX = false
        var switchToDolbyVision = false
        var updatePiP = false

        stateLock.lock()
        if name == "path" {
            if let s = value as? String, !s.isEmpty {
                currentPath = s
            } else {
                currentPath = nil
                lastDuration = nil
            }
            updatePiP = true
        } else if name == "pause" {
            isPaused = (value as? Bool) ?? false
            updatePiP = true
        } else if name == "duration", let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            let d = n.doubleValue
            if d.isFinite && d > 0 {
                lastDuration = d
                updatePiP = true
            }
        } else if name == "time-pos", let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            let t = n.doubleValue
            if t.isFinite && t >= 0 {
                lastTimePos = t
            }
        } else if name == "video-params", let dict = value as? [String: Any] {
            let w = (dict["w"] as? NSNumber)?.uint32Value ?? 0
            let h = (dict["h"] as? NSNumber)?.uint32Value ?? 0
            let aspect = (dict["aspect"] as? NSNumber)?.doubleValue ?? 0.0
            let gamma = (dict["gamma"] as? String)?.lowercased() ?? ""
            let colormatrix = (dict["colormatrix"] as? String)?.lowercased() ?? ""
            let hdr = (gamma == "pq" || gamma == "hlg")
            let dv = (colormatrix == "dolbyvision")
            if w > 0 && h > 0 {
                videoW = w
                videoH = h
                videoAspect = aspect
                isHDR = hdr
                isDolbyVision = dv
                shouldSyncFX = (currentBackend == .metalFX)
                if currentBackend == .metalFX && dv {
                    switchToDolbyVision = true
                }
            }
        }
        stateLock.unlock()

        if updatePiP {
            pipController.updatePlaybackState()
        }

        if shouldSyncFX && !switchToDolbyVision {
            syncMetalFXConfig()
        }
        if switchToDolbyVision {
            print("[metalfx] Dolby Vision detected; switching to gpu-next/MoltenVK for libdovi reshaping")
            switchBackend(to: .moltenVK, preservePosition: true)
        }
    }

    private static func extractStartSeconds(from args: [String]) -> Double? {
        for arg in args.dropFirst(2) where arg.hasPrefix("start=+") {
            return Double(arg.dropFirst("start=+".count))
        }
        return nil
    }

    /// Recursive conversion of `mpv_node` -> JSON-serializable Swift values (port of `node_to_json`).
    static func nodeToValue(_ nodePtr: UnsafePointer<mpv_node>) -> Any? {
        let node = nodePtr.pointee
        switch node.format {
        case MPV_FORMAT_STRING:
            guard let ptr = node.u.string else { return nil }
            return String(cString: ptr)
        case MPV_FORMAT_FLAG:
            return node.u.flag != 0
        case MPV_FORMAT_INT64:
            return node.u.int64
        case MPV_FORMAT_DOUBLE:
            let d = node.u.double_
            return d.isFinite ? d : nil
        case MPV_FORMAT_NODE_ARRAY:
            guard let listPtr = node.u.list else { return [Any]() }
            let list = listPtr.pointee
            var arr: [Any] = []
            if let vals = list.values, list.num > 0 {
                arr.reserveCapacity(Int(list.num))
                for i in 0..<Int(list.num) {
                    if let v = nodeToValue(vals.advanced(by: i)) {
                        arr.append(v)
                    } else {
                        arr.append(NSNull())
                    }
                }
            }
            return arr
        case MPV_FORMAT_NODE_MAP:
            guard let listPtr = node.u.list else { return [String: Any]() }
            let list = listPtr.pointee
            var map: [String: Any] = [:]
            if let keys = list.keys, let vals = list.values, list.num > 0 {
                for i in 0..<Int(list.num) {
                    guard let kPtr = keys.advanced(by: i).pointee else { continue }
                    let key = String(cString: kPtr)
                    map[key] = nodeToValue(vals.advanced(by: i)) ?? NSNull()
                }
            }
            return map
        default:
            return nil
        }
    }

    /// `"mpv v0.42.0-dirty"` -> `"0.42.0"` (port of `clean_version` in `shell.rs`).
    static func cleanVersion(_ raw: String) -> String {
        guard let start = raw.firstIndex(where: { $0.isASCII && $0.isNumber }) else {
            return ""
        }
        let tail = raw[start...]
        return String(tail.prefix(while: { $0.isASCII && ($0.isNumber || $0 == ".") }))
    }

    static func toMPVString(_ value: Any) -> String {
        if let s = value as? String { return s }
        // Check NSNumber + CFBoolean BEFORE `as? Bool` so numeric 0/1 never turn into "no"/"yes".
        if let n = value as? NSNumber {
            if CFGetTypeID(n) == CFBooleanGetTypeID() {
                return n.boolValue ? "yes" : "no"
            }
            return n.stringValue
        }
        if let b = value as? Bool { return b ? "yes" : "no" }
        if value is NSNull { return "" }
        return String(describing: value)
    }

    static func redactLog(_ text: String) -> String {
        let lower = text.lowercased()
        if lower.contains("cf_authorization") || lower.contains("cookie:") || lower.contains("authorization:") {
            return "[redacted sensitive header line]"
        }
        return text.replacingOccurrences(of: #"\?[^\s"']+"#, with: "?…", options: .regularExpression)
    }
}
