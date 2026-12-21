import Foundation
import Combine

/// App-level connection state for Phase 1 (home mode switching is added in Phase 5).
@MainActor
final class AppState: ObservableObject {
    enum Phase: Equatable {
        case checking
        case needsSetup
        case ready(origin: URL)
        case unreachable(message: String)
    }

    private static let lastOriginKey = "cinema.lastGoodOrigin"

    @Published var server: ServerConfig?
    @Published var phase: Phase = .checking
    @Published var showSetupSheet = false
    @Published var showOfflineLibrary = false
    @Published var prefersFullscreenChrome = false

    init() {
        self.server = ServerConfig.load() ?? ServerConfig.fromBundle()
    }

    /// Start-up decision (section 4.6 + Home Mode + instant cached launch):
    /// Immediately opens `lastGoodOrigin` (when it belongs to the configured server) so cold launch
    /// renders from WebKit/URLCache with zero blocking probe spinner, while validating reachability in
    /// the background. If no cached origin exists, probes local first (fresh cookie) then public.
    func startUpCheck() {
        guard let config = server else {
            phase = .needsSetup
            return
        }
        let cachedOrigin = Self.loadLastGoodOrigin(for: config)
        if let cachedOrigin {
            phase = .ready(origin: cachedOrigin)
        } else {
            phase = .checking
        }
        Task {
            if !config.local.isEmpty,
               let localURL = URL(string: config.local) {
                let localUp = await HomeMode.probeReachable(origin: localURL, timeout: HomeMode.startConnect)
                if localUp, await HomeMode.freshLocalCookie(for: localURL) != nil {
                    print("[home] start-up: local server reachable with fresh session")
                    Self.saveLastGoodOrigin(localURL)
                    if cachedOrigin != localURL {
                        phase = .ready(origin: localURL)
                    }
                    return
                }
            }
            let ok = await Self.probeReachable(origin: config.public, timeout: 4.0)
            if ok, let url = URL(string: config.public) {
                Self.saveLastGoodOrigin(url)
                if cachedOrigin == nil {
                    phase = .ready(origin: url)
                }
            } else {
                // Both local and public probes failed on startup: surface offline library cleanly.
                phase = .unreachable(message: "Can't reach your server. Showing downloads on this iPad.")
            }
        }
    }

    func didConfigureServer(_ config: ServerConfig) {
        server = config
        showSetupSheet = false
        if let url = URL(string: config.public) {
            Self.saveLastGoodOrigin(url)
            phase = .ready(origin: url)
        } else {
            phase = .needsSetup
        }
    }

    private static func loadLastGoodOrigin(for config: ServerConfig) -> URL? {
        guard let raw = UserDefaults.standard.string(forKey: lastOriginKey),
              let url = URL(string: raw),
              config.allowsOrigin(of: url) else {
            return nil
        }
        return url
    }

    private static func saveLastGoodOrigin(_ url: URL) {
        if let origin = ServerConfig.originURL(of: url) {
            UserDefaults.standard.set(origin.absoluteString, forKey: lastOriginKey)
        }
    }

    /// Any HTTP status from `GET /api/me` counts as reachable (401 is fine). No cookies, no cache.
    static func probeReachable(origin: String, timeout: TimeInterval = 0.4) async -> Bool {
        guard let base = URL(string: origin),
              let url = URL(string: "/api/me", relativeTo: base)?.absoluteURL else {
            return false
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeout
        cfg.timeoutIntervalForResource = timeout
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpCookieStorage = nil
        let session = URLSession(configuration: cfg, delegate: NoRedirectDelegate.shared, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        do {
            let (_, resp) = try await session.data(for: req)
            return resp is HTTPURLResponse
        } catch {
            return false
        }
    }
}

/// Prevents `URLSession` from following redirects during probes or sensitive requests.
final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    static let shared = NoRedirectDelegate()

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
