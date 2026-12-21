import Foundation
import WebKit

/// Persistent store, queue coordinator, subtitle/poster fetcher, waiting-titles poller, and offline
/// progress queue for "On this iPad" (sections 8.1–8.10).
@MainActor
final class OfflineStore: ObservableObject {
    static let shared = OfflineStore()

    private static let cellularKey = "offline.allowsCellular"

    @Published private(set) var items: [OfflineItem] = []
    @Published var allowsCellular: Bool {
        didSet {
            UserDefaults.standard.set(allowsCellular, forKey: Self.cellularKey)
        }
    }
    @Published private(set) var freeBytes: UInt64?

    var onOpenRequested: (() -> Void)?
    weak var activeWebView: WKWebView?
    var activeServer: ServerConfig?

    let videosDir: URL
    let metaDir: URL
    let postersDir: URL
    private let listFile: URL
    private let progressQueueFile: URL

    private var progressQueue: [OfflineProgressEntry] = []
    private var retryCounts: [String: UInt32] = [:]
    private var retryTasks: [String: Task<Void, Never>] = [:]
    private var subsBusy = Set<String>()
    private var lastProgressEmit: TimeInterval = 0
    private var lastProgressSave: TimeInterval = 0
    private var polling = false
    private var pollPoked = false
    private var cookieObserver: AccessCookie?

    private init() {
        let fm = FileManager.default
        let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        self.videosDir = docs.appendingPathComponent("HomeBot Cinema", isDirectory: true)
        self.metaDir = appSupport.appendingPathComponent("offline", isDirectory: true)
        self.postersDir = metaDir.appendingPathComponent("posters", isDirectory: true)
        self.listFile = metaDir.appendingPathComponent("library.json")
        self.progressQueueFile = metaDir.appendingPathComponent("progress-queue.json")
        self.allowsCellular = UserDefaults.standard.bool(forKey: Self.cellularKey)

        ensureDirectories()
        loadState()
        wireDownloader()
        refreshFreeSpace()
        DownloadManager.shared.warmUp()
    }

    var hasAnyDownloads: Bool {
        !items.isEmpty
    }

    var hasFinished: Bool {
        items.contains { $0.state == .done }
    }

    var usedBytes: UInt64 {
        items.reduce(0) { acc, item in
            if item.state == .done {
                return acc + (item.size > 0 ? item.size : item.bytes)
            }
            return acc + item.bytes
        }
    }

    func fileURL(for item: OfflineItem) -> URL? {
        guard !item.path.isEmpty else { return nil }
        return videosDir.appendingPathComponent(item.path)
    }

