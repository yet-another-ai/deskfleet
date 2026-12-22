import CoreGraphics
import XCTest
@testable import DeskFleetLocalFiles

final class PageCaptureBoundsTests: XCTestCase {
    func testClampsRequestedRectWithinWebViewBounds() {
        let bounds = CGRect(x: 0, y: 0, width: 390, height: 844)
        XCTAssertEqual(
            clampPageCaptureRect(PageCaptureRequest(x: 10, y: 20, width: 100, height: 50), bounds: bounds),
            CGRect(x: 10, y: 20, width: 100, height: 50)
        )
        XCTAssertEqual(
            clampPageCaptureRect(PageCaptureRequest(x: -10, y: 800, width: 500, height: 100), bounds: bounds),
            CGRect(x: 0, y: 800, width: 390, height: 44)
        )
        XCTAssertEqual(clampPageCaptureRect(nil, bounds: bounds), bounds)
    }

    func testRejectsEmptyOrOutOfBoundsCaptureRects() {
        let bounds = CGRect(x: 0, y: 0, width: 390, height: 844)
        XCTAssertNil(clampPageCaptureRect(PageCaptureRequest(x: 400, y: 0, width: 50, height: 50), bounds: bounds))
        XCTAssertNil(clampPageCaptureRect(PageCaptureRequest(x: 10, y: 10, width: 0, height: 50), bounds: bounds))
        XCTAssertNil(clampPageCaptureRect(PageCaptureRequest(x: .nan, y: 0, width: 50, height: 50), bounds: bounds))
        XCTAssertNil(clampPageCaptureRect(nil, bounds: .zero))
    }
}
