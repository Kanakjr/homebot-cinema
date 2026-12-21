import XCTest
import UIKit
@testable import HomeBotCinema

private final class FakeEngine: PlayerEngine {
    let layerView = UIView()
    var isPlaying = false
    var onProperty: ((String, Any?) -> Void)?
    var onEnded: ((EndReason) -> Void)?

    var setProps: [(String, String)] = []
    var observed: [String] = []
    var stopCount = 0
    var loaded: [(URL, [String: String], Double?)] = []

    func load(url: URL, headers: [String: String], startAt: Double?) throws {
        loaded.append((url, headers, startAt))
    }
    func stop() { stopCount += 1 }
    func setProperty(_ name: String, _ value: Any) {
        setProps.append((name, ShellBridge.toMPVString(value)))
    }
    func observe(_ name: String) { observed.append(name) }
    func command(_ args: [String]) {}
}

final class ShellBridgeTests: XCTestCase {
    func testRefusedCommands() {
        XCTAssertEqual(ShellBridge.validateCommand(["stop"]), ["stop"])
        XCTAssertNil(ShellBridge.validateCommand(["stop", "extra"]))
        XCTAssertNil(ShellBridge.validateCommand(["run", "/bin/sh"]))
        XCTAssertNil(ShellBridge.validateCommand(["subprocess", "ls"]))

        // Refused loadfile schemes & extra args
        XCTAssertNil(ShellBridge.validateCommand(["loadfile", "file:///etc/passwd"]))
        XCTAssertNil(ShellBridge.validateCommand(["loadfile", "javascript:alert(1)"]))
        XCTAssertNil(ShellBridge.validateCommand(["loadfile", "https://h/a.mp4", "replace", "evil=1"]))
        XCTAssertNil(ShellBridge.validateCommand(["loadfile", "https://h/a.mp4", "replace", "-1", "start=+10", "extra"]))
        XCTAssertNil(ShellBridge.validateCommand(["loadfile", "https://h/a.mp4", "start=+abc"]))

        // Allowed loadfile forms
        XCTAssertNotNil(ShellBridge.validateCommand(["loadfile", "https://h/a.mp4"]))
        XCTAssertNotNil(ShellBridge.validateCommand(["loadfile", "http://192.168.1.2:3002/x.mkv", "replace", "-1", "start=+120"]))
    }

    func testDirectPlayRewrite() {
        let page = URL(string: "https://cinema.example.com/#/player/1")!
        XCTAssertEqual(
            ShellBridge.directPlayURL("https://cinema.example.com/api/downloads/stream/lf_7/video.mp4", pageURL: page),
            "https://cinema.example.com/api/downloads/stream/lf_7/video.mp4/?direct=1"
        )
        // Existing direct query left untouched
        XCTAssertEqual(
            ShellBridge.directPlayURL("https://cinema.example.com/api/downloads/stream/lf_7/video.mp4/?direct=1", pageURL: page),
            "https://cinema.example.com/api/downloads/stream/lf_7/video.mp4/?direct=1"
        )
        // Other origin untouched
        XCTAssertEqual(
            ShellBridge.directPlayURL("https://other.example.com/api/downloads/stream/lf_7/video.mp4", pageURL: page),
            "https://other.example.com/api/downloads/stream/lf_7/video.mp4"
        )
    }

    func testCookieSameOriginOnly() {
        let page = URL(string: "https://cinema.example.com/")!
        XCTAssertTrue(ShellBridge.shouldAttachCookie(streamURL: URL(string: "https://cinema.example.com/api/downloads/stream/lf_1/video.mp4/?direct=1")!, pageURL: page))
        XCTAssertFalse(ShellBridge.shouldAttachCookie(streamURL: URL(string: "https://cdn.other.com/video.mp4")!, pageURL: page))
        XCTAssertFalse(ShellBridge.shouldAttachCookie(streamURL: URL(string: "http://cinema.example.com/api/downloads/stream/lf_1/video.mp4")!, pageURL: page))
    }

