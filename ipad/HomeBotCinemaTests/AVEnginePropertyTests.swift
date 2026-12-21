import UIKit
import XCTest
@testable import HomeBotCinema

private final class FakeAVBacking: AVPlayerBacking {
    let view = UIView()
    var isExternalPlaybackActive = false
    var isPiPActive = false
    var isPiPStarting = false
    var canTogglePiP = true
    var onEvent: ((AVBackingEvent) -> Void)?

    var loadedURL: URL?
    var loadedHeaders: [String: String] = [:]
    var loadedStartAt: Double?
    var played = false
    var paused = false
    var stopped = false
    var seekTargets: [Double] = []
    var lastRate: Double?
    var lastVolume: Float?
    var lastMuted: Bool?
    var selectedAudioID: Int?
    var selectedSubID: Int?
    var pipToggleCount = 0

    func load(url: URL, headers: [String: String], startAt: Double?) {
        loadedURL = url
        loadedHeaders = headers
        loadedStartAt = startAt
    }

    func stop() { stopped = true }
    func play() { played = true; paused = false }
    func pause() { paused = true; played = false }

    func seek(to seconds: Double, completion: @escaping (Bool) -> Void) {
        seekTargets.append(seconds)
        completion(true)
    }

    func setRate(_ rate: Double) { lastRate = rate }
    func setVolume(_ volume: Float) { lastVolume = volume }
    func setMuted(_ muted: Bool) { lastMuted = muted }
    func selectAudio(id: Int?) { selectedAudioID = id }
    func selectSub(id: Int?) { selectedSubID = id }
    func togglePiP() { pipToggleCount += 1 }
}

final class AVEnginePropertyTests: XCTestCase {
    func testEmulatesMPVVersionAndCorePlaybackProperties() throws {
        let fake = FakeAVBacking()
        let engine = AVEngine(backing: fake, readyTimeoutSeconds: 0)
        var props: [String: Any?] = [:]
        var ended: [EndReason] = []
        engine.onProperty = { name, value in props[name] = value }
        engine.onEnded = { ended.append($0) }

        engine.observe("mpv-version")
        XCTAssertEqual(props["mpv-version"] as? String, "0.40.0")

        let url = URL(string: "https://cinema.example.com/api/downloads/stream/lf_7/video.mp4/?direct=1")!
        try engine.load(url: url, headers: ["Cookie": "CF_Authorization=tok"], startAt: 42)
        XCTAssertEqual(fake.loadedURL, url)
        XCTAssertEqual(fake.loadedStartAt, 42)
        XCTAssertEqual(fake.loadedHeaders["Cookie"], "CF_Authorization=tok")
        XCTAssertEqual(props["path"] as? String, url.absoluteString)
        XCTAssertEqual(props["paused-for-cache"] as? Bool, true)

        fake.onEvent?(.readyToPlay(
            duration: 1800,
            width: 3840,
            height: 2160,
            audioTracks: [
                AVTrackOption(id: 1, type: "audio", lang: "eng", title: "English", codec: "eac3", isDefault: true, isSelected: true),
                AVTrackOption(id: 2, type: "audio", lang: "jpn", title: "Japanese", codec: "aac", isDefault: false, isSelected: false),
            ],
            subTracks: [
                AVTrackOption(id: 1, type: "sub", lang: "eng", title: "English", codec: "mov_text", isDefault: false, isSelected: false),
            ]
        ))

        XCTAssertEqual(props["duration"] as? Double, 1800)
        XCTAssertEqual(props["paused-for-cache"] as? Bool, false)
        let vparams = props["video-params"] as? [String: Int]
        XCTAssertEqual(vparams?["w"], 3840)
        XCTAssertEqual(vparams?["h"], 2160)
        XCTAssertEqual(props["aid"] as? Int, 1)
        XCTAssertEqual(props["sid"] as? String, "no")

        let tracks = props["track-list"] as? [[String: Any]] ?? []
        XCTAssertEqual(tracks.count, 3)
        XCTAssertEqual(tracks[0]["id"] as? Int, 1)
        XCTAssertEqual(tracks[0]["type"] as? String, "audio")
        XCTAssertEqual(tracks[2]["id"] as? Int, 1)
        XCTAssertEqual(tracks[2]["type"] as? String, "sub")

        // Time update + buffered range
        fake.onEvent?(.timeUpdate(position: 120.5, bufferedEnd: 195.0))
        XCTAssertEqual(props["time-pos"] as? Double, 120.5)
        XCTAssertEqual(props["demuxer-cache-time"] as? Double, 195.0)

        // Control setters
        engine.setProperty("pause", true)
        XCTAssertTrue(fake.paused)
        XCTAssertEqual(props["pause"] as? Bool, true)

        engine.setProperty("pause", false)
        XCTAssertTrue(fake.played)

        engine.setProperty("speed", 1.5)
        XCTAssertEqual(fake.lastRate, 1.5)
        XCTAssertEqual(props["speed"] as? Double, 1.5)

        engine.setProperty("volume", 65)
        XCTAssertEqual(fake.lastVolume ?? 0, 0.65, accuracy: 0.001)
        XCTAssertEqual(props["volume"] as? Double, 65)

        engine.setProperty("mute", true)
        XCTAssertEqual(fake.lastMuted, true)
        XCTAssertEqual(props["mute"] as? Bool, true)

        engine.setProperty("time-pos", 300)
        XCTAssertEqual(fake.seekTargets, [300])
        XCTAssertEqual(props["seeking"] as? Bool, false)
        XCTAssertEqual(props["time-pos"] as? Double, 300)

        engine.setProperty("aid", 2)
        XCTAssertEqual(fake.selectedAudioID, 2)
        XCTAssertEqual(props["aid"] as? Int, 2)

        engine.setProperty("sid", 1)
        XCTAssertEqual(fake.selectedSubID, 1)
        XCTAssertEqual(props["sid"] as? Int, 1)

        engine.setProperty("sid", "no")
        XCTAssertNil(fake.selectedSubID)
        XCTAssertEqual(props["sid"] as? String, "no")

        fake.onEvent?(.eof)
        XCTAssertEqual(props["eof-reached"] as? Bool, true)
        XCTAssertEqual(ended, [.eof])
    }

