import Foundation
import UserNotifications

/// Background `URLSession` downloader for offline titles (section 8.5).
/// Supports force-quit survival, resumeData + HTTP Range `.part` append fallback, redirect blocking,
/// captive-portal/sign-in detection, cellular toggle, and live cookie refresh.
final class DownloadManager: NSObject, URLSessionDownloadDelegate, URLSessionTaskDelegate {
    static let shared = DownloadManager()

    static var sessionIdentifier: String {
        "\(Bundle.main.bundleIdentifier ?? "dev.homebot.cinema.ipad").offline"
    }

    struct TaskMeta: Codable {
        var id: String
        var offset: UInt64
        var expectedSize: UInt64
        var isRangeAppend: Bool
    }

    struct Callbacks {
        var onProgress: (_ id: String, _ bytes: UInt64, _ total: UInt64) -> Void
        var onCompleted: (_ id: String, _ finalSize: UInt64) -> Void
        var onDecisionFailure: (_ id: String, _ decision: OfflineRules.Decision, _ resumeData: Data?) -> Void
        var onNetworkFailure: (_ id: String, _ message: String, _ progressed: Bool, _ resumeData: Data?) -> Void
        var targetURLForItem: (_ id: String) -> URL?
    }

    var callbacks: Callbacks?

    private let lock = NSLock()
    private var backgroundCompletionHandler: (() -> Void)?
    private var activeTasks: [String: URLSessionDownloadTask] = [:]
    private var lastBytesByID: [String: UInt64] = [:]
    private var sessionStorage: URLSession?
    private var resumeDir: URL

    override init() {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        self.resumeDir = appSupport.appendingPathComponent("offline/resume", isDirectory: true)
        super.init()
        try? FileManager.default.createDirectory(at: resumeDir, withIntermediateDirectories: true)
    }

    private var session: URLSession {
        lock.lock()
        defer { lock.unlock() }
        if let existing = sessionStorage {
            return existing
        }
        let cfg = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        cfg.sessionSendsLaunchEvents = true
        cfg.isDiscretionary = false
        cfg.allowsCellularAccess = true // Controlled per-request so toggling cellular takes effect immediately.
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        let s = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        sessionStorage = s
        return s
    }

    func warmUp() {
        _ = session
    }

    func setBackgroundCompletionHandler(_ handler: @escaping () -> Void) {
        lock.lock()
        backgroundCompletionHandler = handler
        lock.unlock()
        _ = session
    }

