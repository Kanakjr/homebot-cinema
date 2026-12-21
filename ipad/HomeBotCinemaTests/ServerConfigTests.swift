import XCTest
@testable import HomeBotCinema

/// Direct port of tests in `desktop/src-tauri/src/server.rs`.
final class ServerConfigTests: XCTestCase {
    func testAddresses() throws {
        XCTAssertEqual(try ServerConfig.normalize("cinema.example.com", allowEmpty: false), "https://cinema.example.com")
        XCTAssertEqual(try ServerConfig.normalize(" https://cinema.example.com/some/path ", allowEmpty: false), "https://cinema.example.com")
        XCTAssertEqual(try ServerConfig.normalize("https://cinema.example.com:8443", allowEmpty: false), "https://cinema.example.com:8443")
        XCTAssertEqual(try ServerConfig.normalize("http://localhost:3002", allowEmpty: false), "http://localhost:3002")
        XCTAssertEqual(try ServerConfig.normalize("http://192.168.1.20:3002", allowEmpty: false), "http://192.168.1.20:3002")
        XCTAssertEqual(try ServerConfig.normalize("http://172.20.0.5", allowEmpty: false), "http://172.20.0.5")
        XCTAssertEqual(try ServerConfig.normalize("http://10.0.0.5:3002", allowEmpty: false), "http://10.0.0.5:3002")
        XCTAssertEqual(try ServerConfig.normalize("http://mybox.local:3002", allowEmpty: false), "http://mybox.local:3002")

        XCTAssertThrowsError(try ServerConfig.normalize("http://cinema.example.com", allowEmpty: false))
        XCTAssertThrowsError(try ServerConfig.normalize("http://172.40.0.5", allowEmpty: false))
        XCTAssertThrowsError(try ServerConfig.normalize("ftp://x", allowEmpty: false))
        XCTAssertThrowsError(try ServerConfig.normalize("", allowEmpty: false))
        XCTAssertEqual(try ServerConfig.normalize("", allowEmpty: true), "")
    }

    func testLocalMustBePrivate() throws {
        let s = try ServerConfig.validate(public: "cinema.example.com", local: "http://localhost:3002")
        XCTAssertEqual(s, ServerConfig(public: "https://cinema.example.com", local: "http://localhost:3002"))
        XCTAssertThrowsError(try ServerConfig.validate(public: "cinema.example.com", local: "https://other.example.com"))
        XCTAssertEqual(try ServerConfig.validate(public: "http://localhost:3002", local: "http://localhost:3002").local, "")
    }

    func testAllowsOrigin() {
        let cfg = ServerConfig(public: "https://cinema.example.com", local: "http://192.168.1.20:3002")
        XCTAssertTrue(cfg.allowsOrigin(of: URL(string: "https://cinema.example.com/api/me")!))
        XCTAssertTrue(cfg.allowsOrigin(of: URL(string: "https://cinema.example.com:443/")!))
        XCTAssertTrue(cfg.allowsOrigin(of: URL(string: "http://192.168.1.20:3002/#/library")!))
        XCTAssertFalse(cfg.allowsOrigin(of: URL(string: "https://evil.example.com/")!))
        XCTAssertFalse(cfg.allowsOrigin(of: URL(string: "http://192.168.1.20:3003/")!))
    }

    func testTokenTTL() {
        // JWT payload: {"exp": 1800000000} -> base64url
        let payload = Data(#"{"exp":1800000000}"#.utf8)
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        let jwt = "eyJhbGciOiJub25lIn0.\(payload).sig"
        let now = Date(timeIntervalSince1970: 1_799_999_800)
        XCTAssertEqual(AccessCookie.ttl(of: jwt, now: now), 200)
        XCTAssertTrue(AccessCookie.isFresh(jwt, now: now))

        let almostExpired = Date(timeIntervalSince1970: 1_799_999_960)
        XCTAssertEqual(AccessCookie.ttl(of: jwt, now: almostExpired), 40)
        XCTAssertFalse(AccessCookie.isFresh(jwt, now: almostExpired))

        XCTAssertNil(AccessCookie.ttl(of: "not-a-jwt", now: now))
    }
}
