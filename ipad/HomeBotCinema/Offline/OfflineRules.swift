import Foundation

/// Pure validation, path, response-decision, subtitle, polling, and playback rules ported line-for-line
/// from `desktop/src-tauri/src/offline.rs` (section 8).
enum OfflineRules {
    static let maxActive = 2
    /// Keep 2 GB free on iPad (Mac uses 1 GB).
    static let keepFree: UInt64 = 2 << 30
    static let progressEvery: TimeInterval = 0.5
    static let saveEvery: TimeInterval = 5.0
    static let maxPosterBytes = 4 << 20
    static let pollEvery: TimeInterval = 60.0
    static let pollGap: TimeInterval = 5.0
    static let goneAfter: UInt64 = 10 * 60
    static let maxSubBytes = 5 << 20
    static let maxSubs = 8
    static let signInNote = "Waiting for a sign-in: open Cinema in this app"

    struct RuleError: LocalizedError, Equatable {
        let message: String
        var errorDescription: String? { message }
    }

    enum Decision: Equatable {
        case append
        case fromStart
        case restart(UInt64)
        case signin
        case gone
        case retry(String)
    }

    enum PollVerdict: Equatable {
        case read
        case signin
        case unsupported
        case retry(String)
    }

    // MARK: - Names & paths

    static func safeComponent(_ raw: String, maxChars: Int) -> String {
        let forbidden = Set<Character>([ "/", "\\", ":", "*", "?", "\"", "<", ">", "|" ])
        var cleaned = ""
        cleaned.reserveCapacity(raw.count)
        for ch in raw {
            let isCtrl = ch.unicodeScalars.contains { CharacterSet.controlCharacters.contains($0) }
            cleaned.append((isCtrl || forbidden.contains(ch)) ? " " : ch)
        }
        let collapsed = cleaned.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
        var trimmed = collapsed.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        if trimmed.count > maxChars {
            trimmed = String(trimmed.prefix(maxChars))
        }
        trimmed = trimmed.replacingOccurrences(of: "[. ]+$", with: "", options: .regularExpression)
        return trimmed.isEmpty ? "Untitled" : trimmed
    }

    static func relativePath(kind: String, title: String, year: Int64?, season: Int64?, name: String) -> String {
        let safeTitle = safeComponent(title, maxChars: 100)
        let safeName = safeComponent(name, maxChars: 180)
        if kind == "series" {
            if let season {
                return String(format: "TV/%@/Season %02lld/%@", safeTitle, season, safeName)
            }
            return "TV/\(safeTitle)/\(safeName)"
        }
        if let year {
            return "Movies/\(safeTitle) (\(year))/\(safeName)"
        }
        return "Movies/\(safeTitle)/\(safeName)"
    }

    static func partURL(for target: URL) -> URL {
        URL(fileURLWithPath: target.path + ".part")
    }

    static func humanBytes(_ bytes: UInt64) -> String {
        let b = Double(bytes)
        if b >= 1e9 {
            return String(format: "%.1f GB", b / 1e9)
        }
        if b >= 1e6 {
            return String(format: "%.0f MB", b / 1e6)
        }
        return String(format: "%.0f KB", b / 1e3)
    }

    static func freeSpace(at dir: URL) -> UInt64? {
        var cur = dir
        let fm = FileManager.default
        while !fm.fileExists(atPath: cur.path) {
            let parent = cur.deletingLastPathComponent()
            if parent.path == cur.path { break }
            cur = parent
        }
        if let vals = try? cur.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
           let cap = vals.volumeAvailableCapacityForImportantUsage, cap >= 0 {
            return UInt64(cap)
        }
        if let vals = try? cur.resourceValues(forKeys: [.volumeAvailableCapacityKey]),
           let cap = vals.volumeAvailableCapacity, cap >= 0 {
            return UInt64(cap)
        }
        return nil
    }

    // MARK: - HTTP response decision

