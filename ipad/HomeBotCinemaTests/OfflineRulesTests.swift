import Foundation
import XCTest
@testable import HomeBotCinema

/// Port of all unit tests in `desktop/src-tauri/src/offline.rs` plus the Range append helper (Phase 3).
final class OfflineRulesTests: XCTestCase {
    func testSafeComponent() {
        XCTAssertEqual(OfflineRules.safeComponent("../../etc/passwd", maxChars: 100), "etc passwd")
        XCTAssertEqual(OfflineRules.safeComponent("  .hidden  ", maxChars: 100), "hidden")
        XCTAssertEqual(OfflineRules.safeComponent("A: B / C?", maxChars: 100), "A B C")
        XCTAssertEqual(OfflineRules.safeComponent("", maxChars: 100), "Untitled")
        XCTAssertEqual(OfflineRules.safeComponent("...", maxChars: 100), "Untitled")
        XCTAssertEqual(OfflineRules.safeComponent("x\u{0}y\nz", maxChars: 100), "x y z")
        XCTAssertEqual(OfflineRules.safeComponent("abcdef", maxChars: 3), "abc")
    }

    func testRelativePaths() {
        XCTAssertEqual(
            OfflineRules.relativePath(kind: "movie", title: "Inception", year: 2010, season: nil, name: "Inception.2010.mkv"),
            "Movies/Inception (2010)/Inception.2010.mkv"
        )
        XCTAssertEqual(
            OfflineRules.relativePath(kind: "movie", title: "Up", year: nil, season: nil, name: "up.mp4"),
            "Movies/Up/up.mp4"
        )
        XCTAssertEqual(
            OfflineRules.relativePath(kind: "series", title: "Dark", year: 2017, season: 1, name: "Dark.S01E01.mkv"),
            "TV/Dark/Season 01/Dark.S01E01.mkv"
        )
        XCTAssertEqual(
            OfflineRules.relativePath(kind: "series", title: "Dark", year: nil, season: nil, name: "extra.mkv"),
            "TV/Dark/extra.mkv"
        )
        XCTAssertEqual(
            OfflineRules.relativePath(kind: "movie", title: "../x", year: nil, season: nil, name: "../../y.mkv"),
            "Movies/x/y.mkv"
        )
    }

    func testPageEntriesChecked() {
        let none: (String) -> Bool = { _ in false }
        let ok: [String: Any] = [
            "fileId": 42, "size": 1000, "type": "series", "title": "Dark",
            "name": "Dark.S01E02.mkv", "season": 1, "episode": 2,
            "imdbId": "tt5753856", "poster": "https://images.example.org/p.jpg", "libraryId": 7,
        ]
        guard case .success(let it) = OfflineRules.itemFromPage(ok, pathTaken: none) else {
            return XCTFail("Expected valid entry")
        }
        XCTAssertEqual(it.id, "lf_42")
        XCTAssertEqual(it.path, "TV/Dark/Season 01/Dark.S01E02.mkv")
        XCTAssertEqual(it.state, .queued)
        XCTAssertEqual(it.imdbId, "tt5753856")
        XCTAssertEqual(it.posterUrl, "https://images.example.org/p.jpg")

        XCTAssertNil(try? OfflineRules.itemFromPage(["fileId": "lf_42", "size": 1, "title": "x", "name": "y"], pathTaken: none).get())
        XCTAssertNil(try? OfflineRules.itemFromPage(["fileId": 0, "size": 1, "title": "x", "name": "y"], pathTaken: none).get())
        XCTAssertNil(try? OfflineRules.itemFromPage(["fileId": 1, "size": 0, "title": "x", "name": "y"], pathTaken: none).get())
        XCTAssertNil(try? OfflineRules.itemFromPage(["fileId": 1, "size": 1, "name": "y"], pathTaken: none).get())

        guard case .success(let odd) = OfflineRules.itemFromPage([
            "fileId": 1, "size": 1, "title": "x", "name": "y",
            "imdbId": "javascript:", "poster": "http://192.168.1.1/a.jpg",
        ], pathTaken: none) else {
            return XCTFail("Expected sanitized entry")
        }
        XCTAssertNil(odd.imdbId)
        XCTAssertNil(odd.posterUrl)

        let taken: (String) -> Bool = { $0 == "Movies/x/y" }
        guard case .success(let dup) = OfflineRules.itemFromPage(["fileId": 9, "size": 1, "title": "x", "name": "y"], pathTaken: taken) else {
            return XCTFail("Expected deduplicated entry")
        }
        XCTAssertEqual(dup.path, "Movies/x/9 y")
    }

