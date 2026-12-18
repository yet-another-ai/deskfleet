import Foundation

struct ShareInboxFile: Codable, Sendable {
    let id: String
    let name: String
    let size: Int
    let mimeType: String?
    let asset: String
}

struct ShareInboxManifest: Codable, Sendable {
    let id: String
    let createdAt: String
    let files: [ShareInboxFile]
}

enum ShareInboxError: LocalizedError {
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case let .unavailable(message): return message
        }
    }
}

/// App Group inbox shared by the Share Extension (writer) and the host app (reader).
enum ShareInboxStore {
    static let appGroupInfoKey = "DeskFleetAppGroupIdentifier"
    static let inboxFolderName = "DeskFleetShareInbox"
    static let manifestFileName = "manifest.json"
    static let assetsFolderName = "assets"

    static func appGroupIdentifier(bundle: Bundle = .main) -> String {
        let configured = (bundle.object(forInfoDictionaryKey: appGroupInfoKey) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return configured?.isEmpty == false ? configured! : "group.ai.yetanother.deskfleet"
    }

    static func containerURL(bundle: Bundle = .main) throws -> URL {
        guard let url = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier(bundle: bundle)) else {
            throw ShareInboxError.unavailable("DeskFleet App Group is unavailable")
        }
        return url
    }

    static func inboxRoot(bundle: Bundle = .main) throws -> URL {
        let root = try containerURL(bundle: bundle).appendingPathComponent(inboxFolderName, isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    static func sanitizeFileName(_ value: String) -> String {
        var result = ""
        for scalar in value.unicodeScalars {
            if scalar == "/" || scalar == "\\" || scalar == ":" || scalar.value < 0x20 || scalar.value == 0x7f {
                result.append("_")
            } else {
                result.unicodeScalars.append(scalar)
            }
        }
        result = result.trimmingCharacters(in: .whitespacesAndNewlines)
        if result.isEmpty || result == "." || result == ".." {
            result = "File"
        }
        while result.utf8.count > 180 {
            result.removeLast()
        }
        if result.isEmpty || result == "." || result == ".." {
            result = "File"
        }
        return result
    }

    static func writeManifest(_ manifest: ShareInboxManifest, in directory: URL) throws {
        let encoder = JSONEncoder()
        let data = try encoder.encode(manifest)
        try data.write(to: directory.appendingPathComponent(manifestFileName), options: .atomic)
    }

    static func readManifest(in directory: URL) throws -> ShareInboxManifest {
        let data = try Data(contentsOf: directory.appendingPathComponent(manifestFileName))
        return try JSONDecoder().decode(ShareInboxManifest.self, from: data)
    }

    static func pendingDirectories(bundle: Bundle = .main) throws -> [URL] {
        let fm = FileManager.default
        let root = try inboxRoot(bundle: bundle)
        let entries = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .creationDateKey], options: [.skipsHiddenFiles])
        return entries.filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true }
            .sorted { left, right in
                let leftDate = (try? left.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
                let rightDate = (try? right.resourceValues(forKeys: [.creationDateKey]).creationDate) ?? .distantPast
                return leftDate < rightDate
            }
    }
}
