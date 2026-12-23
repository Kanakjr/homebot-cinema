import AVFoundation
import CoreVideo
import CoreImage
import Libmpv
import Metal
import QuartzCore
import XCTest
@testable import HomeBotCinema

final class MetalFXTests: XCTestCase {
    func testRapidBackendSwitchingDoesNotCrash() async throws {
        try XCTSkipUnless(MetalFXRenderer.isDeviceSupported, "MetalFX not supported on this device")
        let videoURL = try makeTopRedBottomBlueVideo(width: 1280, height: 720, durationSeconds: 2, hdr10: false)
        defer { try? FileManager.default.removeItem(at: videoURL) }

        let engine = await MainActor.run { MPVEngine() }
        let windowHost = await MainActor.run { () -> UIWindow? in
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return nil }
            let win = UIWindow(windowScene: scene)
            let vc = UIViewController()
            vc.view.addSubview(engine.layerView)
            engine.layerView.frame = vc.view.bounds
            win.rootViewController = vc
            win.makeKeyAndVisible()
            return win
        }
        defer {
            Task { @MainActor in
                engine.layerView.removeFromSuperview()
                windowHost?.isHidden = true
            }
        }

        // Wait for initial libmpv/MetalFX host to attach (passthrough mode when OFF).
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertEqual(engine.currentBackendForTesting, .metalFX)

        for prop in ["path", "time-pos", "duration", "pause", "video-params"] {
            engine.observe(prop)
        }
        try engine.load(url: videoURL, headers: [:], startAt: nil)
        try await Task.sleep(nanoseconds: 350_000_000)

        let switchesBefore = engine.backendSwitchCountForTesting
        // Toggling MetalFX ON/OFF must be instant with zero mpv restart / backend switch (Mac parity).
        engine.setMetalFXEnabled(true)
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertTrue(engine.metalFXStatus().metalfxActive)
        engine.setMetalFXEnabled(false)
        try await Task.sleep(nanoseconds: 250_000_000)
        XCTAssertFalse(engine.metalFXStatus().metalfxActive)
        engine.setMetalFXEnabled(true)
        try await Task.sleep(nanoseconds: 250_000_000)

