import XCTest
@testable import HomeBotCinema

final class EngineChooserTests: XCTestCase {
    func testExtensionAndUnknownURLRules() {
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/movie.mkv")!), .mpv)
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/show.avi")!), .mpv)
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/clip.webm")!), .mpv)
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/live.ts")!), .mpv)
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/disc.m2ts")!), .mpv)
        XCTAssertEqual(EngineChooser.chooseWithoutProbe(url: URL(string: "https://host/abcdef1234567890abcdef1234567890abcdef12/0")!), .mpv)
    }

    func testExtractsLibraryFileIDWithOrWithoutTrailingVideoSuffix() {
        let bare = URL(string: "https://cinema.example.com/api/downloads/stream/lf_42")!
        let suffixed = URL(string: "https://cinema.example.com/api/downloads/stream/lf_42/video.mp4/?direct=1")!
        let nonLib = URL(string: "https://cinema.example.com/api/downloads/stream/dl_99/video.mp4/?direct=1")!

        XCTAssertEqual(EngineChooser.downloadStreamID(from: bare), "lf_42")
        XCTAssertEqual(EngineChooser.downloadStreamID(from: suffixed), "lf_42")
        XCTAssertTrue(EngineChooser.isLibraryStream(bare))
        XCTAssertTrue(EngineChooser.isLibraryStream(suffixed))
        XCTAssertFalse(EngineChooser.isLibraryStream(nonLib))
    }

    func testCodecMatrixChoosesAVPlayerOnlyForCompatibleMP4MOV() {
        // Compatible DV HEVC MP4 + E-AC-3 -> AVPlayer
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mp4",
            videoCodec: "hevc",
            audioCodecs: ["eac3", "aac"],
            subtitleCodecs: ["mov_text"],
            hdr: "dv"
        )), .avPlayer)

        // Compatible H.264 MOV + AC-3 -> AVPlayer
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mov",
            videoCodec: "h264",
            audioCodecs: ["ac3"],
            subtitleCodecs: [],
            hdr: nil
        )), .avPlayer)

        // MKV -> mpv
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mkv",
            videoCodec: "hevc",
            audioCodecs: ["aac"],
            subtitleCodecs: [],
            hdr: "hdr10"
        )), .mpv)

        // AV1 -> mpv
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mp4",
            videoCodec: "av1",
            audioCodecs: ["aac"],
            subtitleCodecs: [],
            hdr: nil
        )), .mpv)

        // TrueHD or DTS -> mpv
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mp4",
            videoCodec: "hevc",
            audioCodecs: ["truehd"],
            subtitleCodecs: [],
            hdr: nil
        )), .mpv)
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mp4",
            videoCodec: "hevc",
            audioCodecs: ["dts"],
            subtitleCodecs: [],
            hdr: nil
        )), .mpv)

        // PGS subtitles -> mpv
        XCTAssertEqual(EngineChooser.choose(forInfo: MediaCodecInfo(
            container: "mp4",
            videoCodec: "hevc",
            audioCodecs: ["eac3"],
            subtitleCodecs: ["hdmv_pgs_subtitle"],
            hdr: nil
        )), .mpv)
    }

    func testOfflineChooserUsesExtensionAndCodec() {
        XCTAssertEqual(EngineChooser.chooseForOffline(path: "/docs/movie.mp4", codec: "hevc"), .avPlayer)
        XCTAssertEqual(EngineChooser.chooseForOffline(path: "/docs/movie.mkv", codec: "hevc"), .mpv)
        XCTAssertEqual(EngineChooser.chooseForOffline(path: "/docs/movie.mp4", codec: "av1"), .mpv)
        XCTAssertEqual(EngineChooser.chooseForOffline(path: "/docs/movie.m4v", codec: "dts-hd"), .mpv)
    }

    func testAsyncProbeCallsS2EndpointAndFallsBackToMPVOnNil() async {
        let url = URL(string: "https://cinema.example.com/api/downloads/stream/lf_15/video.mp4/?direct=1")!
        var requestedURL: URL?
        let choice = await EngineChooser.choose(url: url, headers: ["Cookie": "CF_Authorization=t"]) { infoURL, hdrs in
            requestedURL = infoURL
            XCTAssertEqual(hdrs["Cookie"], "CF_Authorization=t")
            return MediaCodecInfo(container: "mp4", videoCodec: "hevc", audioCodecs: ["eac3"], subtitleCodecs: [], hdr: "dv")
        }
        XCTAssertEqual(requestedURL?.absoluteString, "https://cinema.example.com/api/downloads/info/lf_15")
        XCTAssertEqual(choice, .avPlayer)

        let fallback = await EngineChooser.choose(url: url, headers: [:]) { _, _ in nil }
        XCTAssertEqual(fallback, .mpv)
    }

    func testHLSFallbackURLWrapsMPVStream() {
        let stream = URL(string: "https://cinema.example.com/api/downloads/stream/lf_15/video.mp4/?direct=1")!
        let page = URL(string: "https://cinema.example.com/#/player")!
        let hls = EngineChooser.hlsFallbackURL(for: stream, pageURL: page)
        XCTAssertNotNil(hls)
        XCTAssertTrue(hls!.path.hasPrefix("/hlsv2/"))
        XCTAssertTrue(hls!.path.hasSuffix("/master.m3u8"))
        let comps = URLComponents(url: hls!, resolvingAgainstBaseURL: false)
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "mediaURL" })?.value, stream.absoluteString)
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "videoCodecs" })?.value, "h264")
    }
}
