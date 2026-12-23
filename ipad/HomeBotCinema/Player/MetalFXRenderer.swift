import CoreVideo
import Darwin
import Foundation
import Libmpv
import Metal
import MetalFX
import MetalPerformanceShaders
import OpenGLES.ES3
import QuartzCore
import UIKit

/// Status and live telemetry matching `desktop/src-tauri/src/metal/mod.rs` (`MetalFXBridgeStatus`).
struct MetalFXStatus: Equatable {
    var inWidth: UInt32 = 0
    var inHeight: UInt32 = 0
    var outWidth: UInt32 = 0
    var outHeight: UInt32 = 0
    var metalfxSupported: Bool = false
    var metalfxActive: Bool = false
    var lastGpuTimeMs: Double = 0.0
    var hdrActive: Bool = false
    /// Factor of Apple's AI scaler on the last frame; 0 when it did not run.
    var aiScale: Double = 0.0
    var sharpness: Double = 0.2

    var payload: [String: Any] {
        [
            "in_width": Int(inWidth),
            "in_height": Int(inHeight),
            "out_width": Int(outWidth),
            "out_height": Int(outHeight),
            "metalfx_supported": metalfxSupported,
            "metalfx_active": metalfxActive,
            "last_gpu_time_ms": lastGpuTimeMs,
            "hdr_active": hdrActive,
            "ai_scale": aiScale,
            "sharpness": sharpness,
        ]
    }
}

/// Destination placement inside a drawable after aspect-fit / panscan cropping.
struct MetalFXLayout: Equatable {
    let scaledW: Int
    let scaledH: Int
    let srcX: Int
    let srcY: Int
    let srcW: Int
    let srcH: Int
    let dstX: Int
    let dstY: Int
}

/// UIView hosting a `CAMetalLayer` driven by `MetalFXRenderer`.
final class MetalFXRenderView: UIView {
    override class var layerClass: AnyClass { CAMetalLayer.self }
    var metalLayer: CAMetalLayer { layer as! CAMetalLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.isOpaque = true
        metalLayer.framebufferOnly = false
        metalLayer.contentsScale = traitCollection.displayScale > 0 ? traitCollection.displayScale : 2.0
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        backgroundColor = .black
        metalLayer.backgroundColor = UIColor.black.cgColor
        metalLayer.isOpaque = true
        metalLayer.framebufferOnly = false
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard let window else { return }
        if window.screen.nativeScale > 0 {
            metalLayer.contentsScale = window.screen.nativeScale
        }
        syncDrawableSize()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        syncDrawableSize()
    }

    func syncDrawableSize() {
        let scale = metalLayer.contentsScale > 0 ? metalLayer.contentsScale : 2.0
        let w = max(0, (bounds.width * scale).rounded())
        let h = max(0, (bounds.height * scale).rounded())
        if w >= 2 && h >= 2 {
            let next = CGSize(width: w, height: h)
            if abs(metalLayer.drawableSize.width - next.width) > 0.5 ||
                abs(metalLayer.drawableSize.height - next.height) > 0.5 {
                metalLayer.drawableSize = next
            }
        }
    }
}

private let glesLibHandle: UnsafeMutableRawPointer? = dlopen(
    "/System/Library/Frameworks/OpenGLES.framework/OpenGLES",
    RTLD_LAZY
)

private func glProcAddress(_ ctx: UnsafeMutableRawPointer?, _ name: UnsafePointer<CChar>?) -> UnsafeMutableRawPointer? {
    guard let lib = glesLibHandle, let name else { return nil }
    return dlsym(lib, name)
}

private func mpvUpdateCallback(_ ctx: UnsafeMutableRawPointer?) {
    guard let ctx else { return }
    let renderer = Unmanaged<MetalFXRenderer>.fromOpaque(ctx).takeUnretainedValue()
    renderer.scheduleRender()
}

/// Zero-copy iPadOS MetalFX renderer:
/// `libmpv` (`vo=libmpv`, OpenGL ES 3.0) -> `CVPixelBuffer` (`IOSurface`) -> `CVMetalTexture`
/// -> `MTLFXSpatialScaler` (`.private` target) -> `CAMetalLayer`.
///
/// All OpenGL ES and `mpv_render_context` calls run strictly on `renderQueue`.
final class MetalFXRenderer {
    static let isDeviceSupported: Bool = {
        guard let device = MTLCreateSystemDefaultDevice() else { return false }
        return MTLFXSpatialScalerDescriptor.supportsDevice(device)
    }()

