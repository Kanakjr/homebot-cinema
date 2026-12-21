import CoreGraphics
import Foundation
import Metal
import MetalFX
import XCTest

/// Port of `research/metalfx_benchmark/metalfx_upscaler.swift` for iPadOS (plan section 11.6).
/// Benchmarks real `MTLFXSpatialScaler` GPU frame times on the device's Apple Silicon GPU.
final class MetalFXBenchmarkTests: XCTestCase {
    private struct Case {
        let name: String
        let inWidth: Int
        let inHeight: Int
        let outWidth: Int
        let outHeight: Int
        let pixelFormat: MTLPixelFormat
        let colorMode: MTLFXSpatialScalerColorProcessingMode
    }

    func testSpatialScalerBenchmark() throws {
        guard let device = MTLCreateSystemDefaultDevice() else {
            throw XCTSkip("No Metal device available")
        }
        let supported = MTLFXSpatialScalerDescriptor.supportsDevice(device)
        print("[metalfx-bench] device=\(device.name) supported=\(supported)")
        try XCTSkipUnless(supported, "MTLFXSpatialScaler not supported on \(device.name)")

        guard let queue = device.makeCommandQueue() else {
            XCTFail("Failed to create MTLCommandQueue")
            return
        }

        let cases: [Case] = [
            Case(
                name: "1080p->4K SDR (bgra8Unorm)",
                inWidth: 1920, inHeight: 1080,
                outWidth: 3840, outHeight: 2160,
                pixelFormat: .bgra8Unorm, colorMode: .perceptual
            ),
            Case(
                name: "1080p->iPad11 SDR (bgra8Unorm)",
                inWidth: 1920, inHeight: 1080,
                outWidth: 2388, outHeight: 1344,
                pixelFormat: .bgra8Unorm, colorMode: .perceptual
            ),
            Case(
                name: "720p->iPad11 SDR (bgra8Unorm)",
                inWidth: 1280, inHeight: 720,
                outWidth: 2388, outHeight: 1344,
                pixelFormat: .bgra8Unorm, colorMode: .perceptual
            ),
            Case(
                name: "1080p->4K HDR (rgba16Float)",
                inWidth: 1920, inHeight: 1080,
                outWidth: 3840, outHeight: 2160,
                pixelFormat: .rgba16Float, colorMode: .hdr
            ),
        ]

        let warmup = 5
        let iterations = 40

        for c in cases {
            let desc = MTLFXSpatialScalerDescriptor()
            desc.inputWidth = c.inWidth
            desc.inputHeight = c.inHeight
            desc.outputWidth = c.outWidth
            desc.outputHeight = c.outHeight
            desc.colorTextureFormat = c.pixelFormat
            desc.outputTextureFormat = c.pixelFormat
            desc.colorProcessingMode = c.colorMode

            guard let scaler = desc.makeSpatialScaler(device: device) else {
                print("[metalfx-bench] \(c.name): makeSpatialScaler returned nil (unsupported format/mode)")
                continue
            }

            let inDesc = MTLTextureDescriptor.texture2DDescriptor(
                pixelFormat: c.pixelFormat,
                width: c.inWidth,
                height: c.inHeight,
                mipmapped: false
            )
            inDesc.usage = scaler.colorTextureUsage.union([.shaderRead])
            inDesc.storageMode = .private

            let outDesc = MTLTextureDescriptor.texture2DDescriptor(
                pixelFormat: c.pixelFormat,
                width: c.outWidth,
                height: c.outHeight,
                mipmapped: false
            )
            // iOS MetalFX requires private storageMode for outputTexture.
            outDesc.usage = scaler.outputTextureUsage.union([.renderTarget, .shaderWrite])
            outDesc.storageMode = .private

            guard let inTex = device.makeTexture(descriptor: inDesc),
                  let outTex = device.makeTexture(descriptor: outDesc) else {
                XCTFail("Failed to allocate textures for \(c.name)")
                return
            }

            scaler.colorTexture = inTex
            scaler.outputTexture = outTex
            scaler.inputContentWidth = c.inWidth
            scaler.inputContentHeight = c.inHeight

            for _ in 0..<warmup {
                guard let cb = queue.makeCommandBuffer() else { continue }
                scaler.encode(commandBuffer: cb)
                cb.commit()
                cb.waitUntilCompleted()
                XCTAssertEqual(cb.status, .completed, "Warmup failed for \(c.name): \(String(describing: cb.error))")
            }

            var gpuTimesMs: [Double] = []
            gpuTimesMs.reserveCapacity(iterations)
            for _ in 0..<iterations {
                guard let cb = queue.makeCommandBuffer() else { continue }
                scaler.encode(commandBuffer: cb)
                cb.commit()
                cb.waitUntilCompleted()
                XCTAssertEqual(cb.status, .completed, "Benchmark pass failed for \(c.name): \(String(describing: cb.error))")
                let ms = (cb.gpuEndTime - cb.gpuStartTime) * 1000.0
                if ms > 0 {
                    gpuTimesMs.append(ms)
                }
            }

            XCTAssertFalse(gpuTimesMs.isEmpty, "No GPU timestamps recorded for \(c.name)")
            let avg = gpuTimesMs.reduce(0, +) / Double(gpuTimesMs.count)
            let minT = gpuTimesMs.min() ?? 0
            let maxT = gpuTimesMs.max() ?? 0
            let fps = avg > 0 ? 1000.0 / avg : 0
            let budget24 = (avg / 41.66) * 100.0
            let budget60 = (avg / 16.66) * 100.0
            print(String(
                format: "[metalfx-bench] %@: avg=%.3f ms min=%.3f ms max=%.3f ms fps=%.1f budget24=%.1f%% budget60=%.1f%%",
                c.name, avg, minT, maxT, fps, budget24, budget60
            ))
        }
    }
}
