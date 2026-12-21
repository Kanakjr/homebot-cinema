import Foundation

/// Download state matching `desktop/src-tauri/src/offline.rs` (`enum State`).
enum OfflineState: String, Codable, Equatable {
    case waiting
    case queued
    case downloading
    case paused
    case signin
    case failed
    case done
}

/// Offline item matching `desktop/src-tauri/src/offline.rs` (`struct Item`) field-for-field (camelCase JSON).
struct OfflineItem: Codable, Identifiable, Equatable {
    var id: String
    var fileId: UInt64
    var libraryId: UInt64?
    var kind: String
    var title: String
    var year: Int64?
    var season: Int64?
    var episode: Int64?
    var imdbId: String?
    var name: String
    var size: UInt64
    var bytes: UInt64
    var state: OfflineState
    var error: String?
    var path: String
    var poster: String?
    var posterUrl: String?
    var resolution: String?
    var codec: String?
    var addedAt: UInt64
    var doneAt: UInt64?
    var position: Double
    var duration: Double
    var watched: Bool
    var videoId: String?
    var note: String?
    var missingSince: UInt64?
    var subLangs: [String]
    var subPick: String?
    var subs: [String]
    var subsDone: Bool

    init(
        id: String,
        fileId: UInt64 = 0,
        libraryId: UInt64? = nil,
        kind: String,
        title: String,
        year: Int64? = nil,
        season: Int64? = nil,
        episode: Int64? = nil,
        imdbId: String? = nil,
        name: String = "",
        size: UInt64 = 0,
        bytes: UInt64 = 0,
        state: OfflineState,
        error: String? = nil,
        path: String = "",
        poster: String? = nil,
        posterUrl: String? = nil,
        resolution: String? = nil,
        codec: String? = nil,
        addedAt: UInt64 = 0,
        doneAt: UInt64? = nil,
        position: Double = 0,
        duration: Double = 0,
        watched: Bool = false,
        videoId: String? = nil,
        note: String? = nil,
        missingSince: UInt64? = nil,
        subLangs: [String] = [],
        subPick: String? = nil,
        subs: [String] = [],
        subsDone: Bool = false
    ) {
        self.id = id
        self.fileId = fileId
        self.libraryId = libraryId
        self.kind = kind
        self.title = title
        self.year = year
        self.season = season
        self.episode = episode
        self.imdbId = imdbId
        self.name = name
        self.size = size
        self.bytes = bytes
        self.state = state
        self.error = error
        self.path = path
        self.poster = poster
        self.posterUrl = posterUrl
        self.resolution = resolution
        self.codec = codec
        self.addedAt = addedAt
        self.doneAt = doneAt
        self.position = position
        self.duration = duration
        self.watched = watched
        self.videoId = videoId
        self.note = note
        self.missingSince = missingSince
        self.subLangs = subLangs
        self.subPick = subPick
        self.subs = subs
        self.subsDone = subsDone
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        fileId = try c.decodeIfPresent(UInt64.self, forKey: .fileId) ?? 0
        libraryId = try c.decodeIfPresent(UInt64.self, forKey: .libraryId)
        kind = try c.decode(String.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        year = try c.decodeIfPresent(Int64.self, forKey: .year)
        season = try c.decodeIfPresent(Int64.self, forKey: .season)
        episode = try c.decodeIfPresent(Int64.self, forKey: .episode)
        imdbId = try c.decodeIfPresent(String.self, forKey: .imdbId)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        size = try c.decodeIfPresent(UInt64.self, forKey: .size) ?? 0
        bytes = try c.decodeIfPresent(UInt64.self, forKey: .bytes) ?? 0
        state = try c.decode(OfflineState.self, forKey: .state)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        poster = try c.decodeIfPresent(String.self, forKey: .poster)
        posterUrl = try c.decodeIfPresent(String.self, forKey: .posterUrl)
        resolution = try c.decodeIfPresent(String.self, forKey: .resolution)
        codec = try c.decodeIfPresent(String.self, forKey: .codec)
        addedAt = try c.decode(UInt64.self, forKey: .addedAt)
        doneAt = try c.decodeIfPresent(UInt64.self, forKey: .doneAt)
        position = try c.decodeIfPresent(Double.self, forKey: .position) ?? 0
        duration = try c.decodeIfPresent(Double.self, forKey: .duration) ?? 0
        watched = try c.decodeIfPresent(Bool.self, forKey: .watched) ?? false
        videoId = try c.decodeIfPresent(String.self, forKey: .videoId)
        note = try c.decodeIfPresent(String.self, forKey: .note)
        missingSince = try c.decodeIfPresent(UInt64.self, forKey: .missingSince)
        subLangs = try c.decodeIfPresent([String].self, forKey: .subLangs) ?? []
        subPick = try c.decodeIfPresent(String.self, forKey: .subPick)
        subs = try c.decodeIfPresent([String].self, forKey: .subs) ?? []
        subsDone = try c.decodeIfPresent(Bool.self, forKey: .subsDone) ?? false
    }

    /// Short payload sent to the web UI via `window.__cinemaOfflineDispatch`.
    var summaryPayload: [String: Any] {
        var obj: [String: Any] = [
            "id": id,
            "state": state.rawValue,
            "bytes": bytes,
            "size": size,
            "fileId": fileId,
        ]
        obj["error"] = error ?? NSNull()
        obj["videoId"] = videoId ?? NSNull()
        obj["note"] = note ?? NSNull()
        return obj
    }
}

/// Queued watch progress entry saved offline (section 8.10 / server S1).
struct OfflineProgressEntry: Codable, Equatable {
    var videoId: String
    var title: String?
    var position: Double
    var duration: Double
    var watched: Bool
    var at: UInt64
}