    private static let glRGBA8 = GLint(0x8058)
    private static let glRGBA16F = GLint(0x881A)
    private static let glBGRA = GLenum(0x80E1)
    private static let glHalfFloat = GLenum(0x140B)

    let renderView: MetalFXRenderView

    private let device: MTLDevice
    private let commandQueue: MTLCommandQueue
    private let bilinearScale: MPSImageBilinearScale
    private let renderQueue = DispatchQueue(label: "dev.homebot.cinema.metalfx.render", qos: .userInteractive)

    private var eaglContext: EAGLContext?
    private var glesTexCache: CVOpenGLESTextureCache?
    private var metalTexCache: CVMetalTextureCache?

    private var pixelBuffer: CVPixelBuffer?
    private var cvGLTex: CVOpenGLESTexture?
    private var cvMetalTex: CVMetalTexture?
    private var glFbo: GLuint = 0
    private var inputW: UInt32 = 0
    private var inputH: UInt32 = 0
    private var inputHDR: Bool = false

    private var scaledTexture: MTLTexture?
    private var scaledW: Int = 0
    private var scaledH: Int = 0
    private var scaledHDR: Bool = false

    /// SDR enhancement chain (AI scaler for 720p and below, sharpen, dither). HDR keeps the plain MetalFX path.
    private lazy var pipeline: UpscalePipeline? = {
        let p = UpscalePipeline(device: device)
        p?.onAIReady = { [weak self] in self?.scheduleRender() }
        return p
    }()
    /// The GPU reads the shared IOSurface, so mpv must not draw into it until this has finished.
    private var inFlight: MTLCommandBuffer?
    private var sharpness: Float = 0.2
    private var highDepthUnsupported = false
    private var slowFrames = 0
    private var aiTooSlowSize = ""
    private var slowLimit = 0.030

    private var scaler: MTLFXSpatialScaler?
    private var scalerInW: Int = 0
    private var scalerInH: Int = 0
    private var scalerOutW: Int = 0
    private var scalerOutH: Int = 0
    private var scalerHDR: Bool = false

    private var renderCtx: OpaquePointer?
    private weak var ownerMPVHolder: AnyObject?
    private var attachedMPV: OpaquePointer?

    private let stateLock = NSLock()
    private var renderPending = false
    private var isStopped = false
    private var enableMetalFX = true
    private var preferHDR = false
    private var hdrSurfaceUnsupported = false
    private var videoWidth: UInt32 = 0
    private var videoHeight: UInt32 = 0
    private var videoAspect: Double = 0.0
    private var panscan: Double = 0.0
    private var keepAspect = true
    private var cachedDrawableSize = CGSize(width: 2388, height: 1668)
    private var status = MetalFXStatus(metalfxSupported: MetalFXRenderer.isDeviceSupported)
    private var loggedFirstFrame = false
    private var errorCount = 0
    private var appInBackground = false

    var onRenderError: ((Int32) -> Void)?
    var onFramePixelBuffer: ((CVPixelBuffer, Bool) -> Void)?
    var allowBackgroundRendering: (() -> Bool)?
    /// Test-only hook invoked after `glFinish()` with the IOSurface pixel buffer to verify frame contents and Y-orientation.
    var onFramePixelBufferForTesting: ((CVPixelBuffer) -> Void)?

    init?(renderView: MetalFXRenderView = MetalFXRenderView()) {
        guard let device = MTLCreateSystemDefaultDevice(),
              let queue = device.makeCommandQueue() else {
            return nil
        }
        self.renderView = renderView
        self.device = device
        self.commandQueue = queue
        self.bilinearScale = MPSImageBilinearScale(device: device)
        renderView.metalLayer.device = device
        renderView.metalLayer.pixelFormat = .bgra8Unorm
        renderView.metalLayer.framebufferOnly = false
        renderView.metalLayer.isOpaque = true
    }

    deinit {
        detach()
    }

    // MARK: - Public controls (thread-safe)

    func setAppInBackground(_ bg: Bool) {
        stateLock.lock()
        appInBackground = bg
        stateLock.unlock()
        if !bg {
            scheduleRender()
        }
    }

