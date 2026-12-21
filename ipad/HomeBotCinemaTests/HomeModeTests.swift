import XCTest
@testable import HomeBotCinema

/// Port of all unit tests in `desktop/src-tauri/src/home.rs` (section 4.4).
final class HomeModeTests: XCTestCase {
    private let tick: TimeInterval = 3.0

    func testSingleSlowProbesNeverLeaveLocal() {
        var h = HomeMode.Health()
        var now: TimeInterval = 100.0
        for up in [true, false, true, false, false, true, false, true, true, false, false, true] {
            XCTAssertFalse(h.localProbe(up: up, now: now), "left local on a short blip")
            now += tick
        }
    }

    func testServerThatStaysDownIsLeft() {
        var h = HomeMode.Health()
        let now: TimeInterval = 100.0
        XCTAssertFalse(h.localProbe(up: false, now: now))
        XCTAssertFalse(h.localProbe(up: false, now: now + tick))
        XCTAssertTrue(h.localProbe(up: false, now: now + tick * 2))
    }

    func testComingBackWaitsForSteadyProbesAndCooldown() {
        var h = HomeMode.Health()
        let t0: TimeInterval = 100.0

        // Never left: two good probes in a row are enough.
        XCTAssertFalse(h.publicProbe(up: true, now: t0))
        XCTAssertTrue(h.publicProbe(up: true, now: t0 + tick))

        // A failed probe resets the streak.
        XCTAssertFalse(h.publicProbe(up: false, now: t0 + tick * 2))
        XCTAssertFalse(h.publicProbe(up: true, now: t0 + tick * 3))
        XCTAssertTrue(h.publicProbe(up: true, now: t0 + tick * 4))

        // After a fallback: wait until cooldown expires even if probes are good.
        h.leftLocal(now: t0)
        XCTAssertFalse(h.publicProbe(up: true, now: t0 + tick))
        XCTAssertFalse(h.publicProbe(up: true, now: t0 + tick * 2))
        XCTAssertFalse(h.publicProbe(up: true, now: t0 + HomeMode.firstCooldown - tick))
        XCTAssertTrue(h.publicProbe(up: true, now: t0 + HomeMode.firstCooldown))
    }

    func testCooldownGrowsWhileFlappingAndResetsWhenStable() {
        var h = HomeMode.Health()
        var now: TimeInterval = 100.0
        var holds: [TimeInterval] = []
        for _ in 0..<8 {
            h.leftLocal(now: now)
            holds.append((h.holdUntil ?? now) - now)
            now += HomeMode.maxCooldown
            _ = h.localProbe(up: true, now: now)
        }
        XCTAssertEqual(holds[0], HomeMode.firstCooldown)
        XCTAssertEqual(holds[1], HomeMode.firstCooldown * 2)
        XCTAssertEqual(holds[2], HomeMode.firstCooldown * 4)
        XCTAssertEqual(holds.last, HomeMode.maxCooldown)

        // A long stable stretch on local resets cooldown to firstCooldown.
        _ = h.localProbe(up: true, now: now + HomeMode.stableReset)
        h.leftLocal(now: now + HomeMode.stableReset)
        XCTAssertEqual((h.holdUntil ?? 0) - (now + HomeMode.stableReset), HomeMode.firstCooldown)
    }

    func testSwitchesKeepThePage() {
        let pub = URL(string: "https://cinema.example.com")!
        let loc = URL(string: "http://localhost:3002")!

        let lib = URL(string: "https://cinema.example.com/#/library?sort=lastwatched")!
        XCTAssertEqual(
            HomeMode.samePageAt(origin: loc, current: lib).absoluteString,
            "http://localhost:3002/#/library?sort=lastwatched"
        )

        let srv = URL(string: "http://localhost:3002/?x=1#/server/42")!
        XCTAssertEqual(
            HomeMode.samePageAt(origin: pub, current: srv).absoluteString,
            "https://cinema.example.com/?x=1#/server/42"
        )

        // Cloudflare edge pages never move to the local origin.
        let cf = URL(string: "https://cinema.example.com/cdn-cgi/access/authorized?token=t#/library")!
        XCTAssertEqual(
            HomeMode.samePageAt(origin: loc, current: cf).absoluteString,
            "http://localhost:3002/"
        )
    }

    func testInjectCookieJSIsJSONEscaped() {
        let js = HomeMode.injectCookieJS(token: "abc\"def\nghi", ttl: 3600)
        XCTAssertNotNil(js)
        XCTAssertTrue(js!.hasPrefix("document.cookie=\"CF_Authorization="))
        XCTAssertFalse(js!.contains("\n"))
        XCTAssertTrue(js!.contains("\\\"def\\nghi"))
    }
}
