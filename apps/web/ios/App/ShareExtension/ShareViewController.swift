import UIKit
import UniformTypeIdentifiers

@MainActor
final class ShareViewController: UIViewController {
    private let statusLabel = UILabel()
    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0
        statusLabel.textColor = .secondaryLabel
        statusLabel.font = .preferredFont(forTextStyle: .body)
        statusLabel.text = "Opening DeskFleet…"
        view.addSubview(statusLabel)
        NSLayoutConstraint.activate([
            statusLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            statusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            statusLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { await beginSharing() }
    }

    private func beginSharing() async {
        do {
            guard let context = extensionContext else { throw ShareExtensionError.unavailable("Share context is unavailable") }
            let items = (context.inputItems as? [NSExtensionItem]) ?? []
            let providers = items.flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty else { throw ShareExtensionError.unavailable("No files were shared") }

            let shareId = UUID().uuidString.lowercased()
            let directory = try ShareInboxStore.inboxRoot().appendingPathComponent(shareId, isDirectory: true)
            let assets = directory.appendingPathComponent(ShareInboxStore.assetsFolderName, isDirectory: true)
            try FileManager.default.createDirectory(at: assets, withIntermediateDirectories: true)
            var files: [ShareInboxFile] = []
            do {
                for provider in providers {
                    if let file = try await collect(provider, assets: assets) { files.append(file) }
                }
                guard !files.isEmpty else { throw ShareExtensionError.unavailable("No supported files were shared") }
                let manifest = ShareInboxManifest(
                    id: shareId,
                    createdAt: ISO8601DateFormatter().string(from: Date()),
                    files: files
                )
                try ShareInboxStore.writeManifest(manifest, in: directory)
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }

            guard let shareURL = URL(string: "ai.yetanother.deskfleet://share") else {
                throw ShareExtensionError.unavailable("Could not open DeskFleet")
            }
            let opened = await openHost(shareURL)
            guard opened else {
                try? FileManager.default.removeItem(at: directory)
                throw ShareExtensionError.unavailable("Could not open DeskFleet")
            }
            context.completeRequest(returningItems: nil, completionHandler: nil)
        } catch {
            extensionContext?.cancelRequest(withError: error)
        }
    }

    private func openHost(_ url: URL) async -> Bool {
        guard let context = extensionContext else { return false }
        return await withCheckedContinuation { continuation in
            context.open(url) { success in
                continuation.resume(returning: success)
            }
        }
    }

    private func collect(_ provider: NSItemProvider, assets: URL) async throws -> ShareInboxFile? {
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

    private func loadFileRepresentation(_ provider: NSItemProvider, typeIdentifier: String, assets: URL) async throws -> ShareInboxFile? {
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
        let sanitized = ShareInboxStore.sanitizeFileName(name)
        return ShareInboxFile(id: fileId, name: sanitized, size: result.1, mimeType: type?.preferredMIMEType, asset: fileId)
    }

    private func copyFile(at url: URL, suggestedName: String?, typeIdentifier: String, assets: URL) throws -> ShareInboxFile {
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
        let name = ShareInboxStore.sanitizeFileName(suggestedName ?? url.lastPathComponent)
        let type = UTType(typeIdentifier)
        return ShareInboxFile(id: fileId, name: name, size: size, mimeType: type?.preferredMIMEType, asset: fileId)
    }
}

private enum ShareExtensionError: LocalizedError {
    case unavailable(String)

    var errorDescription: String? {
        switch self {
        case let .unavailable(message): return message
        }
    }
}
