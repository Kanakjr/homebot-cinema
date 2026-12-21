import AVFoundation
import AVKit
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import Metal
import UIKit

/// UIView backed by `AVSampleBufferDisplayLayer`, feeding `AVPictureInPictureController` for `MPVEngine`.
final class SampleBufferPiPHostView: UIView {
    override class var layerClass: AnyClass { AVSampleBufferDisplayLayer.self }
    var displayLayer: AVSampleBufferDisplayLayer { layer as! AVSampleBufferDisplayLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isUserInteractionEnabled = false
        displayLayer.videoGravity = .resizeAspect
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        backgroundColor = .clear
        isUserInteractionEnabled = false
        displayLayer.videoGravity = .resizeAspect
    }
}

/// Picture in Picture controller for `MPVEngine` using `AVSampleBufferDisplayLayer` (section 6.6).
/// Receives `CVPixelBuffer` frames after `glFinish()` from `MetalFXRenderer`, copies into a small
/// `32BGRA` ring (converting HDR `64RGBAHalf` cleanly via `CIContext`), and keeps a live frame primed
/// so swiping Home automatically starts PiP even on MKV/torrent streams.
final class MPVPiPController: NSObject, AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
    let hostView = SampleBufferPiPHostView()

    var onSetPlaying: ((Bool) -> Void)?
    var onSkipBy: ((Double, @escaping () -> Void) -> Void)?
    var onIsPaused: (() -> Bool)?
    var onDuration: (() -> Double?)?

    private let lock = NSLock()
    private var pipController: AVPictureInPictureController?
    private let ciContext: CIContext = {
        if let device = MTLCreateSystemDefaultDevice() {
            return CIContext(mtlDevice: device, options: [.cacheIntermediates: false])
        }
        return CIContext(options: [.useSoftwareRenderer: false])
    }()
    private var ringBuffers: [CVPixelBuffer] = []
    private var ringW = 0
    private var ringH = 0
    private var ringIndex = 0
    private var lastInlineEnqueue: CFTimeInterval = 0
    private var hasSeedFrame = false
    private var activeState = false
    private var startingState = false
    private var loggedFirstFrame = false

    var isPiPActive: Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeState
    }

    var isPiPStarting: Bool {
        lock.lock()
        defer { lock.unlock() }
        return startingState
    }

    var canAutoStartPiP: Bool {
        AVPictureInPictureController.isPictureInPictureSupported() && pipController != nil
    }

    var shouldFeedFrames: Bool {
        lock.lock()
        let active = activeState || startingState
        let seeded = hasSeedFrame
        let last = lastInlineEnqueue
        lock.unlock()
        if active { return true }
        if !seeded { return true }
        return (CACurrentMediaTime() - last) >= 0.5
    }

    override init() {
        super.init()
        guard AVPictureInPictureController.isPictureInPictureSupported() else { return }
        let source = AVPictureInPictureController.ContentSource(
            sampleBufferDisplayLayer: hostView.displayLayer,
            playbackDelegate: self
        )
        let pip = AVPictureInPictureController(contentSource: source)
        pip.canStartPictureInPictureAutomaticallyFromInline = true
        pip.delegate = self
        self.pipController = pip
    }

    func togglePiP() {
        DispatchQueue.main.async { [weak self] in
            guard let self, let pip = self.pipController else {
                print("[mpv-pip] PiP controller unavailable")
                return
            }
            if pip.isPictureInPictureActive {
                pip.stopPictureInPicture()
            } else if pip.isPictureInPicturePossible {
                pip.startPictureInPicture()
            } else {
                print("[mpv-pip] PiP not possible yet (seeded=\(self.hasSeedFrame))")
            }
        }
    }

    func updatePlaybackState() {
        DispatchQueue.main.async { [weak self] in
            self?.pipController?.invalidatePlaybackState()
        }
    }

    func reset() {
        lock.lock()
        hasSeedFrame = false
        lastInlineEnqueue = 0
        loggedFirstFrame = false
        lock.unlock()
        DispatchQueue.main.async { [weak self] in
            self?.hostView.displayLayer.sampleBufferRenderer.flush(removingDisplayedImage: true, completionHandler: nil)
            self?.pipController?.invalidatePlaybackState()
        }
    }

    func pushPixelBuffer(_ src: CVPixelBuffer, timeSeconds: Double, isHDR: Bool) {
        let now = CACurrentMediaTime()
        lock.lock()
        let active = activeState || startingState
        let seeded = hasSeedFrame
        if !active && seeded && (now - lastInlineEnqueue) < 0.5 {
            lock.unlock()
            return
        }
        lastInlineEnqueue = now
        lock.unlock()

        let srcW = CVPixelBufferGetWidth(src)
        let srcH = CVPixelBufferGetHeight(src)
        guard srcW >= 2, srcH >= 2 else { return }

        // Cap PiP frame size at 1280px wide to keep copying fast and memory light.
        let scale = min(1.0, 1280.0 / Double(srcW))
        let dstW = max(2, Int((Double(srcW) * scale).rounded()) & ~1)
        let dstH = max(2, Int((Double(srcH) * scale).rounded()) & ~1)

        guard let dst = nextRingBuffer(width: dstW, height: dstH) else { return }
        let inputImage = CIImage(cvPixelBuffer: src)
        let transformed: CIImage
        if dstW != srcW || dstH != srcH {
            transformed = inputImage.transformed(by: CGAffineTransform(
                scaleX: CGFloat(dstW) / CGFloat(srcW),
                y: CGFloat(dstH) / CGFloat(srcH)
            ))
        } else {
            transformed = inputImage
        }
        let targetCS = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        ciContext.render(transformed, to: dst, bounds: CGRect(x: 0, y: 0, width: dstW, height: dstH), colorSpace: targetCS)

        guard let sampleBuffer = Self.makeSampleBuffer(from: dst, ptsSeconds: max(0, timeSeconds)) else { return }

        lock.lock()
        hasSeedFrame = true
        let first = !loggedFirstFrame
        loggedFirstFrame = true
        lock.unlock()

        if first {
            print("[mpv-pip] primed first sample buffer \(dstW)x\(dstH) hdr=\(isHDR)")
        }

        let renderer = hostView.displayLayer.sampleBufferRenderer
        if renderer.status == .failed {
            renderer.flush()
        }
        renderer.enqueue(sampleBuffer)
        if first {
            updatePlaybackState()
        }
    }

    private func nextRingBuffer(width: Int, height: Int) -> CVPixelBuffer? {
        if ringBuffers.count != 2 || ringW != width || ringH != height {
            ringBuffers.removeAll()
            ringW = width
            ringH = height
            let attrs: [CFString: Any] = [
                kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey: width,
                kCVPixelBufferHeightKey: height,
                kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
                kCVPixelBufferMetalCompatibilityKey: true,
            ]
            for _ in 0..<2 {
                var pb: CVPixelBuffer?
                guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &pb) == kCVReturnSuccess,
                      let pb else {
                    ringBuffers.removeAll()
                    return nil
                }
                ringBuffers.append(pb)
            }
        }
        let pb = ringBuffers[ringIndex % ringBuffers.count]
        ringIndex &+= 1
        return pb
    }

    private static func makeSampleBuffer(from pixelBuffer: CVPixelBuffer, ptsSeconds: Double) -> CMSampleBuffer? {
        var fmt: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescriptionOut: &fmt
        ) == noErr, let fmt else {
            return nil
        }
        var timing = CMSampleTimingInfo(
            duration: .invalid,
            presentationTimeStamp: CMTime(seconds: ptsSeconds, preferredTimescale: 600),
            decodeTimeStamp: .invalid
        )
        var sb: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(
            allocator: kCFAllocatorDefault,
            imageBuffer: pixelBuffer,
            formatDescription: fmt,
            sampleTiming: &timing,
            sampleBufferOut: &sb
        ) == noErr, let sb else {
            return nil
        }
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: true) as? [NSMutableDictionary],
           let dict = attachments.first {
            dict[kCMSampleAttachmentKey_DisplayImmediately as NSString] = kCFBooleanTrue
        }
        return sb
    }

    // MARK: - AVPictureInPictureControllerDelegate

    func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        lock.lock()
        startingState = true
        lock.unlock()
        print("[mpv-pip] willStart")
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        lock.lock()
        startingState = false
        activeState = true
        lock.unlock()
        print("[mpv-pip] didStart")
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        lock.lock()
        startingState = false
        activeState = false
        lock.unlock()
        print("[mpv-pip] failedToStart: \(error.localizedDescription)")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        lock.lock()
        startingState = false
        activeState = false
        lock.unlock()
        print("[mpv-pip] didStop")
    }

    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(true)
    }

    // MARK: - AVPictureInPictureSampleBufferPlaybackDelegate

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, setPlaying playing: Bool) {
        onSetPlaying?(playing)
        updatePlaybackState()
    }

    func pictureInPictureControllerTimeRangeForPlayback(_ pictureInPictureController: AVPictureInPictureController) -> CMTimeRange {
        guard let dur = onDuration?(), dur.isFinite, dur > 0 else {
            return CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity)
        }
        return CMTimeRange(start: .zero, duration: CMTime(seconds: dur, preferredTimescale: 600))
    }

    func pictureInPictureControllerIsPlaybackPaused(_ pictureInPictureController: AVPictureInPictureController) -> Bool {
        onIsPaused?() ?? true
    }

    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        didTransitionToRenderSize newRenderSize: CMVideoDimensions
    ) {
        // Rendered frames scale automatically with videoGravity = .resizeAspect.
    }

    func pictureInPictureController(
        _ pictureInPictureController: AVPictureInPictureController,
        skipByInterval skipInterval: CMTime,
        completion completionHandler: @escaping () -> Void
    ) {
        let secs = skipInterval.seconds
        if let onSkipBy, secs.isFinite, abs(secs) > 0.1 {
            onSkipBy(secs, completionHandler)
        } else {
            completionHandler()
        }
    }
}
