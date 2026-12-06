import QuartzCore

/// Keeps ProMotion at 60–120 Hz only while a live viewer session is visible in the foreground.
struct RemoteDesktopDisplaySync {
    private(set) var streaming = false

    mutating func apply(_ command: [String: Any]) {
        switch command["type"] as? String {
        case "start":
            streaming = true
        case "stop", "close":
            streaming = false
        case "ui":
            guard let status = (command["state"] as? [String: Any])?["status"] as? String else { return }
            streaming = ["connecting", "starting", "connected"].contains(status)
        default:
            break
        }
    }

    func isRunning(visible: Bool, active: Bool, stopped: Bool) -> Bool {
        streaming && visible && active && !stopped
    }

    static func frameRateRange(maximumFramesPerSecond: Int) -> CAFrameRateRange {
        let maxRate = Float(min(max(maximumFramesPerSecond, 1), 120))
        let minRate = min(60, maxRate)
        return CAFrameRateRange(minimum: minRate, maximum: maxRate, preferred: maxRate)
    }
}