    func posterURL(for item: OfflineItem) -> URL? {
        guard let name = item.poster, !name.isEmpty else { return nil }
        let url = postersDir.appendingPathComponent(name)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    func nextDownloadedEpisode(after item: OfflineItem) -> OfflineItem? {
        guard item.kind == "series", let curS = item.season, let curE = item.episode else { return nil }
        let matches = items.filter {
            $0.state == .done &&
                $0.kind == "series" &&
                $0.title == item.title &&
                $0.season == curS &&
                ($0.episode ?? -1) > curE
        }
        return matches.sorted { ($0.episode ?? 0) < ($1.episode ?? 0) }.first
    }

    func bindCookieObserver(to webView: WKWebView) {
        activeWebView = webView
        cookieObserver = AccessCookie(cookieStore: webView.configuration.websiteDataStore.httpCookieStore) { [weak self] in
            Task { @MainActor in
                await self?.handleCookieChange()
            }
        }
    }

    // MARK: - Persistence & directories

    private func ensureDirectories() {
        let fm = FileManager.default
        try? fm.createDirectory(at: videosDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: metaDir, withIntermediateDirectories: true)
        try? fm.createDirectory(at: postersDir, withIntermediateDirectories: true)
        // Exclude downloaded videos from iCloud backups (section 8.2).
        var res = URLResourceValues()
        res.isExcludedFromBackup = true
        var mutableVideos = videosDir
        try? mutableVideos.setResourceValues(res)
    }

    private func loadState() {
        let fm = FileManager.default
        if let data = try? Data(contentsOf: listFile) {
            do {
                var loaded = try JSONDecoder().decode([OfflineItem].self, from: data)
                loaded.removeAll { $0.state == .done && !fm.fileExists(atPath: videosDir.appendingPathComponent($0.path).path) }
                for i in loaded.indices {
                    if loaded[i].state == .downloading {
                        loaded[i].state = .queued
                    }
                    if loaded[i].videoId == nil {
                        loaded[i].videoId = OfflineRules.videoIDOf(
                            imdb: loaded[i].imdbId,
                            kind: loaded[i].kind,
                            season: loaded[i].season,
                            episode: loaded[i].episode
                        )
                    }
                    if loaded[i].state != .done && loaded[i].fileId != 0 && !loaded[i].path.isEmpty {
                        let part = OfflineRules.partURL(for: videosDir.appendingPathComponent(loaded[i].path))
                        loaded[i].bytes = ((try? fm.attributesOfItem(atPath: part.path)[.size]) as? NSNumber)?.uint64Value ?? 0
                    }
                }
                items = loaded
            } catch {
                let aside = metaDir.appendingPathComponent("library.unreadable-\(Int(Date().timeIntervalSince1970)).json")
                try? fm.moveItem(at: listFile, to: aside)
                print("[offline] library.json unreadable; moved aside")
                items = []
            }
        }
        if let qData = try? Data(contentsOf: progressQueueFile),
           let q = try? JSONDecoder().decode([OfflineProgressEntry].self, from: qData) {
            progressQueue = q
        }
        print("[offline] \(items.count) download(s) on this iPad")
    }

    private func saveItems() {
        try? FileManager.default.createDirectory(at: metaDir, withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(items) else { return }
        let tmp = metaDir.appendingPathComponent("library.json.tmp")
        if (try? data.write(to: tmp, options: .atomic)) != nil {
            _ = try? FileManager.default.replaceItemAt(listFile, withItemAt: tmp)
        }
    }

    private func saveProgressQueue() {
        try? FileManager.default.createDirectory(at: metaDir, withIntermediateDirectories: true)
        guard let data = try? JSONEncoder().encode(progressQueue) else { return }
        try? data.write(to: progressQueueFile, options: .atomic)
    }

    func refreshFreeSpace() {
        freeBytes = OfflineRules.freeSpace(at: videosDir)
    }

    // MARK: - Downloader callbacks

    private func wireDownloader() {
        DownloadManager.shared.callbacks = DownloadManager.Callbacks(
            onProgress: { [weak self] id, bytes, total in
                Task { @MainActor in
                    self?.handleProgress(id: id, bytes: bytes, total: total)
                }
            },
            onCompleted: { [weak self] id, finalSize in
                Task { @MainActor in
                    self?.handleCompleted(id: id, finalSize: finalSize)
                }
            },
            onDecisionFailure: { [weak self] id, decision, _ in
                Task { @MainActor in
                    self?.handleDecisionFailure(id: id, decision: decision)
                }
            },
            onNetworkFailure: { [weak self] id, message, progressed, _ in
                Task { @MainActor in
                    self?.handleNetworkFailure(id: id, message: message, progressed: progressed)
                }
            },
            targetURLForItem: { [weak self] id in
                guard let self else { return nil }
                // Thread-safe lookup via list snapshot on disk fallback if called early after relaunch.
                let path = MainActor.assumeIsolatedIfPossible {
                    self.items.first(where: { $0.id == id })?.path
                } ?? Self.readPathFromDisk(listFile: self.listFile, id: id)
                guard let path, !path.isEmpty else { return nil }
                return self.videosDir.appendingPathComponent(path)
            }
        )
    }

    private static func readPathFromDisk(listFile: URL, id: String) -> String? {
        guard let data = try? Data(contentsOf: listFile),
              let list = try? JSONDecoder().decode([OfflineItem].self, from: data) else {
            return nil
        }
        return list.first(where: { $0.id == id })?.path
    }

    private func handleProgress(id: String, bytes: UInt64, total: UInt64) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        items[idx].bytes = bytes
        if total > 0 && items[idx].size == 0 {
            items[idx].size = total
        }
        let now = ProcessInfo.processInfo.systemUptime
        if (now - lastProgressSave) >= OfflineRules.saveEvery {
            lastProgressSave = now
            saveItems()
        }
        emitToWeb(progressOnly: true)
    }

    private func handleCompleted(id: String, finalSize: UInt64) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        retryCounts.removeValue(forKey: id)
        retryTasks[id]?.cancel()
        retryTasks.removeValue(forKey: id)
        items[idx].state = .done
        items[idx].bytes = finalSize > 0 ? finalSize : items[idx].size
        items[idx].size = items[idx].bytes
        items[idx].error = nil
        items[idx].note = nil
        items[idx].doneAt = UInt64(Date().timeIntervalSince1970)
        let title = items[idx].title
        saveItems()
        refreshFreeSpace()
        emitToWeb(progressOnly: false)
        DownloadManager.notifyDownloaded(title: title)
        Task { await fetchSubtitles(for: [id]) }
        Task { await pump() }
    }