    func testPostersOnlyFromInternet() {
        XCTAssertTrue(OfflineRules.posterURLOK("https://image.tmdb.org/t/p/w500/a.jpg"))
        XCTAssertFalse(OfflineRules.posterURLOK("http://image.tmdb.org/a.jpg"))
        XCTAssertFalse(OfflineRules.posterURLOK("https://localhost/a.jpg"))
        XCTAssertFalse(OfflineRules.posterURLOK("https://10.0.0.1/a.jpg"))
        XCTAssertFalse(OfflineRules.posterURLOK("https://[::1]/a.jpg"))
        XCTAssertFalse(OfflineRules.posterURLOK("file:///etc/passwd"))
    }

    func testContentRange() {
        let r = OfflineRules.parseContentRange("bytes 100-199/1000")
        XCTAssertEqual(r?.0, 100)
        XCTAssertEqual(r?.1, 1000)
        XCTAssertNil(OfflineRules.parseContentRange("bytes */1000"))
        XCTAssertNil(OfflineRules.parseContentRange("garbage"))
    }

    func testDecideAcceptingAnswers() {
        XCTAssertEqual(OfflineRules.decide(status: 206, offset: 500, expected: 1000, contentRange: "bytes 500-999/1000", contentType: "video/x-matroska", contentLength: 500), .append)
        XCTAssertEqual(OfflineRules.decide(status: 206, offset: 0, expected: 1000, contentRange: "bytes 0-999/1000", contentType: "video/mp4", contentLength: 1000), .fromStart)
        XCTAssertEqual(OfflineRules.decide(status: 200, offset: 500, expected: 1000, contentRange: nil, contentType: "video/mp4", contentLength: 1000), .fromStart)
        XCTAssertEqual(OfflineRules.decide(status: 206, offset: 500, expected: 1000, contentRange: "bytes 500-1199/1200", contentType: nil, contentLength: nil), .restart(1200))
        XCTAssertEqual(OfflineRules.decide(status: 200, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: 900), .restart(900))
        XCTAssertEqual(OfflineRules.decide(status: 416, offset: 1000, expected: 1000, contentRange: "bytes */900", contentType: nil, contentLength: nil), .restart(900))
        XCTAssertEqual(OfflineRules.decide(status: 206, offset: 500, expected: 1000, contentRange: "bytes 0-999/1000", contentType: nil, contentLength: nil), .restart(1000))
        XCTAssertEqual(OfflineRules.decide(status: 302, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: nil), .signin)
        XCTAssertEqual(OfflineRules.decide(status: 401, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: nil), .signin)
        XCTAssertEqual(OfflineRules.decide(status: 403, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: nil), .signin)
        XCTAssertEqual(OfflineRules.decide(status: 200, offset: 0, expected: 1000, contentRange: nil, contentType: "text/html; charset=utf-8", contentLength: 1000), .signin)
        XCTAssertEqual(OfflineRules.decide(status: 404, offset: 0, expected: 1000, contentRange: nil, contentType: "application/json", contentLength: nil), .gone)
        if case .retry = OfflineRules.decide(status: 502, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: nil) {} else {
            XCTFail("Expected retry on 502")
        }
        if case .retry = OfflineRules.decide(status: 206, offset: 0, expected: 1000, contentRange: nil, contentType: nil, contentLength: nil) {} else {
            XCTFail("Expected retry on 206 without Content-Range")
        }
    }

    func testBackoffGrowsAndCaps() {
        XCTAssertEqual(OfflineRules.backoff(1), 2)
        XCTAssertEqual(OfflineRules.backoff(2), 4)
        XCTAssertEqual(OfflineRules.backoff(5), 32)
        XCTAssertEqual(OfflineRules.backoff(6), 60)
        XCTAssertEqual(OfflineRules.backoff(40), 60)
    }

