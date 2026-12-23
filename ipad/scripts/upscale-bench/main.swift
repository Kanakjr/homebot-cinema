// Mac test bench for UpscalePipeline: runs the iPad's enhancement chain on still frames and times it.
//   upscale-bench <in.png ...> --out <dir> --size 2388x1344 [--deep]
// --deep feeds 16-bit float input, which is what the app does for SDR video.
import CoreGraphics
import Foundation
import ImageIO
import Metal
import UniformTypeIdentifiers

var inputs: [String] = []
var outDir = "."
var target = (2388, 1344)
var deep = false
var it = CommandLine.arguments.dropFirst().makeIterator()
while let a = it.next() {
    if a == "--out" { outDir = it.next()! }
    else if a == "--size" { let p = it.next()!.split(separator: "x").map { Int($0)! }; target = (p[0], p[1]) }
    else if a == "--deep" { deep = true }
    else { inputs.append(a) }
}

let device = MTLCreateSystemDefaultDevice()!
let queue = device.makeCommandQueue()!
let pipeline = UpscalePipeline(device: device)!

func load(_ path: String) -> MTLTexture {
    let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil)!
    let image = CGImageSourceCreateImageAtIndex(src, 0, nil)!
    let (w, h) = (image.width, image.height)
    var bytes = [UInt8](repeating: 0, count: w * h * 4)
    let ctx = CGContext(data: &bytes, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                        space: image.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: deep ? .rgba16Float : .bgra8Unorm, width: w, height: h, mipmapped: false)
    d.usage = [.shaderRead]
    let t = device.makeTexture(descriptor: d)!
    if deep {
        var floats = [Float16](repeating: 1, count: w * h * 4)
        for i in 0..<(w * h) { for c in 0..<3 { floats[i * 4 + c] = Float16(bytes[i * 4 + 2 - c]) / 255 } }
        t.replace(region: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0, withBytes: floats, bytesPerRow: w * 8)
    } else {
        t.replace(region: MTLRegionMake2D(0, 0, w, h), mipmapLevel: 0, withBytes: bytes, bytesPerRow: w * 4)
    }
    return t
}

func save(_ t: MTLTexture, _ path: String) {
    var bytes = [UInt8](repeating: 0, count: t.width * t.height * 4)
    t.getBytes(&bytes, bytesPerRow: t.width * 4, from: MTLRegionMake2D(0, 0, t.width, t.height), mipmapLevel: 0)
    let ctx = CGContext(data: &bytes, width: t.width, height: t.height, bitsPerComponent: 8, bytesPerRow: t.width * 4,
                        space: CGColorSpace(name: CGColorSpace.sRGB)!,
                        bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)!
    let dest = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
    CGImageDestinationFinalize(dest)
}

let variants: [(String, UpscaleOptions)] = [
    ("bilinear", UpscaleOptions(ai: false, scaler: .bilinear, sharpness: 0)),
    ("metalfx_today", UpscaleOptions(ai: false, scaler: .metalFX, sharpness: 0)),
    ("metalfx_sharp", UpscaleOptions(ai: false, scaler: .metalFX, sharpness: 0.2)),
    ("ai_only", UpscaleOptions(ai: true, sharpness: 0)),
    ("ai_default", UpscaleOptions()),
    ("ai_strong", UpscaleOptions(ai: true, sharpness: 0.6)),
]

let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: target.0, height: target.1, mipmapped: false)
d.usage = [.shaderRead, .shaderWrite, .renderTarget]
let output = device.makeTexture(descriptor: d)!
var times: [String: [Double]] = [:]
var ran: [String: UpscaleStages] = [:]
for path in inputs {
    let input = load(path)
    _ = pipeline.waitForAI(width: input.width, height: input.height, targetWidth: target.0, targetHeight: target.1)
    let stem = URL(fileURLWithPath: path).deletingPathExtension().lastPathComponent
    for (name, options) in variants {
        var stages = UpscaleStages()
        var best = Double.infinity
        for _ in 0..<5 {
            let cb = queue.makeCommandBuffer()!
            let start = Date()
            stages = pipeline.encode(input: input, output: output, commandBuffer: cb, options: options)
            cb.commit()
            cb.waitUntilCompleted()
            best = min(best, Date().timeIntervalSince(start) * 1000)
            if let e = cb.error { print("GPU error \(name): \(e)") }
        }
        times[name, default: []].append(best)
        ran[name] = stages
        try? FileManager.default.createDirectory(atPath: "\(outDir)/\(name)", withIntermediateDirectories: true)
        save(output, "\(outDir)/\(name)/\(stem).png")
    }
}
for (name, _) in variants {
    let t = times[name] ?? []
    let s = ran[name]!
    print(String(format: "%@ %.1f ms (ai x%.1f, %@)", name.padding(toLength: 20, withPad: " ", startingAt: 0), t.reduce(0, +) / Double(max(1, t.count)), s.aiScale, s.scaler.rawValue))
}
