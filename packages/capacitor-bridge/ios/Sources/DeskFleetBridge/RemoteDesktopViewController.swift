import GameController
import QuartzCore
import UIKit
import UIKit.UIGestureRecognizerSubclass

@_silgen_name("deskfleet_ios_mount_window")
private func mountWindow(_ root: UnsafeMutableRawPointer, _ keyboard: UnsafeMutableRawPointer,
                         _ controls: UnsafeMutableRawPointer, _ sessionId: UnsafePointer<CChar>) -> UnsafeMutableRawPointer
@_silgen_name("deskfleet_ios_send_key_chord")
private func sendKeyChord(_ video: UnsafeMutableRawPointer, _ codes: UnsafeRawPointer)
@_silgen_name("deskfleet_ios_video_stop")
private func stopVideo(_ video: UnsafeMutableRawPointer)
@_silgen_name("deskfleet_ios_video_configure_clipboard")
private func configureClipboard(_ video: UnsafeMutableRawPointer, _ enabled: Bool, _ sharing: Bool)
@_silgen_name("deskfleet_ios_video_reset_session")
private func resetVideoSession(_ video: UnsafeMutableRawPointer)
@_silgen_name("deskfleet_ios_video_sync_clipboard")
private func syncClipboard(_ video: UnsafeMutableRawPointer)

@_silgen_name("deskfleet_ios_pointer_install")
private func installPointer(_ video: UnsafeMutableRawPointer) -> UnsafeMutableRawPointer?
@_silgen_name("deskfleet_ios_pointer_configure")
private func configurePointer(_ pointer: UnsafeMutableRawPointer, _ enabled: Bool, _ reverseScroll: Bool)
@_silgen_name("deskfleet_ios_touch_frame")
private func sendTouchFrame(_ video: UnsafeMutableRawPointer?, _ cancelled: Bool, _ flags: UInt32,
                            _ density: Double, _ count: UInt8,
                            _ id0: Int64, _ x0: Double, _ y0: Double,
                            _ id1: Int64, _ x1: Double, _ y1: Double,
                            _ id2: Int64, _ x2: Double, _ y2: Double)
@_silgen_name("deskfleet_ios_touch_reset")
private func resetTouchGestures(_ video: UnsafeMutableRawPointer?)

private final class DisplayLinkTarget {
    @objc func tick(_ link: CADisplayLink) {}
}

/// Forwards active direct/pencil touches to the shared Rust multi-touch state machine.
private final class DirectTouchRecognizer: UIGestureRecognizer {
    private var active: [UITouch] = []
    var onFrame: (([UITouch], Bool) -> Void)?

    override init(target: Any?, action: Selector?) {
        super.init(target: target, action: action)
        allowedTouchTypes = [UITouch.TouchType.direct, .pencil].map { NSNumber(value: $0.rawValue) }
        cancelsTouchesInView = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        for touch in touches where !active.contains(where: { $0 === touch }) {
            active.append(touch)
        }
        onFrame?(active, false)
        state = state == .possible ? .began : .changed
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        onFrame?(active, false)
        if state == .began || state == .changed { state = .changed }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        active.removeAll { ended in touches.contains(where: { $0 === ended }) }
        onFrame?(active, false)
        state = active.isEmpty ? .ended : .changed
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        active.removeAll()
        onFrame?([], true)
        state = .cancelled
    }

    override func reset() {
        active.removeAll()
        super.reset()
    }
}

final class RemoteDesktopViewController: UIViewController, UISheetPresentationControllerDelegate {
    let sessionId: String
    var onToggleDrawer: ((Bool) -> Void)?
    var onSheetDismissedToBackground: (() -> Void)?
    var onDrawerPresentationChanged: ((Bool) -> Void)?
    var holdsKeyboardFocus: Bool { keyboardOpen || keyboard.isFirstResponder || controls.ownsKeyboardFocus }