    private func handleDecisionFailure(id: String, decision: OfflineRules.Decision) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        switch decision {
        case .signin:
            items[idx].state = .signin
            items[idx].error = "A sign-in page answered (hotel Wi-Fi or Cinema): sign in, then open the library and the download continues"
        case .gone:
            items[idx].state = .failed
            items[idx].error = "This file is no longer on the server"
        case .restart(let total):
            items[idx].size = total
            items[idx].bytes = 0
            items[idx].state = .queued
            items[idx].error = "The file changed on the server. Retrying…"
            scheduleRetry(id: id, progressed: true)
        case .retry(let msg):
            if msg.hasPrefix("Not enough space") {
                items[idx].state = .failed
                items[idx].error = msg
            } else {
                items[idx].state = .queued
                items[idx].error = "\(msg). Retrying…"
                scheduleRetry(id: id, progressed: false)
            }
        case .append, .fromStart:
            break
        }
        saveItems()
        emitToWeb(progressOnly: false)
        Task { await pump() }
    }

    private func handleNetworkFailure(id: String, message: String, progressed: Bool) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        guard items[idx].state == .downloading || items[idx].state == .queued else { return }
        items[idx].state = .queued
        items[idx].error = "\(message). Retrying…"
        saveItems()
        emitToWeb(progressOnly: false)
        scheduleRetry(id: id, progressed: progressed)
    }

    private func scheduleRetry(id: String, progressed: Bool) {
        retryTasks[id]?.cancel()
        let nextCount = progressed ? 1 : ((retryCounts[id] ?? 0) + 1)
        retryCounts[id] = nextCount
        let delay = OfflineRules.backoff(nextCount)
        retryTasks[id] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
            guard !Task.isCancelled else { return }
            await self?.pump()
        }
    }

    private func handleCookieChange() async {
        let affected = DownloadManager.shared.cancelAllForCookieRefresh()
        if !affected.isEmpty {
            for id in affected {
                if let idx = items.firstIndex(where: { $0.id == id }), items[idx].state == .downloading {
                    items[idx].state = .queued
                }
            }
            saveItems()
            await pump()
        }
        await flushProgressQueue()
    }

    // MARK: - Page bridge API (`offline-add`, `offline-cancel`, `offline-sync`, `offline-open`)

    func add(fromPage arg: [String: Any]?) {
        let entries = (arg?["items"] as? [[String: Any]]) ?? []
        var postersToFetch: [(String, String)] = []
        let now = UInt64(Date().timeIntervalSince1970)
        for e in entries.prefix(500) {
            if (e["server"] as? Bool) == true {
                if let vid = (e["videoId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                   let idx = items.firstIndex(where: { $0.videoId == vid }) {
                    OfflineRules.retry(&items[idx])
                    continue
                }
                if case .success(let it) = OfflineRules.waitingFromPage(e, now: now) {
                    print("[offline] waiting for the server: \(it.id)")
                    if let url = it.posterUrl { postersToFetch.append((it.id, url)) }
                    items.append(it)
                }
                continue
            }
            if let fid = (e["fileId"] as? NSNumber)?.uint64Value,
               let idx = items.firstIndex(where: { $0.id == "lf_\(fid)" }) {
                OfflineRules.retry(&items[idx])
                continue
            }
            let taken = { (p: String) in self.items.contains { $0.path == p } }
            if case .success(let it) = OfflineRules.itemFromPage(e, pathTaken: taken, now: now) {
                print("[offline] queued \(it.id) (\(OfflineRules.humanBytes(it.size)))")
                let url = it.posterUrl
                OfflineRules.place(items: &items, newItem: it)
                if let url, items.contains(where: { $0.id == it.id && $0.poster == nil }) {
                    postersToFetch.append((it.id, url))
                }
            }
        }
        saveItems()
        emitToWeb(progressOnly: false)
        DownloadManager.requestNotificationPermissionIfNeeded()
        Task { await pump() }
        pollSoon()
        for (id, url) in postersToFetch {
            Task { await fetchPoster(id: id, urlString: url) }
        }
    }

    func cancel(id: String) {
        guard let item = items.first(where: { $0.id == id }), item.state != .done else { return }
        remove(id: id)
    }

    func syncFromPage() {
        var changed = false
        for i in items.indices where items[i].state == .signin {
            items[i].state = items[i].fileId == 0 ? .waiting : .queued
            items[i].error = nil
            changed = true
        }
        if changed {
            saveItems()
            Task { await pump() }
        }
        emitToWeb(progressOnly: false)
        pollSoon()
        let needSubs = items.filter { $0.state == .done && !$0.subsDone }.map(\.id)
        if !needSubs.isEmpty {
            Task { await fetchSubtitles(for: needSubs) }
        }
        Task { await flushProgressQueue() }
    }

    func openLibrary() {
        refreshFreeSpace()
        onOpenRequested?()
    }

    // MARK: - Native library actions

    func perform(action: String, id: String) {
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        switch action {
        case "pause":
            if items[idx].state == .queued || items[idx].state == .downloading {
                items[idx].state = .paused
                items[idx].error = nil
            }
            retryTasks[id]?.cancel()
            DownloadManager.shared.pause(id: id, keepResumeData: true)
        case "resume":
            OfflineRules.retry(&items[idx])
        case "remove":
            remove(id: id)
            return
        case "watched":
            items[idx].watched = true
            enqueueProgress(for: items[idx])
        case "unwatched":
            items[idx].watched = false
            items[idx].position = 0
            enqueueProgress(for: items[idx])
        default:
            return
        }
        saveItems()
        emitToWeb(progressOnly: false)
        Task { await pump() }
        pollSoon()
    }

    func remove(id: String) {
        retryTasks[id]?.cancel()
        retryTasks.removeValue(forKey: id)
        DownloadManager.shared.pause(id: id, keepResumeData: false)
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        let it = items.remove(at: idx)
        let fm = FileManager.default
        for sub in it.subs {
            try? fm.removeItem(at: videosDir.appendingPathComponent(sub))
        }
        if !it.path.isEmpty {
            let target = videosDir.appendingPathComponent(it.path)
            let part = OfflineRules.partURL(for: target)
            try? fm.removeItem(at: part)
            try? fm.removeItem(at: target)
            pruneEmptyDirs(startingAt: target.deletingLastPathComponent())
        }
        if let p = it.poster, !items.contains(where: { $0.poster == p }) {
            try? fm.removeItem(at: postersDir.appendingPathComponent(p))
        }
        saveItems()
        refreshFreeSpace()
        emitToWeb(progressOnly: false)
    }

    private func pruneEmptyDirs(startingAt dir: URL) {
        let fm = FileManager.default
        var cur = dir
        let rootPath = videosDir.standardizedFileURL.path
        while cur.standardizedFileURL.path != rootPath,
              cur.standardizedFileURL.path.hasPrefix(rootPath) {
            let contents = (try? fm.contentsOfDirectory(atPath: cur.path)) ?? []
            if contents.isEmpty {
                try? fm.removeItem(at: cur)
                cur = cur.deletingLastPathComponent()
            } else {
                break
            }
        }
    }

    func recordProgress(id: String, position: Double, duration: Double) {
        guard position.isFinite, duration.isFinite, position >= 0 else { return }
        guard let idx = items.firstIndex(where: { $0.id == id }) else { return }
        items[idx].position = position
        if duration > 0 {
            items[idx].duration = duration
            if position / duration > 0.90 {
                items[idx].watched = true
            }
        }
        saveItems()
        enqueueProgress(for: items[idx])
    }

    private func enqueueProgress(for item: OfflineItem) {
        guard let videoId = item.videoId, OfflineRules.videoIDOK(videoId) else { return }
        let entry = OfflineProgressEntry(
            videoId: videoId,
            title: item.title,
            position: item.position,
            duration: item.duration,
            watched: item.watched,
            at: UInt64(Date().timeIntervalSince1970 * 1000)
        )
        progressQueue.removeAll { $0.videoId == videoId }
        progressQueue.append(entry)
        if progressQueue.count > 200 {
            progressQueue = Array(progressQueue.suffix(200))
        }
        saveProgressQueue()
    }

    // MARK: - Queue pump & endpoint resolution

    func pump() async {
        var toStart: [OfflineItem] = []
        let currentRunning = DownloadManager.shared.activeCount()
        let slots = max(0, OfflineRules.maxActive - currentRunning)
        guard slots > 0 else { return }

        for i in items.indices {
            if toStart.count >= slots { break }
            if items[i].state == .queued && !DownloadManager.shared.isRunning(id: items[i].id) {
                items[i].state = .downloading
                items[i].error = nil
                toStart.append(items[i])
            }
        }
        guard !toStart.isEmpty else { return }
        saveItems()
        emitToWeb(progressOnly: false)

        let ep = await endpoint()
        for item in toStart {
            guard let (origin, token) = ep else {
                handleDecisionFailure(id: item.id, decision: .retry("No server is set up in this app"))
                continue
            }
            guard let target = fileURL(for: item) else {
                handleDecisionFailure(id: item.id, decision: .retry("Invalid download path"))
                continue
            }
            Task { await fetchSubtitles(for: [item.id]) }
            DownloadManager.shared.start(
                item: item,
                origin: origin,
                token: token,
                targetURL: target,
                allowsCellular: allowsCellular
            )
        }
    }

    func endpoint() async -> (URL, String?)? {
        guard let cfg = activeServer ?? ServerConfig.load() ?? ServerConfig.fromBundle(),
              let pub = URL(string: cfg.public) else {
            return nil
        }
        let loc = cfg.local.isEmpty ? nil : URL(string: cfg.local)
        let store = activeWebView?.configuration.websiteDataStore.httpCookieStore ?? WKWebsiteDataStore.default().httpCookieStore
        let pubToken = await AccessCookie.current(for: pub, in: store, requireFresh: true)
        var token = pubToken
        if token == nil, let loc {
            token = await HomeMode.freshLocalCookie(for: loc, in: store)?.value
        }
        if let loc, await HomeMode.probeReachable(origin: loc, timeout: HomeMode.startConnect) {
            return (loc, token)
        }
        return (pub, token)
    }

    func allCookieHeader(for origin: URL) async -> String? {
        let store = activeWebView?.configuration.websiteDataStore.httpCookieStore ?? WKWebsiteDataStore.default().httpCookieStore
        let cookies = await withCheckedContinuation { cont in
            store.getAllCookies { cont.resume(returning: $0) }
        }
        let matching = cookies.filter { AccessCookie.matches(cookie: $0, origin: origin) }
        guard !matching.isEmpty else { return nil }
        return matching.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }

    // MARK: - Waiting titles poller (section 8.6)

    func pollSoon() {
        pollPoked = true
        guard items.contains(where: { $0.state == .waiting }), !polling else { return }
        polling = true
        Task { [weak self] in
            guard let self else { return }
            while self.items.contains(where: { $0.state == .waiting }) {
                self.pollPoked = false
                await self.pollOnce()
                var waited: TimeInterval = 0
                while self.items.contains(where: { $0.state == .waiting }) &&
                    waited < OfflineRules.pollEvery &&
                    (waited < OfflineRules.pollGap || !self.pollPoked) {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    waited += 1
                }
            }
            self.polling = false
        }
    }

    private func pollOnce() async {
        var ids = Array(Set(items.filter { $0.state == .waiting }.compactMap(\.videoId))).sorted()
        if ids.count > 200 { ids = Array(ids.prefix(200)) }
        guard !ids.isEmpty else { return }

        guard let (origin, token) = await endpoint() else {
            for i in items.indices where items[i].state == .waiting {
                items[i].note = "No server is set up in this app"
            }
            emitToWeb(progressOnly: false)
            return
        }
        if (token ?? "").isEmpty && origin.scheme?.lowercased() == "https" {
            for i in items.indices where items[i].state == .waiting {
                items[i].note = OfflineRules.signInNote
            }
            emitToWeb(progressOnly: false)
            return
        }

        var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        comps?.path = "/api/offline/videos"
        comps?.queryItems = [URLQueryItem(name: "ids", value: ids.joined(separator: ","))]
        guard let url = comps?.url else { return }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token, !token.isEmpty {
            req.setValue("\(AccessCookie.cookieName)=\(token)", forHTTPHeaderField: "Cookie")
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        let session = URLSession(configuration: cfg, delegate: NoRedirectDelegate.shared, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { return }
            let ct = http.value(forHTTPHeaderField: "Content-Type")
            switch OfflineRules.pollVerdict(status: http.statusCode, contentType: ct) {
            case .read:
                guard data.count <= (1 << 20),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let videos = obj["videos"] as? [String: Any] else {
                    return
                }
                let queued = OfflineRules.applyPoll(items: &items, videos: videos, at: UInt64(Date().timeIntervalSince1970))
                for id in queued {
                    print("[offline] \(id): in the server's library now")
                    if let it = items.first(where: { $0.id == id && $0.poster == nil }), let u = it.posterUrl {
                        Task { await fetchPoster(id: id, urlString: u) }
                    }
                }
            case .signin:
                for i in items.indices where items[i].state == .waiting {
                    items[i].note = OfflineRules.signInNote
                }
            case .unsupported:
                for i in items.indices where items[i].state == .waiting {
                    items[i].note = "Waiting: the server needs an update for this"
                }
            case .retry(let msg):
                for i in items.indices where items[i].state == .waiting {
                    items[i].note = "\(msg): checking again in a minute"
                }
            }
        } catch {
            for i in items.indices where items[i].state == .waiting {
                items[i].note = "Connection dropped: checking again in a minute"
            }
        }
        saveItems()
        emitToWeb(progressOnly: false)
        await pump()
    }

    // MARK: - Subtitles & posters (sections 8.7 & 8.4)

    func fetchSubtitles(for ids: [String]) async {
        for id in ids {
            guard let item = items.first(where: { $0.id == id }),
                  !item.subsDone, item.fileId != 0,
                  subsBusy.insert(id).inserted else {
                continue
            }
            defer { subsBusy.remove(id) }
            await saveSubs(for: item)
        }
    }

    private func saveSubs(for item: OfflineItem) async {
        guard let (origin, token) = await endpoint() else { return }
        if (token ?? "").isEmpty && origin.scheme?.lowercased() == "https" { return }

        let langs = item.subLangs.isEmpty ? "eng" : item.subLangs.joined(separator: ",")
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        let session = URLSession(configuration: cfg, delegate: NoRedirectDelegate.shared, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        func fetch(_ path: String, maxBytes: Int) async -> Data? {
            var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false)
            comps?.path = path
            comps?.queryItems = [URLQueryItem(name: "langs", value: langs)]
            guard let url = comps?.url else { return nil }
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
            if let token, !token.isEmpty {
                req.setValue("\(AccessCookie.cookieName)=\(token)", forHTTPHeaderField: "Cookie")
            }
            guard let (data, resp) = try? await session.data(for: req),
                  let http = resp as? HTTPURLResponse,
                  http.statusCode == 200,
                  data.count <= maxBytes,
                  !(http.value(forHTTPHeaderField: "Content-Type")?.lowercased().hasPrefix("text/html") ?? false) else {
                return nil
            }
            return data
        }

        guard let listData = await fetch("/api/offline/subtitles/\(item.fileId)", maxBytes: 1 << 20),
              let json = try? JSONSerialization.jsonObject(with: listData) as? [String: Any],
              let rawSubs = json["subtitles"] as? [[String: Any]] else {
            return
        }

        let wanted: [(String, String?)] = rawSubs.compactMap { s in
            guard let key = s["key"] as? String, key.count == 24,
                  key.allSatisfy({ ($0 >= "0" && $0 <= "9") || ($0 >= "a" && $0 <= "f") }) else {
                return nil
            }
            let lang = (s["lang"] as? String).flatMap { OfflineRules.langOK($0) ? $0 : nil }
            return (key, lang)
        }.prefix(OfflineRules.maxSubs).map { $0 }

        let fm = FileManager.default
        for old in item.subs {
            try? fm.removeItem(at: videosDir.appendingPathComponent(old))
        }
        let targetRel = item.path
        let relDir: String
        let videoName: String
        if let slash = targetRel.lastIndex(of: "/") {
            relDir = String(targetRel[..<slash])
            videoName = String(targetRel[targetRel.index(after: slash)...])
        } else {
            relDir = ""
            videoName = targetRel
        }
        let dir = relDir.isEmpty ? videosDir : videosDir.appendingPathComponent(relDir, isDirectory: true)
        if !wanted.isEmpty {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        var saved: [String] = []
        var names: [String] = []
        var complete = true
        for (key, lang) in wanted {
            guard let bytes = await fetch("/api/offline/subtitles/\(item.fileId)/\(key)", maxBytes: OfflineRules.maxSubBytes) else {
                complete = false
                continue
            }
            guard let ext = OfflineRules.subExt(bytes) else { continue }
            let name = OfflineRules.subName(videoName: videoName, lang: lang, ext: ext, taken: names)
            do {
                try bytes.write(to: dir.appendingPathComponent(name), options: .atomic)
                saved.append(relDir.isEmpty ? name : "\(relDir)/\(name)")
                names.append(name)
            } catch {
                complete = false
            }
        }

        if let idx = items.firstIndex(where: { $0.id == item.id }) {
            items[idx].subs = saved
            items[idx].subsDone = complete
            saveItems()
        } else {
            for s in saved { try? fm.removeItem(at: videosDir.appendingPathComponent(s)) }
        }
    }

    private func fetchPoster(id: String, urlString: String) async {
        guard OfflineRules.posterURLOK(urlString),
              let url = URL(string: urlString),
              let item = items.first(where: { $0.id == id }) else {
            return
        }
        let key = item.libraryId.map { "item-\($0)" }
            ?? item.imdbId.map { "imdb-\($0)" }
            ?? id
        if let existing = items.first(where: {
            ($0.libraryId != nil && $0.libraryId == item.libraryId) ||
                ($0.imdbId != nil && $0.imdbId == item.imdbId)
        })?.poster {
            if let idx = items.firstIndex(where: { $0.id == id }) {
                items[idx].poster = existing
                saveItems()
            }
            return
        }

        var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 20)
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              let http = resp as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              data.count <= OfflineRules.maxPosterBytes else {
            return
        }
        let ct = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
        let ext: String
        if ct.hasPrefix("image/png") { ext = "png" }
        else if ct.hasPrefix("image/webp") { ext = "webp" }
        else if ct.hasPrefix("image/jpeg") || ct.hasPrefix("image/jpg") { ext = "jpg" }
        else { return }

        let filename = "\(key).\(ext)"
        let dst = postersDir.appendingPathComponent(filename)
        try? FileManager.default.createDirectory(at: postersDir, withIntermediateDirectories: true)
        if (try? data.write(to: dst, options: .atomic)) != nil,
           let idx = items.firstIndex(where: { $0.id == id }) {
            items[idx].poster = filename
            saveItems()
        }
    }

    // MARK: - Flush offline watch progress back to server (section 8.10 / S1)

    func flushProgressQueue() async {
        guard !progressQueue.isEmpty, let (origin, _) = await endpoint() else { return }
        guard let cookieHeader = await allCookieHeader(for: origin),
              cookieHeader.contains("cinema_pid=") else {
            return
        }
        var comps = URLComponents(url: origin, resolvingAgainstBaseURL: false)
        comps?.path = "/api/offline/progress"
        guard let url = comps?.url else { return }

        let batch = Array(progressQueue.prefix(200))
        guard let body = try? JSONEncoder().encode(["items": batch]) else { return }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "POST"
        req.httpBody = body
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")

        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpCookieStorage = nil
        let session = URLSession(configuration: cfg, delegate: NoRedirectDelegate.shared, delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        if let (_, resp) = try? await session.data(for: req),
           let http = resp as? HTTPURLResponse,
           http.statusCode == 200 {
            let sent = Set(batch.map { "\($0.videoId)|\($0.at)" })
            progressQueue.removeAll { sent.contains("\($0.videoId)|\($0.at)") }
            saveProgressQueue()
            print("[offline] synced \(batch.count) offline watch progress update(s)")
        }
    }

    // MARK: - Emit state to web UI

    func emitToWeb(progressOnly: Bool) {
        if progressOnly {
            let now = ProcessInfo.processInfo.systemUptime
            if (now - lastProgressEmit) < OfflineRules.progressEvery {
                return
            }
            lastProgressEmit = now
        }
        let payload: [String: Any] = ["items": items.map(\.summaryPayload)]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let str = String(data: data, encoding: .utf8),
              let litData = try? JSONSerialization.data(withJSONObject: [str]),
              let wrapped = String(data: litData, encoding: .utf8) else {
            return
        }
        let literal = String(wrapped.dropFirst().dropLast())
        let js = "window.__cinemaOfflineDispatch&&window.__cinemaOfflineDispatch(\(literal))"
        activeWebView?.evaluateJavaScript(js, completionHandler: nil)
    }
}

private extension MainActor {
    static func assumeIsolatedIfPossible<T>(_ body: @MainActor () -> T) -> T? {
        if Thread.isMainThread {
            return MainActor.assumeIsolated(body)
        }
        return nil
    }
}
