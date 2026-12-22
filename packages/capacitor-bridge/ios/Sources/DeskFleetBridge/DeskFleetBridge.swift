import AuthenticationServices
import Capacitor
import Foundation
import ReplayKit
import UIKit
import WebKit

@_silgen_name("deskfleet_ios_start")
internal func deskfleetIosStart(_ onEvent: (@convention(c) (UnsafePointer<CChar>?) -> Void)?)

@_silgen_name("deskfleet_ios_send_command")
internal func deskfleetIosSendCommand(_ commandJson: UnsafePointer<CChar>?)

@_silgen_name("deskfleet_ios_stop")
internal func deskfleetIosStop()

@_silgen_name("deskfleet_ios_touch")
internal func deskfleetIosTouch(_ video: UnsafeMutableRawPointer?, _ kind: Int32,
                               _ x: Double, _ y: Double, _ dx: Double, _ dy: Double)

@_silgen_name("deskfleet_ios_test_nat")
internal func deskfleetIosTestNat(_ server: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>?

@_silgen_name("deskfleet_ios_ports_init")
internal func deskfleetIosPortsInit(_ onEvent: (@convention(c) (UnsafePointer<CChar>?) -> Void)?)

@_silgen_name("deskfleet_ios_ports_call")
internal func deskfleetIosPortsCall(_ requestJson: UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>?

@_silgen_name("deskfleet_ios_ports_close_all")
internal func deskfleetIosPortsCloseAll()

@_silgen_name("deskfleet_ios_string_free")
internal func deskfleetIosStringFree(_ ptr: UnsafeMutablePointer<CChar>?)

private let viewerEventCallback: @convention(c) (UnsafePointer<CChar>?) -> Void = { payloadPtr in
    guard let payloadPtr else { return }
    let payload = String(cString: payloadPtr)
    if payload.contains("\"type\":\"textInputFocus\"") {
        DispatchQueue.main.async {
            DeskFleetBridge.activeController?.applyRemoteTextInputFocus(payload)
        }
    }
    DeskFleetBridge.activePlugin?.notifyListeners("viewerEvent", data: ["payload": payload])
}

private let portsEventCallback: @convention(c) (UnsafePointer<CChar>?) -> Void = { payloadPtr in
    guard let payloadPtr else { return }
    let payload = String(cString: payloadPtr)
    for bridge in DeskFleetBridge.liveBridges.allObjects {
        bridge.notifyListeners("portsEvent", data: ["payload": payload])
    }
}

@objc(DeskFleetBridge)
public class DeskFleetBridge: CAPPlugin, CAPBridgedPlugin, ASWebAuthenticationPresentationContextProviding {
    public let identifier = "DeskFleetBridge"
    public let jsName = "DeskFleetBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "send", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "testNat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "portsCall", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "outlineAudioStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startOutlineAudio", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopOutlineAudio", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "speechStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startSpeech", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopSpeech", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelSpeech", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "filesOpen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "filesCall", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "filesChooseDirectory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "filesClose", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareImport", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareDiscard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTelemetryConsent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTelemetryUserId", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "logTelemetryEvent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "haptic", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "capturePage", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSelectionMenu", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "windowBootstrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSessionWindow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppIcon", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppIcon", returnType: CAPPluginReturnPromise)
    ]

    public static let openSessionActivityType = "ai.yetanother.deskfleet.open-session"
    nonisolated(unsafe) internal static weak var activePlugin: DeskFleetBridge?
    nonisolated(unsafe) internal static weak var activeController: RemoteDesktopViewController?
    nonisolated(unsafe) fileprivate static let liveBridges = NSHashTable<DeskFleetBridge>.weakObjects()
    nonisolated(unsafe) private static var activeViewerId: UUID?
    private static let portsQueue = DispatchQueue(label: "ai.yetanother.deskfleet.ports")
    private static var portsInitialized = false
    private let bridgeId = UUID()
    private var ownedPortPeers = Set<String>()
    private var authSession: ASWebAuthenticationSession?
    private var speechInput: SpeechInput?
    private lazy var impactFeedback = UIImpactFeedbackGenerator(style: .light)
    private lazy var selectionFeedback = UISelectionFeedbackGenerator()
    private let localFiles = LocalFilesBridge()
    private let shareInbox = ShareInboxBridge()
    private let secondaryClickBridge = WebViewSecondaryClickBridge()

    public override func load() {
        super.load()
        Self.portsQueue.async { [weak self] in
            if let self { Self.liveBridges.add(self) }
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, let webView = self.bridge?.webView else { return }
            self.secondaryClickBridge.install(on: webView)
            (webView as? DeskFleetWebView)?.onSelectionMenuAction = { [weak self] action, selectedText in
                self?.notifyListeners("selectionMenuAction", data: selectionMenuEventPayload(action: action, selectedText: selectedText))
            }
        }
    }

    @objc func windowBootstrap(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            var response: [String: Any] = ["supportsMultipleWindows": UIApplication.shared.supportsMultipleScenes]
            let session = self?.bridge?.viewController?.viewIfLoaded?.window?.windowScene?.session
                ?? UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.session }.first(where: { $0.userInfo?["sessionId"] != nil })
            if let info = session?.userInfo,
               let sessionId = (info["sessionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !sessionId.isEmpty {
                session?.userInfo = nil
                var target: [String: String] = ["sessionId": sessionId]
                if let teamId = info["teamId"] as? String, !teamId.isEmpty { target["teamId"] = teamId }
                if let machineId = info["machineId"] as? String, !machineId.isEmpty { target["machineId"] = machineId }
                response["initialSession"] = target
            }
            call.resolve(response)
        }
    }

    @objc func openSessionWindow(_ call: CAPPluginCall) {
        guard let sessionId = call.getString("sessionId")?.trimmingCharacters(in: .whitespacesAndNewlines), !sessionId.isEmpty else {
            return call.reject("Missing session ID")
        }
        var info: [String: String] = ["sessionId": sessionId]
        if let teamId = call.getString("teamId")?.trimmingCharacters(in: .whitespacesAndNewlines), !teamId.isEmpty { info["teamId"] = teamId }
        if let machineId = call.getString("machineId")?.trimmingCharacters(in: .whitespacesAndNewlines), !machineId.isEmpty { info["machineId"] = machineId }
        DispatchQueue.main.async { [weak self] in
            guard UIApplication.shared.supportsMultipleScenes else {
                return call.reject("Multiple windows are not supported on this device", "UNSUPPORTED")
            }
            let activity = NSUserActivity(activityType: Self.openSessionActivityType)
            activity.userInfo = info
            let options = UIWindowScene.ActivationRequestOptions()
            options.requestingScene = self?.bridge?.viewController?.viewIfLoaded?.window?.windowScene
            UIApplication.shared.requestSceneSessionActivation(nil, userActivity: activity, options: options, errorHandler: nil)
            call.resolve()
        }
    }

    @objc func setSelectionMenu(_ call: CAPPluginCall) {
        let config = SelectionMenuConfig(
            canSearch: call.getBool("canSearch") ?? false,
            canQuote: call.getBool("canQuote") ?? false,
            searchLabel: call.getString("searchLabel") ?? "",
            quoteLabel: call.getString("quoteLabel") ?? ""
        )
        DispatchQueue.main.async { [weak self] in
            (self?.bridge?.webView as? DeskFleetWebView)?.selectionMenuConfig = config
            call.resolve()
        }
    }

    @objc func filesOpen(_ call: CAPPluginCall) { localFiles.open(call) }
    @objc func filesCall(_ call: CAPPluginCall) { localFiles.perform(call) }
    @objc func filesChooseDirectory(_ call: CAPPluginCall) {
        localFiles.choose(call) { [weak self] in self?.bridge?.viewController }
    }
    @objc func filesClose(_ call: CAPPluginCall) { localFiles.close(call) }

    @objc func shareImport(_ call: CAPPluginCall) { shareInbox.importFiles(call) }
    @objc func shareDiscard(_ call: CAPPluginCall) { shareInbox.discard(call) }

    @objc func setTelemetryConsent(_ call: CAPPluginCall) {
        let enabled = call.getBool("enabled") ?? false
        call.resolve(["configured": FirebaseTelemetryBridge.setConsent(enabled: enabled)])
    }

    @objc func setTelemetryUserId(_ call: CAPPluginCall) {
        let userId = call.getString("userId")
        call.resolve(["configured": FirebaseTelemetryBridge.setUserId(userId)])
    }

    @objc func logTelemetryEvent(_ call: CAPPluginCall) {
        guard let name = call.getString("name")?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else {
            call.reject("Missing telemetry event name")
            return
        }
        let params = call.getObject("params")
        call.resolve(["configured": FirebaseTelemetryBridge.logEvent(name: name, params: params)])
    }

    @objc func haptic(_ call: CAPPluginCall) {
        let activate = call.getString("kind") == "activate"
        DispatchQueue.main.async { [weak self] in
            if activate {
                self?.impactFeedback.impactOccurred()
            } else {
                self?.selectionFeedback.selectionChanged()
            }
            self?.selectionFeedback.prepare()
            call.resolve()
        }
    }

    @objc func capturePage(_ call: CAPPluginCall) {
        let request: PageCaptureRequest?
        if let x = call.getDouble("x"),
           let y = call.getDouble("y"),
           let width = call.getDouble("width"),
           let height = call.getDouble("height") {
            request = PageCaptureRequest(x: x, y: y, width: width, height: height)
        } else {
            request = nil
        }
        DispatchQueue.main.async { [weak self] in
            guard let webView = self?.bridge?.webView,
                  let rect = clampPageCaptureRect(request, bounds: webView.bounds) else {
                call.resolve(["pngBase64": NSNull()])
                return
            }
            let config = WKSnapshotConfiguration()
            config.rect = rect
            webView.takeSnapshot(with: config) { image, error in
                guard error == nil, let image else {
                    call.resolve(["pngBase64": NSNull()])
                    return
                }
                DispatchQueue.global(qos: .userInitiated).async {
                    guard let data = image.pngData(), !data.isEmpty else {
                        call.resolve(["pngBase64": NSNull()])
                        return
                    }
                    call.resolve(["pngBase64": data.base64EncodedString()])
                }
            }
        }
    }

    private func speech() -> SpeechInput {
        if let speechInput { return speechInput }
        let input = SpeechInput { [weak self] event in
            self?.notifyListeners("speechEvent", data: event)
        }
        speechInput = input
        return input
    }

    @objc func speechStatus(_ call: CAPPluginCall) {
        let locale = call.getString("locale") ?? Locale.current.identifier
        DispatchQueue.main.async { [weak self] in
            call.resolve(["supported": self?.speech().isSupported(locale: locale) ?? false])
        }
    }

    @objc func startSpeech(_ call: CAPPluginCall) {
        guard let id = call.getString("sessionId"), !id.isEmpty,
              let locale = call.getString("locale"), !locale.isEmpty else {
            call.reject("Missing speech session ID or locale")
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self else { return call.reject("Speech bridge unavailable", "unavailable") }
            self.speech().start(id: id, locale: locale) { call.resolve() }
        }
    }

    @objc func stopSpeech(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            if let id = call.getString("sessionId") { self?.speechInput?.stop(id: id) }
            call.resolve()
        }
    }

    @objc func cancelSpeech(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            if let id = call.getString("sessionId") { self?.speechInput?.cancel(id: id) }
            call.resolve()
        }
    }

    @objc func authenticate(_ call: CAPPluginCall) {
        guard let rawUrl = call.getString("url"),
              let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let callbackScheme = call.getString("callbackScheme"),
              !callbackScheme.isEmpty else {
            call.reject("Invalid authentication parameters")
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.reject("Bridge unavailable")
                return
            }
            self.authSession?.cancel()

            weak var createdSession: ASWebAuthenticationSession?
            let session = ASWebAuthenticationSession(
                url: url,
                callbackURLScheme: callbackScheme
            ) { [weak self] callbackURL, error in
                DispatchQueue.main.async {
                    if let createdSession, self?.authSession === createdSession {
                        self?.authSession = nil
                    }
                    if let error {
                        if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                            call.reject("Sign-in canceled", "CANCELED", error)
                        } else {
                            call.reject(error.localizedDescription, nil, error)
                        }
                        return
                    }
                    guard let callbackURL else {
                        call.reject("Missing authentication callback URL")
                        return
                    }
                    call.resolve(["url": callbackURL.absoluteString])
                }
            }
            createdSession = session
            session.presentationContextProvider = self
            session.prefersEphemeralWebBrowserSession = false
            self.authSession = session

            if !session.start() {
                self.authSession = nil
                call.reject("Failed to start authentication session")
            }
        }
    }

    public func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            self.bridge?.viewController?.viewIfLoaded?.window
                ?? UIApplication.shared.connectedScenes
                    .compactMap { $0 as? UIWindowScene }
                    .flatMap(\.windows)
                    .first(where: \.isKeyWindow)
                ?? ASPresentationAnchor()
        }
    }

    private lazy var sharedStore = OutlineAudioSharedStore()
    private var pollTimer: DispatchSourceTimer?
    private var pendingStartCall: CAPPluginCall?
    private var pickerView: RPSystemBroadcastPickerView?
    private var appLifecycleObservers: [NSObjectProtocol] = []
    private var pickerPresented = false
    private var startDeadlineMs: UInt64 = 0
    private var lastAudioTs: UInt64 = 0

    @objc func open(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let root = self.bridge?.viewController else {
                call.reject("Activity unavailable")
                return
            }
            if Self.activePlugin !== self {
                Self.activePlugin?.notifyListeners("viewerEvent", data: ["payload": "{\"type\":\"closed\"}"])
            }
            Self.activePlugin = self
            Self.activeViewerId = self.bridgeId
            // Retire the previous view while its input and Metal surface still
            // address its own Rust session.
            if let previous = Self.activeController {
                previous.prepareForExternalStop()
                previous.dismiss(animated: false)
            }
            deskfleetIosStart(viewerEventCallback)

            let controller = RemoteDesktopViewController()
            controller.modalPresentationStyle = .fullScreen
            Self.activeController = controller

            var presenter: UIViewController = root
            while let next = presenter.presentedViewController, !next.isBeingDismissed {
                presenter = next
            }
            presenter.present(controller, animated: false) { call.resolve() }
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let command = call.getString("command"), !command.isEmpty else {
            call.reject("Missing command payload")
            return
        }
        let ownerId = bridgeId
        DispatchQueue.main.async {
            guard Self.activeViewerId == ownerId else {
                call.reject("Viewer session is no longer active in this window")
                return
            }
            if let data = command.data(using: .utf8),
               let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                Self.activeController?.applyViewerCommand(object)
            }
            command.withCString { deskfleetIosSendCommand($0) }
            call.resolve()
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        guard Self.activeViewerId == bridgeId else { return call.resolve() }
        Self.activeViewerId = nil
        Self.stopSession { call.resolve() }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let rawUrl = call.getString("url"),
              let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            call.reject("Invalid external URL")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { opened in
                if opened { call.resolve() }
                else { call.reject("Failed to open URL") }
            }
        }
    }

    @objc func portsCall(_ call: CAPPluginCall) {
        guard let request = call.getString("request"), !request.isEmpty else {
            call.reject("Missing port forwarding request")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            Self.portsQueue.sync {
                if let self {
                    Self.liveBridges.add(self)
                    if let data = request.data(using: .utf8),
                       let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                       let op = obj["op"] as? String,
                       let peerId = obj["peerId"] as? String, !peerId.isEmpty {
                        if op == "create" { self.ownedPortPeers.insert(peerId) }
                        else if op == "close" { self.ownedPortPeers.remove(peerId) }
                    }
                }
                if !Self.portsInitialized {
                    deskfleetIosPortsInit(portsEventCallback)
                    Self.portsInitialized = true
                }
            }
            guard let ptr = request.withCString({ deskfleetIosPortsCall($0) }) else {
                call.reject("Failed to invoke port forwarding")
                return
            }
            defer { deskfleetIosStringFree(ptr) }
            call.resolve(["response": String(cString: ptr)])
        }
    }

    @objc func testNat(_ call: CAPPluginCall) {
        guard let server = call.getString("server"), !server.isEmpty else {
            call.reject("Missing STUN server")
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            guard let ptr = server.withCString({ deskfleetIosTestNat($0) }) else {
                call.reject("Failed to test NAT")
                return
            }
            defer { deskfleetIosStringFree(ptr) }
            guard let data = String(cString: ptr).data(using: .utf8),
                  let response = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                call.reject("Invalid NAT test response")
                return
            }
            if let error = response["error"] as? String, !error.isEmpty {
                call.reject(error)
                return
            }
            guard let rawResult = response["result"] as? [String: Any],
                  var result = JSTypes.coerceDictionaryToJSObject(rawResult) else {
                call.reject("Missing NAT test result")
                return
            }
            if result["publicAddress"] is NSNull {
                result.removeValue(forKey: "publicAddress")
            }
            call.resolve(result)
        }
    }

    @objc func outlineAudioStatus(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return call.resolve(["supported": false, "active": false]) }
            let active = self.sharedStore?.isCurrentlyActive() ?? false
            if active { self.startPollingBands() }
            call.resolve(["supported": self.sharedStore != nil, "active": active])
        }
    }

    @objc func startOutlineAudio(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let root = self.bridge?.viewController, let store = self.sharedStore else {
                call.reject("System audio broadcast is unavailable.", "unavailable")
                return
            }
            if store.isCurrentlyActive() {
                self.startPollingBands()
                call.resolve(["started": true])
                return
            }

            self.resolvePendingStart(started: false)
            store.setStopRequested(false)
            self.pendingStartCall = call
            self.pickerPresented = false
            self.startDeadlineMs = OutlineAudioSharedStore.nowMs() + 2_000

            let picker = RPSystemBroadcastPickerView(frame: CGRect(x: 0, y: 0, width: 1, height: 1))
            picker.preferredExtension = "\(Bundle.main.bundleIdentifier ?? "ai.yetanother.deskfleet").BroadcastUpload"
            picker.showsMicrophoneButton = false
            picker.isHidden = true
            picker.isUserInteractionEnabled = false
            root.view.addSubview(picker)
            self.pickerView = picker

            guard let button = picker.subviews.compactMap({ $0 as? UIButton }).first else {
                self.resolvePendingStart(started: false, failure: "Broadcast picker is unavailable.")
                return
            }

            let center = NotificationCenter.default
            self.appLifecycleObservers = [
                center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                    self?.pickerPresented = true
                    self?.startDeadlineMs = .max
                },
                center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
                    guard let self, self.pickerPresented else { return }
                    self.startDeadlineMs = OutlineAudioSharedStore.nowMs() + 1_500
                }
            ]
            self.startPollingBands()
            button.sendActions(for: .touchUpInside)
        }
    }

    @objc func stopOutlineAudio(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.resolvePendingStart(started: false)
            self?.stopPollingBands()
            self?.sharedStore?.setStopRequested(true)
            call.resolve()
        }
    }

    private func resolvePendingStart(started: Bool, failure: String? = nil) {
        for observer in appLifecycleObservers { NotificationCenter.default.removeObserver(observer) }
        appLifecycleObservers.removeAll()
        pickerView?.removeFromSuperview()
        pickerView = nil
        guard let call = pendingStartCall else { return }
        pendingStartCall = nil
        if let failure { call.reject(failure, "unavailable") }
        else { call.resolve(["started": started]) }
    }

    private func startPollingBands() {
        guard pollTimer == nil else { return }
        lastAudioTs = 0
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(22), repeating: .milliseconds(22), leeway: .milliseconds(4))
        timer.setEventHandler { [weak self] in self?.pollSharedSpectrum() }
        pollTimer = timer
        timer.resume()
    }

    private func stopPollingBands() {
        pollTimer?.cancel()
        pollTimer = nil
    }

    private func pollSharedSpectrum() {
        guard let store = sharedStore else { return }
        let nowMs = OutlineAudioSharedStore.nowMs()
        let (alive, sampleRate, binsBase64) = store.readState(nowMs: nowMs, lastAudioTs: &lastAudioTs)

        if pendingStartCall != nil {
            if alive {
                resolvePendingStart(started: true)
            } else if nowMs >= startDeadlineMs {
                stopPollingBands()
                resolvePendingStart(started: false, failure: pickerPresented ? nil : "Broadcast picker did not appear.")
            }
            return
        }

        guard alive else {
            stopPollingBands()
            notifyListeners("outlineAudioStopped", data: [:])
            return
        }

        if let binsBase64 {
            notifyListeners("outlineAudioBands", data: ["sampleRate": sampleRate, "bins": binsBase64])
        }
    }

    deinit {
        localFiles.dispose()
        let secondaryClick = secondaryClickBridge
        if Thread.isMainThread {
            secondaryClick.remove()
        } else {
            DispatchQueue.main.async { secondaryClick.remove() }
        }
        let speech = speechInput
        DispatchQueue.main.async { speech?.dispose() }
        pollTimer?.cancel()
        for observer in appLifecycleObservers { NotificationCenter.default.removeObserver(observer) }
        let session = authSession
        authSession = nil
        if Thread.isMainThread {
            session?.cancel()
        } else {
            DispatchQueue.main.async { session?.cancel() }
        }
        if Self.activeViewerId == bridgeId {
            Self.activeViewerId = nil
            Self.stopSession()
        }
        let peers = ownedPortPeers
        Self.portsQueue.async {
            guard Self.portsInitialized else { return }
            if Self.liveBridges.allObjects.isEmpty {
                deskfleetIosPortsCloseAll()
            } else {
                for peerId in peers {
                    if let data = try? JSONSerialization.data(withJSONObject: ["op": "close", "peerId": peerId]),
                       let json = String(data: data, encoding: .utf8) {
                        deskfleetIosStringFree(json.withCString { deskfleetIosPortsCall($0) })
                    }
                }
            }
        }
    }

    internal static func stopSession(completion: (() -> Void)? = nil) {
        DispatchQueue.main.async {
            if let controller = activeController {
                activeController = nil
                controller.prepareForExternalStop()
                if !controller.isBeingDismissed { controller.dismiss(animated: false) }
            }
            deskfleetIosStop()
            completion?()
        }
    }

    private static let christmasAlternateIconName = "AppIconChristmas"

    private static func currentAppIconPayload() -> [String: Any] {
        let supported = UIApplication.shared.supportsAlternateIcons
        let current = UIApplication.shared.alternateIconName == christmasAlternateIconName ? "christmas" : "default"
        return [
            "supported": supported,
            "current": current,
            "mayRestart": false,
        ]
    }

    @objc func getAppIcon(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            call.resolve(Self.currentAppIconPayload())
        }
    }

    @objc func setAppIcon(_ call: CAPPluginCall) {
        guard let icon = call.getString("icon"), icon == "default" || icon == "christmas" else {
            call.reject("Unsupported app icon variant")
            return
        }
        DispatchQueue.main.async {
            guard UIApplication.shared.supportsAlternateIcons else {
                call.resolve(Self.currentAppIconPayload())
                return
            }
            let targetName: String? = icon == "christmas" ? Self.christmasAlternateIconName : nil
            if UIApplication.shared.alternateIconName == targetName {
                call.resolve(Self.currentAppIconPayload())
                return
            }
            UIApplication.shared.setAlternateIconName(targetName) { error in
                DispatchQueue.main.async {
                    // On some iOS runtimes (notably iOS 26 Simulator), LaunchServices updates
                    // the icon before failing to present its confirmation alert (NSPOSIXErrorDomain EIO).
                    // Treat the call as succeeded when the requested alternate icon is already active.
                    if let error, UIApplication.shared.alternateIconName != targetName {
                        call.reject(error.localizedDescription)
                    } else {
                        call.resolve(Self.currentAppIconPayload())
                    }
                }
            }
        }
    }
}