    private var metalView: UIView!
    private let controls: RemoteDesktopControls
    private let keyboard = RemoteDesktopKeyboard()
    private var modifiers = RemoteDesktopModifiers()
    private var reverseScroll = false
    private var clipboardSharing = true
    private var autoKeyboard = true
    private var keyboardOpen = false
    private var inputSecure = false
    private var composingText = ""
    private var textFocus = RemoteDesktopControlState.defaultTextFocus
    private var suppressingKeyboardDismiss = false
    private var pinchZoom = true
    private var pointer: UnsafeMutableRawPointer? // Borrowed from the video view.
    private var fullscreen = true
    private(set) var inDrawer = false
    private var reconfiguringPresentation = false
    private var state: [String: Any] = [:]
    private var relative = false
    private var relativeMouseBeforeDrag: Bool? = nil
    private var paused = false
    private var terminalPaste = false
    private var dragLocked = false
    private var viewerVisible = false
    private var closeSent = false
    private var stopped = false
    private var displaySync = RemoteDesktopDisplaySync()
    private var displayLink: CADisplayLink?
    private var inForeground = true

    init(sessionId: String) {
        self.sessionId = sessionId
        self.controls = RemoteDesktopControls(sessionId: sessionId)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        let link = displayLink
        if Thread.isMainThread { link?.invalidate() }
        else if let link { DispatchQueue.main.async { link.invalidate() } }
    }

    private var connected: Bool { state["status"] as? String == "connected" }

    private var inputEnabled: Bool {
        connected && state["control"] as? Bool == true
            && state["inputReady"] as? Bool == true && !paused
    }

    override var prefersStatusBarHidden: Bool { !inDrawer && fullscreen }
    override var prefersHomeIndicatorAutoHidden: Bool { !inDrawer && fullscreen }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { inDrawer ? [] : .all }
    override var editingInteractionConfiguration: UIEditingInteractionConfiguration { .none }

