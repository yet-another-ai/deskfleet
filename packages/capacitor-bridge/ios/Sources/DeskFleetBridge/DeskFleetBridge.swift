import AuthenticationServices
import Capacitor
import Foundation
import ReplayKit
import SafariServices
import UIKit
import WebKit

@_silgen_name("deskfleet_ios_start")
internal func deskfleetIosStart(_ sessionId: UnsafePointer<CChar>?, _ onEvent: (@convention(c) (UnsafePointer<CChar>?, UnsafePointer<CChar>?) -> Void)?)

@_silgen_name("deskfleet_ios_send_command")
internal func deskfleetIosSendCommand(_ sessionId: UnsafePointer<CChar>?, _ commandJson: UnsafePointer<CChar>?)

@_silgen_name("deskfleet_ios_stop")
internal func deskfleetIosStop(_ sessionId: UnsafePointer<CChar>?)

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

internal final class IosViewerSession {
    let sessionId: String
    let ownerBridgeId: UUID
    weak var plugin: DeskFleetBridge?
    let controller: RemoteDesktopViewController
    var presentation: String = "hidden"

    init(sessionId: String, ownerBridgeId: UUID, plugin: DeskFleetBridge, controller: RemoteDesktopViewController) {
        self.sessionId = sessionId
        self.ownerBridgeId = ownerBridgeId
        self.plugin = plugin
        self.controller = controller
    }
}

private let viewerEventCallback: @convention(c) (UnsafePointer<CChar>?, UnsafePointer<CChar>?) -> Void = { sessionIdPtr, payloadPtr in
    guard let sessionIdPtr, let payloadPtr else { return }
    let sessionId = String(cString: sessionIdPtr)
    let payload = String(cString: payloadPtr)
    DispatchQueue.main.async {
        if payload.contains("\"type\":\"textInputFocus\""),
           let entry = DeskFleetBridge.sessions[sessionId],
           entry.presentation != "hidden" {
            let focused = (payload.data(using: .utf8))
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["focused"] as? Bool ?? false
            if !focused || entry.presentation != "drawer" || entry.controller.holdsKeyboardFocus {
                entry.controller.applyRemoteTextInputFocus(payload)
            }
        }
        DeskFleetBridge.notifyViewerEvent(sessionId: sessionId, payload: payload)
    }
}

private let portsEventCallback: @convention(c) (UnsafePointer<CChar>?) -> Void = { payloadPtr in
    guard let payloadPtr else { return }
    let payload = String(cString: payloadPtr)
    let failedPeerId: String? = {
        guard let data = payload.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              (obj["kind"] as? String) == "error",
              let peerId = obj["peerId"] as? String,
              !peerId.isEmpty else {
            return nil
        }
        return peerId
    }()
    DeskFleetBridge.handlePortsEvent(payload: payload, failedPeerId: failedPeerId)
}

