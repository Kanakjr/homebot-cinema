import UIKit
import XCTest
@testable import HomeBotCinema

/// Direct port of tests in `desktop/src-tauri/src/nowplaying.rs`.
final class NowPlayingTests: XCTestCase {
    private func show(_ action: NowPlayingAction?, file: StaticString = #filePath, line: UInt = #line) -> NowPlayingInfo {
        guard case .show(let info)? = action else {
            XCTFail("expected .show, got \(String(describing: action))", file: file, line: line)
            return NowPlayingInfo(title: "", artist: nil, duration: nil, elapsed: 0, rate: 0, playing: false)
        }
        return info
    }

    private func startPlaying(_ t: inout NowPlayingTracker) -> NowPlayingInfo {
        XCTAssertNil(t.prop(name: "pause", value: false, now: 0.0))
        XCTAssertNil(t.prop(name: "path", value: "https://h/stream", now: 0.0))
        XCTAssertNil(t.prop(name: "duration", value: 1200.0, now: 0.0))
        return show(t.prop(name: "time-pos", value: 0.0, now: 0.0))
    }

    func testShownOncePlaybackStartsThenOnlyOnChanges() {
        var t = NowPlayingTracker()
        let i = startPlaying(&t)
        XCTAssertEqual(i, NowPlayingInfo(title: "", artist: nil, duration: 1200.0, elapsed: 0.0, rate: 1.0, playing: true))

        for s in 1..<20 {
            XCTAssertNil(t.prop(name: "time-pos", value: Double(s) * 0.5, now: Double(s) * 0.5))
        }
        let paused = show(t.prop(name: "pause", value: true, now: 10.0))
        XCTAssertEqual(paused.playing, false)
        XCTAssertEqual(paused.rate, 0.0)
        XCTAssertEqual(paused.elapsed, 9.5)

        XCTAssertNil(t.prop(name: "time-pos", value: 9.5, now: 30.0))
        let resumed = show(t.prop(name: "pause", value: false, now: 31.0))
        XCTAssertEqual(resumed.playing, true)
        XCTAssertEqual(resumed.rate, 1.0)
    }

    func testSeeksAndStallsAreResent() {
        var t = NowPlayingTracker()
        _ = startPlaying(&t)
        XCTAssertNil(t.prop(name: "time-pos", value: 5.0, now: 5.0))
        XCTAssertEqual(show(t.prop(name: "time-pos", value: 65.0, now: 5.2)).elapsed, 65.0)
        XCTAssertNil(t.prop(name: "time-pos", value: 65.5, now: 6.0))
        XCTAssertEqual(show(t.prop(name: "time-pos", value: 65.6, now: 7.5)).elapsed, 65.6)

        let buf = show(t.prop(name: "paused-for-cache", value: true, now: 8.0))
        XCTAssertEqual(buf.playing, false)
        XCTAssertEqual(buf.rate, 0.0)

        _ = t.prop(name: "paused-for-cache", value: false, now: 9.0)
        XCTAssertEqual(show(t.prop(name: "speed", value: 1.5, now: 9.0)).rate, 1.5)
    }

    func testTitleFromPageAndKeptAcrossFiles() {
        var t = NowPlayingTracker()
        XCTAssertNil(t.metadata(["title": "Pilot (1x1)", "artist": "The Show"], now: 0.0))
        let i = startPlaying(&t)
        XCTAssertEqual(i.title, "Pilot (1x1)")
        XCTAssertEqual(i.artist, "The Show")

        let movie = show(t.metadata(["title": "A Movie"], now: 2.0))
        XCTAssertEqual(movie.title, "A Movie")
        XCTAssertNil(movie.artist)
        XCTAssertNil(t.metadata(["title": "  "], now: 3.0))

        XCTAssertEqual(t.prop(name: "path", value: nil, now: 4.0), .clear)
        _ = t.prop(name: "path", value: "https://h/next", now: 5.0)
        XCTAssertEqual(show(t.prop(name: "time-pos", value: 0.0, now: 6.0)).title, "A Movie")
    }

    func testClearedWhenPlaybackStops() {
        var t = NowPlayingTracker()
        _ = startPlaying(&t)
        XCTAssertTrue(t.isShown)
        XCTAssertNil(t.prop(name: "time-pos", value: nil, now: 3.0))
        XCTAssertNil(t.prop(name: "duration", value: nil, now: 3.0))
        XCTAssertEqual(t.prop(name: "path", value: nil, now: 3.0), .clear)
        XCTAssertFalse(t.isShown)
        XCTAssertNil(t.prop(name: "pause", value: true, now: 4.0))
        XCTAssertNil(t.prop(name: "path", value: nil, now: 4.0))
        XCTAssertNil(t.prop(name: "path", value: "https://h/other", now: 5.0))
        XCTAssertNil(t.prop(name: "pause", value: false, now: 5.0))
        XCTAssertFalse(t.isShown)
    }

    func testLiveStreamsHaveNoDuration() {
        var t = NowPlayingTracker()
        _ = t.prop(name: "path", value: "https://h/live", now: 0.0)
        let i = show(t.prop(name: "time-pos", value: 12.0, now: 0.0))
        XCTAssertNil(i.duration)
        XCTAssertNil(t.prop(name: "duration", value: 0.0, now: 1.0))
    }

    func testCommands() {
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 3, value: 0)?.route, .page("play-pause"))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 1, value: 0)?.route, .page("play"))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 2, value: 0)?.route, .page("pause"))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 4, value: 0)?.route, .page("next-track"))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 5, value: 10)?.route, .mpvSeek(value: 10, relative: true))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 6, value: 10)?.route, .mpvSeek(value: -10, relative: true))
        XCTAssertEqual(NowPlayingCommand.fromRaw(cmd: 7, value: 754.5)?.route, .mpvSeek(value: 754.5, relative: false))
        XCTAssertNil(NowPlayingCommand.fromRaw(cmd: 7, value: .nan))
        XCTAssertNil(NowPlayingCommand.fromRaw(cmd: 7, value: -1))
        XCTAssertNil(NowPlayingCommand.fromRaw(cmd: 5, value: 0))
        XCTAssertNil(NowPlayingCommand.fromRaw(cmd: 99, value: 0))
    }

    func testPrepareArtworkImageProducesOpaqueSquare() {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = false
        let wideLogo = UIGraphicsImageRenderer(size: CGSize(width: 800, height: 200), format: format).image { ctx in
            UIColor.clear.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 800, height: 200))
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 200, y: 40, width: 400, height: 120))
        }
        let preparedLogo = NowPlaying.prepareArtworkImage(wideLogo, targetSize: 256)
        XCTAssertEqual(preparedLogo.size.width, 256)
        XCTAssertEqual(preparedLogo.size.height, 256)
        XCTAssertEqual(preparedLogo.cgImage?.alphaInfo, .noneSkipFirst)

        let still = UIGraphicsImageRenderer(size: CGSize(width: 1280, height: 720), format: format).image { ctx in
            UIColor.blue.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 1280, height: 720))
        }
        let preparedStill = NowPlaying.prepareArtworkImage(still, targetSize: 256)
        XCTAssertEqual(preparedStill.size.width, 256)
        XCTAssertEqual(preparedStill.size.height, 256)
    }
}