        let status = engine.metalFXStatus()
        print("[metalfx-switch] switches=\(engine.backendSwitchCountForTesting - switchesBefore) status=\(status)")
        XCTAssertEqual(engine.backendSwitchCountForTesting, switchesBefore, "Toggle must not restart mpv")
        XCTAssertTrue(status.metalfxSupported)
        XCTAssertTrue(status.metalfxActive)
        engine.stop()
    }

    func testParseBool() {
        XCTAssertTrue(ShellBridge.parseBool(true))
        XCTAssertTrue(ShellBridge.parseBool(NSNumber(value: true)))
        XCTAssertTrue(ShellBridge.parseBool(NSNumber(value: 1)))
        XCTAssertTrue(ShellBridge.parseBool("true"))
        XCTAssertTrue(ShellBridge.parseBool("YES"))
        XCTAssertTrue(ShellBridge.parseBool("1"))
        XCTAssertTrue(ShellBridge.parseBool("on"))

        XCTAssertFalse(ShellBridge.parseBool(false))
        XCTAssertFalse(ShellBridge.parseBool(NSNumber(value: false)))
        XCTAssertFalse(ShellBridge.parseBool(NSNumber(value: 0)))
        XCTAssertFalse(ShellBridge.parseBool("false"))
        XCTAssertFalse(ShellBridge.parseBool("no"))
        XCTAssertFalse(ShellBridge.parseBool("0"))
        XCTAssertFalse(ShellBridge.parseBool(nil))
    }

    func testIsNative4K() {
        XCTAssertTrue(MPVEngine.isNative4K(width: 3840, height: 2160))
        XCTAssertTrue(MPVEngine.isNative4K(width: 3840, height: 1600))
        XCTAssertTrue(MPVEngine.isNative4K(width: 2880, height: 2160))
        XCTAssertFalse(MPVEngine.isNative4K(width: 1920, height: 1080))
        XCTAssertFalse(MPVEngine.isNative4K(width: 1920, height: 800))
        XCTAssertFalse(MPVEngine.isNative4K(width: 1280, height: 720))
    }

    func testComputeLayoutAspectFitAndPanscan() {
        // 16:9 on 11" iPad Pro (2388x1668) -> letterboxed centered
        let fit169 = MetalFXRenderer.computeLayout(
            inW: 1920, inH: 1080, outW: 2388, outH: 1668,
            videoAspect: 1920.0 / 1080.0, panscan: 0.0
        )
        XCTAssertEqual(fit169.scaledW, 2388)
        XCTAssertEqual(fit169.scaledH, 1342)
        XCTAssertEqual(fit169.srcX, 0)
        XCTAssertEqual(fit169.srcY, 0)
        XCTAssertEqual(fit169.dstX, 0)
        XCTAssertEqual(fit169.dstY, (1668 - 1342) / 2)

        // 4:3 on 2388x1668 -> pillarboxed centered
        let fit43 = MetalFXRenderer.computeLayout(
            inW: 1440, inH: 1080, outW: 2388, outH: 1668,
            videoAspect: 4.0 / 3.0, panscan: 0.0
        )
        XCTAssertEqual(fit43.scaledH, 1668)
        XCTAssertEqual(fit43.scaledW, 2224)
        XCTAssertEqual(fit43.dstX, (2388 - 2224) / 2)
        XCTAssertEqual(fit43.dstY, 0)

        // 16:9 with panscan=1.0 -> aspect-fill cropped cleanly to 2388x1668
        let fill = MetalFXRenderer.computeLayout(
            inW: 1920, inH: 1080, outW: 2388, outH: 1668,
            videoAspect: 1920.0 / 1080.0, panscan: 1.0
        )
        XCTAssertGreaterThan(fill.scaledW, 2388)
        XCTAssertEqual(fill.scaledH, 1668)
        XCTAssertEqual(fill.srcW, 2388)
        XCTAssertEqual(fill.srcH, 1668)
        XCTAssertGreaterThan(fill.srcX, 0)
        XCTAssertEqual(fill.dstX, 0)
        XCTAssertEqual(fill.dstY, 0)
    }

    func testComputeLayoutStretchFillsTheScreen() {
        let stretch = MetalFXRenderer.computeLayout(
            inW: 1440, inH: 1080, outW: 2388, outH: 1668,
            videoAspect: 4.0 / 3.0, panscan: 0.0, keepAspect: false
        )
        XCTAssertEqual(stretch.scaledW, 2388)
        XCTAssertEqual(stretch.scaledH, 1668)
        XCTAssertEqual(stretch.srcW, 2388)
        XCTAssertEqual(stretch.dstX, 0)
        XCTAssertEqual(stretch.dstY, 0)
    }

    func testMetalFXLiveHDR10SurfaceAndMPV() async throws {
        try XCTSkipUnless(MetalFXRenderer.isDeviceSupported, "MetalFX not supported on this device")
        let videoURL = try makeTopRedBottomBlueVideo(width: 1280, height: 720, durationSeconds: 2, hdr10: true)
        defer { try? FileManager.default.removeItem(at: videoURL) }
        try await verifyMPVRender(videoURL: videoURL, hwdec: "videotoolbox-copy", hdr: true, label: "hdr10-vt-copy")
        try await verifyMPVRender(videoURL: videoURL, hwdec: "no", hdr: true, label: "hdr10-sw")
    }

    func testMetalFXLiveMPVPipelineOrientationAndTelemetry() async throws {
        try XCTSkipUnless(MetalFXRenderer.isDeviceSupported, "MetalFX not supported on this device")
        let videoURL = try makeTopRedBottomBlueVideo(width: 1280, height: 720, durationSeconds: 2, hdr10: false)
        defer { try? FileManager.default.removeItem(at: videoURL) }
        try await verifyMPVRender(videoURL: videoURL, hwdec: "videotoolbox-copy", hdr: false, label: "sdr-vt-copy")
        try await verifyMPVRender(videoURL: videoURL, hwdec: "no", hdr: false, label: "sdr-sw")
    }

    /// Plays whatever real clips are in Documents/upscale-test (copied there with devicectl) and counts dropped
    /// frames with enhancement off and on. Skipped when there are none.
    func testRealClipPlayback() async throws {
        let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("upscale-test")
        let clips = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [])
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        try XCTSkipIf(clips.isEmpty, "no clips in Documents/upscale-test")

        for clip in clips {
            for enhance in [false, true] {
                let view = await MainActor.run { () -> MetalFXRenderView in
                    let v = MetalFXRenderView(frame: .zero)
                    return v
                }
                let renderer = try XCTUnwrap(MetalFXRenderer(renderView: view))
                let window = await MainActor.run { () -> UIWindow? in
                    guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return nil }
                    let win = UIWindow(windowScene: scene)
                    win.rootViewController = UIViewController()
                    win.rootViewController?.view.addSubview(view)
                    win.makeKeyAndVisible()
                    view.frame = win.bounds
                    view.syncDrawableSize()
                    return win
                }
                let counter = NSLock()
                var frames = 0
                renderer.onFramePixelBufferForTesting = { _ in counter.lock(); frames += 1; counter.unlock() }

                let mpv = try XCTUnwrap(mpv_create())
                for (k, v) in [("vo", "libmpv"), ("hwdec", "videotoolbox-copy"), ("ao", "null"), ("idle", "yes"),
                               ("loop-file", "inf"), ("deband", enhance ? "yes" : "no"), ("msg-level", "all=warn")] {
                    _ = mpv_set_option_string(mpv, k, v)
                }
                XCTAssertGreaterThanOrEqual(mpv_initialize(mpv), 0)
                XCTAssertTrue(renderer.attach(mpv: mpv))
                func prop(_ name: String) -> String {
                    guard let p = mpv_get_property_string(mpv, name) else { return "0" }
                    defer { mpv_free(p) }
                    return String(cString: p)
                }
                var args: [UnsafeMutablePointer<CChar>?] = [strdup("loadfile"), strdup(clip.path), nil]
                _ = args.withUnsafeMutableBufferPointer { buf in
                    buf.baseAddress!.withMemoryRebound(to: UnsafePointer<CChar>?.self, capacity: buf.count) {
                        mpv_command(mpv, $0)
                    }
                }
                args.forEach { if let p = $0 { free(p) } }
                for _ in 0..<50 where Int(prop("width")) == nil || prop("width") == "0" {
                    try await Task.sleep(nanoseconds: 100_000_000)
                }
                let w = UInt32(prop("width")) ?? 0, h = UInt32(prop("height")) ?? 0
                renderer.setConfig(enabled: enhance, videoW: w, videoH: h, aspect: Double(w) / Double(max(1, h)), panscan: 0, hdr: false)
                renderer.updateLayerSize()

                // settle (AI scaler loading), then measure
                try await Task.sleep(nanoseconds: 5_000_000_000)
                counter.lock(); frames = 0; counter.unlock()
                let voDrops = Int(prop("frame-drop-count")) ?? 0
                let decoderDrops = Int(prop("decoder-frame-drop-count")) ?? 0
                let seconds = 60.0
                try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                counter.lock(); let rendered = frames; counter.unlock()
                let status = renderer.currentStatus()
                let thermal = ["nominal", "fair", "serious", "critical"][ProcessInfo.processInfo.thermalState.rawValue]
                print(String(format: "[playback] %@ %dx%d enhance=%d ai=x%.1f out=%dx%d fps=%.2f of %@ voDrops=%d decoderDrops=%d thermal=%@",
                             clip.lastPathComponent, w, h, enhance ? 1 : 0, status.aiScale, status.outWidth, status.outHeight,
                             Double(rendered) / seconds, prop("container-fps"),
                             (Int(prop("frame-drop-count")) ?? 0) - voDrops,
                             (Int(prop("decoder-frame-drop-count")) ?? 0) - decoderDrops, thermal))
                renderer.detach()
                mpv_terminate_destroy(mpv)
                await MainActor.run {
                    view.removeFromSuperview()
                    window?.isHidden = true
                }
            }
        }
        // only the folder this test reads; never anything else in Documents
        try FileManager.default.removeItem(at: folder)
    }

    func testSlowFrameLimitFollowsFrameRate() {
        XCTAssertEqual(MetalFXRenderer.slowFrameLimit(fps: 0), 0.030)
        XCTAssertEqual(MetalFXRenderer.slowFrameLimit(fps: 24), 0.030)
        XCTAssertEqual(MetalFXRenderer.slowFrameLimit(fps: 60), 0.015, accuracy: 0.0001)
    }

    /// Mid grey must keep its brightness in the 16-bit surface and after the Core Image copy Picture in Picture
    /// makes, and mpv's deband must actually change a banded gradient under OpenGL ES.
    func testSDRSurfaceBrightnessAndDeband() async throws {
        try XCTSkipUnless(MetalFXRenderer.isDeviceSupported, "MetalFX not supported on this device")
        // left half flat mid grey, right half a shallow dark ramp that quantises into bands
        let url = try makeTopRedBottomBlueVideo(width: 1280, height: 720, durationSeconds: 2) { x, _ in
            let v = x < 640 ? UInt8(128) : UInt8(24 + (x - 640) / 80)
            return (v, v, v)
        }
        defer { try? FileManager.default.removeItem(at: url) }

        func snapshot(deband: Bool) async throws -> (surface: Float, pip: Int, ramp: [Float16]) {
            let view = await MainActor.run { MetalFXRenderView(frame: CGRect(x: 0, y: 0, width: 1194, height: 834)) }
            let renderer = try XCTUnwrap(MetalFXRenderer(renderView: view))
            renderer.setConfig(enabled: true, videoW: 1280, videoH: 720, aspect: 16.0 / 9.0, panscan: 0, hdr: false)
            let lock = NSLock()
            var result: (Float, Int, [Float16])?
            let context = CIContext()
            renderer.onFramePixelBufferForTesting = { pb in
                guard CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_64RGBAHalf else { return }
                CVPixelBufferLockBaseAddress(pb, .readOnly)
                let row = CVPixelBufferGetBaseAddress(pb)!.advanced(by: 360 * CVPixelBufferGetBytesPerRow(pb))
                    .assumingMemoryBound(to: Float16.self)
                let grey = Float(row[320 * 4])
                let ramp = (700..<1220).map { row[$0 * 4] }
                CVPixelBufferUnlockBaseAddress(pb, .readOnly)

                var copy: CVPixelBuffer?
                CVPixelBufferCreate(nil, 1280, 720, kCVPixelFormatType_32BGRA,
                                    [kCVPixelBufferIOSurfacePropertiesKey as String: [:]] as CFDictionary, &copy)
                context.render(CIImage(cvPixelBuffer: pb), to: copy!, bounds: CGRect(x: 0, y: 0, width: 1280, height: 720),
                               colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
                CVPixelBufferLockBaseAddress(copy!, .readOnly)
                let bytes = CVPixelBufferGetBaseAddress(copy!)!.advanced(by: 360 * CVPixelBufferGetBytesPerRow(copy!))
                    .assumingMemoryBound(to: UInt8.self)
                let pip = Int(bytes[320 * 4])
                CVPixelBufferUnlockBaseAddress(copy!, .readOnly)
                if grey > 0.1 { lock.lock(); result = (grey, pip, ramp); lock.unlock() }
            }
            let mpv = try XCTUnwrap(mpv_create())
            for (k, v) in [("vo", "libmpv"), ("hwdec", "videotoolbox-copy"), ("ao", "null"), ("idle", "yes"),
                           ("pause", "yes"), ("deband", deband ? "yes" : "no"), ("msg-level", "all=warn")] {
                _ = mpv_set_option_string(mpv, k, v)
            }
            XCTAssertGreaterThanOrEqual(mpv_initialize(mpv), 0)
            XCTAssertTrue(renderer.attach(mpv: mpv))
            defer {
                renderer.detach()
                mpv_terminate_destroy(mpv)
            }
            var args: [UnsafeMutablePointer<CChar>?] = [strdup("loadfile"), strdup(url.path), nil]
            _ = args.withUnsafeMutableBufferPointer { buf in
                buf.baseAddress!.withMemoryRebound(to: UnsafePointer<CChar>?.self, capacity: buf.count) {
                    mpv_command(mpv, $0)
                }
            }
            args.forEach { if let p = $0 { free(p) } }
            try await Task.sleep(nanoseconds: 2_000_000_000)
            lock.lock()
            defer { lock.unlock() }
            let r = try XCTUnwrap(result, "no 16-bit frame")
            return (r.0, r.1, r.2)
        }

        let plain = try await snapshot(deband: false)
        let debanded = try await snapshot(deband: true)
        let changed = zip(plain.ramp, debanded.ramp).filter { abs($0 - $1) > 0.0005 }.count
        print("[sdr-check] grey surface=\(plain.surface) pip=\(plain.pip) debandChanged=\(changed)/\(plain.ramp.count)")
        XCTAssertEqual(plain.surface, 0.502, accuracy: 0.02)
        XCTAssertEqual(Double(plain.pip), 128, accuracy: 4)
        XCTAssertGreaterThan(changed, 20, "deband had no effect")
    }

    /// Times the whole chain on this device with 16-bit input, as the player feeds it.
    func testUpscalePipelineSpeed() throws {
        let device = try XCTUnwrap(MTLCreateSystemDefaultDevice())
        let queue = try XCTUnwrap(device.makeCommandQueue())
        let pipeline = try XCTUnwrap(UpscalePipeline(device: device), "shaders must compile")
        func texture(_ w: Int, _ h: Int, _ format: MTLPixelFormat, _ usage: MTLTextureUsage) throws -> MTLTexture {
            let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: false)
            d.usage = usage
            d.storageMode = .private
            return try XCTUnwrap(device.makeTexture(descriptor: d))
        }
        let output = try texture(2388, 1344, .bgra8Unorm, [.shaderRead, .shaderWrite, .renderTarget])
        for (w, h) in [(1280, 720), (854, 480), (1280, 534), (1920, 1080)] {
            let input = try texture(w, h, .rgba16Float, [.shaderRead])
            let aiAvailable = pipeline.waitForAI(width: w, height: h, targetWidth: 2388, targetHeight: 1344)
            for (name, options) in [("ai", UpscaleOptions()), ("metalfx", UpscaleOptions(ai: false))] {
                var times: [Double] = []
                var stages = UpscaleStages()
                for _ in 0..<90 {
                    let cb = try XCTUnwrap(queue.makeCommandBuffer())
                    let start = CACurrentMediaTime()
                    stages = pipeline.encode(input: input, output: output, commandBuffer: cb, options: options)
                    cb.commit()
                    cb.waitUntilCompleted()
                    times.append((CACurrentMediaTime() - start) * 1000)
                    XCTAssertNil(cb.error)
                }
                times.sort()
                print(String(format: "[upscale-bench] %dx%d %@ ai=x%.1f (available=%d) median=%.2fms p95=%.2fms",
                             w, h, name, stages.aiScale, aiAvailable ? 1 : 0, times[45], times[85]))
            }
        }
    }

    private func verifyMPVRender(videoURL: URL, hwdec: String, hdr: Bool, label: String) async throws {
        let view = await MainActor.run { () -> MetalFXRenderView in
            let v = MetalFXRenderView(frame: CGRect(x: 0, y: 0, width: 1194, height: 834))
            v.metalLayer.contentsScale = 2.0
            v.syncDrawableSize()
            return v
        }
        guard let renderer = MetalFXRenderer(renderView: view) else {
            XCTFail("MetalFXRenderer init failed")
            return
        }
        var surfaceFormat: OSType = 0
        var topRGB: (Double, Double, Double)?
        var botRGB: (Double, Double, Double)?
        renderer.onFramePixelBufferForTesting = { pb in
            CVPixelBufferLockBaseAddress(pb, .readOnly)
            defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
            guard let base = CVPixelBufferGetBaseAddress(pb) else { return }
            let bpr = CVPixelBufferGetBytesPerRow(pb)
            let w = CVPixelBufferGetWidth(pb)
            let h = CVPixelBufferGetHeight(pb)
            let fmt = CVPixelBufferGetPixelFormatType(pb)
            surfaceFormat = fmt
            if fmt == kCVPixelFormatType_64RGBAHalf {
                let pt = base.advanced(by: (h / 4) * bpr + (w / 2) * 8).assumingMemoryBound(to: Float16.self)
                let pb2 = base.advanced(by: (3 * h / 4) * bpr + (w / 2) * 8).assumingMemoryBound(to: Float16.self)
                let t = (Double(pt[0]), Double(pt[1]), Double(pt[2]))
                let b = (Double(pb2[0]), Double(pb2[1]), Double(pb2[2]))
                if (t.0 + t.1 + t.2) > 0.05 || (b.0 + b.1 + b.2) > 0.05 {
                    topRGB = t
                    botRGB = b
                }
            } else if fmt == kCVPixelFormatType_32BGRA {
                let ptr = base.assumingMemoryBound(to: UInt8.self)
                let topOff = (h / 4) * bpr + (w / 2) * 4
                let botOff = (3 * h / 4) * bpr + (w / 2) * 4
                let t = (Double(ptr[topOff + 2]) / 255.0, Double(ptr[topOff + 1]) / 255.0, Double(ptr[topOff + 0]) / 255.0)
                let b = (Double(ptr[botOff + 2]) / 255.0, Double(ptr[botOff + 1]) / 255.0, Double(ptr[botOff + 0]) / 255.0)
                if (t.0 + t.1 + t.2) > 0.1 || (b.0 + b.1 + b.2) > 0.1 {
                    topRGB = t
                    botRGB = b
                }
            }
        }
        renderer.setConfig(enabled: true, videoW: 1280, videoH: 720, aspect: 1280.0 / 720.0, panscan: 0.0, hdr: hdr)

        guard let mpv = mpv_create() else {
            XCTFail("mpv_create failed")
            return
        }
        _ = mpv_set_option_string(mpv, "vo", "libmpv")
        _ = mpv_set_option_string(mpv, "hwdec", hwdec)
        _ = mpv_set_option_string(mpv, "ao", "null")
        _ = mpv_set_option_string(mpv, "idle", "yes")
        _ = mpv_set_option_string(mpv, "loop-file", "inf")
        _ = mpv_set_option_string(mpv, "deband", "yes")
        _ = mpv_set_option_string(mpv, "msg-level", "all=warn")
        XCTAssertGreaterThanOrEqual(mpv_initialize(mpv), 0)
        XCTAssertTrue(renderer.attach(mpv: mpv))
        defer {
            renderer.detach()
            mpv_terminate_destroy(mpv)
        }

        let windowHost = await MainActor.run { () -> UIWindow? in
            guard let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene else { return nil }
            let win = UIWindow(windowScene: scene)
            win.rootViewController = UIViewController()
            win.rootViewController?.view.addSubview(view)
            win.makeKeyAndVisible()
            view.frame = win.bounds
            view.syncDrawableSize()
            return win
        }
        defer {
            Task { @MainActor in
                view.removeFromSuperview()
                windowHost?.isHidden = true
            }
        }
        renderer.updateLayerSize()

        var args: [UnsafeMutablePointer<CChar>?] = [
            strdup("loadfile"),
            strdup(videoURL.path),
            strdup("replace"),
            nil,
        ]
        defer { args.forEach { if let p = $0 { free(p) } } }
        _ = args.withUnsafeMutableBufferPointer { buf in
            buf.baseAddress!.withMemoryRebound(to: UnsafePointer<CChar>?.self, capacity: buf.count) {
                mpv_command(mpv, $0)
            }
        }

        // 720p on an iPad-sized layer must go through Apple's AI scaler wherever the device has it.
        let expectedAI = hdr ? nil : UpscalePipeline.aiScale(width: 1280, height: 720, targetWidth: 2388, targetHeight: 1344)
        var finalStatus = MetalFXStatus()
        for _ in 0..<40 {
            try await Task.sleep(nanoseconds: 100_000_000)
            finalStatus = renderer.currentStatus()
            if topRGB != nil && botRGB != nil && finalStatus.metalfxActive && finalStatus.lastGpuTimeMs > 0
                && (expectedAI == nil || finalStatus.aiScale > 0) {
                break
            }
        }
        let pixFmt = mpv_get_property_string(mpv, "video-params/pixelformat").map { p -> String in
            defer { mpv_free(p) }
            return String(cString: p)
        } ?? "nil"
        let hwCur = mpv_get_property_string(mpv, "hwdec-current").map { p -> String in
            defer { mpv_free(p) }
            return String(cString: p)
        } ?? "nil"
        print(String(
            format: "[metalfx-diag] %@ hw=%@ pix=%@ active=%d gpu=%.2fms out=%dx%d top=(%.2f,%.2f,%.2f) bot=(%.2f,%.2f,%.2f)",
            label, hwCur, pixFmt, finalStatus.metalfxActive ? 1 : 0, finalStatus.lastGpuTimeMs,
            finalStatus.outWidth, finalStatus.outHeight,
            topRGB?.0 ?? -1, topRGB?.1 ?? -1, topRGB?.2 ?? -1,
            botRGB?.0 ?? -1, botRGB?.1 ?? -1, botRGB?.2 ?? -1
        ))
        print("[metalfx-diag] \(label) aiExpected=\(expectedAI ?? 0) aiRan=\(finalStatus.aiScale) surface=\(surfaceFormat == kCVPixelFormatType_64RGBAHalf ? "16-bit" : "8-bit")")
        XCTAssertEqual(finalStatus.aiScale, Double(expectedAI ?? 0), "\(label): AI scaler")
        XCTAssertEqual(surfaceFormat, kCVPixelFormatType_64RGBAHalf, "\(label): surface should be 16-bit while enhancing")
        XCTAssertTrue(finalStatus.metalfxActive, "\(label): MetalFX should activate")
        let t = try XCTUnwrap(topRGB, "\(label): no frame")
        let b = try XCTUnwrap(botRGB, "\(label): no frame")
        XCTAssertGreaterThan(t.0, 0.7, "\(label): top should be red, got \(t)")
        XCTAssertLessThan(t.2, hdr ? 0.35 : 0.2, "\(label): top should not be blue, got \(t)")
        XCTAssertGreaterThan(b.2, 0.65, "\(label): bot should be blue, got \(b)")
        XCTAssertLessThan(b.0, 0.2, "\(label): bot should not be red, got \(b)")
    }

    private func makeTopRedBottomBlueVideo(width: Int, height: Int, durationSeconds: Int, hdr10: Bool = false, color: ((Int, Int) -> (r: UInt8, g: UInt8, b: UInt8))? = nil) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("metalfx-test-\(UUID().uuidString).mp4")
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        var settings: [String: Any] = [
            AVVideoCodecKey: hdr10 ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
        ]
        if hdr10 {
            settings[AVVideoColorPropertiesKey] = [
                AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_2020,
                AVVideoTransferFunctionKey: AVVideoTransferFunction_SMPTE_ST_2084_PQ,
                AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_2020,
            ]
            settings[AVVideoCompressionPropertiesKey] = [
                AVVideoProfileLevelKey: "HEVC_Main10_AutoLevel",
            ]
        }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(
            assetWriterInput: input,
            sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: width,
                kCVPixelBufferHeightKey as String: height,
            ]
        )
        writer.add(input)
        writer.startWriting()
        writer.startSession(atSourceTime: .zero)

        let fps: Int32 = 24
        let total = Int(fps) * durationSeconds
        var pb: CVPixelBuffer?
        CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, nil, &pb)
        guard let pixelBuffer = pb else { throw NSError(domain: "test", code: 1) }

        CVPixelBufferLockBaseAddress(pixelBuffer, [])
        if let base = CVPixelBufferGetBaseAddress(pixelBuffer) {
            let bpr = CVPixelBufferGetBytesPerRow(pixelBuffer)
            let ptr = base.assumingMemoryBound(to: UInt8.self)
            for y in 0..<height {
                let row = ptr.advanced(by: y * bpr)
                let isTop = y < height / 2
                let b: UInt8 = isTop ? 0 : 255
                let g: UInt8 = 0
                let r: UInt8 = isTop ? 255 : 0
                for x in 0..<width {
                    let c = color?(x, y)
                    row[x * 4 + 0] = c?.b ?? b
                    row[x * 4 + 1] = c?.g ?? g
                    row[x * 4 + 2] = c?.r ?? r
                    row[x * 4 + 3] = 255
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(pixelBuffer, [])

        for frame in 0..<total {
            while !input.isReadyForMoreMediaData {
                Thread.sleep(forTimeInterval: 0.005)
            }
            adaptor.append(pixelBuffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: fps))
        }
        input.markAsFinished()
        let sem = DispatchSemaphore(value: 0)
        writer.finishWriting { sem.signal() }
        sem.wait()
        if let err = writer.error { throw err }
        return url
    }
}
