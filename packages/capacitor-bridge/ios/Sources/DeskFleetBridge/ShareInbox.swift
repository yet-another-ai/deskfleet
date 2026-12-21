import Foundation

struct SharedFileInput: Sendable {
    let uri: String
    let name: String
    let mimeType: String?
}

struct ImportedShareFile: Sendable, Equatable {
    let id: String
    let name: String
    let size: Int
    let mimeType: String?
    let path: String
}

struct ImportedSharePayload: Sendable, Equatable {
    let id: String
    let createdAt: String
    let files: [ImportedShareFile]
}

enum ShareInboxError: LocalizedError {
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case let .unavailable(message): return message
        }
    }
}

/// App Group staging helpers shared by the iOS Share Extension (writer) and
/// DeskFleetBridge (importer). `@capgo/capacitor-share-target` owns event
/// delivery; `LocalFilesEndpoint` owns chunked reads from `/@shared`.
enum ShareInboxStore {
    static let appGroupInfoKey = "DeskFleetAppGroupIdentifier"
    static let inboxFolderName = "DeskFleetShareInbox"
    static let stagedFolderName = "DeskFleetShares"
    static let sharedVirtualRoot = "/@shared"
    static let userDefaultsKey = "share-target-data"

    static func appGroupIdentifier(bundle: Bundle = .main) -> String {
        let configured = (bundle.object(forInfoDictionaryKey: appGroupInfoKey) as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return configured?.isEmpty == false ? configured! : "group.ai.yetanother.deskfleet"
    }

    static func containerURL(bundle: Bundle = .main, fileManager: FileManager = .default) throws -> URL {
        guard let url = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier(bundle: bundle)) else {
            throw ShareInboxError.unavailable("DeskFleet App Group is unavailable")
        }
        return url
    }