    /// Parses `bytes <start>-<end>/<total>` -> `(start, total)`.
    static func parseContentRange(_ value: String) -> (UInt64, UInt64)? {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("bytes ") else { return nil }
        let rest = trimmed.dropFirst("bytes ".count)
        let slashParts = rest.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
        guard slashParts.count == 2 else { return nil }
        let rangeParts = slashParts[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
        guard rangeParts.count == 2 else { return nil }
        guard let start = UInt64(rangeParts[0].trimmingCharacters(in: .whitespaces)),
              let total = UInt64(slashParts[1].trimmingCharacters(in: .whitespaces)) else {
            return nil
        }
        return (start, total)
    }

    static func decide(
        status: Int,
        offset: UInt64,
        expected: UInt64,
        contentRange: String?,
        contentType: String?,
        contentLength: UInt64?
    ) -> Decision {
        if (300..<400).contains(status) || status == 401 || status == 403 {
            return .signin
        }
        if let ct = contentType, ct.lowercased().hasPrefix("text/html") {
            return .signin
        }
        switch status {
        case 404:
            return .gone
        case 206:
            guard let range = contentRange.flatMap(parseContentRange) else {
                return .retry("the server sent a partial answer without a range")
            }
            if range.1 != expected {
                return .restart(range.1)
            }
            if range.0 == offset {
                return offset == 0 ? .fromStart : .append
            }
            return .restart(expected)
        case 200:
            if let len = contentLength, len != expected {
                return .restart(len)
            }
            return .fromStart
        case 416:
            if let cr = contentRange?.trimmingCharacters(in: .whitespacesAndNewlines),
               cr.hasPrefix("bytes */"),
               let total = UInt64(cr.dropFirst("bytes */".count).trimmingCharacters(in: .whitespaces)) {
                return .restart(total)
            }
            return .retry("range not satisfiable")
        default:
            return .retry("the server answered \(status)")
        }
    }

    /// Seconds before the n-th retry (1-based): 2, 4, 8, 16, 32, 60, 60...
    static func backoff(_ n: UInt32) -> UInt64 {
        let shift = UInt64(min(n, 6))
        return min(UInt64(1) << shift, 60)
    }

    // MARK: - Validation helpers

    static func posterURLOK(_ raw: String) -> Bool {
        guard let url = URL(string: raw),
              url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(), !host.isEmpty else {
            return false
        }
        let bare = host.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if bare == "localhost" || bare.hasSuffix(".local") {
            return false
        }
        if isIPLiteral(bare) {
            return false
        }
        return true
    }

    private static func isIPLiteral(_ host: String) -> Bool {
        var v4 = in_addr()
        if inet_pton(AF_INET, host, &v4) == 1 { return true }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, host, &v6) == 1 { return true }
        return false
    }

    static func videoIDOK(_ s: String) -> Bool {
        func digits(_ part: Substring, max: Int) -> Bool {
            !part.isEmpty && part.count <= max && part.allSatisfy { $0.isASCII && $0.isNumber }
        }
        let parts = s.split(separator: ":", omittingEmptySubsequences: false)
        guard let imdb = parts.first, imdb.count > 2, imdb.hasPrefix("tt"),
              digits(imdb.dropFirst(2), max: 10) else {
            return false
        }
        if parts.count == 1 { return true }
        return parts.count == 3 && digits(parts[1], max: 4) && digits(parts[2], max: 5)
    }

    static func videoIDOf(imdb: String?, kind: String, season: Int64?, episode: Int64?) -> String? {
        guard let imdb else { return nil }
        if kind == "series" {
            guard let season, let episode else { return nil }
            return "\(imdb):\(season):\(episode)"
        }
        return imdb
    }

    static func langOK(_ s: String) -> Bool {
        (2...3).contains(s.count) && s.allSatisfy { $0.isASCII && $0 >= "a" && $0 <= "z" }
    }

    static func subsFromPage(_ dict: [String: Any]) -> (langs: [String], pick: String?) {
        var langs: [String] = []
        if let raw = dict["subLangs"] as? [Any] {
            for entry in raw {
                guard let s = entry as? String else { continue }
                let code = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if langOK(code) && !langs.contains(code) && langs.count < 4 {
                    langs.append(code)
                }
            }
        }
        let pick: String?
        if let rawPick = dict["subPick"] as? String {
            let norm = rawPick.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            pick = (norm == "off" || langOK(norm)) ? norm : nil
        } else {
            pick = nil
        }
        return (langs, pick)
    }

