import QuartzCore
import XCTest
@testable import DeskFleetLocalFiles

final class RemoteDesktopDisplaySyncTests: XCTestCase {
    func testFrameRateRangeRequests60To120HzWithinDisplayBounds() {
        XCTAssertEqual(
            RemoteDesktopDisplaySync.frameRateRange(maximumFramesPerSecond: 120),
            CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        )
        XCTAssertEqual(
            RemoteDesktopDisplaySync.frameRateRange(maximumFramesPerSecond: 60),
            CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
        )
        XCTAssertEqual(
            RemoteDesktopDisplaySync.frameRateRange(maximumFramesPerSecond: 240),
            CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
        )
        XCTAssertEqual(
            RemoteDesktopDisplaySync.frameRateRange(maximumFramesPerSecond: 30),
            CAFrameRateRange(minimum: 30, maximum: 30, preferred: 30)
        )
    }

    func testDisplayLinkRunsOnlyWhileForegroundViewerHasAnActiveSession() {
        var sync = RemoteDesktopDisplaySync()
        XCTAssertFalse(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "ui", "state": ["status": "connecting"]])
        XCTAssertTrue(sync.isRunning(visible: true, active: true, stopped: false))
        XCTAssertFalse(sync.isRunning(visible: false, active: true, stopped: false))
        XCTAssertFalse(sync.isRunning(visible: true, active: false, stopped: false))
        XCTAssertFalse(sync.isRunning(visible: true, active: true, stopped: true))

        sync.apply(["type": "pauseInput", "paused": true])
        XCTAssertTrue(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "ui", "state": ["status": "disconnected"]])
        XCTAssertFalse(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "start"])
        XCTAssertTrue(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "stop"])
        XCTAssertFalse(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "ui", "state": ["status": "connected"]])
        XCTAssertTrue(sync.isRunning(visible: true, active: true, stopped: false))

        sync.apply(["type": "ui", "state": ["status": "error"]])
        XCTAssertFalse(sync.isRunning(visible: true, active: true, stopped: false))
    }
}
