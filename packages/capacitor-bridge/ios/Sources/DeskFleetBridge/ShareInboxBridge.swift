import Capacitor
import Foundation

/// Stages files delivered by `@capgo/capacitor-share-target` into the host
/// app's private cache root (`/@shared`) so `LocalFilesEndpoint` streams them
/// for both machine transfers and session attachments.
final class ShareInboxBridge: @unchecked Sendable {
    private let queue = DispatchQueue(label: "ai.yetanother.deskfleet.share-inbox", qos: .userInitiated)
    private let fm = FileManager.default

    init() {
        queue.async { [self] in
            if let stagedRoot = try? self.stagedRoot() {
                ShareInboxStore.sweepStaleDirectories(in: stagedRoot, fileManager: fm)
            }
            if let inboxRoot = try? ShareInboxStore.inboxRoot(fileManager: fm) {
                ShareInboxStore.sweepStaleDirectories(in: inboxRoot, fileManager: fm)
            }
        }
    }

    private func stagedRoot() throws -> URL {
        let cache = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let root = cache.appendingPathComponent(ShareInboxStore.stagedFolderName, isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    func importFiles(_ call: CAPPluginCall) {
        let rawFiles = (call.getArray("files") as? [[String: Any]]) ?? []
        let inputs: [SharedFileInput] = rawFiles.compactMap { item in
            guard let uri = item["uri"] as? String, !uri.isEmpty else { return nil }
            let name = (item["name"] as? String)?.isEmpty == false ? (item["name"] as! String) : "File"
            let mimeType = item["mimeType"] as? String
            return SharedFileInput(uri: uri, name: name, mimeType: mimeType)
        }
        guard !inputs.isEmpty else {
            return call.reject("No shared files were provided")
        }
        queue.async { [self] in
            do {
                let inboxRoot = try ShareInboxStore.inboxRoot(fileManager: fm)
                let staged = try self.stagedRoot()
                let payload = try ShareInboxStore.importSharedFiles(
                    inputs,
                    inboxRoot: inboxRoot,
                    stagedRoot: staged,
                    fileManager: fm
                )
                let files: [[String: Any]] = payload.files.map { file in
                    var entry: [String: Any] = [
                        "id": file.id,
                        "name": file.name,
                        "size": file.size,
                        "path": file.path,
                    ]
                    if let mimeType = file.mimeType { entry["mimeType"] = mimeType }
                    return entry
                }
                call.resolve([
                    "share": [
                        "id": payload.id,
                        "createdAt": payload.createdAt,
                        "files": files,
                    ] as [String: Any],
                ])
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
                let staged = try self.stagedRoot()
                try ShareInboxStore.discardShare(id: shareId, stagedRoot: staged, fileManager: fm)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
