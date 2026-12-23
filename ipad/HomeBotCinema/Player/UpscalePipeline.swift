import CoreMedia
import CoreVideo
import Foundation
import Metal
import MetalFX
import MetalPerformanceShaders
import VideoToolbox

// The picture-enhancement chain, kept free of UIKit and OpenGL so the same file runs in the Mac test bench
// (ipad/scripts/upscale-bench). Input and output are Metal textures holding gamma-encoded SDR RGB.
//
//   720p and below:  Apple's low-latency AI scaler -> plain resize to the screen -> light sharpen + dither
//   above that:      MetalFX spatial scaler to the screen                        -> light sharpen + dither
//
// Measured on 720p film frames against their 1080p originals (ipad/scripts/upscale-bench): MetalFX or NVIDIA NIS
// *after* the AI scaler over-sharpens and scores worse, so the AI path finishes with a bilinear resize.

enum UpscaleScaler: String { case metalFX, bilinear }

struct UpscaleOptions: Equatable {
    var ai = true
    /// used when the AI scaler does not run
    var scaler: UpscaleScaler = .metalFX
    /// 0 = off, 1 = strongest
    var sharpness: Float = 0.2
}

struct UpscaleStages: Equatable {
    var aiScale: Float = 0
    var scaler: UpscaleScaler = .bilinear
}

final class UpscalePipeline {
    static let workingFormat: MTLPixelFormat = .rgba16Float
    /// Above this the AI scaler has nothing to add (and Apple's takes at most 1280 px).
    static let aiMaxLongSide = 1280

    let device: MTLDevice
    private let toYUV, toRGB, finish: MTLComputePipelineState
    private var textures: [String: MTLTexture] = [:]
    private var spatial: MTLFXSpatialScaler?
    private var spatialKey = ""
    private lazy var bilinear = MPSImageBilinearScale(device: device)
    private var aiStorage: AnyObject?
    private var yuvCache: CVMetalTextureCache?
    /// Called when the AI scaler finishes loading, so a paused frame can be drawn again.
    var onAIReady: (() -> Void)?

    init?(device: MTLDevice) {
        do {
            let library = try device.makeLibrary(source: UpscaleShaders.source, options: nil)
            func pipeline(_ name: String) throws -> MTLComputePipelineState {
                guard let fn = library.makeFunction(name: name) else {
                    throw NSError(domain: "upscale", code: 1, userInfo: [NSLocalizedDescriptionKey: "missing \(name)"])
                }
                return try device.makeComputePipelineState(function: fn)
            }
            toYUV = try pipeline("hb_rgb_to_420")
            toRGB = try pipeline("hb_420_to_rgb")
            finish = try pipeline("hb_finish")
        } catch {
            print("[upscale] shaders failed: \(error)")
            return nil
        }
        self.device = device
        CVMetalTextureCacheCreate(kCFAllocatorDefault, nil, device, nil, &yuvCache)
    }

    /// The factor Apple's AI scaler would use for this size, or nil when it cannot or need not run.
    static func aiScale(width: Int, height: Int, targetWidth: Int, targetHeight: Int) -> Float? {
#if targetEnvironment(simulator)
        return nil
#else
        guard #available(iOS 26.0, macOS 26.0, *), max(width, height) <= aiMaxLongSide,
              VTLowLatencySuperResolutionScalerConfiguration.isSupported else { return nil }
        let need = max(Float(targetWidth) / Float(width), Float(targetHeight) / Float(height))
        guard need > 1.2 else { return nil }
        let factors = VTLowLatencySuperResolutionScalerConfiguration.supportedScaleFactors(frameWidth: width, frameHeight: height)
        return factors.filter { $0 <= need + 0.01 }.max() ?? factors.min()
#endif
    }

    /// Draws `input` into all of `output`. `output` must allow shader read/write (and render target for MetalFX).
    /// Returns what actually ran.
    func encode(input: MTLTexture, output: MTLTexture, commandBuffer cb: MTLCommandBuffer, options: UpscaleOptions) -> UpscaleStages {
        var stages = UpscaleStages()
        var current = input

        if options.ai, let scale = Self.aiScale(width: current.width, height: current.height, targetWidth: output.width, targetHeight: output.height),
           let upscaled = runAI(current, scale: scale, cb: cb) {
            current = upscaled
            stages.aiScale = scale
        }

        // final scale to the screen size, into a working texture
        if current.width != output.width || current.height != output.height {
            guard let scaled = texture("scaled", output.width, output.height) else { return stages }
            let upscaling = output.width >= current.width && output.height >= current.height
            if stages.aiScale == 0, options.scaler == .metalFX, upscaling, let fx = spatialScaler(current, scaled) {
                fx.colorTexture = current
                fx.outputTexture = scaled
                fx.encode(commandBuffer: cb)
                stages.scaler = .metalFX
            } else {
                runBilinear(cb, current, scaled)
                stages.scaler = .bilinear
            }
            current = scaled
        }

        struct Finish { var sharpness: Float; var dither: Float }
        var params = Finish(sharpness: options.sharpness, dither: output.pixelFormat == .bgra8Unorm ? 1.0 / 255.0 : 0)
        run(cb, finish, [current, output], bytes: &params, size: output)
        return stages
    }