    override func viewDidLoad() {
        super.viewDidLoad()
        resetSession()
        let video = sessionId.withCString { idPtr in
            mountWindow(Unmanaged.passUnretained(view!).toOpaque(),
                        Unmanaged.passUnretained(keyboard).toOpaque(),
                        Unmanaged.passUnretained(controls).toOpaque(),
                        idPtr)
        }
        metalView = Unmanaged<UIView>.fromOpaque(video).takeUnretainedValue()
        keyboard.video = metalView
        keyboard.canForwardShortcut = { [weak self] in self?.inputEnabled == true }
        keyboard.isModifierShortcut = { [weak self] text in self?.modifiers.code(for: text) != nil }
        controls.action = { [weak self] action in self?.handleAction(action) }
        keyboard.sendText = { [weak self] text in self?.sendText(text) }
        keyboard.sendKey = { [weak self] code in self?.pressKey(code) }
        keyboard.composingTextChanged = { [weak self] text in
            guard let self, self.composingText != text else { return }
            self.composingText = text
            self.updateControls()
        }
        keyboard.visibilityChanged = { [weak self] visible in
            guard let self else { return }
            if !visible && !self.suppressingKeyboardDismiss {
                // Silent close already cleared keyboardOpen; ignore the trailing end-editing.
                if !self.keyboardOpen { return }
                // Panel capture can churn first responder without a user dismiss.
                if self.controls.ownsKeyboardFocus { return }
                self.handleAction(["type": "keyboardHidden"])
                return
            }
            // UIKit must finish changing the text responder before restoring hardware focus.
            DispatchQueue.main.async { [weak self] in self?.updateControls() }
        }

        pointer = installPointer(Unmanaged.passUnretained(metalView).toOpaque())
        let directTouch = DirectTouchRecognizer(target: nil, action: nil)
        directTouch.onFrame = { [weak self] touches, cancelled in
            self?.handleTouchFrame(touches: touches, cancelled: cancelled)
        }
        metalView.addGestureRecognizer(directTouch)

        inForeground = UIApplication.shared.applicationState != .background
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(handleFocusLost), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(handleDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(handleWillEnterForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        center.addObserver(self, selector: #selector(handleDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(windowFocusChanged(_:)), name: UIWindow.didResignKeyNotification, object: nil)
        center.addObserver(self, selector: #selector(windowFocusChanged(_:)), name: UIWindow.didBecomeKeyNotification, object: nil)
        updateControls()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        viewerVisible = true
        inForeground = (view.window?.windowScene?.activationState ?? .foregroundActive) != .background
        updateHardwareFocus()
        updateDisplayLink()
        UIApplication.shared.isIdleTimerDisabled = true
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        viewerVisible = false
        updateDisplayLink()
        UIApplication.shared.isIdleTimerDisabled = false
        if !closeSent { handleFocusLost() }
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if closeSent {
            detachWindow()
        }
    }

    func setDrawerMode(_ enabled: Bool) {
        inDrawer = enabled
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
        if isViewLoaded { updateControls() }
    }

    func beginPresentationReconfiguration() {
        reconfiguringPresentation = true
        closeKeyboardSilently()
        handleFocusLost()
    }

    func endPresentationReconfiguration() {
        reconfiguringPresentation = false
        if isViewLoaded { updateControls() }
    }

    func enterBackgroundHidden() {
        viewerVisible = false
        closeKeyboardSilently()
        handleFocusLost()
        updateDisplayLink()
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard !closeSent, !stopped, !reconfiguringPresentation else { return }
        enterBackgroundHidden()
        onSheetDismissedToBackground?()
    }

    func sheetPresentationControllerDidChangeSelectedDetentIdentifier(
        _ sheetPresentationController: UISheetPresentationController
    ) {
        guard !stopped, !reconfiguringPresentation else { return }
        switch sheetPresentationController.selectedDetentIdentifier {
        case .large:
            guard inDrawer else { return }
            setDrawerMode(false)
            onDrawerPresentationChanged?(false)
        case .medium:
            guard !inDrawer else { return }
            setDrawerMode(true)
            onDrawerPresentationChanged?(true)
        default:
            break
        }
    }

    private func detachWindow() {
        guard !stopped else { return }
        stopped = true
        displayLink?.invalidate()
        displayLink = nil
        NotificationCenter.default.removeObserver(self)
        if let metalView { stopVideo(Unmanaged.passUnretained(metalView).toOpaque()) }
        pointer = nil
        keyboard.video = nil
        controls.stop()
    }

    func prepareForExternalStop() {
        guard !closeSent else { return }
        viewerVisible = false
        closeSent = true
        state["inputReady"] = false
        resetSession()
        releaseInput()
        closeKeyboardSilently()
        updateHardwareFocus()
        detachWindow()
    }

    func applyViewerCommand(_ command: [String: Any]) {
        precondition(Thread.isMainThread)
        displaySync.apply(command)
        if command["type"] as? String == "ui", let next = command["state"] as? [String: Any] {
            let wasEnabled = inputEnabled
            let wasConnected = connected
            let changedDisplay = state["displayId"] as? Int != next["displayId"] as? Int
            state = next
            if wasConnected && !connected { resetSession() }
            switch next["theme"] as? String {
            case "dark": overrideUserInterfaceStyle = .dark
            case "light": overrideUserInterfaceStyle = .light
            default: overrideUserInterfaceStyle = .unspecified
            }
            handleAction(["type": "sessionChanged", "value": ["wasEnabled": wasEnabled,
                                                               "displayChanged": changedDisplay]])
        } else if command["type"] as? String == "start" {
            resetSession()
        } else if ["stop", "close"].contains(command["type"] as? String ?? "") {
            state["inputReady"] = false
            resetSession()
            updateHardwareFocus()
            releaseInput()
            closeKeyboardSilently()
            updateControls()
        }
        updateDisplayLink()
    }

    private func updateHardwareFocus() {
        guard !stopped, let metalView else { return }
        let activeInput = viewerVisible && inputEnabled && view.window?.isKeyWindow == true
            && view.window?.windowScene?.activationState == .foregroundActive
        if let pointer { configurePointer(pointer, activeInput, reverseScroll) }
        let capture = activeInput && !keyboardOpen && !keyboard.isFirstResponder && !controls.ownsKeyboardFocus
        if capture && !metalView.isFirstResponder { metalView.becomeFirstResponder() }
        if !capture && metalView.isFirstResponder { metalView.resignFirstResponder() }
    }

    private var controlState: RemoteDesktopControlState {
        RemoteDesktopControlState(ui: state, relativeMouse: relative, paused: paused, dragging: dragLocked,
                                  relativeMouseBeforeDrag: relativeMouseBeforeDrag,
                                  keyboardOpen: keyboardOpen, autoKeyboard: autoKeyboard,
                                  inputSecure: inputSecure, composingText: composingText, textFocus: textFocus,
                                  pasteShift: terminalPaste, modifiers: modifiers,
                                  reverseScroll: reverseScroll, clipboardSharing: clipboardSharing,
                                  fullscreen: fullscreen, canDrawer: true, drawer: inDrawer,
                                  pinchZoom: pinchZoom,
                                  insets: inDrawer ? [0, 14, 0, 0] : [0, 0, 0, 0])
    }

    private func closeKeyboardSilently() {
        suppressingKeyboardDismiss = true
        keyboardOpen = false
        keyboard.resignFirstResponder()
        viewIfLoaded?.endEditing(true)
        // textViewDidEndEditing can arrive after this method returns.
        DispatchQueue.main.async { [weak self] in
            self?.suppressingKeyboardDismiss = false
        }
    }

    private func sendText(_ text: String) {
        guard inputEnabled else { return }
        if let code = modifiers.code(for: text) {
            pressKey(code)
        } else {
            releaseInput(forTyping: true)
            let mac = state["platform"] as? String == "darwin"
            send(["type": "text", "text": text, "pasteCode": mac ? "MetaLeft" : "ControlLeft", "pasteShift": !mac && terminalPaste, "secure": inputSecure])
            updateControls()
        }
    }

    func applyRemoteTextInputFocus(_ payload: String) {
        precondition(Thread.isMainThread)
        guard !stopped,
              let data = payload.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              object["type"] as? String == "textInputFocus",
              let focused = object["focused"] as? Bool else { return }
        if focused && inDrawer && !holdsKeyboardFocus { return }
        let secure = object["secure"] as? Bool ?? false
        let activated = object["activated"] as? Bool ?? false
        handleAction(["type": "remoteTextInputFocus", "value": [
            "focused": focused, "secure": secure, "activated": activated,
            "hardwareKeyboard": GCKeyboard.coalesced != nil,
        ]])
    }

    private func updateControls() {
        if !stopped, let metalView {
            configureClipboard(Unmanaged.passUnretained(metalView).toOpaque(), inputEnabled, clipboardSharing)
        }
        updateHardwareFocus()
        controls.update(state: controlState)
        viewIfLoaded?.setNeedsLayout()
    }

    private func handleAction(_ action: [String: Any]) {
        precondition(Thread.isMainThread)
        for effect in controls.effects(for: action, state: controlState) {
            switch effect["type"] as? String {
            case "release":
                releaseInput(preserveSelectedModifiers: effect["value"] as? Bool == true)
            case "paused":
                paused = effect["value"] as? Bool == true
                send(["type": "pauseInput", "paused": paused])
            case "relativeMouse": relative = effect["value"] as? Bool == true
            case "relativeMouseBeforeDrag":
                relativeMouseBeforeDrag = effect["value"] as? Bool
            case "dragButton":
                dragLocked = effect["value"] as? Bool == true
                sendTouch(dragLocked ? 11 : 12, 0, 0, 0, 0)
            case "resetPointer": sendTouch(14, 0, 0, 0, 0)
            case "modifiers":
                if let flags = effect["value"] as? [Bool] { modifiers.apply(flags) }
            case "chord":
                guard let codes = effect["value"] as? [String], !codes.isEmpty else { continue }
                releaseInput(forTyping: true)
                sendChord(codes)
            case "text":
                if let text = effect["value"] as? String { sendText(text) }
            case "fullscreen":
                fullscreen = effect["value"] as? Bool == true
                setNeedsStatusBarAppearanceUpdate()
                setNeedsUpdateOfHomeIndicatorAutoHidden()
            case "drawer":
                let target = effect["value"] as? Bool == true
                if target != inDrawer {
                    onToggleDrawer?(target)
                }
            case "keyboard":
                let open = effect["value"] as? Bool == true
                keyboardOpen = open
                if !open { closeKeyboardSilently() }
            case "keyboardSecure":
                inputSecure = effect["value"] as? Bool == true
                keyboard.configure(secure: inputSecure)
            case "textFocus":
                if let next = effect["value"] as? [String: Bool] { textFocus = next }
            case "autoKeyboard": autoKeyboard = effect["value"] as? Bool == true
            case "pasteShift": terminalPaste = effect["value"] as? Bool == true
            case "reverseScroll": reverseScroll = effect["value"] as? Bool == true
            case "clipboardSharing": clipboardSharing = effect["value"] as? Bool == true
            case "syncClipboard":
                if !stopped, inputEnabled, let metalView {
                    syncClipboard(Unmanaged.passUnretained(metalView).toOpaque())
                }
            case "pinchZoom": pinchZoom = effect["value"] as? Bool == true
            case "resetZoom": sendTouch(17, 0, 0, 0, 0)
            case "secureAttention": sendInput(["type": "secureAttention"])
            case "emit":
                if let event = effect["value"] as? [String: Any] { emit(event) }
            case "close": handleCloseTapped()
            default: break
            }
        }
        updateControls()
    }

    private func releaseInput(forTyping: Bool = false,
                              preserveSelectedModifiers: Bool = false) {
        dragLocked = false
        // Cancelled outside ToggleDrag — drop any stale restore target.
        relativeMouseBeforeDrag = nil
        if !preserveSelectedModifiers { modifiers.reset() }
        if !stopped, let metalView {
            let ptr = Unmanaged.passUnretained(metalView).toOpaque()
            resetHardwareKeys(ptr)
            resetTouchGestures(ptr)
        }
        // Chord and committed-text batches include their own ordered release.
        if !forTyping { sendTouch(6, 0, 0, 0, 0) }
    }

    private func pressKey(_ code: String) {
        let selected = modifiers.take()
        releaseInput(forTyping: true)
        sendKey(code, modifiers: selected)
        updateControls()
    }

    @objc private func handleDidEnterBackground() {
        inForeground = false
        updateDisplayLink()
        handleFocusLost()
    }

    @objc private func handleWillEnterForeground() {
        inForeground = true
        updateDisplayLink()
    }

    @objc private func handleFocusLost() {
        releaseInput()
        closeKeyboardSilently()
        updateControls()
        metalView?.resignFirstResponder()
        if let pointer { configurePointer(pointer, false, reverseScroll) }
    }

    @objc private func windowFocusChanged(_ notification: Notification) {
        guard let window = notification.object as? UIWindow, window === viewIfLoaded?.window else { return }
        if notification.name == UIWindow.didResignKeyNotification { handleFocusLost() }
        else { updateHardwareFocus() }
    }

    private func send(_ command: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: command),
              let json = String(data: data, encoding: .utf8) else { return }
        sessionId.withCString { idPtr in
            json.withCString { deskfleetIosSendCommand(idPtr, $0) }
        }
    }

    private func sendInput(_ event: [String: Any]) { send(["type": "input", "event": event]) }

    private func emit(_ event: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: event),
              let json = String(data: data, encoding: .utf8) else { return }
        DeskFleetBridge.notifyViewerEvent(sessionId: sessionId, payload: json)
    }

    private func sendKey(_ code: String, modifiers: [String]) {
        sendChord(modifiers + [code])
    }

    private func sendChord(_ codes: [String]) {
        guard !stopped, inputEnabled, let metalView else { return }
        let codes = codes as NSArray
        withExtendedLifetime(codes) {
            sendKeyChord(Unmanaged.passUnretained(metalView).toOpaque(), Unmanaged.passUnretained(codes).toOpaque())
        }
    }

    private func sendTouch(_ kind: Int32, _ x: Double, _ y: Double, _ dx: Double, _ dy: Double) {
        let video = metalView.map { Unmanaged.passUnretained($0).toOpaque() }
        deskfleetIosTouch(video, kind, x, y, dx, dy)
    }

    private func touchFlags() -> UInt32 {
        (relative ? 1 : 0) | (reverseScroll ? 2 : 0) | (pinchZoom ? 4 : 0) | (dragLocked ? 8 : 0)
    }

    private func handleTouchFrame(touches: [UITouch], cancelled: Bool) {
        guard !stopped, let metalView, connected else { return }
        if controls.ownsKeyboardFocus { return }
        if dragLocked && (touches.count >= 2 || cancelled) {
            dragLocked = false
            relativeMouseBeforeDrag = nil
            sendTouch(12, 0, 0, 0, 0)
            updateControls()
        }
        let scale = Double(metalView.contentScaleFactor)
        func sample(_ index: Int) -> (Int64, Double, Double) {
            guard index < touches.count else { return (0, 0, 0) }
            let touch = touches[index]
            let pt = touch.location(in: metalView)
            let id = Int64(bitPattern: UInt64(UInt(bitPattern: ObjectIdentifier(touch))))
            return (id, Double(pt.x) * scale, Double(pt.y) * scale)
        }
        let c0 = sample(0), c1 = sample(1), c2 = sample(2)
        sendTouchFrame(
            Unmanaged.passUnretained(metalView).toOpaque(),
            cancelled,
            touchFlags(),
            scale,
            UInt8(min(touches.count, 3)),
            c0.0, c0.1, c0.2,
            c1.0, c1.1, c1.2,
            c2.0, c2.1, c2.2
        )
    }

    private func handleCloseTapped() {
        viewerVisible = false
        state["inputReady"] = false
        resetSession()
        releaseInput()
        closeKeyboardSilently()
        if !closeSent { closeSent = true; sendTouch(7, 0, 0, 0, 0) }
        detachWindow()
        dismiss(animated: false)
    }

    @objc private func handleDidBecomeActive() {
        inForeground = true
        updateHardwareFocus()
        updateDisplayLink()
    }

    private func updateDisplayLink() {
        guard !stopped else {
            displayLink?.invalidate()
            displayLink = nil
            return
        }
        guard displaySync.isRunning(visible: viewerVisible, active: inForeground, stopped: stopped),
              let screen = viewIfLoaded?.window?.windowScene?.screen else {
            displayLink?.isPaused = true
            return
        }
        let link = displayLink ?? {
            let created = CADisplayLink(target: DisplayLinkTarget(), selector: #selector(DisplayLinkTarget.tick(_:)))
            created.add(to: .main, forMode: .common)
            displayLink = created
            return created
        }()
        let range = RemoteDesktopDisplaySync.frameRateRange(maximumFramesPerSecond: screen.maximumFramesPerSecond)
        if link.preferredFrameRateRange != range { link.preferredFrameRateRange = range }
        link.isPaused = false
    }

    private func resetSession() {
        textFocus = RemoteDesktopControlState.defaultTextFocus
        keyboardOpen = false
        inputSecure = false
        composingText = ""
        keyboard.reset(clearPreview: true)
        keyboard.configure(secure: false)
        guard !stopped, let metalView else { return }
        resetVideoSession(Unmanaged.passUnretained(metalView).toOpaque())
    }
}