    func testVideoIDs() {
        XCTAssertTrue(OfflineRules.videoIDOK("tt0903747"))
        XCTAssertTrue(OfflineRules.videoIDOK("tt0903747:1:2"))
        XCTAssertFalse(OfflineRules.videoIDOK("tt0903747:1"))
        XCTAssertFalse(OfflineRules.videoIDOK("tt:1:2"))
        XCTAssertFalse(OfflineRules.videoIDOK("tt12/../x"))
        XCTAssertFalse(OfflineRules.videoIDOK("kitsu:1"))
        XCTAssertEqual(OfflineRules.videoIDOf(imdb: "tt1", kind: "series", season: 1, episode: 2), "tt1:1:2")
        XCTAssertNil(OfflineRules.videoIDOf(imdb: "tt1", kind: "series", season: 1, episode: nil))
        XCTAssertEqual(OfflineRules.videoIDOf(imdb: "tt1", kind: "movie", season: nil, episode: nil), "tt1")
        XCTAssertNil(OfflineRules.videoIDOf(imdb: nil, kind: "movie", season: nil, episode: nil))
    }

    func testSubtitleChoicesFromPage() {
        let res = OfflineRules.subsFromPage([
            "subLangs": ["hin", "ENG", "eng", "../x", "e", 5, "spa", "fra", "deu"],
            "subPick": "hin",
        ])
        XCTAssertEqual(res.langs, ["hin", "eng", "spa", "fra"])
        XCTAssertEqual(res.pick, "hin")
        XCTAssertEqual(OfflineRules.subsFromPage(["subPick": "off"]).pick, "off")
        let bad = OfflineRules.subsFromPage(["subPick": "<b>"])
        XCTAssertEqual(bad.langs, [])
        XCTAssertNil(bad.pick)
    }

    private func makeWaiting(_ vid: String) -> OfflineItem {
        try! OfflineRules.waitingFromPage([
            "server": true, "videoId": vid, "title": "Dark", "year": 2017,
            "subLangs": ["hin", "eng"], "subPick": "hin", "poster": "https://images.example.org/p.jpg",
        ]).get()
    }

    private func libraryEntry(_ fileId: Int) -> [String: Any] {
        [
            "fileId": fileId, "size": 1000, "type": "series", "title": "Dark",
            "name": "Dark.S01E02.mkv", "season": 1, "episode": 2,
            "imdbId": "tt5753856", "libraryId": 7,
        ]
    }

    func testWaitingEntriesAndPlacement() {
        let w = makeWaiting("tt5753856:1:2")
        XCTAssertEqual(w.id, "wv_tt5753856_1_2")
        XCTAssertEqual(w.state, .waiting)
        XCTAssertEqual(w.fileId, 0)
        XCTAssertEqual(w.kind, "series")
        XCTAssertEqual(w.season, 1)
        XCTAssertEqual(w.episode, 2)
        XCTAssertEqual(w.imdbId, "tt5753856")
        XCTAssertEqual(w.path, "")

        let m = try! OfflineRules.waitingFromPage(["videoId": "tt1375666", "title": "Inception"]).get()
        XCTAssertEqual(m.kind, "movie")
        XCTAssertNil(m.season)
        XCTAssertNil(try? OfflineRules.waitingFromPage(["videoId": "tt1:1", "title": "x"]).get())
        XCTAssertNil(try? OfflineRules.waitingFromPage(["videoId": "tt1"]).get())

        var items = [makeWaiting("tt5753856:1:1"), makeWaiting("tt5753856:1:2"), makeWaiting("tt5753856:1:3")]
        items[1].poster = "imdb-tt5753856.jpg"
        items[1].addedAt = 5
        let lf = try! OfflineRules.itemFromPage(libraryEntry(42), pathTaken: { _ in false }).get()
        XCTAssertTrue(OfflineRules.place(items: &items, newItem: lf))
        XCTAssertEqual(items.count, 3)
        XCTAssertEqual(items[1].id, "lf_42")
        XCTAssertEqual(items[1].state, .queued)
        XCTAssertEqual(items[1].subLangs, ["hin", "eng"])
        XCTAssertEqual(items[1].subPick, "hin")
        XCTAssertEqual(items[1].poster, "imdb-tt5753856.jpg")
        XCTAssertEqual(items[1].addedAt, 5)

        XCTAssertFalse(OfflineRules.place(items: &items, newItem: lf))
        items.append(makeWaiting("tt5753856:1:2"))
        XCTAssertFalse(OfflineRules.place(items: &items, newItem: lf))
        XCTAssertEqual(items.filter { $0.videoId == "tt5753856:1:2" }.count, 1)
    }