    func testStartOptionCommandAndStopClearing() {
        let fake = FakeAVBacking()
        let engine = AVEngine(backing: fake, readyTimeoutSeconds: 0)
        var ended: [EndReason] = []
        var props: [String: Any?] = [:]
        engine.onProperty = { name, value in props[name] = value }
        engine.onEnded = { ended.append($0) }

        engine.command(["loadfile", "https://cinema.example.com/movie.mp4", "replace", "-1", "start=+95"])
        XCTAssertEqual(fake.loadedStartAt, 95)

        engine.stop()
        XCTAssertTrue(fake.stopped)
        XCTAssertNil(props["path"] ?? nil)
        XCTAssertEqual(ended, [.stop])
    }

    func testFallbackTriggersOnceBeforeReady() throws {
        let fake = FakeAVBacking()
        let engine = AVEngine(backing: fake, readyTimeoutSeconds: 0)
        var fallbacks: [(URL, Double?)] = []
        engine.onFallbackToMPV = { url, pos in fallbacks.append((url, pos)) }

        let url = URL(string: "https://cinema.example.com/api/downloads/stream/lf_9/video.mp4/?direct=1")!
        try engine.load(url: url, headers: [:], startAt: 15)
        fake.onEvent?(.failed(code: -1, message: "unsupported codec"))
        fake.onEvent?(.failed(code: -1, message: "duplicate"))
        XCTAssertEqual(fallbacks.count, 1)
        XCTAssertEqual(fallbacks.first?.0, url)
        XCTAssertEqual(fallbacks.first?.1, 15)
    }

    func testMakeCookiesScopesStrictlyToHostAndSecureFlag() {
        let httpsURL = URL(string: "https://cinema.example.com/api/downloads/stream/lf_1")!
        let secureCookies = SystemAVPlayerBacking.makeCookies(fromHeader: "CF_Authorization=abc=123; other=val", for: httpsURL)
        XCTAssertEqual(secureCookies.count, 2)
        XCTAssertEqual(secureCookies[0].name, "CF_Authorization")
        XCTAssertEqual(secureCookies[0].value, "abc=123")
        XCTAssertEqual(secureCookies[0].domain, "cinema.example.com")
        XCTAssertTrue(secureCookies[0].isSecure)

        let httpURL = URL(string: "http://cinema.local:3002/api/downloads/stream/lf_1")!
        let localCookies = SystemAVPlayerBacking.makeCookies(fromHeader: "CF_Authorization=xyz", for: httpURL)
        XCTAssertEqual(localCookies.first?.domain, "cinema.local")
        XCTAssertFalse(localCookies.first?.isSecure ?? true)
    }
}