    func updateLayerSize() {
        let work = { [weak self] in
            guard let self else { return }
            self.renderView.syncDrawableSize()
            let size = self.renderView.metalLayer.drawableSize
            if size.width >= 2 && size.height >= 2 {
                self.stateLock.lock()
                self.cachedDrawableSize = size
                self.stateLock.unlock()
                self.scheduleRender()
            }
        }
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    func setConfig(enabled: Bool, videoW: UInt32, videoH: UInt32, aspect: Double, panscan: Double, keepAspect: Bool = true, hdr: Bool) {
        stateLock.lock()
        let effectiveHDR = hdr && !hdrSurfaceUnsupported
        let prevHDR = preferHDR
        enableMetalFX = enabled
        videoWidth = videoW
        videoHeight = videoH
        videoAspect = aspect
        self.panscan = max(0.0, min(1.0, panscan))
        self.keepAspect = keepAspect
        preferHDR = effectiveHDR
        if !enabled {
            status.metalfxActive = false
        }
        stateLock.unlock()

        if prevHDR != effectiveHDR {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let layer = self.renderView.metalLayer
                layer.pixelFormat = effectiveHDR ? .rgba16Float : .bgra8Unorm
                layer.wantsExtendedDynamicRangeContent = effectiveHDR
                if effectiveHDR {
                    // vo=libmpv outputs sRGB gamma-encoded values by default; extendedSRGB matches TRC without washing out midtones.
                    layer.colorspace = CGColorSpace(name: CGColorSpace.extendedSRGB)
                } else {
                    layer.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
                }
            }
        }
        scheduleRender()
    }

    /// The AI scaler has to finish within one video frame, so the "too slow" limit follows the frame rate.
    func setFrameRate(_ fps: Double) {
        stateLock.lock()
        slowLimit = Self.slowFrameLimit(fps: fps)
        stateLock.unlock()
    }

    static func slowFrameLimit(fps: Double) -> Double {
        fps > 0 ? min(0.030, 0.9 / fps) : 0.030
    }

    func setSharpness(_ value: Float) {
        stateLock.lock()
        sharpness = max(0, min(1, value))
        status.sharpness = Double(sharpness)
        stateLock.unlock()
        scheduleRender()
    }

    func currentStatus() -> MetalFXStatus {
        stateLock.lock()
        defer { stateLock.unlock() }
        var copy = status
        copy.metalfxSupported = MetalFXRenderer.isDeviceSupported
        return copy
    }

    /// Creates the OpenGL ES 3.0 `mpv_render_context` on `renderQueue`.
    /// Call after `mpv_initialize` and before loading a file when using `vo=libmpv`.
    func attach(mpv: OpaquePointer) -> Bool {
        var ok = false
        renderQueue.sync {
            if self.renderCtx != nil {
                self.teardownGLResources()
            }
            self.isStopped = false
            self.loggedFirstFrame = false
            self.errorCount = 0
            ok = self.setupGLAndRenderContext(mpv: mpv)
        }
        if ok {
            updateLayerSize()
            scheduleRender()
        }
        return ok
    }

    /// Synchronously frees `mpv_render_context` and GL/CV caches on `renderQueue`.
    /// Must run before `mpv_terminate_destroy(mpv)`.
    func detach() {
        renderQueue.sync {
            self.isStopped = true
            self.teardownGLResources()
        }
    }

    func scheduleRender() {
        stateLock.lock()
        if renderPending || isStopped {
            stateLock.unlock()
            return
        }
        renderPending = true
        stateLock.unlock()

        renderQueue.async { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            self.renderPending = false
            let stopped = self.isStopped
            self.stateLock.unlock()
            if !stopped {
                self.renderFrame()
            }
        }
    }

    // MARK: - GL & render context lifecycle (renderQueue only)