    // MARK: - Metal helpers

    private func texture(_ name: String, _ width: Int, _ height: Int, format: MTLPixelFormat = workingFormat) -> MTLTexture? {
        if let t = textures[name], t.width == width, t.height == height, t.pixelFormat == format { return t }
        let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: width, height: height, mipmapped: false)
        d.usage = [.shaderRead, .shaderWrite, .renderTarget]
        d.storageMode = .private
        let t = device.makeTexture(descriptor: d)
        textures[name] = t
        return t
    }

    private func run<T>(_ cb: MTLCommandBuffer, _ state: MTLComputePipelineState, _ textures: [MTLTexture], bytes: inout T, size: MTLTexture) {
        guard let enc = cb.makeComputeCommandEncoder() else { return }
        enc.setComputePipelineState(state)
        enc.setTextures(textures, range: 0..<textures.count)
        enc.setBytes(&bytes, length: MemoryLayout<T>.stride, index: 0)
        dispatch(enc, state, size.width, size.height)
        enc.endEncoding()
    }

    private func dispatch(_ enc: MTLComputeCommandEncoder, _ state: MTLComputePipelineState, _ w: Int, _ h: Int) {
        let tw = state.threadExecutionWidth
        let th = max(1, state.maxTotalThreadsPerThreadgroup / tw)
        enc.dispatchThreads(MTLSize(width: w, height: h, depth: 1), threadsPerThreadgroup: MTLSize(width: tw, height: th, depth: 1))
    }

    private func runBilinear(_ cb: MTLCommandBuffer, _ input: MTLTexture, _ output: MTLTexture) {
        bilinear.encode(commandBuffer: cb, sourceTexture: input, destinationTexture: output)
    }

    private func spatialScaler(_ input: MTLTexture, _ output: MTLTexture) -> MTLFXSpatialScaler? {
        let key = "\(input.width)x\(input.height)>\(output.width)x\(output.height)"
        if key == spatialKey { return spatial }
        let d = MTLFXSpatialScalerDescriptor()
        d.inputWidth = input.width
        d.inputHeight = input.height
        d.outputWidth = output.width
        d.outputHeight = output.height
        d.colorTextureFormat = input.pixelFormat
        d.outputTextureFormat = output.pixelFormat
        d.colorProcessingMode = .perceptual
        spatial = d.makeSpatialScaler(device: device)
        spatialKey = key
        return spatial
    }

    // MARK: - Apple AI scaler (VideoToolbox, on the Neural Engine)

    private func runAI(_ input: MTLTexture, scale: Float, cb: MTLCommandBuffer) -> MTLTexture? {
#if targetEnvironment(simulator)
        return nil
#else
        guard #available(iOS 26.0, macOS 26.0, *), let cache = yuvCache else { return nil }
        let ai = (aiStorage as? AIScaler) ?? AIScaler()
        aiStorage = ai
        ai.onReady = onAIReady
        guard let session = ai.session(width: input.width, height: input.height, scale: scale),
              let source = AIScaler.buffer(session.sourcePool), let destination = AIScaler.buffer(session.destinationPool),
              let srcY = plane(cache, source, 0, .r8Unorm), let srcUV = plane(cache, source, 1, .rg8Unorm),
              let dstY = plane(cache, destination, 0, .r8Unorm), let dstUV = plane(cache, destination, 1, .rg8Unorm),
              let out = texture("ai", CVPixelBufferGetWidth(destination), CVPixelBufferGetHeight(destination)) else { return nil }

        guard let enc = cb.makeComputeCommandEncoder() else { return nil }
        enc.setComputePipelineState(toYUV)
        enc.setTextures([input, srcY.texture, srcUV.texture], range: 0..<3)
        dispatch(enc, toYUV, (input.width + 1) / 2, (input.height + 1) / 2)
        enc.endEncoding()

        session.frames += 1
        let time = CMTime(value: session.frames, timescale: 600)
        guard let from = VTFrameProcessorFrame(buffer: source, presentationTimeStamp: time),
              let to = VTFrameProcessorFrame(buffer: destination, presentationTimeStamp: time) else { return nil }
        session.processor.process(with: cb, parameters: VTLowLatencySuperResolutionScalerParameters(sourceFrame: from, destinationFrame: to))

        guard let dec = cb.makeComputeCommandEncoder() else { return nil }
        dec.setComputePipelineState(toRGB)
        dec.setTextures([dstY.texture, dstUV.texture, out], range: 0..<3)
        dispatch(dec, toRGB, out.width, out.height)
        dec.endEncoding()
        // the buffers must outlive the GPU work
        cb.addCompletedHandler { _ in _ = (source, destination, srcY.ref, srcUV.ref, dstY.ref, dstUV.ref, session) }
        return out
#endif
    }

    private func plane(_ cache: CVMetalTextureCache, _ buffer: CVPixelBuffer, _ index: Int, _ format: MTLPixelFormat) -> (texture: MTLTexture, ref: CVMetalTexture)? {
        var ref: CVMetalTexture?
        let usage = [kCVMetalTextureUsage: NSNumber(value: MTLTextureUsage([.shaderRead, .shaderWrite]).rawValue)] as CFDictionary
        CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, cache, buffer, usage, format,
                                                  CVPixelBufferGetWidthOfPlane(buffer, index), CVPixelBufferGetHeightOfPlane(buffer, index), index, &ref)
        guard let ref, let texture = CVMetalTextureGetTexture(ref) else { return nil }
        return (texture, ref)
    }

    /// Test bench: block until the AI scaler for this size is loaded.
    func waitForAI(width: Int, height: Int, targetWidth: Int, targetHeight: Int) -> Bool {
#if targetEnvironment(simulator)
        return false
#else
        guard #available(iOS 26.0, macOS 26.0, *), let scale = Self.aiScale(width: width, height: height, targetWidth: targetWidth, targetHeight: targetHeight) else { return false }
        let ai = (aiStorage as? AIScaler) ?? AIScaler()
        aiStorage = ai
        for _ in 0..<600 {
            if ai.session(width: width, height: height, scale: scale) != nil { return true }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return false
#endif
    }
}

