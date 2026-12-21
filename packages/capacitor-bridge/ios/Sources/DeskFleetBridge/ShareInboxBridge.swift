import Capacitor
import Foundation

/// Resolves and cleans up files delivered by `@capgo/capacitor-share-target`
/// directly in `<AppGroup>/DeskFleetShareInbox` (mounted as `/@shared`).
final class ShareInboxBridge: @unchecked Sendable {
    private let queue = DispatchQueue(label: "ai.yetanother.deskfleet.share-inbox", qos: .userInitiated)
    private let fm = FileManager.default

    init() {
        queue.async { [self] in
            if let inboxRoot = try? ShareInboxStore.inboxRoot(fileManager: fm) {
                ShareInboxStore.sweepStaleDirectories(in: inboxRoot, fileManager: fm)
            }
        }
    }

    func importFiles(_ call: CAPPluginCall) {
        let inputs: [SharedFileInput] = ((call.getArray("files") as? [[String: Any]]) ?? []).compactMap { item in
            guard let uri = item["uri"] as? String, !uri.isEmpty else { return nil }
            let name = (item["name"] as? String)?.isEmpty == false ? (item["name"] as! String) : "File"
            return SharedFileInput(uri: uri, name: name, mimeType: item["mimeType"] as? String)
        }
        guard !inputs.isEmpty else { return call.reject("No shared files were provided") }
        queue.async { [self] in
            do {
                let payload = try ShareInboxStore.resolveSharedFiles(
                    inputs,
                    inboxRoot: try ShareInboxStore.inboxRoot(fileManager: fm),
                    fileManager: fm
                )
                let files: [[String: Any]] = payload.files.map { file in
                    var entry: [String: Any] = ["id": file.id, "name": file.name, "size": file.size, "path": file.path]
                    if let mimeType = file.mimeType { entry["mimeType"] = mimeType }
                    return entry
                }
                call.resolve(["share": ["id": payload.id, "createdAt": payload.createdAt, "files": files] as [String: Any]])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    func discard(_ call: CAPPluginCall) {
        guard let shareId = ShareInboxStore.validIdentifier(call.getString("shareId")) else {
            return call.reject("Invalid shared file identifier")
        }
        queue.async { [self] in
            do {
                try ShareInboxStore.discardShare(id: shareId, inboxRoot: try ShareInboxStore.inboxRoot(fileManager: fm), fileManager: fm)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
