import Foundation
import XCTest
@testable import DeskFleetLocalFiles

final class LoopbackWebUrlTests: XCTestCase {
    func testAcceptsHttpAndHttpsLoopbackUrlsWithExplicitOrDefaultPorts() {
        for raw in [
            "http://localhost:5173/docs",
            "https://localhost:5173/docs?tab=1#top",
            "http://localhost",
            "https://localhost/app",
            "http://127.0.0.1:8080",
            "https://127.0.0.1:8443/health",
            "http://[::1]:3000",
            "https://[::1]/",
        ] {
            let url = try! XCTUnwrap(URL(string: raw), raw)
            XCTAssertTrue(isLoopbackWebURL(url), "Expected \(raw) to be accepted")
        }
    }

    func testRejectsNonLoopbackNonHttpAndCredentialedUrls() {
        for raw in [
            "https://example.com:5173",
            "http://192.168.1.10:3000",
            "ftp://localhost:21",
            "javascript:alert(1)",
            "https://user:pass@localhost:5173",
            "http://user@127.0.0.1:8080",
        ] {
            if let url = URL(string: raw) {
                XCTAssertFalse(isLoopbackWebURL(url), "Expected \(raw) to be rejected")
            }
        }
    }
}