#if !targetEnvironment(simulator)
/// Holds the VideoToolbox session for the current video size. Loading is off the render thread.
@available(iOS 26.0, macOS 26.0, *)
private final class AIScaler {
    final class Session {
        let processor = VTFrameProcessor()
        var sourcePool: CVPixelBufferPool?
        var destinationPool: CVPixelBufferPool?
        var frames: Int64 = 0
        deinit { processor.endSession() }
    }

    private let lock = NSLock()
    private var key = ""
    private var current: Session?
    private var failed = Set<String>()
    var onReady: (() -> Void)?

    func session(width: Int, height: Int, scale: Float) -> Session? {
        let wanted = "\(width)x\(height)x\(scale)"
        lock.lock()
        defer { lock.unlock() }
        if wanted == key { return current }
        if failed.contains(wanted) { return nil }
        key = wanted
        current = nil
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let config = VTLowLatencySuperResolutionScalerConfiguration(frameWidth: width, frameHeight: height, scaleFactor: scale)
            let session = Session()
            do {
                try session.processor.startSession(configuration: config)
                session.sourcePool = Self.pool(config.sourcePixelBufferAttributes)
                session.destinationPool = Self.pool(config.destinationPixelBufferAttributes)
            } catch {
                print("[upscale] AI scaler unavailable for \(wanted): \(error.localizedDescription)")
            }
            guard let self else { return }
            self.lock.lock()
            let ok = session.sourcePool != nil && session.destinationPool != nil
            if !ok { self.failed.insert(wanted) }
            if self.key == wanted { self.current = ok ? session : nil }
            self.lock.unlock()
            if ok { self.onReady?() }
        }
        return nil
    }

    private static func pool(_ attributes: [String: Any]) -> CVPixelBufferPool? {
        var a = attributes
        a[kCVPixelBufferMetalCompatibilityKey as String] = true
        a[kCVPixelBufferIOSurfacePropertiesKey as String] = [String: Any]()
        var pool: CVPixelBufferPool?
        CVPixelBufferPoolCreate(nil, nil, a as CFDictionary, &pool)
        return pool
    }

    static func buffer(_ pool: CVPixelBufferPool?) -> CVPixelBuffer? {
        guard let pool else { return nil }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
        return buffer
    }
}
#endif
