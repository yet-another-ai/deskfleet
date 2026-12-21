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
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 0
        statusLabel.textColor = .secondaryLabel
        statusLabel.font = .preferredFont(forTextStyle: .body)
        statusLabel.text = "Saving to DeskFleet…"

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
            guard let context = extensionContext else { throw ShareInboxError.unavailable("Share context is unavailable") }
            let providers = ((context.inputItems as? [NSExtensionItem]) ?? []).flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty else { throw ShareInboxError.unavailable("No files were shared") }
            guard let userDefaults = UserDefaults(suiteName: ShareInboxStore.appGroupIdentifier()) else {
                throw ShareInboxError.unavailable("DeskFleet App Group is unavailable")
            }

            let directory = try ShareInboxStore.inboxRoot().appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var entries: [[String: String]] = []
            var usedNames = Set<String>()
            do {
                for provider in providers {
                    if let entry = try await collect(provider, into: directory, usedNames: &usedNames) {
                        entries.append(entry)
                    }
                }
                guard !entries.isEmpty else { throw ShareInboxError.unavailable("No supported files were shared") }
            } catch {
                try? FileManager.default.removeItem(at: directory)
                throw error
            }

            ShareInboxStore.appendShareTargetFiles(entries, to: userDefaults)
            // Keep staged files intact even when iOS refuses extension-to-app switching;
            // `@capgo/capacitor-share-target` delivers them when the user opens DeskFleet.
            let opened: Bool = await withCheckedContinuation { continuation in
                guard let url = URL(string: "ai.yetanother.deskfleet://share") else {
                    continuation.resume(returning: false); return
                }
                context.open(url) { continuation.resume(returning: $0) }
            }
            if opened {
                context.completeRequest(returningItems: nil, completionHandler: nil)
            } else {
                statusLabel.text = "Saved for DeskFleet.\nOpen DeskFleet to send these files."
                doneButton.isHidden = false
            }
        } catch {
            extensionContext?.cancelRequest(withError: error)
        }
    }

    private func collect(_ provider: NSItemProvider, into directory: URL, usedNames: inout Set<String>) async throws -> [String: String]? {
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url: URL = try await withCheckedThrowingContinuation { continuation in
                provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                    if let error { continuation.resume(throwing: error); return }
                    if let u = (item as? URL) ?? (item as? NSURL as URL?)
                        ?? (item as? Data).flatMap({ String(data: $0, encoding: .utf8) }).flatMap(URL.init(string:)) {
                        continuation.resume(returning: u)
                    } else {
                        continuation.resume(throwing: ShareInboxError.unavailable("A shared file URL is invalid"))
                    }
                }
            }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
                throw ShareInboxError.unavailable("Folders cannot be shared")
            }
            var requested = provider.suggestedName ?? url.lastPathComponent
            if (requested as NSString).pathExtension.isEmpty, !url.pathExtension.isEmpty { requested += ".\(url.pathExtension)" }
            let name = ShareInboxStore.unusedFileName(ShareInboxStore.sanitizeFileName(requested), used: &usedNames)
            let dest = directory.appendingPathComponent(name)
            try FileManager.default.copyItem(at: url, to: dest)
            let type = (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType) ?? UTType(filenameExtension: url.pathExtension)
            return ["uri": dest.absoluteString, "name": name, "mimeType": type?.preferredMIMEType ?? "application/octet-stream"]
        }

        guard let typeId = provider.registeredTypeIdentifiers.first(where: {
            UTType($0).map { $0.conforms(to: .data) || $0.conforms(to: .image) || $0.conforms(to: .movie) } ?? false
        }) else { return nil }
        let tempName = UUID().uuidString.lowercased()
        let tempDest = directory.appendingPathComponent(tempName)
        let originalName: String? = try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
                if let error { continuation.resume(throwing: error); return }
                guard let url else { continuation.resume(returning: nil); return }
                do { try FileManager.default.copyItem(at: url, to: tempDest); continuation.resume(returning: url.lastPathComponent) }
                catch { continuation.resume(throwing: error) }
            }
        }
        guard let originalName else { return nil }
        let type = UTType(typeId)
        var requested = provider.suggestedName ?? originalName
        if (requested as NSString).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension { requested += ".\(ext)" }
        let name = ShareInboxStore.unusedFileName(ShareInboxStore.sanitizeFileName(requested), used: &usedNames)
        let dest = directory.appendingPathComponent(name)
        try FileManager.default.moveItem(at: tempDest, to: dest)
        return ["uri": dest.absoluteString, "name": name, "mimeType": type?.preferredMIMEType ?? "application/octet-stream"]
    }
}