    static func inboxRoot(bundle: Bundle = .main, fileManager: FileManager = .default) throws -> URL {
        let root = try containerURL(bundle: bundle, fileManager: fileManager).appendingPathComponent(inboxFolderName, isDirectory: true)
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    static func validIdentifier(_ value: String?) -> String? {
        guard let value, !value.isEmpty, value.count <= 64 else { return nil }
        return value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") } ? value : nil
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

    static func unusedFileName(_ requested: String, used: inout Set<String>) -> String {
        var candidate = requested
        if !used.contains(candidate) {
            used.insert(candidate)
            return candidate
        }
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

    /// Appends shared file entries into the `@capgo/capacitor-share-target`
    /// App Group UserDefaults payload so back-to-back shares before opening the
    /// host app do not overwrite each other.
    static func appendShareTargetFiles(_ files: [[String: String]], to userDefaults: UserDefaults) {
        var existingFiles: [[String: Any]] = []
        if let existing = userDefaults.dictionary(forKey: userDefaultsKey),
           let previous = existing["files"] as? [[String: Any]] {
            existingFiles = previous
        }
        let merged: [[String: Any]] = existingFiles + files.map { $0 as [String: Any] }
        let payload: [String: Any] = [
            "title": "",
            "texts": [String](),
            "files": merged,
        ]
        userDefaults.set(payload, forKey: userDefaultsKey)
    }

    /// Moves validated regular files from the App Group inbox into the host's
    /// private cache root mounted as `/@shared` on `LocalFilesEndpoint`.
    static func importSharedFiles(
        _ inputs: [SharedFileInput],
        inboxRoot: URL,
        stagedRoot: URL,
        fileManager: FileManager = .default
    ) throws -> ImportedSharePayload {
        guard !inputs.isEmpty else {
            throw ShareInboxError.unavailable("No shared files were provided")
        }
        let canonicalInbox = inboxRoot.standardizedFileURL.resolvingSymlinksInPath()
        let shareId = UUID().uuidString.lowercased()
        let destination = stagedRoot.appendingPathComponent(shareId, isDirectory: true)
        try fileManager.createDirectory(at: destination, withIntermediateDirectories: true)

        var imported: [ImportedShareFile] = []
        var usedNames = Set<String>()
        var sourceBatchDirs = Set<URL>()

        for input in inputs {
            guard let source = resolveInboxFileURL(input.uri, canonicalInbox: canonicalInbox) else { continue }
            guard let attrs = try? fileManager.attributesOfItem(atPath: source.path),
                  (attrs[.type] as? FileAttributeType) == .typeRegular else { continue }

            let name = unusedFileName(sanitizeFileName(input.name), used: &usedNames)
            let target = destination.appendingPathComponent(name)
            do {
                try fileManager.copyItem(at: source, to: target)
                let targetAttrs = try fileManager.attributesOfItem(atPath: target.path)
                let size = (targetAttrs[.size] as? NSNumber)?.intValue ?? 0
                let mimeType = input.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines)
                imported.append(ImportedShareFile(
                    id: UUID().uuidString.lowercased(),
                    name: name,
                    size: size,
                    mimeType: mimeType?.isEmpty == false ? mimeType : nil,
                    path: "\(sharedVirtualRoot)/\(shareId)/\(name)"
                ))
                try? fileManager.removeItem(at: source)
                let parent = source.deletingLastPathComponent().standardizedFileURL.resolvingSymlinksInPath()
                if parent.path != canonicalInbox.path && parent.path.hasPrefix(canonicalInbox.path + "/") {
                    sourceBatchDirs.insert(parent)
                }
            } catch {
                try? fileManager.removeItem(at: target)
                continue
            }
        }

        for dir in sourceBatchDirs {
            if let remaining = try? fileManager.contentsOfDirectory(atPath: dir.path), remaining.isEmpty {
                try? fileManager.removeItem(at: dir)
            }
        }

        guard !imported.isEmpty else {
            try? fileManager.removeItem(at: destination)
            throw ShareInboxError.unavailable("Shared files are no longer available")
        }

        return ImportedSharePayload(
            id: shareId,
            createdAt: ISO8601DateFormatter().string(from: Date()),
            files: imported
        )
    }

    static func discardShare(id: String, stagedRoot: URL, fileManager: FileManager = .default) throws {
        guard let validId = validIdentifier(id) else {
            throw ShareInboxError.unavailable("Invalid shared file identifier")
        }
        let directory = stagedRoot.appendingPathComponent(validId, isDirectory: true)
        if fileManager.fileExists(atPath: directory.path) {
            try fileManager.removeItem(at: directory)
        }
    }

    static func sweepStaleDirectories(
        in root: URL,
        maxAge: TimeInterval = 24 * 60 * 60,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) {
        guard let entries = try? fileManager.contentsOfDirectory(
            at: root,
            includingPropertiesForKeys: [.isDirectoryKey, .contentModificationDateKey, .creationDateKey],
            options: [.skipsHiddenFiles]
        ) else { return }
        for entry in entries {
            guard let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .contentModificationDateKey, .creationDateKey]),
                  values.isDirectory == true else { continue }
            let timestamp = values.contentModificationDate ?? values.creationDate ?? .distantPast
            if now.timeIntervalSince(timestamp) > maxAge {
                try? fileManager.removeItem(at: entry)
            }
        }
    }

    private static func resolveInboxFileURL(_ rawURI: String, canonicalInbox: URL) -> URL? {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0") else { return nil }
        let candidate: URL
        if let parsed = URL(string: trimmed), parsed.isFileURL {
            candidate = parsed
        } else if trimmed.hasPrefix("/") {
            candidate = URL(fileURLWithPath: trimmed)
        } else {
            candidate = canonicalInbox.appendingPathComponent(trimmed)
        }
        let canonical = candidate.standardizedFileURL.resolvingSymlinksInPath()
        guard canonical.path.hasPrefix(canonicalInbox.path + "/") else { return nil }
        return canonical
    }
}
