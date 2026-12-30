import Foundation

/// The current platform state shared by the reducer and the NSH TSX control surface.
struct RemoteDesktopControlState {
    var ui: [String: Any] = [:]
    var relativeMouse = false
    var paused = false
    var dragging = false
    var relativeMouseBeforeDrag: Bool? = nil
    var keyboardOpen = false
    static let defaultTextFocus: [String: Bool] = [
        "remoteFocused": false, "secure": false, "autoOpened": false, "dismissed": false,
    ]
    var autoKeyboard = true
    var inputSecure = false
    var composingText = ""
    var textFocus = defaultTextFocus
    var pasteShift = false
    var modifiers = RemoteDesktopModifiers()
    var reverseScroll = false
    var clipboardSharing = true
    var fullscreen = true
    var canDrawer = true
    var drawer = false
    var pinchZoom = true
    var insets: [Double] = [0, 0, 0, 0]

    var snapshot: [String: Any] {
        var current: [String: Any] = ["status": "starting", "title": "", "displays": [], "displayId": 0,
                                      "control": false, "inputReady": false, "secureAttention": false]
        current.merge(ui) { _, next in next }
        var snapshot: [String: Any] = ["ui": current, "mobile": true, "relativeMouse": relativeMouse, "paused": paused,
                "dragging": dragging, "fullscreen": fullscreen, "canDrawer": canDrawer, "drawer": drawer,
                "keyboardOpen": keyboardOpen,
                "autoKeyboard": autoKeyboard, "inputSecure": inputSecure, "composingText": composingText,
                "textFocus": textFocus, "pasteShift": pasteShift,
                "reverseScroll": reverseScroll, "clipboardSharing": clipboardSharing,
                "pinchZoom": pinchZoom, "modifiers": modifiers.flags, "insets": insets]
        snapshot["relativeMouseBeforeDrag"] = relativeMouseBeforeDrag ?? NSNull()
        return snapshot
    }
}