    func testAllowedPropsAllowList() {
        let engine = FakeEngine()
        let bridge = ShellBridge(engine: engine)
        let page = URL(string: "https://cinema.example.com/")!

        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["pause",true]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["http-header-fields","Cookie: bad"]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["log-file","/tmp/leak"]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["vo","gpu"]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["osc",false]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["hwdec","auto-copy"]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["hwdec","no"]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["speed",1]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["panscan",0]]}"#, pageURL: page)
        bridge.handle(rawMessage: #"{"id":0,"type":6,"args":["mpv-set-prop",["pause",false]]}"#, pageURL: page)

        XCTAssertEqual(engine.setProps.count, 6)
        XCTAssertEqual(engine.setProps[0].0, "pause")
        XCTAssertEqual(engine.setProps[0].1, "yes")
        XCTAssertEqual(engine.setProps[1].0, "hwdec")
        XCTAssertEqual(engine.setProps[1].1, "videotoolbox")
        XCTAssertEqual(engine.setProps[2].0, "hwdec")
        XCTAssertEqual(engine.setProps[2].1, "no")
        XCTAssertEqual(engine.setProps[3].0, "speed")
        XCTAssertEqual(engine.setProps[3].1, "1")
        XCTAssertEqual(engine.setProps[4].0, "panscan")
        XCTAssertEqual(engine.setProps[4].1, "0")
        XCTAssertEqual(engine.setProps[5].0, "pause")
        XCTAssertEqual(engine.setProps[5].1, "no")
    }

    func testRedactAndCleanVersion() {
        XCTAssertEqual(
            ShellBridge.redact(["loadfile", "https://cinema.example.com/api/downloads/stream/lf_1/video.mp4/?exp=1&sig=secret", "replace"]),
            "loadfile https://cinema.example.com/… replace"
        )
        XCTAssertEqual(MPVEngine.cleanVersion("mpv v0.42.0-dirty"), "0.42.0")
        XCTAssertEqual(MPVEngine.cleanVersion("0.39.1"), "0.39.1")
    }

    func testUnitDoubleClamping() {
        XCTAssertEqual(ShellBridge.unitDouble(-0.5), 0.0)
        XCTAssertEqual(ShellBridge.unitDouble(0.42), 0.42)
        XCTAssertEqual(ShellBridge.unitDouble(1.8), 1.0)
        XCTAssertNil(ShellBridge.unitDouble(Double.nan))
        XCTAssertNil(ShellBridge.unitDouble(true))
        XCTAssertNil(ShellBridge.unitDouble("0.5"))
    }

    func testPropertyCoalescerTrailingEdge() {
        var now: TimeInterval = 10.0
        let c = PropertyCoalescer(interval: 0.25, clock: { now })

        // First update emits immediately
        let first = c.push(name: "time-pos", value: 1.0)
        XCTAssertEqual(first.count, 1)
        XCTAssertEqual(first[0].1 as? Double, 1.0)

        // Updates inside 250 ms coalesce to latest value
        now = 10.05
        XCTAssertTrue(c.push(name: "time-pos", value: 2.0).isEmpty)
        now = 10.15
        XCTAssertTrue(c.push(name: "time-pos", value: 3.5).isEmpty)
        XCTAssertTrue(c.flushDue().isEmpty)

        // Non-coalesced property emits immediately
        let imm = c.push(name: "pause", value: true)
        XCTAssertEqual(imm.count, 1)
        XCTAssertEqual(imm[0].0, "pause")

        // After 250 ms trailing edge delivers latest (3.5)
        now = 10.26
        let flushed = c.flushDue()
        XCTAssertEqual(flushed.count, 1)
        XCTAssertEqual(flushed[0].0, "time-pos")
        XCTAssertEqual(flushed[0].1 as? Double, 3.5)
    }
}
