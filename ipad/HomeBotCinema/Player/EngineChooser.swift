import Foundation

/// Response returned by server S2 (`GET /api/downloads/info/:id`).
struct MediaCodecInfo: Codable, Equatable {
    let container: String?
    let videoCodec: String?
    let audioCodecs: [String]
    let subtitleCodecs: [String]
    let hdr: String?
}

enum SelectedEngine: Equatable {
    case mpv
    case avPlayer
}

/// Decides whether a stream or offline file plays in `AVPlayer` or `libmpv` (section 6.4).
enum EngineChooser {
    static let mpvExtensions: Set<String> = ["mkv", "avi", "webm", "ts", "m2ts"]
    static let avContainers: Set<String> = ["mp4", "m4v", "mov"]
    static let avVideoCodecs: Set<String> = ["h264", "avc", "avc1", "hevc", "h265", "hvc1", "hev1", "dvh1", "dvhe"]
    static let unsupportedVideoCodecs: Set<String> = ["av1", "vp9", "vp8", "mpeg2video", "vc1", "wmv3"]
    static let unsupportedAudioCodecs: Set<String> = ["dts", "dca", "truehd", "mlp", "pcm_bluray"]
    static let unsupportedSubCodecs: Set<String> = ["pgs", "hdmv_pgs_subtitle", "dvd_subtitle", "vobsub"]

    /// Extracts `<id>` from `/api/downloads/stream/<id>` (with or without `/video.mp4/` suffix).
    static func downloadStreamID(from url: URL) -> String? {
        let path = url.path
        let prefix = "/api/downloads/stream/"
        guard path.hasPrefix(prefix) else { return nil }
        let rest = path.dropFirst(prefix.count)
        guard let first = rest.split(separator: "/").first, !first.isEmpty else { return nil }
        let raw = String(first)
        return raw.removingPercentEncoding ?? raw
    }

    static func isLibraryStream(_ url: URL) -> Bool {
        guard let id = downloadStreamID(from: url) else { return false }
        return id.hasPrefix("lf_") && id.count > 3 && id.dropFirst(3).allSatisfy(\.isNumber)
    }

    /// Evaluates codec info returned by server S2.
    static func choose(forInfo info: MediaCodecInfo) -> SelectedEngine {
        guard let container = info.container?.lowercased(), avContainers.contains(container) else {
            return .mpv
        }
        guard let video = info.videoCodec?.lowercased(), avVideoCodecs.contains(video),
              !unsupportedVideoCodecs.contains(video) else {
            return .mpv
        }
        if info.audioCodecs.contains(where: { unsupportedAudioCodecs.contains($0.lowercased()) }) {
            return .mpv
        }
        if info.subtitleCodecs.contains(where: { unsupportedSubCodecs.contains($0.lowercased()) }) {
            return .mpv
        }
        return .avPlayer
    }

    /// Evaluates an offline file on disk using its extension and optional saved codec metadata.
    static func chooseForOffline(path: String, codec: String?) -> SelectedEngine {
        let ext = (path as NSString).pathExtension.lowercased()
        guard avContainers.contains(ext) else { return .mpv }
        if let codec = codec?.lowercased(), !codec.isEmpty {
            if unsupportedVideoCodecs.contains(codec)
                || unsupportedAudioCodecs.contains(codec)
                || codec.contains("av1")
                || codec.contains("dts")
                || codec.contains("truehd")
                || codec.contains("pgs") {
                return .mpv
            }
        }
        return .avPlayer
    }

    /// Sync rule check for URLs that don't need an S2 lookup (rules 1 and 4).
    static func chooseWithoutProbe(url: URL) -> SelectedEngine {
        if isLibraryStream(url) {
            return .mpv // caller should invoke async `choose(url:headers:)` for S2 lookup
        }
        let ext = url.pathExtension.lowercased()
        if mpvExtensions.contains(ext) {
            return .mpv
        }
        return .mpv
    }

    /// Full async decision (rules 1–4): probes S2 only for `/api/downloads/stream/lf_<id>`.
    static func choose(
        url: URL,
        headers: [String: String],
        fetchInfo: ((URL, [String: String]) async -> MediaCodecInfo?)? = nil
    ) async -> SelectedEngine {
        if isLibraryStream(url), let id = downloadStreamID(from: url), let origin = ServerConfig.originURL(of: url) {
            let infoURL = origin.appendingPathComponent("api/downloads/info/\(id)")
            let fetcher = fetchInfo ?? Self.defaultFetchInfo
            if let info = await fetcher(infoURL, headers) {
                return choose(forInfo: info)
            }
            return .mpv
        }
        return chooseWithoutProbe(url: url)
    }

    /// Builds the streaming-server HLS URL for AirPlay fallback when playing an mpv stream (section 6.6).
    static func hlsFallbackURL(for streamURL: URL, pageURL: URL?) -> URL? {
        guard let pageURL, let origin = ServerConfig.originURL(of: pageURL) else { return nil }
        let scheme = streamURL.scheme?.lowercased()
        guard scheme == "http" || scheme == "https" else { return nil }
        if streamURL.path.contains("/hlsv2/") {
            return streamURL
        }
        let sessionID = UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased()
        var comps = URLComponents(url: origin.appendingPathComponent("hlsv2/\(sessionID)/master.m3u8"), resolvingAgainstBaseURL: false)
        comps?.queryItems = [
            URLQueryItem(name: "mediaURL", value: streamURL.absoluteString),
            URLQueryItem(name: "videoCodecs", value: "h264"),
            URLQueryItem(name: "audioCodecs", value: "aac"),
            URLQueryItem(name: "maxAudioChannels", value: "6"),
        ]
        return comps?.url
    }

    private static func defaultFetchInfo(url: URL, headers: [String: String]) async -> MediaCodecInfo? {
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.5
        req.cachePolicy = .reloadIgnoringLocalCacheData
        for (k, v) in headers {
            req.setValue(v, forHTTPHeaderField: k)
        }
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let http = resp as? HTTPURLResponse,
              http.statusCode == 200 else {
            return nil
        }
        return try? JSONDecoder().decode(MediaCodecInfo.self, from: data)
    }
}
