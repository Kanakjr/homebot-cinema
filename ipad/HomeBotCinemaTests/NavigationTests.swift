import XCTest
@testable import HomeBotCinema

final class NavigationTests: XCTestCase {
    private let config = ServerConfig(public: "https://cinema.example.org", local: "http://192.168.1.10:3002")

    private func opensInSafari(_ link: String, from page: String?) -> Bool {
        WebViewCoordinator.opensInSafari(URL(string: link)!, from: page.flatMap { URL(string: $0) }, config: config)
    }

    func testSignInTapsStayInTheApp() {
        let google = "https://accounts.google.com/o/oauth2/v2/auth"
        XCTAssertFalse(opensInSafari(google, from: "https://team.cloudflareaccess.com/cdn-cgi/access/login/x"))
        XCTAssertFalse(opensInSafari(google, from: "https://cinema.example.org/cdn-cgi/access/login"))
        XCTAssertFalse(opensInSafari("https://accounts.google.com/next", from: google))
        XCTAssertFalse(opensInSafari(google, from: nil))
    }

    func testOutsideLinksFromCinemaOpenInSafari() {
        XCTAssertTrue(opensInSafari("https://www.imdb.com/title/tt0411008/", from: "https://cinema.example.org/#/"))
        XCTAssertTrue(opensInSafari("https://www.imdb.com/", from: "http://192.168.1.10:3002/#/settings"))
    }

    func testCinemaAndCloudflareStayInTheApp() {
        XCTAssertFalse(opensInSafari("https://cinema.example.org/#/library", from: "https://cinema.example.org/#/"))
        XCTAssertFalse(opensInSafari("https://team.cloudflareaccess.com/cdn-cgi/access/logout", from: "https://cinema.example.org/#/"))
    }
}