    private func setupGLAndRenderContext(mpv: OpaquePointer) -> Bool {
        guard let gl = EAGLContext(api: .openGLES3) else {
            print("[metalfx] EAGLContext(ES3) creation failed")
            return false
        }
        guard EAGLContext.setCurrent(gl) else {
            print("[metalfx] EAGLContext.setCurrent failed")
            return false
        }
        self.eaglContext = gl

        var glCache: CVOpenGLESTextureCache?
        if CVOpenGLESTextureCacheCreate(kCFAllocatorDefault, nil, gl, nil, &glCache) != kCVReturnSuccess || glCache == nil {
            print("[metalfx] CVOpenGLESTextureCacheCreate failed")
            return false
        }
        self.glesTexCache = glCache

        var mtlCache: CVMetalTextureCache?
        if CVMetalTextureCacheCreate(kCFAllocatorDefault, nil, device, nil, &mtlCache) != kCVReturnSuccess || mtlCache == nil {
            print("[metalfx] CVMetalTextureCacheCreate failed")
            return false
        }
        self.metalTexCache = mtlCache

        let apiType = strdup(MPV_RENDER_API_TYPE_OPENGL)
        defer { free(apiType) }
        var initParams = mpv_opengl_init_params(
            get_proc_address: glProcAddress,
            get_proc_address_ctx: nil
        )

        var ctx: OpaquePointer?
        let rc: Int32 = withUnsafeMutablePointer(to: &initParams) { initPtr in
            var params = [
                mpv_render_param(type: MPV_RENDER_PARAM_API_TYPE, data: apiType),
                mpv_render_param(type: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS, data: initPtr),
                mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil),
            ]
            return mpv_render_context_create(&ctx, mpv, &params)
        }
        guard rc >= 0, let ctx else {
            print("[metalfx] mpv_render_context_create failed: \(rc) (\(String(cString: mpv_error_string(rc))))")
            return false
        }

