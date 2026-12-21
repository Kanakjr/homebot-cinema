import Foundation
import WebKit

/// Reads `CF_Authorization` from `WKWebsiteDataStore.httpCookieStore` on demand and decodes its JWT `exp`.
/// Never cache a token longer than one request and never log its value.
final class AccessCookie: NSObject, WKHTTPCookieStoreObserver {
    static let cookieName = "CF_Authorization"
    static let minValidSeconds: TimeInterval = 60

    private weak var cookieStore: WKHTTPCookieStore?
    private let onChange: (() -> Void)?

    init(cookieStore: WKHTTPCookieStore? = nil, onChange: (() -> Void)? = nil) {
        self.cookieStore = cookieStore
        self.onChange = onChange
        super.init()
        if let cookieStore {
            cookieStore.add(self)
        }
    }

    deinit {
        cookieStore?.remove(self)
    }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        onChange?()
    }

    /// Seconds left until JWT `exp` claim (no signature verification; the server verifies signatures).
    /// Returns nil when malformed or already expired.
    static func ttl(of token: String, now: Date = Date()) -> Int? {
        let parts = token.split(separator: ".")
        guard parts.count >= 2 else { return nil }
        var b64 = String(parts[1])
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        while b64.hasSuffix("=") { b64.removeLast() }
        let rem = b64.count % 4
        if rem > 0 { b64 += String(repeating: "=", count: 4 - rem) }
        guard let data = Data(base64Encoded: b64),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let exp = (json["exp"] as? NSNumber)?.doubleValue,
              exp.isFinite else {
            return nil
        }
        let left = Int(exp - now.timeIntervalSince1970)
        return left >= 0 ? left : nil
    }

    static func isFresh(_ token: String, now: Date = Date()) -> Bool {
        guard let remaining = ttl(of: token, now: now) else { return false }
        return TimeInterval(remaining) > minValidSeconds
    }

    static func matches(cookie: HTTPCookie, origin: URL) -> Bool {
        guard let host = origin.host?.lowercased() else { return false }
        if cookie.isSecure && origin.scheme?.lowercased() != "https" { return false }
        let domain = cookie.domain.lowercased()
        if domain.hasPrefix(".") {
            let bare = String(domain.dropFirst())
            return host == bare || host.hasSuffix("." + bare)
        }
        return host == domain
    }

    /// Read the current `CF_Authorization` cookie for `origin` directly from the WKWebView cookie store.
    /// When `requireFresh` is true, returns nil if the token has 60 s or less remaining.
    static func current(
        for origin: URL,
        in store: WKHTTPCookieStore = WKWebsiteDataStore.default().httpCookieStore,
        requireFresh: Bool = false,
        completion: @escaping (String?) -> Void
    ) {
        store.getAllCookies { cookies in
            let match = cookies.first { cookie in
                cookie.name == cookieName && matches(cookie: cookie, origin: origin)
            }
            guard let value = match?.value, !value.isEmpty else {
                completion(nil)
                return
            }
            if requireFresh && !isFresh(value) {
                completion(nil)
                return
            }
            completion(value)
        }
    }

    static func current(
        for origin: URL,
        in store: WKHTTPCookieStore = WKWebsiteDataStore.default().httpCookieStore,
        requireFresh: Bool = false
    ) async -> String? {
        await withCheckedContinuation { cont in
            current(for: origin, in: store, requireFresh: requireFresh) { value in
                cont.resume(returning: value)
            }
        }
    }

    static func deleteAll(
        named name: String = cookieName,
        for origin: URL,
        in store: WKHTTPCookieStore = WKWebsiteDataStore.default().httpCookieStore
    ) async {
        let cookies = await withCheckedContinuation { cont in
            store.getAllCookies { cont.resume(returning: $0) }
        }
        for c in cookies where c.name == name && matches(cookie: c, origin: origin) {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                store.delete(c) { cont.resume() }
            }
        }
    }
}