    private static func strField(_ dict: [String: Any], _ key: String, max: Int) -> String? {
        guard let s = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !s.isEmpty, s.count <= max else {
            return nil
        }
        return s
    }

    private static func uintField(_ dict: [String: Any], _ key: String) -> UInt64? {
        guard let n = dict[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let v = n.doubleValue
        guard v.isFinite, v >= 0, v.rounded() == v else { return nil }
        return n.uint64Value
    }

    private static func intField(_ dict: [String: Any], _ key: String) -> Int64? {
        guard let n = dict[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let v = n.doubleValue
        guard v.isFinite, v.rounded() == v else { return nil }
        return n.int64Value
    }

    static func itemFromPage(
        _ dict: [String: Any],
        pathTaken: (String) -> Bool,
        now: UInt64 = UInt64(Date().timeIntervalSince1970)
    ) -> Result<OfflineItem, RuleError> {
        guard let fileId = uintField(dict, "fileId"), fileId > 0 else {
            return .failure(RuleError(message: "fileId must be a positive number"))
        }
        guard let size = uintField(dict, "size"), size > 0 else {
            return .failure(RuleError(message: "size must be a positive number"))
        }
        let kind = (dict["type"] as? String) == "series" ? "series" : "movie"
        guard let title = strField(dict, "title", max: 300) else {
            return .failure(RuleError(message: "title is missing"))
        }
        guard let name = strField(dict, "name", max: 500) else {
            return .failure(RuleError(message: "name is missing"))
        }
        let season = intField(dict, "season").flatMap { (0..<10_000).contains($0) ? $0 : nil }
        let episode = intField(dict, "episode").flatMap { (0..<100_000).contains($0) ? $0 : nil }
        let year = intField(dict, "year").flatMap { (1800..<3000).contains($0) ? $0 : nil }
        let imdbId = strField(dict, "imdbId", max: 20).flatMap { s -> String? in
            s.count > 2 && s.hasPrefix("tt") && s.dropFirst(2).allSatisfy { $0.isASCII && $0.isNumber } ? s : nil
        }
        let posterUrl = strField(dict, "poster", max: 2048).flatMap { posterURLOK($0) ? $0 : nil }
        var path = relativePath(kind: kind, title: title, year: year, season: season, name: name)
        if pathTaken(path) {
            if let slash = path.lastIndex(of: "/") {
                let dir = path[..<slash]
                let file = path[path.index(after: slash)...]
                path = "\(dir)/\(fileId) \(file)"
            } else {
                path = "\(fileId) \(path)"
            }
        }
        let videoId = strField(dict, "videoId", max: 40).flatMap { videoIDOK($0) ? $0 : nil }
            ?? videoIDOf(imdb: imdbId, kind: kind, season: season, episode: episode)
        let (subLangs, subPick) = subsFromPage(dict)

        return .success(OfflineItem(
            id: "lf_\(fileId)",
            fileId: fileId,
            libraryId: uintField(dict, "libraryId"),
            kind: kind,
            title: title,
            year: year,
            season: season,
            episode: episode,
            imdbId: imdbId,
            name: name,
            size: size,
            bytes: 0,
            state: .queued,
            path: path,
            posterUrl: posterUrl,
            resolution: strField(dict, "resolution", max: 32),
            codec: strField(dict, "codec", max: 32),
            addedAt: now,
            videoId: videoId,
            subLangs: subLangs,
            subPick: subPick
        ))
    }

    static func waitingFromPage(
        _ dict: [String: Any],
        now: UInt64 = UInt64(Date().timeIntervalSince1970)
    ) -> Result<OfflineItem, RuleError> {
        guard let videoId = strField(dict, "videoId", max: 40), videoIDOK(videoId) else {
            return .failure(RuleError(message: "videoId must look like tt123 or tt123:1:2"))
        }
        let parts = videoId.split(separator: ":")
        let season = parts.count >= 2 ? Int64(parts[1]) : nil
        let episode = parts.count >= 3 ? Int64(parts[2]) : nil
        guard let title = strField(dict, "title", max: 300) else {
            return .failure(RuleError(message: "title is missing"))
        }
        let (subLangs, subPick) = subsFromPage(dict)
        return .success(OfflineItem(
            id: "wv_\(videoId.replacingOccurrences(of: ":", with: "_"))",
            fileId: 0,
            libraryId: nil,
            kind: season != nil ? "series" : "movie",
            title: title,
            year: intField(dict, "year").flatMap { (1800..<3000).contains($0) ? $0 : nil },
            season: season,
            episode: episode,
            imdbId: String(parts[0]),
            name: "",
            size: uintField(dict, "size") ?? 0,
            bytes: 0,
            state: .waiting,
            path: "",
            posterUrl: strField(dict, "poster", max: 2048).flatMap { posterURLOK($0) ? $0 : nil },
            addedAt: now,
            videoId: videoId,
            note: "Asking the server…",
            subLangs: subLangs,
            subPick: subPick
        ))
    }

    @discardableResult
    static func place(items: inout [OfflineItem], newItem: OfflineItem) -> Bool {
        let waitingIdx = newItem.videoId.flatMap { vid in
            items.firstIndex { $0.fileId == 0 && $0.videoId == vid }
        }
        if items.contains(where: { $0.id == newItem.id }) {
            if let idx = waitingIdx {
                items.remove(at: idx)
            }
            return false
        }
        if let idx = waitingIdx {
            let old = items[idx]
            var updated = newItem
            if updated.subLangs.isEmpty { updated.subLangs = old.subLangs }
            if updated.subPick == nil { updated.subPick = old.subPick }
            if updated.poster == nil { updated.poster = old.poster }
            if updated.posterUrl == nil { updated.posterUrl = old.posterUrl }
            updated.addedAt = old.addedAt
            items[idx] = updated
        } else {
            items.append(newItem)
        }
        return true
    }

    static func retry(_ item: inout OfflineItem) {
        if item.state == .failed || item.state == .signin || item.state == .paused {
            item.state = item.fileId == 0 ? .waiting : .queued
            item.error = nil
            item.missingSince = nil
        }
    }

    // MARK: - Waiting titles polling

    static func pollVerdict(status: Int, contentType: String?) -> PollVerdict {
        let ct = contentType?.lowercased() ?? ""
        let isHTML = ct.hasPrefix("text/html")
        let isJSON = ct.hasPrefix("application/json")
        if (300...399).contains(status) || status == 401 || status == 403 {
            return .signin
        }
        if status == 404 {
            return .unsupported
        }
        if isHTML {
            return .signin
        }
        if status == 200 {
            return isJSON ? .read : .retry("The server sent an odd answer")
        }
        return .retry("The server answered \(status)")
    }

    static func applyPoll(items: inout [OfflineItem], videos: [String: Any], at: UInt64) -> [String] {
        var queued: [String] = []
        let waiting: [(String, String)] = items.compactMap {
            ($0.state == .waiting && $0.fileId == 0 && $0.videoId != nil) ? ($0.id, $0.videoId!) : nil
        }
        for (id, vid) in waiting {
            let st = (videos[vid] as? [String: Any]) ?? [:]
            let state = (st["state"] as? String) ?? "none"
            if state == "library", var entry = st["entry"] as? [String: Any] {
                entry["videoId"] = vid
                let taken = { (p: String) in items.contains { $0.path == p } }
                switch itemFromPage(entry, pathTaken: taken, now: at) {
                case .success(let built):
                    if place(items: &items, newItem: built) {
                        queued.append(built.id)
                    }
                case .failure(let err):
                    if let idx = items.firstIndex(where: { $0.id == id }) {
                        items[idx].state = .failed
                        items[idx].note = nil
                        items[idx].error = "The server's answer could not be used: \(err.message)"
                    }
                }
                continue
            }
            guard let idx = items.firstIndex(where: { $0.id == id }) else { continue }
            switch state {
            case "server":
                items[idx].missingSince = nil
                let progress = max(0.0, min(1.0, (st["progress"] as? NSNumber)?.doubleValue ?? 0.0))
                switch (st["status"] as? String) ?? "" {
                case "paused":
                    items[idx].note = "On the server · paused there"
                case "importing":
                    items[idx].note = "On the server · adding it to the library"
                default:
                    items[idx].note = "On the server · \(Int((progress * 100.0).rounded(.down)))%"
                }
                if let size = uintField(st, "size"), size > 0 {
                    items[idx].size = size
                }
            case "searching":
                items[idx].missingSince = nil
                items[idx].note = "The server is looking for a release"
            case "failed":
                items[idx].state = .failed
                items[idx].note = nil
                let rawErr = (st["error"] as? String).map { String($0.prefix(300)) }
                items[idx].error = rawErr ?? "The server could not get this"
            default:
                items[idx].note = "Waiting for the server"
                let since = items[idx].missingSince ?? at
                items[idx].missingSince = since
                if at >= since && (at - since) > goneAfter {
                    items[idx].state = .failed
                    items[idx].note = nil
                    items[idx].missingSince = nil
                    items[idx].error = "The server no longer has this: download it again from the title's page"
                }
            }
        }
        return queued
    }

    // MARK: - Subtitles

    static func subExt(_ data: Data) -> String? {
        let head = String(decoding: data.prefix(4096), as: UTF8.self)
        let stripped = head.trimmingCharacters(in: CharacterSet(charactersIn: "\u{feff}").union(.whitespacesAndNewlines))
        let lower = stripped.lowercased()
        if stripped.isEmpty || lower.hasPrefix("<!doctype") || lower.hasPrefix("<html") {
            return nil
        }
        if stripped.hasPrefix("WEBVTT") { return "vtt" }
        if lower.contains("[script info]") { return "ass" }
        return "srt"
    }

    static func subName(videoName: String, lang: String?, ext: String, taken: [String]) -> String {
        let stem: String
        if let dot = videoName.lastIndex(of: ".") {
            stem = String(videoName[..<dot])
        } else {
            stem = videoName
        }
        let base = lang.map { "\(stem).\($0)" } ?? stem
        var candidate = "\(base).\(ext)"
        var n = 2
        while taken.contains(candidate) {
            candidate = "\(base).\(n).\(ext)"
            n += 1
        }
        return candidate
    }

    // MARK: - Offline player resume & options

    static func resumeAt(position: Double, duration: Double, watched: Bool) -> UInt64 {
        if watched || position < 30.0 || (duration > 0.0 && position > duration - 60.0) {
            return 0
        }
        return UInt64(position)
    }

    static func fileOptions(start: UInt64, subPick: String?) -> String {
        var out: [String] = []
        if start > 0 {
            out.append("start=+\(start)")
        }
        if let subPick {
            if subPick == "off" {
                out.append("sid=no")
            } else if langOK(subPick) {
                out.append("slang=\(subPick)")
            }
        }
        return out.joined(separator: ",")
    }

    // MARK: - Range temp-file append helper (tested)

    static func appendFile(from srcURL: URL, to dstURL: URL, maxTotalSize: UInt64) throws -> UInt64 {
        let fm = FileManager.default
        if !fm.fileExists(atPath: dstURL.path) {
            try fm.createDirectory(at: dstURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            fm.createFile(atPath: dstURL.path, contents: nil)
        }
        let src = try FileHandle(forReadingFrom: srcURL)
        defer { try? src.close() }
        let dst = try FileHandle(forWritingTo: dstURL)
        defer { try? dst.close() }

        var total = try dst.seekToEnd()
        while let chunk = try src.read(upToCount: 1 << 20), !chunk.isEmpty {
            if total + UInt64(chunk.count) > maxTotalSize {
                throw NSError(domain: "OfflineRules", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "The server sent more than expected",
                ])
            }
            try dst.write(contentsOf: chunk)
            total += UInt64(chunk.count)
        }
        return total
    }

    /// Rebuilds the direct-play stream URL from the active server origin (never from page input).
    static func streamURL(origin: URL, fileId: UInt64) -> URL? {
        var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        comps?.path = "/api/downloads/stream/lf_\(fileId)/video.mp4/"
        comps?.queryItems = [URLQueryItem(name: "direct", value: "1")]
        return comps?.url
    }
}
