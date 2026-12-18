import Cocoa
import UniformTypeIdentifiers

private struct ManifestFile: Codable {
    let id: String
    let name: String
    let path: String
    let size: Int
    let mimeType: String?
}

private struct Manifest: Codable {
    let id: String
    let createdAt: String
    let files: [ManifestFile]
}

private enum ShareExtensionError: LocalizedError {
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case let .unavailable(message): return message
        }
    }
}

@objc(ShareViewController)
final class ShareViewController: NSViewController {
    private let statusLabel = NSTextField(labelWithString: "Opening DeskFleet…")
    private var started = false

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 160))
        statusLabel.alignment = .center
        statusLabel.textColor = .secondaryLabelColor
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: root.centerYAnchor),
            statusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: root.leadingAnchor, constant: 24),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: root.trailingAnchor, constant: -24),
        ])
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        Task { @MainActor in await beginSharing() }
    }

    private func beginSharing() async {
        guard !started else { return }
        started = true
        do {
            guard let context = extensionContext else { throw ShareExtensionError.unavailable("Share context is unavailable") }
            let items = (context.inputItems as? [NSExtensionItem]) ?? []
            let providers = items.flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty else { throw ShareExtensionError.unavailable("No files were shared") }
            let shareId = UUID().uuidString.lowercased()
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent("DeskFleetShare-\(shareId)", isDirectory: true)
            let assets = directory.appendingPathComponent("assets", isDirectory: true)
            try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
            var files: [ManifestFile] = []
            do {
                for provider in providers {
                    if let file = try await collect(provider, assets: assets) { files.append(file) }
                }
                guard !files.isEmpty else { throw ShareExtensionError.unavailable("No supported files were shared") }
                let manifest = Manifest(id: shareId, createdAt: ISO8601DateFormatter().string(from: Date()), files: files)
                let encoded = try JSONEncoder().encode(manifest)
                try encoded.write(to: directory.appendingPathComponent("manifest.json"), options: .atomic)
                let opened = await openHost(directory.appendingPathComponent("manifest.json"))
                guard opened else {
                    try? FileManager.default.removeItem(at: directory)
                    throw ShareExtensionError.unavailable("Could not open DeskFleet")
                }
                context.completeRequest(returningItems: nil, completionHandler: nil)
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }
        } catch {
            extensionContext?.cancelRequest(withError: error)
        }
    }

    private func openHost(_ manifestURL: URL) async -> Bool {
        var components = URLComponents()
        components.scheme = "ai.yetanother.deskfleet"
        components.host = "share"
        components.queryItems = [URLQueryItem(name: "manifest", value: manifestURL.path)]
        guard let url = components.url, let context = extensionContext else { return false }
        return await withCheckedContinuation { continuation in
            context.open(url) { success in
                if success { continuation.resume(returning: true); return }
                Task { @MainActor in
                    continuation.resume(returning: NSWorkspace.shared.open(url))
                }
            }
        }
    }

    private func collect(_ provider: NSItemProvider, assets: URL) async throws -> ManifestFile? {
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url = try await loadFileURL(provider)
            return try copyFile(at: url, suggestedName: provider.suggestedName, typeIdentifier: UTType.fileURL.identifier, assets: assets)
        }
        let identifiers = provider.registeredTypeIdentifiers
        guard let typeIdentifier = identifiers.first(where: { identifier in
            guard let type = UTType(identifier) else { return false }
            return type.conforms(to: .data) || type.conforms(to: .image) || type.conforms(to: .movie)
        }) else { return nil }
        return try await loadFileRepresentation(provider, typeIdentifier: typeIdentifier, assets: assets)
    }

    private func loadFileURL(_ provider: NSItemProvider) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                if let error { continuation.resume(throwing: error); return }
                if let url = item as? URL { continuation.resume(returning: url); return }
                if let url = item as? NSURL { continuation.resume(returning: url as URL); return }
                if let data = item as? Data, let value = String(data: data, encoding: .utf8), let url = URL(string: value) {
                    continuation.resume(returning: url); return
                }
                continuation.resume(throwing: ShareExtensionError.unavailable("A shared file URL is invalid"))
            }
        }
    }

    private func loadFileRepresentation(_ provider: NSItemProvider, typeIdentifier: String, assets: URL) async throws -> ManifestFile? {
        let fileId = UUID().uuidString.lowercased()
        let destination = assets.appendingPathComponent(fileId)
        let result: (String, Int)? = try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
                if let error { continuation.resume(throwing: error); return }
                guard let url else { continuation.resume(returning: nil); return }
                do {
                    let fileManager = FileManager.default
                    try fileManager.copyItem(at: url, to: destination)
                    let size = ((try? fileManager.attributesOfItem(atPath: destination.path))?[.size] as? NSNumber)?.intValue ?? 0
                    continuation.resume(returning: (url.lastPathComponent, size))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
        guard let result else { return nil }
        let type = UTType(typeIdentifier)
        var name = provider.suggestedName ?? result.0
        if (name as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension {
            name += ".\(ext)"
        }
        let sanitized = sanitizeName(name)
        return ManifestFile(id: fileId, name: sanitized, path: destination.path, size: result.1, mimeType: type?.preferredMIMEType)
    }

    private func copyFile(at url: URL, suggestedName: String?, typeIdentifier: String, assets: URL) throws -> ManifestFile {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
            throw ShareExtensionError.unavailable("Folders cannot be shared")
        }
        let fileId = UUID().uuidString.lowercased()
        let destination = assets.appendingPathComponent(fileId)
        try FileManager.default.copyItem(at: url, to: destination)
        let attributes = try FileManager.default.attributesOfItem(atPath: destination.path)
        let size = (attributes[.size] as? NSNumber)?.intValue ?? 0
        let name = sanitizeName(suggestedName ?? url.lastPathComponent)
        let type = UTType(typeIdentifier)
        return ManifestFile(id: fileId, name: name, path: destination.path, size: size, mimeType: type?.preferredMIMEType)
    }

    private func sanitizeName(_ value: String) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (trimmed as NSString).lastPathComponent
        let cleaned = base.isEmpty || base == "." || base == ".." ? "File" : base
        return cleaned.count > 180 ? String(cleaned.prefix(180)) : cleaned
    }
}