    func activeCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return activeTasks.count
    }

    func isRunning(id: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return activeTasks[id] != nil
    }

    func start(
        item: OfflineItem,
        origin: URL,
        token: String?,
        targetURL: URL,
        allowsCellular: Bool
    ) {
        guard let url = OfflineRules.streamURL(origin: origin, fileId: item.fileId) else {
            callbacks?.onDecisionFailure(item.id, .retry("Invalid server address"), nil)
            return
        }
        if origin.scheme?.lowercased() == "https", (token ?? "").isEmpty {
            callbacks?.onDecisionFailure(item.id, .signin, nil)
            return
        }

        let partURL = OfflineRules.partURL(for: targetURL)
        let fm = FileManager.default
        let partSize = ((try? fm.attributesOfItem(atPath: partURL.path)[.size]) as? NSNumber)?.uint64Value ?? 0
        let dir = targetURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)

        if partSize > item.size {
            try? fm.removeItem(at: partURL)
            clearResumeData(id: item.id)
        } else if partSize == item.size && item.size > 0 {
            do {
                if fm.fileExists(atPath: targetURL.path) { try fm.removeItem(at: targetURL) }
                try fm.moveItem(at: partURL, to: targetURL)
                callbacks?.onCompleted(item.id, item.size)
                return
            } catch {
                callbacks?.onDecisionFailure(item.id, .retry("Could not finish file"), nil)
                return
            }
        }

        let offset = partSize <= item.size ? partSize : 0
        if let free = OfflineRules.freeSpace(at: dir) {
            let need = item.size > offset ? (item.size - offset) : 0
            if free < need + OfflineRules.keepFree {
                callbacks?.onDecisionFailure(
                    item.id,
                    .retry("Not enough space on this iPad: needs \(OfflineRules.humanBytes(need)), \(OfflineRules.humanBytes(free)) free"),
                    nil
                )
                return
            }
        }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
        req.httpMethod = "GET"
        req.allowsCellularAccess = allowsCellular
        req.httpShouldHandleCookies = false
        req.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range")
        if let token, !token.isEmpty {
            req.setValue("\(AccessCookie.cookieName)=\(token)", forHTTPHeaderField: "Cookie")
        }

        // Prefer saved resumeData when available and bytes are untouched; fall back to Range append.
        // When cookie changes, callers clear resumeData so a fresh request carries the new Cookie header.
        let task: URLSessionDownloadTask
        let meta: TaskMeta
        if let saved = loadResumeData(id: item.id), offset == 0 {
            task = session.downloadTask(withResumeData: saved)
            meta = TaskMeta(id: item.id, offset: 0, expectedSize: item.size, isRangeAppend: false)
        } else {
            task = session.downloadTask(with: req)
            meta = TaskMeta(id: item.id, offset: offset, expectedSize: item.size, isRangeAppend: offset > 0)
        }
        if let data = try? JSONEncoder().encode(meta), let text = String(data: data, encoding: .utf8) {
            task.taskDescription = text
        }

        lock.lock()
        activeTasks[item.id] = task
        lastBytesByID[item.id] = offset
        lock.unlock()
        task.resume()
    }

    func pause(id: String, keepResumeData: Bool) {
        lock.lock()
        let task = activeTasks.removeValue(forKey: id)
        lock.unlock()
        guard let task else { return }
        if keepResumeData {
            task.cancel { [weak self] data in
                if let data, !data.isEmpty {
                    self?.saveResumeData(data, id: id)
                }
            }
        } else {
            clearResumeData(id: id)
            task.cancel()
        }
    }

    func cancelAllForCookieRefresh() -> [String] {
        lock.lock()
        let pairs = Array(activeTasks)
        activeTasks.removeAll()
        lock.unlock()
        for (id, task) in pairs {
            // New Cookie header requires a fresh Range request rather than old resumeData request headers.
            clearResumeData(id: id)
            task.cancel()
        }
        return pairs.map(\.key)
    }

    func clearResumeData(id: String) {
        try? FileManager.default.removeItem(at: resumeDir.appendingPathComponent("\(id).resume"))
    }

    private func saveResumeData(_ data: Data, id: String) {
        try? FileManager.default.createDirectory(at: resumeDir, withIntermediateDirectories: true)
        try? data.write(to: resumeDir.appendingPathComponent("\(id).resume"), options: .atomic)
    }

    private func loadResumeData(id: String) -> Data? {
        try? Data(contentsOf: resumeDir.appendingPathComponent("\(id).resume"))
    }

    private func decodeMeta(_ task: URLSessionTask) -> TaskMeta? {
        guard let desc = task.taskDescription, let data = desc.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(TaskMeta.self, from: data)
    }

    // MARK: - URLSessionTaskDelegate & URLSessionDownloadDelegate

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Never follow redirects (302 to Cloudflare login must trigger `.signin`, never save HTML as video).
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard let meta = decodeMeta(downloadTask) else { return }
        let combined = meta.isRangeAppend
            ? meta.offset + UInt64(max(0, totalBytesWritten))
            : UInt64(max(0, totalBytesWritten))
        let total = meta.expectedSize > 0
            ? meta.expectedSize
            : (meta.isRangeAppend ? meta.offset : 0) + UInt64(max(0, totalBytesExpectedToWrite))
        lock.lock()
        lastBytesByID[meta.id] = combined
        lock.unlock()
        callbacks?.onProgress(meta.id, combined, total)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        guard let meta = decodeMeta(downloadTask) else { return }
        lock.lock()
        activeTasks.removeValue(forKey: meta.id)
        lock.unlock()

        guard let http = downloadTask.response as? HTTPURLResponse else {
            callbacks?.onNetworkFailure(meta.id, "Invalid response from server", false, nil)
            return
        }
        let header: (String) -> String? = { name in
            for (k, v) in http.allHeaderFields {
                if let ks = k as? String, ks.caseInsensitiveCompare(name) == .orderedSame {
                    return v as? String
                }
            }
            return nil
        }
        let contentLen = http.expectedContentLength >= 0 ? UInt64(http.expectedContentLength) : nil
        let decision = OfflineRules.decide(
            status: http.statusCode,
            offset: meta.offset,
            expected: meta.expectedSize,
            contentRange: header("Content-Range"),
            contentType: header("Content-Type"),
            contentLength: contentLen
        )

        guard let targetURL = callbacks?.targetURLForItem(meta.id) else {
            return
        }
        let partURL = OfflineRules.partURL(for: targetURL)
        let fm = FileManager.default

        switch decision {
        case .signin, .gone, .restart, .retry:
            if case .restart = decision {
                try? fm.removeItem(at: partURL)
                clearResumeData(id: meta.id)
            }
            callbacks?.onDecisionFailure(meta.id, decision, nil)

        case .fromStart:
            do {
                try fm.createDirectory(at: targetURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                if fm.fileExists(atPath: partURL.path) { try fm.removeItem(at: partURL) }
                try fm.moveItem(at: location, to: partURL)
                if fm.fileExists(atPath: targetURL.path) { try fm.removeItem(at: targetURL) }
                try fm.moveItem(at: partURL, to: targetURL)
                clearResumeData(id: meta.id)
                let finalSize = ((try? fm.attributesOfItem(atPath: targetURL.path)[.size]) as? NSNumber)?.uint64Value ?? meta.expectedSize
                callbacks?.onCompleted(meta.id, finalSize)
            } catch {
                callbacks?.onDecisionFailure(meta.id, .retry("Could not save file"), nil)
            }

        case .append:
            do {
                let total = try OfflineRules.appendFile(from: location, to: partURL, maxTotalSize: meta.expectedSize)
                if total == meta.expectedSize {
                    if fm.fileExists(atPath: targetURL.path) { try fm.removeItem(at: targetURL) }
                    try fm.moveItem(at: partURL, to: targetURL)
                    clearResumeData(id: meta.id)
                    callbacks?.onCompleted(meta.id, total)
                } else {
                    callbacks?.onNetworkFailure(meta.id, "The connection closed early", total > meta.offset, nil)
                }
            } catch {
                try? fm.removeItem(at: partURL)
                clearResumeData(id: meta.id)
                callbacks?.onDecisionFailure(meta.id, .retry(error.localizedDescription), nil)
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let meta = decodeMeta(task), let error else { return }
        let nsErr = error as NSError
        lock.lock()
        activeTasks.removeValue(forKey: meta.id)
        let lastBytes = lastBytesByID[meta.id] ?? meta.offset
        lock.unlock()

        // Explicit cancellation (pause / remove / cookie refresh) is handled by the caller.
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        let resumeData = nsErr.userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        if let resumeData, !resumeData.isEmpty {
            saveResumeData(resumeData, id: meta.id)
        }
        let msg: String
        switch nsErr.code {
        case NSURLErrorTimedOut:
            msg = "The connection timed out"
        case NSURLErrorCannotConnectToHost, NSURLErrorCannotFindHost, NSURLErrorNotConnectedToInternet:
            msg = "Cannot reach the server"
        default:
            msg = "The connection dropped"
        }
        callbacks?.onNetworkFailure(meta.id, msg, lastBytes > meta.offset, resumeData)
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        lock.lock()
        let handler = backgroundCompletionHandler
        backgroundCompletionHandler = nil
        lock.unlock()
        DispatchQueue.main.async {
            handler?()
        }
    }

    // MARK: - Local completion notifications

    static func requestNotificationPermissionIfNeeded() {
        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { settings in
            if settings.authorizationStatus == .notDetermined {
                center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
            }
        }
    }

    static func notifyDownloaded(title: String) {
        let content = UNMutableNotificationContent()
        content.title = "Downloaded: \(title)"
        content.body = "Ready to watch offline on this iPad."
        let req = UNNotificationRequest(identifier: "offline-\(UUID().uuidString)", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
    }
}
