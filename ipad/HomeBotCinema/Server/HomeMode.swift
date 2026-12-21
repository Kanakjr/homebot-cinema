import Foundation
import WebKit

/// Port of `desktop/src-tauri/src/home.rs` ("Home mode", section 4.4).
/// When the household server is reachable on the local Wi-Fi network, talks to it directly instead of
/// going out through Cloudflare and back. Never switches while video is loaded/playing, and never logs tokens.
enum HomeMode {
    /// Start-up probe connect timeout (kept short so launch never stalls).
    static let startConnect: TimeInterval = 0.4
    /// Watcher probe timeout (patience avoids false fallbacks that force a page reload).
    static let probeConnect: TimeInterval = 1.5
    /// Interval between background reachability probes.
    static let probeInterval: TimeInterval = 3.0
    /// Leave the local address only after this many failed probes in a row.
    static let leaveAfterFails: Int = 3
    /// Switch (back) to the local address only after this many good probes in a row.
    static let returnAfterOks: Int = 2
    /// Hold-off after leaving an unreachable local server; doubles per fallback up to `maxCooldown`.
    static let firstCooldown: TimeInterval = 60.0
    static let maxCooldown: TimeInterval = 20.0 * 60.0
    /// Time spent steadily on the local address before cooldown resets to `firstCooldown`.
    static let stableReset: TimeInterval = 10.0 * 60.0
    /// Minimum time between automatic origin switches.
    static let minMoveInterval: TimeInterval = 10.0
    /// Maximum cookie hand-over attempts per local page load before falling back to public for this run.
    static let maxHandoverAttempts: Int = 2

    /// Smoothed local-server reachability so a single slow probe never triggers a reload.
    struct Health {
        private(set) var fails: Int = 0
        private(set) var oks: Int = 0
        private(set) var cooldown: TimeInterval = HomeMode.firstCooldown
        private(set) var holdUntil: TimeInterval?
        private(set) var onLocalSince: TimeInterval?

        /// Probe while showing the local address. Returns true when the server counts as gone.
        mutating func localProbe(up: Bool, now: TimeInterval) -> Bool {
            oks = 0
            if onLocalSince == nil {
                onLocalSince = now
            }
            if up {
                fails = 0
                if let since = onLocalSince, (now - since) >= HomeMode.stableReset {
                    cooldown = HomeMode.firstCooldown
                }
                return false
            }
            fails += 1
            return fails >= HomeMode.leaveAfterFails
        }

        /// Called right after leaving the local address because it appeared unreachable.
        mutating func leftLocal(now: TimeInterval) {
            fails = 0
            oks = 0
            onLocalSince = nil
            holdUntil = now + cooldown
            cooldown = min(cooldown * 2.0, HomeMode.maxCooldown)
        }

        /// Probe while showing the public address. Returns true when local may be used (again).
        mutating func publicProbe(up: Bool, now: TimeInterval) -> Bool {
            fails = 0
            onLocalSince = nil
            oks = up ? (oks + 1) : 0
            guard oks >= HomeMode.returnAfterOks else { return false }
            if let holdUntil {
                return now >= holdUntil
            }
            return true
        }
    }

    /// Maps `current` (path, query, `#fragment`) onto `origin` so switching preserves the route.
    /// Cloudflare's own `/cdn-cgi/...` paths only exist at the public edge and map to root.
    static func samePageAt(origin: URL, current: URL) -> URL {
        guard var target = URLComponents(url: origin, resolvingAgainstBaseURL: false) else {
            return origin
        }
        let curComps = URLComponents(url: current, resolvingAgainstBaseURL: false)
        let path = curComps?.path ?? ""
        if path.hasPrefix("/cdn-cgi/") {
            target.path = "/"
            target.query = nil
            target.fragment = nil
            return target.url ?? origin
        }
        target.path = path.isEmpty ? "/" : path
        target.percentEncodedQuery = curComps?.percentEncodedQuery
        target.percentEncodedFragment = curComps?.percentEncodedFragment
        return target.url ?? origin
    }

    /// Builds a safe `document.cookie=<json literal>` expression for handing `CF_Authorization`
    /// to a local IP/HTTP page (WKWebView does not send API-injected cookies to IP hosts).
    static func injectCookieJS(token: String, ttl: Int) -> String? {
        let cookieValue = "\(AccessCookie.cookieName)=\(token); path=/; SameSite=Lax; Max-Age=\(ttl)"
        guard let data = try? JSONSerialization.data(withJSONObject: [cookieValue]),
              let wrapped = String(data: data, encoding: .utf8),
              wrapped.count >= 2 else {
            return nil
        }
        let literal = String(wrapped.dropFirst().dropLast())
        return "document.cookie=\(literal)"
    }

    /// A usable sign-in cookie for the local address: must be script-set (`!isHTTPOnly`) and fresh.
    /// An HttpOnly copy on the local host can only come from the cookie API, which WebKit ignores on IP hosts.
    static func freshLocalCookie(
        for local: URL,
        in store: WKHTTPCookieStore? = nil
    ) async -> HTTPCookie? {
        let resolvedStore: WKHTTPCookieStore
        if let store {
            resolvedStore = store
        } else {
            resolvedStore = await MainActor.run { WKWebsiteDataStore.default().httpCookieStore }
        }
        let cookies = await withCheckedContinuation { cont in
            Task { @MainActor in
                resolvedStore.getAllCookies { cont.resume(returning: $0) }
            }
        }
        return cookies.first { cookie in
            cookie.name == AccessCookie.cookieName &&
                !cookie.isHTTPOnly &&
                AccessCookie.matches(cookie: cookie, origin: local) &&
                AccessCookie.isFresh(cookie.value)
        }
    }