@objc(DeskFleetBridge)
public class DeskFleetBridge: CAPPlugin, CAPBridgedPlugin, ASWebAuthenticationPresentationContextProviding {
    public let identifier = "DeskFleetBridge"
    public let jsName = "DeskFleetBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "authenticate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "present", returnType: CAPPluginReturnPromise),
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
        CAPPluginMethod(name: "shareFileBegin", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFileAppend", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFilePresent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareFileAbort", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setSelectionMenu", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setTerminalKeyboard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "windowBootstrap", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSessionWindow", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getAppIcon", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setAppIcon", returnType: CAPPluginReturnPromise)
    ]

    public static let openSessionActivityType = "ai.yetanother.deskfleet.open-session"
    nonisolated(unsafe) internal static var sessions: [String: IosViewerSession] = [:]
    nonisolated(unsafe) fileprivate static let liveBridges = NSHashTable<DeskFleetBridge>.weakObjects()
    private static let portsQueue = DispatchQueue(label: "ai.yetanother.deskfleet.ports")
    private static let teardownQueue = DispatchQueue(label: "ai.yetanother.deskfleet.viewer-teardown")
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
    private var terminalKeyboard: TerminalKeyboard?
    private let shareExportQueue = DispatchQueue(label: "ai.yetanother.deskfleet.share-export")
    private let shareExportLock = NSLock()
    private var shareExports: [String: ShareExportSession] = [:]
    private var shareExportsDisposed = false
    private var activeShareSheet: UIActivityViewController?

    private struct ShareExportSession {
        let directory: URL
        let fileURL: URL
        let handle: FileHandle
        let name: String
    }

    private func takeShareExports() -> [ShareExportSession] {
        shareExportLock.lock()
        shareExportsDisposed = true
        let pending = Array(shareExports.values)
        shareExports.removeAll()
        shareExportLock.unlock()
        return pending
    }

    private func storeShareExport(_ exportId: String, _ session: ShareExportSession) -> Bool {
        shareExportLock.lock()
        defer { shareExportLock.unlock() }
        if shareExportsDisposed { return false }
        shareExports[exportId] = session
        return true
    }

    private func shareExport(_ exportId: String) -> ShareExportSession? {
        shareExportLock.lock()
        defer { shareExportLock.unlock() }
        return shareExportsDisposed ? nil : shareExports[exportId]
    }

    private func removeShareExport(_ exportId: String) -> ShareExportSession? {
        shareExportLock.lock()
        defer { shareExportLock.unlock() }
        return shareExports.removeValue(forKey: exportId)
    }

    public override func load() {
        super.load()
        Self.portsQueue.async { [weak self] in
            if let self { Self.liveBridges.add(self) }
        }
        shareExportQueue.async {
            ShareInboxStore.sweepShareExports()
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

    @objc func setTerminalKeyboard(_ call: CAPPluginCall) {
        let active = call.getBool("active") ?? false
        DispatchQueue.main.async { [weak self] in
            guard let self else {
                call.resolve()
                return
            }
            if active {
                guard let hostView = self.bridge?.viewController?.view ?? self.bridge?.webView else {
                    call.resolve()
                    return
                }
                let keyboard = self.terminalKeyboard ?? {
                    let created = TerminalKeyboard()
                    created.onEvent = { [weak self] payload in
                        self?.notifyListeners("terminalKeyboardEvent", data: payload)
                    }
                    self.terminalKeyboard = created
                    return created
                }()
                keyboard.activate(in: hostView)
            } else {
                self.terminalKeyboard?.deactivate()
            }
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

    private func shareSheetPresenter() -> UIViewController? {
        guard let bridgeVC = bridge?.viewController else { return nil }
        var presenter = bridgeVC.viewIfLoaded?.window?.rootViewController ?? bridgeVC
        while let next = presenter.presentedViewController, !next.isBeingDismissed {
            presenter = next
        }
        if presenter.presentedViewController != nil || presenter.viewIfLoaded?.window == nil {
            return nil
        }
        return presenter
    }

    @objc func shareFileBegin(_ call: CAPPluginCall) {
        let rawName = call.getString("name") ?? "File"
        shareExportQueue.async { [weak self] in
            guard let self else { return call.reject("Share export is unavailable") }
            let fm = FileManager.default
            do {
                let prepared = try ShareInboxStore.prepareExportFile(name: rawName, fileManager: fm)
                let handle = try FileHandle(forWritingTo: prepared.fileURL)
                let exportId = UUID().uuidString.lowercased()
                let session = ShareExportSession(
                    directory: prepared.directory,
                    fileURL: prepared.fileURL,
                    handle: handle,
                    name: prepared.sanitizedName
                )
                guard self.storeShareExport(exportId, session) else {
                    try? handle.close()
                    try? fm.removeItem(at: prepared.directory)
                    return call.reject("Share export is unavailable")
                }
                call.resolve(["exportId": exportId])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func shareFileAppend(_ call: CAPPluginCall) {
        guard let exportId = call.getString("exportId"),
              let encoded = call.getString("dataBase64"),
              let data = Data(base64Encoded: encoded, options: [.ignoreUnknownCharacters]) else {
            return call.reject("Missing or invalid share export chunk")
        }
        shareExportQueue.async { [weak self] in
            guard let self, let session = self.shareExport(exportId) else {
                return call.reject("Share export is closed")
            }
            do {
                try session.handle.write(contentsOf: data)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func shareFilePresent(_ call: CAPPluginCall) {
        guard let exportId = call.getString("exportId") else {
            return call.reject("Missing share export id")
        }
        shareExportQueue.async { [weak self] in
            guard let self, let session = self.removeShareExport(exportId) else {
                return call.reject("Share export is closed")
            }
            do { try session.handle.close() } catch {
                try? FileManager.default.removeItem(at: session.directory)
                return call.reject(error.localizedDescription)
            }
            let fileURL = session.fileURL
            let exportDir = session.directory
            let fm = FileManager.default
            DispatchQueue.main.async { [weak self] in
                guard let self, let presenter = self.shareSheetPresenter() else {
                    try? fm.removeItem(at: exportDir)
                    return call.reject("Share sheet is unavailable")
                }
                let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
                if let popover = sheet.popoverPresentationController {
                    popover.sourceView = presenter.view
                    popover.sourceRect = CGRect(x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
                    popover.permittedArrowDirections = []
                }
                self.activeShareSheet = sheet
                var settled = false
                let settle: (Bool) -> Void = { [weak self, weak presenter, weak sheet] success in
                    // Do not delete exportDir on normal sheet dismissal (success == true):
                    // out-of-process activities such as "Save to Files" (DOCExportViewController)
                    // and Photos video import continue reading fileURL after UIActivityViewController dismisses.
                    if !success {
                        try? fm.removeItem(at: exportDir)
                    }
                    DispatchQueue.main.async {
                        if let self, let sheet, self.activeShareSheet === sheet, presenter?.presentedViewController == nil {
                            self.activeShareSheet = nil
                        }
                    }
                    guard !settled else { return }
                    settled = true
                    if success { call.resolve() } else { call.reject("Share sheet is unavailable") }
                }
                sheet.completionWithItemsHandler = { _, _, _, _ in settle(true) }
                presenter.present(sheet, animated: true)
                // present(_:animated:) fails silently when another modal transition is active.
                DispatchQueue.main.async {
                    if sheet.presentingViewController == nil { settle(false) }
                }
            }
        }
    }

    @objc func shareFileAbort(_ call: CAPPluginCall) {
        guard let exportId = call.getString("exportId") else {
            return call.reject("Missing share export id")
        }
        shareExportQueue.async { [weak self] in
            guard let self else { return call.resolve() }
            if let session = self.removeShareExport(exportId) {
                try? session.handle.close()
                try? FileManager.default.removeItem(at: session.directory)
            }
            call.resolve()
        }
    }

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

    internal static func notifyViewerEvent(sessionId: String, payload: String) {
        let work: () -> Void = {
            sessions[sessionId]?.plugin?.notifyListeners("viewerEvent", data: [
                "sessionId": sessionId,
                "payload": payload,
            ])
        }
        if Thread.isMainThread { work() }
        else { DispatchQueue.main.async(execute: work) }
    }

    private static func notifyPresentationChanged(_ entry: IosViewerSession, _ presentation: String) {
        guard entry.presentation != presentation else { return }
        entry.presentation = presentation
        notifyViewerEvent(sessionId: entry.sessionId,
                          payload: "{\"type\":\"presentationChanged\",\"presentation\":\"\(presentation)\"}")
    }

    private static func configurePresentation(_ controller: RemoteDesktopViewController, inDrawer: Bool) {
        controller.setDrawerMode(inDrawer)
        controller.modalPresentationStyle = inDrawer ? .pageSheet : .fullScreen
        if inDrawer, let sheet = controller.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.selectedDetentIdentifier = .medium
            sheet.largestUndimmedDetentIdentifier = .medium
            sheet.prefersGrabberVisible = true
            sheet.prefersScrollingExpandsWhenScrolledToEdge = false
            sheet.prefersEdgeAttachedInCompactHeight = true
            sheet.widthFollowsPreferredContentSizeWhenEdgeAttached = true
            sheet.delegate = controller
        }
    }

    private static func topPresenter(from root: UIViewController, excluding target: UIViewController) -> UIViewController {
        var presenter = root
        while let next = presenter.presentedViewController, !next.isBeingDismissed, next !== target {
            presenter = next
        }
        return presenter
    }

    private static func presentSession(_ entry: IosViewerSession, inDrawer: Bool, animated: Bool,
                                       completion: (() -> Void)? = nil) {
        precondition(Thread.isMainThread)
        guard sessions[entry.sessionId] === entry,
              let root = entry.plugin?.bridge?.viewController else {
            completion?()
            return
        }
        let target = entry.controller
        let presentedOther = sessions.values.first {
            $0.sessionId != entry.sessionId && $0.controller.presentingViewController != nil
        }

        let finishPresent = {
            guard sessions[entry.sessionId] === entry else {
                target.endPresentationReconfiguration()
                completion?()
                return
            }
            configurePresentation(target, inDrawer: inDrawer)
            let presenter = topPresenter(from: root, excluding: target)
            presenter.present(target, animated: animated) {
                target.endPresentationReconfiguration()
                notifyPresentationChanged(entry, inDrawer ? "drawer" : "fullscreen")
                completion?()
            }
        }

        if let other = presentedOther {
            other.controller.beginPresentationReconfiguration()
            other.controller.enterBackgroundHidden()
            notifyPresentationChanged(other, "hidden")
            other.controller.dismiss(animated: false) {
                other.controller.endPresentationReconfiguration()
                finishPresent()
            }
            return
        }

        if target.presentingViewController != nil {
            if target.inDrawer == inDrawer {
                notifyPresentationChanged(entry, inDrawer ? "drawer" : "fullscreen")
                completion?()
                return
            }
            target.beginPresentationReconfiguration()
            target.dismiss(animated: false) {
                finishPresent()
            }
            return
        }

        finishPresent()
    }

    private static func callSessionId(_ call: CAPPluginCall) -> String {
        call.getString("sessionId") ?? "default"
    }

    @objc func open(_ call: CAPPluginCall) {
        let sessionId = Self.callSessionId(call)
        DispatchQueue.main.async { [weak self] in
            guard let self, self.bridge?.viewController != nil else {
                call.reject("Activity unavailable")
                return
            }
            if let existing = Self.sessions.removeValue(forKey: sessionId) {
                Self.retireSession(existing)
            }

            let controller = RemoteDesktopViewController(sessionId: sessionId)
            let entry = IosViewerSession(sessionId: sessionId, ownerBridgeId: self.bridgeId,
                                         plugin: self, controller: controller)
            controller.onToggleDrawer = { [weak entry] wantDrawer in
                guard let entry else { return }
                Self.presentSession(entry, inDrawer: wantDrawer, animated: true)
            }
            controller.onSheetDismissedToBackground = { [weak entry] in
                if let entry { Self.notifyPresentationChanged(entry, "hidden") }
            }
            controller.onDrawerPresentationChanged = { [weak entry] inDrawer in
                guard let entry else { return }
                Self.notifyPresentationChanged(entry, inDrawer ? "drawer" : "fullscreen")
            }
            Self.sessions[sessionId] = entry
            sessionId.withCString { deskfleetIosStart($0, viewerEventCallback) }
            Self.presentSession(entry, inDrawer: false, animated: false) { call.resolve() }
        }
    }

    @objc func present(_ call: CAPPluginCall) {
        let sessionId = Self.callSessionId(call)
        DispatchQueue.main.async {
            guard let entry = Self.sessions[sessionId] else {
                call.reject("Viewer session not found")
                return
            }
            Self.presentSession(entry, inDrawer: false, animated: true) { call.resolve() }
        }
    }

    @objc func send(_ call: CAPPluginCall) {
        guard let command = call.getString("command"), !command.isEmpty else {
            call.reject("Missing command payload")
            return
        }
        let sessionId = Self.callSessionId(call)
        let ownerId = bridgeId
        DispatchQueue.main.async {
            guard let entry = Self.sessions[sessionId], entry.ownerBridgeId == ownerId else {
                call.reject("Viewer session is no longer active in this window")
                return
            }
            if let data = command.data(using: .utf8),
               let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                entry.controller.applyViewerCommand(object)
            }
            sessionId.withCString { idPtr in
                command.withCString { cmdPtr in
                    deskfleetIosSendCommand(idPtr, cmdPtr)
                }
            }
            call.resolve()
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        let sessionId = Self.callSessionId(call)
        let ownerId = bridgeId
        DispatchQueue.main.async {
            guard let entry = Self.sessions[sessionId], entry.ownerBridgeId == ownerId else {
                call.resolve()
                return
            }
            Self.sessions.removeValue(forKey: sessionId)
            Self.retireSession(entry) { call.resolve() }
        }
    }

    private static func didPortCreateSucceed(_ response: String) -> Bool {
        guard let data = response.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            return false
        }
        if let error = obj["error"], !(error is NSNull) {
            return false
        }
        guard let result = obj["result"] as? [String: Any],
              let portNumber = result["localPort"] as? NSNumber,
              CFGetTypeID(portNumber) != CFBooleanGetTypeID() else {
            return false
        }
        let port = portNumber.intValue
        return portNumber.doubleValue == Double(port) && (1...65535).contains(port)
    }

    fileprivate static func handlePortsEvent(payload: String, failedPeerId: String?) {
        portsQueue.async {
            let bridges = liveBridges.allObjects
            if let failedPeerId {
                for bridge in bridges {
                    bridge.ownedPortPeers.remove(failedPeerId)
                }
            }
            for bridge in bridges {
                bridge.notifyListeners("portsEvent", data: ["payload": payload])
            }
        }
    }

    @objc func openExternal(_ call: CAPPluginCall) {
        guard let rawUrl = call.getString("url"),
              let url = URL(string: rawUrl),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            call.reject("Invalid external URL")
            return
        }
        if isLoopbackWebURL(url) {
            DispatchQueue.main.async { [weak self] in
                let root = self?.bridge?.viewController
                    ?? UIApplication.shared.connectedScenes
                        .compactMap { $0 as? UIWindowScene }
                        .flatMap(\.windows)
                        .first(where: \.isKeyWindow)?
                        .rootViewController
                guard let root else {
                    UIApplication.shared.open(url, options: [:]) { opened in
                        if opened { call.resolve() }
                        else { call.reject("Failed to open URL") }
                    }
                    return
                }
                var top = root
                while let next = top.presentedViewController, !next.isBeingDismissed {
                    top = next
                }
                let safari = SFSafariViewController(url: url)
                safari.modalPresentationStyle = .pageSheet
                if top is SFSafariViewController, let presenter = top.presentingViewController {
                    top.dismiss(animated: false) {
                        presenter.present(safari, animated: true) { call.resolve() }
                    }
                } else {
                    top.present(safari, animated: true) { call.resolve() }
                }
            }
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
        let parsedRequest = request.data(using: .utf8)
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        let op = parsedRequest?["op"] as? String
        let peerId = (parsedRequest?["peerId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            Self.portsQueue.sync {
                if let self {
                    Self.liveBridges.add(self)
                    if op == "close", let peerId {
                        self.ownedPortPeers.remove(peerId)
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
            let response = String(cString: ptr)
            if op == "create", let peerId, Self.didPortCreateSucceed(response) {
                Self.portsQueue.sync {
                    if let self {
                        self.ownedPortPeers.insert(peerId)
                    }
                }
            }
            call.resolve(["response": response])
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
        // Take ownership under a lock — never sync onto shareExportQueue from deinit.
        for session in takeShareExports() {
            try? session.handle.close()
            try? FileManager.default.removeItem(at: session.directory)
        }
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
        let ownerId = bridgeId
        DispatchQueue.main.async {
            let owned = Self.sessions.values.filter { $0.ownerBridgeId == ownerId }
            for entry in owned {
                Self.sessions.removeValue(forKey: entry.sessionId)
                Self.retireSession(entry)
            }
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

    private static func retireSession(_ entry: IosViewerSession, completion: (() -> Void)? = nil) {
        precondition(Thread.isMainThread)
        entry.controller.prepareForExternalStop()
        if entry.controller.presentingViewController != nil && !entry.controller.isBeingDismissed {
            entry.controller.dismiss(animated: false)
        }
        let id = entry.sessionId
        teardownQueue.async {
            id.withCString { deskfleetIosStop($0) }
            if let completion {
                DispatchQueue.main.async(execute: completion)
            }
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