        self.renderCtx = ctx
        self.attachedMPV = mpv
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        mpv_render_context_set_update_callback(ctx, mpvUpdateCallback, selfPtr)
        print("[metalfx] OpenGL ES 3.0 + MetalFX render context ready on \(device.name)")
        return true
    }

    private func teardownGLResources() {
        if let ctx = renderCtx {
            mpv_render_context_set_update_callback(ctx, nil, nil)
            if let gl = eaglContext {
                EAGLContext.setCurrent(gl)
            }
            mpv_render_context_free(ctx)
            renderCtx = nil
        }
        attachedMPV = nil
        destroyInputSurface()
        scaledTexture = nil
        scaledW = 0
        scaledH = 0
        scaler = nil
        scalerInW = 0
        scalerInH = 0
        scalerOutW = 0
        scalerOutH = 0
        glesTexCache = nil
        metalTexCache = nil
        if let gl = eaglContext, EAGLContext.current() === gl {
            EAGLContext.setCurrent(nil)
        }
        eaglContext = nil
        stateLock.lock()
        status.metalfxActive = false
        status.lastGpuTimeMs = 0
        stateLock.unlock()
    }

    private func destroyInputSurface() {
        inFlight?.waitUntilCompleted()
        inFlight = nil
        if glFbo != 0 {
            var fbo = glFbo
            glDeleteFramebuffers(1, &fbo)
            glFbo = 0
        }
        cvGLTex = nil
        cvMetalTex = nil
        pixelBuffer = nil
        inputW = 0
        inputH = 0
        if let glCache = glesTexCache {
            CVOpenGLESTextureCacheFlush(glCache, 0)
        }
        if let mtlCache = metalTexCache {
            CVMetalTextureCacheFlush(mtlCache, 0)
        }
    }

    private func ensureInputSurface(width: UInt32, height: UInt32, deep: Bool) -> Bool {
        let hdr = deep // 16-bit float: always for HDR, and for SDR while enhancing so 10-bit sources survive
        if glFbo != 0 && inputW == width && inputH == height && inputHDR == hdr && cvMetalTex != nil {
            return true
        }
        destroyInputSurface()

        guard let glCache = glesTexCache, let mtlCache = metalTexCache else { return false }

        let cvFormat: OSType = hdr ? kCVPixelFormatType_64RGBAHalf : kCVPixelFormatType_32BGRA
        let attrs: [String: Any] = [
            kCVPixelBufferIOSurfacePropertiesKey as String: [:],
            kCVPixelBufferMetalCompatibilityKey as String: true,
            kCVPixelBufferOpenGLESCompatibilityKey as String: true,
        ]
        var pb: CVPixelBuffer?
        let pbStatus = CVPixelBufferCreate(
            kCFAllocatorDefault,
            Int(width),
            Int(height),
            cvFormat,
            attrs as CFDictionary,
            &pb
        )
        guard pbStatus == kCVReturnSuccess, let pb else {
            print("[metalfx] CVPixelBufferCreate failed (\(pbStatus)) for \(width)x\(height) hdr=\(hdr)")
            return false
        }

        let glInternal: GLint = hdr ? Self.glRGBA16F : GL_RGBA
        let glFmt: GLenum = hdr ? GLenum(GL_RGBA) : Self.glBGRA
        let glType: GLenum = hdr ? Self.glHalfFloat : GLenum(GL_UNSIGNED_BYTE)

        var glTex: CVOpenGLESTexture?
        let glTexStatus = CVOpenGLESTextureCacheCreateTextureFromImage(
            kCFAllocatorDefault,
            glCache,
            pb,
            nil,
            GLenum(GL_TEXTURE_2D),
            glInternal,
            GLsizei(width),
            GLsizei(height),
            glFmt,
            glType,
            0,
            &glTex
        )
        guard glTexStatus == kCVReturnSuccess, let glTex else {
            print("[metalfx] CVOpenGLESTextureCacheCreateTextureFromImage failed (\(glTexStatus)) hdr=\(hdr)")
            return false
        }

        let texTarget = CVOpenGLESTextureGetTarget(glTex)
        let texName = CVOpenGLESTextureGetName(glTex)
        glBindTexture(texTarget, texName)
        glTexParameteri(texTarget, GLenum(GL_TEXTURE_MIN_FILTER), GL_LINEAR)
        glTexParameteri(texTarget, GLenum(GL_TEXTURE_MAG_FILTER), GL_LINEAR)
        glTexParameteri(texTarget, GLenum(GL_TEXTURE_WRAP_S), GL_CLAMP_TO_EDGE)
        glTexParameteri(texTarget, GLenum(GL_TEXTURE_WRAP_T), GL_CLAMP_TO_EDGE)

        var fbo: GLuint = 0
        glGenFramebuffers(1, &fbo)
        glBindFramebuffer(GLenum(GL_FRAMEBUFFER), fbo)
        glFramebufferTexture2D(
            GLenum(GL_FRAMEBUFFER),
            GLenum(GL_COLOR_ATTACHMENT0),
            texTarget,
            texName,
            0
        )
        let fbStatus = glCheckFramebufferStatus(GLenum(GL_FRAMEBUFFER))
        if fbStatus != GLenum(GL_FRAMEBUFFER_COMPLETE) {
            print("[metalfx] GL FBO incomplete: 0x\(String(fbStatus, radix: 16)) hdr=\(hdr)")
            glDeleteFramebuffers(1, &fbo)
            return false
        }

        let mtlFormat: MTLPixelFormat = hdr ? .rgba16Float : .bgra8Unorm
        var mtlTex: CVMetalTexture?
        let mtlTexStatus = CVMetalTextureCacheCreateTextureFromImage(
            kCFAllocatorDefault,
            mtlCache,
            pb,
            nil,
            mtlFormat,
            Int(width),
            Int(height),
            0,
            &mtlTex
        )
        guard mtlTexStatus == kCVReturnSuccess, let mtlTex else {
            print("[metalfx] CVMetalTextureCacheCreateTextureFromImage failed (\(mtlTexStatus)) hdr=\(hdr)")
            glDeleteFramebuffers(1, &fbo)
            return false
        }

        self.pixelBuffer = pb
        self.cvGLTex = glTex
        self.cvMetalTex = mtlTex
        self.glFbo = fbo
        self.inputW = width
        self.inputH = height
        self.inputHDR = hdr
        print("[metalfx] IOSurface FBO ready: \(width)x\(height) hdr=\(hdr)")
        return true
    }

    // MARK: - Frame render & MetalFX upscale (renderQueue only)

    private func renderFrame() {
        guard let ctx = renderCtx, let gl = eaglContext else { return }
        guard EAGLContext.setCurrent(gl) else { return }

        stateLock.lock()
        let inBg = appInBackground
        let enabled = enableMetalFX
        let videoW = videoWidth
        let videoH = videoHeight
        let aspect = videoAspect
        let pan = panscan
        let keep = keepAspect
        let hdr = preferHDR
        let layerSize = cachedDrawableSize
        let sharp = sharpness
        let highDepthOK = !highDepthUnsupported
        let tooSlow = aiTooSlowSize
        stateLock.unlock()

        if inBg && !(allowBackgroundRendering?() ?? false) {
            return
        }

        let outLayerW = max(2, Int(layerSize.width.rounded()))
        let outLayerH = max(2, Int(layerSize.height.rounded()))

        // Render unscaled native frames for MetalFX when upscaling; render directly at layer size otherwise.
        let (inW, inH): (UInt32, UInt32) = (enabled && videoW > 0 && videoH > 0)
            ? (videoW, videoH)
            : (UInt32(outLayerW), UInt32(outLayerH))

        let enhanceSDR = enabled && !hdr && pipeline != nil
        let deep = hdr || (enhanceSDR && highDepthOK)

        inFlight?.waitUntilCompleted()
        inFlight = nil

        guard ensureInputSurface(width: inW, height: inH, deep: deep) else {
            if deep && !hdr {
                print("[metalfx] no 16-bit SDR surface; using 8-bit")
                stateLock.lock()
                highDepthUnsupported = true
                stateLock.unlock()
                scheduleRender()
                return
            }
            if hdr {
                // Gracefully drop to SDR 8-bit if device/GLES rejects RGBA16F FBO.
                print("[metalfx] falling back permanently to 8-bit BGRA surface")
                stateLock.lock()
                hdrSurfaceUnsupported = true
                stateLock.unlock()
                setConfig(enabled: enabled, videoW: videoW, videoH: videoH, aspect: aspect, panscan: pan, keepAspect: keep, hdr: false)
            }
            return
        }

        if deep && !hdr, let pb = pixelBuffer, let srgb = CGColorSpace(name: CGColorSpace.sRGB) {
            // Picture in Picture reads this buffer with Core Image, which would otherwise take float data as linear.
            CVBufferSetAttachment(pb, kCVImageBufferCGColorSpaceKey, srgb, .shouldPropagate)
        }

        let internalFmt = deep ? Self.glRGBA16F : Self.glRGBA8
        var fboSpec = mpv_opengl_fbo(
            fbo: Int32(glFbo),
            w: Int32(inW),
            h: Int32(inH),
            internal_format: internalFmt
        )
        // Flip Y = 0 matches Mac's metalview.rs: mpv outputs top-down into the IOSurface CVPixelBuffer.
        var flipY: Int32 = 0
        var block: Int32 = 0
        let rc: Int32 = withUnsafeMutablePointer(to: &fboSpec) { fboPtr in
            withUnsafeMutablePointer(to: &flipY) { flipPtr in
                withUnsafeMutablePointer(to: &block) { blockPtr in
                    var params = [
                        mpv_render_param(type: MPV_RENDER_PARAM_OPENGL_FBO, data: fboPtr),
                        mpv_render_param(type: MPV_RENDER_PARAM_FLIP_Y, data: flipPtr),
                        mpv_render_param(type: MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, data: blockPtr),
                        mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil),
                    ]
                    return mpv_render_context_render(ctx, &params)
                }
            }
        }
        if rc < 0 {
            if !inBg {
                errorCount += 1
                if errorCount <= 3 {
                    print("[metalfx] mpv_render_context_render failed: \(rc) (\(String(cString: mpv_error_string(rc))))")
                }
                if errorCount == 5 {
                    onRenderError?(rc)
                }
            }
            return
        }

        // Wait for tile-deferred GLES3 writes to land in the shared IOSurface before Metal samples it.
        glFinish()

        if let pb = pixelBuffer {
            onFramePixelBuffer?(pb, hdr)
            if let hook = onFramePixelBufferForTesting {
                hook(pb)
            }
        }

        // When backgrounded (PiP active), skip CAMetalLayer presentation; AVSampleBufferDisplayLayer drives PiP.
        if inBg { return }

        guard let cvMetalTex, let inputTex = CVMetalTextureGetTexture(cvMetalTex) else { return }

        autoreleasepool {
            let layer = renderView.metalLayer
            guard let drawable = layer.nextDrawable() else { return }
            let outTex = drawable.texture
            let outW = outTex.width
            let outH = outTex.height
            let pixelFmt: MTLPixelFormat = hdr ? .rgba16Float : .bgra8Unorm
            guard outTex.pixelFormat == pixelFmt else {
                // Layer pixelFormat swap is still in flight on main thread; skip one frame cleanly.
                scheduleRender()
                return
            }
            guard let cb = commandQueue.makeCommandBuffer() else { return }

            var metalfxActive = false
            var stages = UpscaleStages()
            var reportOutW = UInt32(outW)
            var reportOutH = UInt32(outH)

            if !enhanceSDR && keep && Int(inW) == outW && Int(inH) == outH && pan <= 0.001 && inputTex.pixelFormat == outTex.pixelFormat {
                let blit = cb.makeBlitCommandEncoder()
                blit?.copy(from: inputTex, to: outTex)
                blit?.endEncoding()
            } else {
                let layout = Self.computeLayout(
                    inW: Int(inW), inH: Int(inH),
                    outW: outW, outH: outH,
                    videoAspect: aspect, panscan: pan, keepAspect: keep
                )
                let needsClear = layout.dstX > 0 || layout.dstY > 0 || layout.srcW < outW || layout.srcH < outH
                if needsClear {
                    let clearPass = MTLRenderPassDescriptor()
                    clearPass.colorAttachments[0].texture = outTex
                    clearPass.colorAttachments[0].loadAction = .clear
                    clearPass.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 1)
                    clearPass.colorAttachments[0].storeAction = .store
                    let rce = cb.makeRenderCommandEncoder(descriptor: clearPass)
                    rce?.endEncoding()
                }

                // Allocate .private intermediate target (required by MetalFX on iOS).
                if scaledTexture == nil || scaledW != layout.scaledW || scaledH != layout.scaledH || scaledHDR != hdr {
                    let sDesc = MTLTextureDescriptor.texture2DDescriptor(
                        pixelFormat: pixelFmt,
                        width: layout.scaledW,
                        height: layout.scaledH,
                        mipmapped: false
                    )
                    sDesc.usage = [.shaderRead, .shaderWrite, .renderTarget]
                    sDesc.storageMode = .private
                    scaledTexture = device.makeTexture(descriptor: sDesc)
                    scaledW = layout.scaledW
                    scaledH = layout.scaledH
                    scaledHDR = hdr
                }

                guard let targetTex = scaledTexture else { return }
                let shouldUpscale = enabled &&
                    MetalFXRenderer.isDeviceSupported &&
                    (layout.scaledW >= Int(inW) && layout.scaledH >= Int(inH)) &&
                    (layout.scaledW > Int(inW) || layout.scaledH > Int(inH))

                if enhanceSDR, let pipeline {
                    let size = "\(inW)x\(inH)"
                    var options = UpscaleOptions(sharpness: sharp)
                    let thermal = ProcessInfo.processInfo.thermalState
                    options.ai = tooSlow != size && thermal != .serious && thermal != .critical
                    stages = pipeline.encode(input: inputTex, output: targetTex, commandBuffer: cb, options: options)
                    metalfxActive = true
                    reportOutW = UInt32(layout.scaledW)
                    reportOutH = UInt32(layout.scaledH)
                } else if shouldUpscale {
                    if scaler == nil ||
                        scalerInW != Int(inW) || scalerInH != Int(inH) ||
                        scalerOutW != layout.scaledW || scalerOutH != layout.scaledH ||
                        scalerHDR != hdr {
                        let desc = MTLFXSpatialScalerDescriptor()
                        desc.inputWidth = Int(inW)
                        desc.inputHeight = Int(inH)
                        desc.outputWidth = layout.scaledW
                        desc.outputHeight = layout.scaledH
                        desc.colorTextureFormat = pixelFmt
                        desc.outputTextureFormat = pixelFmt
                        desc.colorProcessingMode = hdr ? .hdr : .perceptual
                        scaler = desc.makeSpatialScaler(device: device)
                        scalerInW = Int(inW)
                        scalerInH = Int(inH)
                        scalerOutW = layout.scaledW
                        scalerOutH = layout.scaledH
                        scalerHDR = hdr
                        print("[metalfx] scaler configured: \(inW)x\(inH) -> \(layout.scaledW)x\(layout.scaledH) hdr=\(hdr) ok=\(scaler != nil)")
                    }
                    if let scaler {
                        scaler.colorTexture = inputTex
                        scaler.outputTexture = targetTex
                        scaler.inputContentWidth = Int(inW)
                        scaler.inputContentHeight = Int(inH)
                        scaler.encode(commandBuffer: cb)
                        metalfxActive = true
                        reportOutW = UInt32(layout.scaledW)
                        reportOutH = UInt32(layout.scaledH)
                    } else {
                        bilinearScale.encode(commandBuffer: cb, sourceTexture: inputTex, destinationTexture: targetTex)
                    }
                } else {
                    bilinearScale.encode(commandBuffer: cb, sourceTexture: inputTex, destinationTexture: targetTex)
                }

                if targetTex.pixelFormat == outTex.pixelFormat {
                    let blit = cb.makeBlitCommandEncoder()
                    blit?.copy(
                        from: targetTex,
                        sourceSlice: 0,
                        sourceLevel: 0,
                        sourceOrigin: MTLOrigin(x: layout.srcX, y: layout.srcY, z: 0),
                        sourceSize: MTLSize(width: layout.srcW, height: layout.srcH, depth: 1),
                        to: outTex,
                        destinationSlice: 0,
                        destinationLevel: 0,
                        destinationOrigin: MTLOrigin(x: layout.dstX, y: layout.dstY, z: 0)
                    )
                    blit?.endEncoding()
                }
            }

            let activeFlag = metalfxActive
            let aiScale = Double(stages.aiScale)
            let size = "\(inW)x\(inH)"
            let committed = CACurrentMediaTime()
            cb.addCompletedHandler { [weak self] buffer in
                guard let self, buffer.status == .completed else { return }
                let gpuMs = (buffer.gpuEndTime - buffer.gpuStartTime) * 1000.0
                self.stateLock.lock()
                self.status.inWidth = videoW > 0 ? videoW : inW
                self.status.inHeight = videoH > 0 ? videoH : inH
                self.status.outWidth = reportOutW
                self.status.outHeight = reportOutH
                self.status.metalfxActive = activeFlag
                self.status.hdrActive = hdr
                self.status.aiScale = aiScale
                // Wall time, because Neural Engine work need not show up in the GPU timestamps.
                if aiScale > 0 {
                    self.slowFrames = CACurrentMediaTime() - committed > self.slowLimit ? self.slowFrames + 1 : 0
                    if self.slowFrames >= 48 {
                        print("[upscale] AI scaler too slow at \(size); using MetalFX for this size")
                        self.aiTooSlowSize = size
                        self.slowFrames = 0
                    }
                }
                if activeFlag && gpuMs > 0 {
                    self.status.lastGpuTimeMs = gpuMs
                } else if !activeFlag {
                    self.status.lastGpuTimeMs = 0
                }
                self.stateLock.unlock()
            }

            cb.present(drawable)
            cb.commit()
            inFlight = cb
            mpv_render_context_report_swap(ctx)

            if !loggedFirstFrame {
                loggedFirstFrame = true
                print("[metalfx] first frame presented: \(inW)x\(inH) -> \(reportOutW)x\(reportOutH) metalfx=\(metalfxActive) hdr=\(hdr)")
            }
        }
    }

    // MARK: - Pure aspect-fit / panscan layout helper (unit-tested)

    static func computeLayout(
        inW: Int,
        inH: Int,
        outW: Int,
        outH: Int,
        videoAspect: Double,
        panscan: Double,
        keepAspect: Bool = true
    ) -> MetalFXLayout {
        let safeOutW = max(2, outW)
        let safeOutH = max(2, outH)
        // Stretch: fill the screen and ignore the picture's shape
        if !keepAspect {
            return MetalFXLayout(
                scaledW: safeOutW, scaledH: safeOutH,
                srcX: 0, srcY: 0, srcW: safeOutW, srcH: safeOutH,
                dstX: 0, dstY: 0
            )
        }
        let layerAspect = Double(safeOutW) / Double(safeOutH)
        let aspect = videoAspect > 0 ? videoAspect : (inH > 0 ? Double(inW) / Double(inH) : layerAspect)

        var fitW: Int
        var fitH: Int
        var fillW: Int
        var fillH: Int

        if aspect >= layerAspect {
            fitW = safeOutW
            fitH = max(2, min(safeOutH, Int((Double(safeOutW) / aspect).rounded()) & ~1))
            fillH = safeOutH
            fillW = max(safeOutW, Int((Double(safeOutH) * aspect).rounded()) & ~1)
        } else {
            fitH = safeOutH
            fitW = max(2, min(safeOutW, Int((Double(safeOutH) * aspect).rounded()) & ~1))
            fillW = safeOutW
            fillH = max(safeOutH, Int((Double(safeOutW) / aspect).rounded()) & ~1)
        }

        let t = max(0.0, min(1.0, panscan))
        let scaledW = max(2, Int((Double(fitW) + (Double(fillW - fitW) * t)).rounded()) & ~1)
        let scaledH = max(2, Int((Double(fitH) + (Double(fillH - fitH) * t)).rounded()) & ~1)

        let srcW = min(scaledW, safeOutW)
        let srcH = min(scaledH, safeOutH)
        let srcX = max(0, (scaledW - srcW) / 2)
        let srcY = max(0, (scaledH - srcH) / 2)
        let dstX = max(0, (safeOutW - srcW) / 2)
        let dstY = max(0, (safeOutH - srcH) / 2)

        return MetalFXLayout(
            scaledW: scaledW,
            scaledH: scaledH,
            srcX: srcX,
            srcY: srcY,
            srcW: srcW,
            srcH: srcH,
            dstX: dstX,
            dstY: dstY
        )
    }
}
