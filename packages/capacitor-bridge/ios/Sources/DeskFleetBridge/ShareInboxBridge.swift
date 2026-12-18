import Capacitor
import Foundation

private struct ImportedShareFile: Codable, Sendable {
    let id: String
    let name: String
    let size: Int
    let mimeType: String?
    let fileName: String
}

private struct ImportedShare: Codable, Sendable {
    let id: String
    let createdAt: String?
    let files: [ImportedShareFile]
}

/// Moves Share Extension pending payloads into the app's Documents root so the
/// existing native local Files endpoint can stream them without JS buffers.
final class ShareInboxBridge: @unchecked Sendable {
    private let queue = DispatchQueue(label: "ai.yetanother.deskfleet.share-inbox", qos: .userInitiated)
    private let fm = FileManager.default
    private let maximumChunkBytes = 256 * 1024

    private func reject(_ call: CAPPluginCall, _ error: Error) {
        call.reject(error.localizedDescription)
    }

    private func documentsDirectory() throws -> URL {
        try fm.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    }

    private func cacheRoot() throws -> URL {
        let cache = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let root = cache.appendingPathComponent("DeskFleetShares", isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    private func validIdentifier(_ value: String?) -> String? {
        guard let value, !value.isEmpty, value.count <= 64 else { return nil }
        return value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") } ? value : nil
    }

    private func importedShare(_ shareId: String) throws -> ImportedShare {
        let url = try cacheRoot().appendingPathComponent("\(shareId).json")
        return try JSONDecoder().decode(ImportedShare.self, from: Data(contentsOf: url))
    }

    private func unusedName(_ requested: String, used: inout Set<String>) -> String {
        var candidate = requested
        if !used.contains(candidate) { used.insert(candidate); return candidate }
        let ns = requested as NSString
        let ext = ns.pathExtension
        let stem = ext.isEmpty ? requested : ns.deletingPathExtension
        var index = 1
        repeat {
            candidate = ext.isEmpty ? "\(stem) (\(index))" : "\(stem) (\(index)).\(ext)"
            index += 1
        } while used.contains(candidate)
        used.insert(candidate)
        return candidate
    }

    func pending(_ call: CAPPluginCall) {
        queue.async { [self] in
            do {
                let pending = try ShareInboxStore.pendingDirectories()
                for directory in pending {
                    guard let manifest = try? ShareInboxStore.readManifest(in: directory), !manifest.files.isEmpty else { continue }
                    let shareId = UUID().uuidString.lowercased()
                    let documents = try documentsDirectory()
                    let sharedRoot = documents.appendingPathComponent("Shared", isDirectory: true)
                    let destination = sharedRoot.appendingPathComponent(shareId, isDirectory: true)
                    try fm.createDirectory(at: destination, withIntermediateDirectories: true)
                    var importedFiles: [ImportedShareFile] = []
                    var used = Set<String>()
                    var responseFiles: [[String: Any]] = []
                    do {
                        for file in manifest.files {
                            let source = directory.appendingPathComponent(ShareInboxStore.assetsFolderName).appendingPathComponent(file.asset)
                            var isDirectory: ObjCBool = false
                            guard fm.fileExists(atPath: source.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
                                throw ShareInboxError.unavailable("A shared file is unavailable")
                            }
                            let name = unusedName(ShareInboxStore.sanitizeFileName(file.name), used: &used)
                            let target = destination.appendingPathComponent(name)
                            try fm.copyItem(at: source, to: target)
                            let attributes = try fm.attributesOfItem(atPath: target.path)
                            let size = (attributes[.size] as? NSNumber)?.intValue ?? file.size
                            let mimeType = file.mimeType?.isEmpty == false ? file.mimeType : nil
                            importedFiles.append(ImportedShareFile(id: file.id, name: name, size: size, mimeType: mimeType, fileName: name))
                            var entry: [String: Any] = [
                                "id": file.id,
                                "name": name,
                                "size": size,
                                "path": "/Documents/Shared/\(shareId)/\(name)"
                            ]
                            if let mimeType { entry["mimeType"] = mimeType }
                            responseFiles.append(entry)
                        }
                    } catch {
                        try? fm.removeItem(at: destination)
                        throw error
                    }
                    let imported = ImportedShare(id: shareId, createdAt: manifest.createdAt, files: importedFiles)
                    let cacheEntry = try cacheRoot().appendingPathComponent("\(shareId).json")
                    try JSONEncoder().encode(imported).write(to: cacheEntry, options: .atomic)
                    try? fm.removeItem(at: directory)
                    var response: [String: Any] = ["id": shareId, "files": responseFiles]
                    if !manifest.createdAt.isEmpty { response["createdAt"] = manifest.createdAt }
                    call.resolve(["share": response])
                    return
                }
                call.resolve([:])
            } catch {
                self.reject(call, error)
            }
        }
    }

    func readFile(_ call: CAPPluginCall) {
        guard let shareId = validIdentifier(call.getString("shareId")),
              let fileId = validIdentifier(call.getString("fileId")),
              let offset = call.getInt("offset"), offset >= 0,
              let length = call.getInt("length"), length > 0, length <= maximumChunkBytes else {
            return call.reject("Invalid shared file request")
        }
        queue.async { [self] in
            do {
                let share = try importedShare(shareId)
                guard let file = share.files.first(where: { $0.id == fileId }) else {
                    throw ShareInboxError.unavailable("Shared file was not found")
                }
                let documents = try documentsDirectory()
                let url = documents.appendingPathComponent("Shared", isDirectory: true)
                    .appendingPathComponent(shareId, isDirectory: true)
                    .appendingPathComponent(file.fileName)
                let handle = try FileHandle(forReadingFrom: url)
                defer { try? handle.close() }
                try handle.seek(toOffset: UInt64(offset))
                let data = try handle.read(upToCount: length) ?? Data()
                call.resolve(["data": data.base64EncodedString(), "bytes": data.count])
            } catch {
                self.reject(call, error)
            }
        }
    }

    func discard(_ call: CAPPluginCall) {
        guard let shareId = validIdentifier(call.getString("shareId")) else {
            return call.reject("Invalid shared file identifier")
        }
        queue.async { [self] in
            do {
                let cacheEntry = try cacheRoot().appendingPathComponent("\(shareId).json")
                try? fm.removeItem(at: cacheEntry)
                let documents = try documentsDirectory()
                let directory = documents.appendingPathComponent("Shared", isDirectory: true).appendingPathComponent(shareId, isDirectory: true)
                if fm.fileExists(atPath: directory.path) { try fm.removeItem(at: directory) }
                call.resolve()
            } catch {
                self.reject(call, error)
            }
        }
    }
}