    func testApplyPoll() {
        var items = (1...6).map { makeWaiting("tt1:1:\($0)") }
        var entry = libraryEntry(9)
        entry["imdbId"] = "tt1"
        entry["episode"] = 1
        entry["name"] = "Dark.S01E01.mkv"
        let answer: [String: Any] = [
            "tt1:1:1": ["state": "library", "entry": entry],
            "tt1:1:2": ["state": "server", "status": "downloading", "progress": 0.426, "size": 734_003_200],
            "tt1:1:3": ["state": "server", "status": "importing", "progress": 1],
            "tt1:1:4": ["state": "searching"],
            "tt1:1:5": ["state": "failed", "error": "No release fits the quality profile “1080p”"],
        ]
        let queued = OfflineRules.applyPoll(items: &items, videos: answer, at: 1000)
        XCTAssertEqual(queued, ["lf_9"])
        XCTAssertEqual(items[0].id, "lf_9")
        XCTAssertEqual(items[0].state, .queued)
        XCTAssertEqual(items[0].videoId, "tt1:1:1")
        XCTAssertEqual(items[1].note, "On the server · 42%")
        XCTAssertEqual(items[1].size, 734_003_200)
        XCTAssertEqual(items[2].note, "On the server · adding it to the library")
        XCTAssertEqual(items[3].note, "The server is looking for a release")
        XCTAssertEqual(items[4].state, .failed)
        XCTAssertTrue(items[4].error?.contains("quality profile") == true)

        XCTAssertEqual(items[5].state, .waiting)
        XCTAssertEqual(items[5].missingSince, 1000)
        _ = OfflineRules.applyPoll(items: &items, videos: [:], at: 1000 + OfflineRules.goneAfter)
        XCTAssertEqual(items[5].state, .waiting)
        _ = OfflineRules.applyPoll(items: &items, videos: [:], at: 1001 + OfflineRules.goneAfter)
        XCTAssertEqual(items[5].state, .failed)

        var w = [makeWaiting("tt2")]
        _ = OfflineRules.applyPoll(items: &w, videos: [:], at: 10)
        _ = OfflineRules.applyPoll(items: &w, videos: ["tt2": ["state": "searching"]], at: 20)
        XCTAssertNil(w[0].missingSince)

        OfflineRules.retry(&items[4])
        XCTAssertEqual(items[4].state, .waiting)
        items[0].state = .failed
        OfflineRules.retry(&items[0])
        XCTAssertEqual(items[0].state, .queued)
    }

    func testPollVerdict() {
        XCTAssertEqual(OfflineRules.pollVerdict(status: 200, contentType: "application/json; charset=utf-8"), .read)
        XCTAssertEqual(OfflineRules.pollVerdict(status: 302, contentType: nil), .signin)
        XCTAssertEqual(OfflineRules.pollVerdict(status: 401, contentType: "application/json"), .signin)
        XCTAssertEqual(OfflineRules.pollVerdict(status: 200, contentType: "text/html"), .signin)
        XCTAssertEqual(OfflineRules.pollVerdict(status: 404, contentType: "text/html; charset=utf-8"), .unsupported)
        if case .retry = OfflineRules.pollVerdict(status: 502, contentType: nil) {} else { XCTFail() }
        if case .retry = OfflineRules.pollVerdict(status: 200, contentType: "text/plain") {} else { XCTFail() }
    }

