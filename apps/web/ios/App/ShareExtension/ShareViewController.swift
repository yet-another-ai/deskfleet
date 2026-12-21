import UIKit
import UniformTypeIdentifiers

@MainActor
final class ShareViewController: UIViewController {
    private let statusLabel = UILabel()
    private let doneButton = UIButton(type: .system)
    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0
        statusLabel.textColor = .secondaryLabel
        statusLabel.font = .preferredFont(forTextStyle: .body)
        statusLabel.text = "Saving to DeskFleet…"

        doneButton.translatesAutoresizingMaskIntoConstraints = false
        doneButton.setTitle("Done", for: .normal)
        doneButton.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        doneButton.isHidden = true
        doneButton.addTarget(self, action: #selector(finishRequest), for: .touchUpInside)

        let stack = UIStackView(arrangedSubviews: [statusLabel, doneButton])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            stack.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
        ])
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        Task { await beginSharing() }
    }

    @objc private func finishRequest() {
        extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
    }

    private func beginSharing() async {
        do {
            guard let context = extensionContext else {
                throw ShareExtensionError.unavailable("Share context is unavailable")
            }
            let items = (context.inputItems as? [NSExtensionItem]) ?? []
            let providers = items.flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty else {
                throw ShareExtensionError.unavailable("No files were shared")
            }

            let appGroupId = ShareInboxStore.appGroupIdentifier()
            guard let userDefaults = UserDefaults(suiteName: appGroupId) else {
                throw ShareExtensionError.unavailable("DeskFleet App Group is unavailable")
            }

            let shareId = UUID().uuidString.lowercased()
            let directory = try ShareInboxStore.inboxRoot().appendingPathComponent(shareId, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)

            var entries: [[String: String]] = []
            do {
                for provider in providers {
                    if let file = try await collect(provider, into: directory) {
                        entries.append(file)
                    }
                }
                guard !entries.isEmpty else {
                    throw ShareExtensionError.unavailable("No supported files were shared")
                }
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }

            ShareInboxStore.appendShareTargetFiles(entries, to: userDefaults)

            // iOS Share Extensions are not guaranteed permission to switch to
            // the host app. Keep the staged payload in the App Group either way
            // so `@capgo/capacitor-share-target` picks it up on resume.
            if let shareURL = URL(string: "ai.yetanother.deskfleet://share"),
               await openHost(shareURL) {
                context.completeRequest(returningItems: nil, completionHandler: nil)
            } else {
                statusLabel.text = "Saved for DeskFleet.\nOpen DeskFleet to send these files."
                doneButton.isHidden = false
            }
        } catch {
            extensionContext?.cancelRequest(withError: error)
        }
    }

    private func openHost(_ url: URL) async -> Bool {
        if let context = extensionContext {
            let openedViaContext = await withCheckedContinuation { continuation in
                context.open(url) { success in
                    continuation.resume(returning: success)
                }
            }
            if openedViaContext { return true }
        }
        return false
    }

    private func collect(_ provider: NSItemProvider, into directory: URL) async throws -> [String: String]? {
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url = try await loadFileURL(provider)
            return try copyFile(at: url, suggestedName: provider.suggestedName, into: directory)
        }
        let identifiers = provider.registeredTypeIdentifiers
        guard let typeIdentifier = identifiers.first(where: { identifier in
            guard let type = UTType(identifier) else { return false }
            return type.conforms(to: .data) || type.conforms(to: .image) || type.conforms(to: .movie)
        }) else { return nil }
        return try await loadFileRepresentation(provider, typeIdentifier: typeIdentifier, into: directory)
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

    private func loadFileRepresentation(_ provider: NSItemProvider, typeIdentifier: String, into directory: URL) async throws -> [String: String]? {
        let fileId = UUID().uuidString.lowercased()
        let destination = directory.appendingPathComponent(fileId)
        let originalName: String? = try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
                if let error { continuation.resume(throwing: error); return }
                guard let url else { continuation.resume(returning: nil); return }
                do {
                    try FileManager.default.copyItem(at: url, to: destination)
                    continuation.resume(returning: url.lastPathComponent)
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
        guard let originalName else { return nil }
        let type = UTType(typeIdentifier)
        var name = provider.suggestedName ?? originalName
        if (name as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension {
            name += ".\(ext)"
        }
        return [
            "uri": destination.absoluteString,
            "name": ShareInboxStore.sanitizeFileName(name),
            "mimeType": type?.preferredMIMEType ?? "application/octet-stream",
        ]
    }

    private func copyFile(at url: URL, suggestedName: String?, into directory: URL) throws -> [String: String] {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
            throw ShareExtensionError.unavailable("Folders cannot be shared")
        }
        let fileId = UUID().uuidString.lowercased()
        let destination = directory.appendingPathComponent(fileId)
        try FileManager.default.copyItem(at: url, to: destination)
        let contentType = (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType)
            ?? UTType(filenameExtension: url.pathExtension)
        let name = ShareInboxStore.sanitizeFileName(suggestedName ?? url.lastPathComponent)
        return [
            "uri": destination.absoluteString,
            "name": name,
            "mimeType": contentType?.preferredMIMEType ?? "application/octet-stream",
        ]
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