    /// Reachability check (`GET /api/me`, any HTTP status counts as up; no cookies, no redirects).
    static func probeReachable(origin: URL, timeout: TimeInterval = probeConnect) async -> Bool {
        guard let url = URL(string: "/api/me", relativeTo: origin)?.absoluteURL else {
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

/// Per-scene background watcher keeping the `WKWebView` on the fastest reachable server origin.
final class HomeModeWatcher {
    private var task: Task<Void, Never>?
    private var activeConfig: ServerConfig?

    deinit {
        stop()
    }

    func stop() {
        task?.cancel()
        task = nil
        activeConfig = nil
    }

    func start(
        config: ServerConfig,
        webView: WKWebView,
        isBusy: @escaping () -> Bool
    ) {
        if activeConfig == config, task != nil {
            return
        }
        stop()
        guard !config.local.isEmpty,
              let publicURL = URL(string: config.public),
              let localURL = URL(string: config.local) else {
            print("[home] no local origin configured; using public address")
            return
        }
        activeConfig = config
        print("[home] watching local=\(config.local) public=\(config.public)")

        task = Task { [weak webView] in
            var health = HomeMode.Health()
            var lastMove = ProcessInfo.processInfo.systemUptime - 60.0
            var handoverAttempts = 0
            var gaveUp = false

            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(HomeMode.probeInterval * 1_000_000_000))
                if Task.isCancelled || gaveUp {
                    if gaveUp { return }
                    continue
                }
                guard let webView else { return }
                let currentURL = await MainActor.run { webView.url }
                guard let cur = currentURL else { continue }

                let busy = isBusy()
                let now = ProcessInfo.processInfo.systemUptime
                let store = await MainActor.run { webView.configuration.websiteDataStore.httpCookieStore }

                if ServerConfig.sameOrigin(cur, publicURL) {
                    let up = await HomeMode.probeReachable(origin: localURL, timeout: HomeMode.probeConnect)
                    if Task.isCancelled { return }
                    let shouldSwitch = health.publicProbe(up: up, now: now)
                    if shouldSwitch && !busy && (now - lastMove) > HomeMode.minMoveInterval {
                        let publicToken = await AccessCookie.current(for: publicURL, in: store, requireFresh: true)
                        if publicToken != nil {
                            print("[home] signed in; switching to the local server")
                            handoverAttempts = 0
                            lastMove = now
                            let target = HomeMode.samePageAt(origin: localURL, current: cur)
                            await MainActor.run {
                                webView.load(URLRequest(url: target))
                            }
                        }
                    }
                } else if ServerConfig.sameOrigin(cur, localURL) {
                    if cur.path.hasPrefix("/cdn-cgi/") {
                        print("[home] sign-out: leaving the local server")
                        await AccessCookie.deleteAll(for: localURL, in: store)
                        let signOutURL = URL(string: cur.path, relativeTo: publicURL)?.absoluteURL ?? publicURL
                        await MainActor.run {
                            webView.load(URLRequest(url: signOutURL))
                        }
                        continue
                    }

                    let up = await HomeMode.probeReachable(origin: localURL, timeout: HomeMode.probeConnect)
                    if Task.isCancelled { return }
                    if health.localProbe(up: up, now: now) {
                        if !busy {
                            print("[home] local server not reachable (\(HomeMode.leaveAfterFails) probes in a row); using the public address")
                            health.leftLocal(now: now)
                            lastMove = now
                            let target = HomeMode.samePageAt(origin: publicURL, current: cur)
                            await MainActor.run {
                                webView.load(URLRequest(url: target))
                            }
                        }
                        continue
                    }

                    let localCookie = await HomeMode.freshLocalCookie(for: localURL, in: store)
                    if localCookie != nil {
                        handoverAttempts = 0
                        continue
                    }

                    if handoverAttempts < HomeMode.maxHandoverAttempts,
                       let token = await AccessCookie.current(for: publicURL, in: store, requireFresh: true),
                       let ttl = AccessCookie.ttl(of: token),
                       let js = HomeMode.injectCookieJS(token: token, ttl: ttl) {
                        handoverAttempts += 1
                        await AccessCookie.deleteAll(for: localURL, in: store)
                        print("[home] gave the local page your sign-in (attempt \(handoverAttempts)); reloading")
                        let ok = await withCheckedContinuation { (cont: CheckedContinuation<Bool, Never>) in
                            Task { @MainActor in
                                webView.evaluateJavaScript(js) { _, error in
                                    if let error {
                                        print("[home] document.cookie failed: \(error.localizedDescription)")
                                        cont.resume(returning: false)
                                    } else {
                                        cont.resume(returning: true)
                                    }
                                }
                            }
                        }
                        if ok {
                            await MainActor.run {
                                webView.reload()
                            }
                        }
                    } else if !busy {
                        if handoverAttempts >= HomeMode.maxHandoverAttempts {
                            print("[home] could not hand sign-in to local address; staying on public for this run")
                            gaveUp = true
                        } else {
                            print("[home] sign-in needed; going to the public address")
                        }
                        lastMove = now
                        let target = HomeMode.samePageAt(origin: publicURL, current: cur)
                        await MainActor.run {
                            webView.load(URLRequest(url: target))
                        }
                    }
                }
            }
        }
    }
}