    func testSubtitleFiles() {
        XCTAssertEqual(OfflineRules.subExt(Data("1\n00:00:01,000 --> 00:00:02,000\nHi\n".utf8)), "srt")
        XCTAssertEqual(OfflineRules.subExt(Data("\u{feff}WEBVTT\n\n00:01.000 --> 00:02.000\nHi".utf8)), "vtt")
        XCTAssertEqual(OfflineRules.subExt(Data("[Script Info]\nTitle: x\n".utf8)), "ass")
        XCTAssertNil(OfflineRules.subExt(Data("  <!DOCTYPE html><html>".utf8)))
        XCTAssertNil(OfflineRules.subExt(Data()))

        XCTAssertEqual(OfflineRules.subName(videoName: "Dark.S01E02.mkv", lang: "eng", ext: "srt", taken: []), "Dark.S01E02.eng.srt")
        XCTAssertEqual(OfflineRules.subName(videoName: "Dark.S01E02.mkv", lang: nil, ext: "ass", taken: []), "Dark.S01E02.ass")
        XCTAssertEqual(OfflineRules.subName(videoName: "Dark.S01E02.mkv", lang: "eng", ext: "srt", taken: ["Dark.S01E02.eng.srt"]), "Dark.S01E02.eng.2.srt")
        XCTAssertEqual(OfflineRules.subName(videoName: "noext", lang: "hin", ext: "srt", taken: []), "noext.hin.srt")
    }

    func testPreviousVersionJSONStillLoads() throws {
        let old = """
        [{"id":"lf_42","fileId":42,"libraryId":7,"kind":"series","title":"Dark","year":2017,"season":1,"episode":2,
          "imdbId":"tt5753856","name":"Dark.S01E02.mkv","size":1000,"bytes":1000,"state":"done","error":null,
          "path":"TV/Dark/Season 01/Dark.S01E02.mkv","poster":"item-7.jpg","posterUrl":null,"resolution":"1080p","codec":"h264",
          "addedAt":1,"doneAt":2,"position":0.0,"duration":0.0,"watched":false}]
        """
        let items = try JSONDecoder().decode([OfflineItem].self, from: Data(old.utf8))
        XCTAssertEqual(items[0].state, .done)
        XCTAssertTrue(items[0].subLangs.isEmpty && !items[0].subsDone && items[0].videoId == nil)
    }

    func testFileOptionsAndResumePoints() {
        XCTAssertEqual(OfflineRules.fileOptions(start: 0, subPick: nil), "")
        XCTAssertEqual(OfflineRules.fileOptions(start: 120, subPick: nil), "start=+120")
        XCTAssertEqual(OfflineRules.fileOptions(start: 120, subPick: "hin"), "start=+120,slang=hin")
        XCTAssertEqual(OfflineRules.fileOptions(start: 0, subPick: "off"), "sid=no")
        XCTAssertEqual(OfflineRules.fileOptions(start: 0, subPick: "x,sid=1"), "")

        XCTAssertEqual(OfflineRules.resumeAt(position: 0, duration: 3600, watched: false), 0)
        XCTAssertEqual(OfflineRules.resumeAt(position: 10, duration: 3600, watched: false), 0)
        XCTAssertEqual(OfflineRules.resumeAt(position: 1200.5, duration: 3600, watched: false), 1200)
        XCTAssertEqual(OfflineRules.resumeAt(position: 3590, duration: 3600, watched: false), 0)
        XCTAssertEqual(OfflineRules.resumeAt(position: 1200, duration: 3600, watched: true), 0)
    }

    func testRangeAppendFile() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("offline-append-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let part = dir.appendingPathComponent("video.mkv.part")
        let chunk = dir.appendingPathComponent("range.tmp")
        try Data("HELLO ".utf8).write(to: part)
        try Data("WORLD!".utf8).write(to: chunk)

        let total = try OfflineRules.appendFile(from: chunk, to: part, maxTotalSize: 12)
        XCTAssertEqual(total, 12)
        XCTAssertEqual(try Data(contentsOf: part), Data("HELLO WORLD!".utf8))

        // Exceeding expected total size throws cleanly.
        XCTAssertThrowsError(try OfflineRules.appendFile(from: chunk, to: part, maxTotalSize: 12))
    }
}
