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
        switch self { case let .unavailable(message): return message }
    }
}

/// App Group staging helpers shared by the iOS Share Extension and DeskFleetBridge.
/// `LocalFilesEndpoint` mounts `<AppGroup>/DeskFleetShareInbox` directly as `/@shared`
/// so shared files stream without a second copy.
enum ShareInboxStore {
    static let inboxFolderName = "DeskFleetShareInbox"
    static let exportFolderName = "DeskFleetShareExport"
    static let exportMaxAge: TimeInterval = 3600
    static let sharedVirtualRoot = "/@shared"
    static let userDefaultsKey = "share-target-data"

    static func appGroupIdentifier(bundle: Bundle = .main) -> String {
        let configured = (bundle.object(forInfoDictionaryKey: "DeskFleetAppGroupIdentifier") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return configured?.isEmpty == false ? configured! : "group.ai.yetanother.deskfleet"
    }

    static func inboxRoot(bundle: Bundle = .main, fileManager: FileManager = .default) throws -> URL {
        guard let container = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier(bundle: bundle)) else {
            throw ShareInboxError.unavailable("DeskFleet App Group is unavailable")
        }
        let root = container.appendingPathComponent(inboxFolderName, isDirectory: true)
        try fileManager.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    static func validIdentifier(_ value: String?) -> String? {
        guard let value, !value.isEmpty, value.count <= 64 else { return nil }
        return value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") } ? value : nil
    }

    static func sanitizeFileName(_ value: String) -> String {
        var result = String(value.unicodeScalars.map {
            ($0 == "/" || $0 == "\\" || $0 == ":" || $0.value < 0x20 || $0.value == 0x7f) ? "_" : Character($0)
        }).trimmingCharacters(in: .whitespacesAndNewlines)
        while result.utf8.count > 180 { result.removeLast() }
        return (result.isEmpty || result == "." || result == "..") ? "File" : result
    }

    static func unusedFileName(_ requested: String, used: inout Set<String>) -> String {
        var candidate = requested
        let ns = requested as NSString
        let ext = ns.pathExtension
        let stem = ext.isEmpty ? requested : ns.deletingPathExtension
        var index = 1
        while !used.insert(candidate).inserted {
            candidate = ext.isEmpty ? "\(stem) (\(index))" : "\(stem) (\(index)).\(ext)"
            index += 1
        }
        return candidate
    }

    /// Appends shared file entries into `@capgo/capacitor-share-target`'s App Group
    /// UserDefaults payload so back-to-back shares before opening the app do not overwrite each other.
    static func appendShareTargetFiles(_ files: [[String: String]], to userDefaults: UserDefaults) {
        let previous = (userDefaults.dictionary(forKey: userDefaultsKey)?["files"] as? [[String: Any]]) ?? []
        userDefaults.set([
            "title": "",
            "texts": [String](),
            "files": previous + files.map { $0 as [String: Any] },
        ] as [String: Any], forKey: userDefaultsKey)
    }

    /// Validates files staged in the App Group inbox and exposes them under `/@shared/<shareId>/`.
    /// Single-batch shares are referenced in place with zero extra copies; merged multi-batch
    /// shares consolidate into one batch directory so `discard(shareId)` cleans up atomically.
    static func resolveSharedFiles(
        _ inputs: [SharedFileInput],
        inboxRoot: URL,
        fileManager: FileManager = .default
    ) throws -> ImportedSharePayload {
        guard !inputs.isEmpty else { throw ShareInboxError.unavailable("No shared files were provided") }
        let canonicalInbox = inboxRoot.standardizedFileURL.resolvingSymlinksInPath()
        var shareId: String?
        var targetDir: URL?
        var usedNames = Set<String>()
        var files: [ImportedShareFile] = []
        var mergedDirs = Set<URL>()

        for input in inputs {
            guard let source = resolveInboxFileURL(input.uri, canonicalInbox: canonicalInbox),
                  let attrs = try? fileManager.attributesOfItem(atPath: source.path),
                  (attrs[.type] as? FileAttributeType) == .typeRegular else { continue }
            let parent = source.deletingLastPathComponent().standardizedFileURL.resolvingSymlinksInPath()
            let batchId = parent.lastPathComponent
            guard parent.deletingLastPathComponent().path == canonicalInbox.path,
                  validIdentifier(batchId) != nil else { continue }

            let activeId = shareId ?? batchId
            let activeDir = targetDir ?? parent
            if shareId == nil { shareId = activeId; targetDir = activeDir }

            var finalName = source.lastPathComponent
            if parent.path != activeDir.path {
                finalName = unusedFileName(sanitizeFileName(input.name), used: &usedNames)
                let moved = activeDir.appendingPathComponent(finalName)
                do {
                    try fileManager.moveItem(at: source, to: moved)
                    mergedDirs.insert(parent)
                } catch { continue }
            } else {
                usedNames.insert(finalName)
            }

            let size = (attrs[.size] as? NSNumber)?.intValue ?? 0
            let mimeType = input.mimeType?.trimmingCharacters(in: .whitespacesAndNewlines)
            files.append(ImportedShareFile(
                id: UUID().uuidString.lowercased(),
                name: finalName,
                size: size,
                mimeType: mimeType?.isEmpty == false ? mimeType : nil,
                path: "\(sharedVirtualRoot)/\(activeId)/\(finalName)"
            ))
        }

        for dir in mergedDirs where ((try? fileManager.contentsOfDirectory(atPath: dir.path))?.isEmpty ?? false) {
            try? fileManager.removeItem(at: dir)
        }
        guard let resolvedId = shareId, !files.isEmpty else {
            throw ShareInboxError.unavailable("Shared files are no longer available")
        }
        return ImportedSharePayload(id: resolvedId, createdAt: ISO8601DateFormatter().string(from: Date()), files: files)
    }

    static func discardShare(id: String, inboxRoot: URL, fileManager: FileManager = .default) throws {
        guard let validId = validIdentifier(id) else {
            throw ShareInboxError.unavailable("Invalid shared file identifier")
        }
        let directory = inboxRoot.appendingPathComponent(validId, isDirectory: true)
        if fileManager.fileExists(atPath: directory.path) {
            try fileManager.removeItem(at: directory)
        }
    }

    static func sweepStaleDirectories(in root: URL, maxAge: TimeInterval = 24 * 60 * 60, now: Date = Date(), fileManager: FileManager = .default) {
        let keys: [URLResourceKey] = [.isDirectoryKey, .contentModificationDateKey, .creationDateKey]
        guard let entries = try? fileManager.contentsOfDirectory(at: root, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles]) else { return }
        for entry in entries {
            guard let values = try? entry.resourceValues(forKeys: Set(keys)), values.isDirectory == true else { continue }
            if now.timeIntervalSince(values.contentModificationDate ?? values.creationDate ?? .distantPast) > maxAge {
                try? fileManager.removeItem(at: entry)
            }
        }
    }

    static func sweepShareExports(
        temporaryRoot: URL = FileManager.default.temporaryDirectory,
        legacyCachesRoot: URL? = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false),
        maxAge: TimeInterval = exportMaxAge,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) {
        sweepStaleDirectories(
            in: temporaryRoot.appendingPathComponent(exportFolderName, isDirectory: true),
            maxAge: maxAge,
            now: now,
            fileManager: fileManager
        )
        if let legacyCachesRoot {
            sweepStaleDirectories(
                in: legacyCachesRoot.appendingPathComponent(exportFolderName, isDirectory: true),
                maxAge: maxAge,
                now: now,
                fileManager: fileManager
            )
        }
    }

    /// Creates a uniquely scoped export file under `tmp/DeskFleetShareExport` without deleting it
    /// on share-sheet dismissal so out-of-process consumers ("Save to Files", Photos video import) finish reading.
    static func prepareExportFile(
        name: String,
        temporaryRoot: URL = FileManager.default.temporaryDirectory,
        legacyCachesRoot: URL? = try? FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: false),
        maxAge: TimeInterval = exportMaxAge,
        now: Date = Date(),
        fileManager: FileManager = .default
    ) throws -> (directory: URL, fileURL: URL, sanitizedName: String) {
        sweepShareExports(
            temporaryRoot: temporaryRoot,
            legacyCachesRoot: legacyCachesRoot,
            maxAge: maxAge,
            now: now,
            fileManager: fileManager
        )
        let sanitized = sanitizeFileName(name)
        let root = temporaryRoot.appendingPathComponent(exportFolderName, isDirectory: true)
        let exportDir = root.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
        try fileManager.createDirectory(at: exportDir, withIntermediateDirectories: true)
        let fileURL = exportDir.appendingPathComponent(sanitized)
        guard fileManager.createFile(atPath: fileURL.path, contents: nil) else {
            try? fileManager.removeItem(at: exportDir)
            throw ShareInboxError.unavailable("Failed to create temporary share export file")
        }
        return (exportDir, fileURL, sanitized)
    }

    private static func resolveInboxFileURL(_ rawURI: String, canonicalInbox: URL) -> URL? {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("\0") else { return nil }
        let candidate = (URL(string: trimmed).flatMap { $0.isFileURL ? $0 : nil })
            ?? (trimmed.hasPrefix("/") ? URL(fileURLWithPath: trimmed) : canonicalInbox.appendingPathComponent(trimmed))
        let canonical = candidate.standardizedFileURL.resolvingSymlinksInPath()
        return canonical.path.hasPrefix(canonicalInbox.path + "/") ? canonical : nil
    }
}
