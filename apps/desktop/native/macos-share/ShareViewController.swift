import Cocoa
import UniformTypeIdentifiers

private enum ShareExtensionError: LocalizedError {
    case unavailable(String)
    var errorDescription: String? {
        switch self { case let .unavailable(message): return message }
    }
}

@objc(ShareViewController)
final class ShareViewController: NSViewController {
    private var started = false

    override func loadView() {
        let root = NSView(frame: NSRect(x: 0, y: 0, width: 320, height: 120))
        let label = NSTextField(labelWithString: "Opening DeskFleet…")
        label.alignment = .center
        label.textColor = .secondaryLabelColor
        label.translatesAutoresizingMaskIntoConstraints = false
        root.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: root.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: root.centerYAnchor),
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
            let providers = ((context.inputItems as? [NSExtensionItem]) ?? []).flatMap { $0.attachments ?? [] }
            guard !providers.isEmpty else { throw ShareExtensionError.unavailable("No files were shared") }
            let batch = "DeskFleetShare-\(UUID().uuidString.lowercased())"
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(batch, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var used = Set<String>()
            var count = 0
            do {
                for provider in providers {
                    if try await collect(provider, into: directory, used: &used) { count += 1 }
                }
                guard count > 0 else { throw ShareExtensionError.unavailable("No supported files were shared") }
                guard await openHost(batch: batch) else {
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

    private func openHost(batch: String) async -> Bool {
        var components = URLComponents()
        components.scheme = "ai.yetanother.deskfleet"
        components.host = "share"
        components.queryItems = [URLQueryItem(name: "batch", value: batch)]
        guard let url = components.url, let context = extensionContext else { return false }
        return await withCheckedContinuation { continuation in
            context.open(url) { success in
                if success { continuation.resume(returning: true); return }
                Task { @MainActor in continuation.resume(returning: NSWorkspace.shared.open(url)) }
            }
        }
    }

    private func collect(_ provider: NSItemProvider, into directory: URL, used: inout Set<String>) async throws -> Bool {
        if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            let url: URL = try await withCheckedThrowingContinuation { continuation in
                provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, error in
                    if let error { continuation.resume(throwing: error); return }
                    if let u = (item as? URL) ?? (item as? NSURL as URL?)
                        ?? (item as? Data).flatMap({ String(data: $0, encoding: .utf8) }).flatMap(URL.init(string:)) {
                        continuation.resume(returning: u)
                    } else {
                        continuation.resume(throwing: ShareExtensionError.unavailable("A shared file URL is invalid"))
                    }
                }
            }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            var isDir: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
                throw ShareExtensionError.unavailable("Folders cannot be shared")
            }
            var requested = provider.suggestedName ?? url.lastPathComponent
            if (requested as NSString).pathExtension.isEmpty, !url.pathExtension.isEmpty { requested += ".\(url.pathExtension)" }
            let name = uniqueName(sanitizeName(requested), used: &used)
            try FileManager.default.copyItem(at: url, to: directory.appendingPathComponent(name))
            return true
        }

        guard let typeId = provider.registeredTypeIdentifiers.first(where: {
            UTType($0).map { $0.conforms(to: .data) || $0.conforms(to: .image) || $0.conforms(to: .movie) } ?? false
        }) else { return false }
        let tempDest = directory.appendingPathComponent(".\(UUID().uuidString.lowercased())")
        let originalName: String? = try await withCheckedThrowingContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
                if let error { continuation.resume(throwing: error); return }
                guard let url else { continuation.resume(returning: nil); return }
                do { try FileManager.default.copyItem(at: url, to: tempDest); continuation.resume(returning: url.lastPathComponent) }
                catch { continuation.resume(throwing: error) }
            }
        }
        guard let originalName else { return false }
        var requested = provider.suggestedName ?? originalName
        if (requested as NSString).pathExtension.isEmpty, let ext = UTType(typeId)?.preferredFilenameExtension { requested += ".\(ext)" }
        let name = uniqueName(sanitizeName(requested), used: &used)
        try FileManager.default.moveItem(at: tempDest, to: directory.appendingPathComponent(name))
        return true
    }

    private func sanitizeName(_ value: String) -> String {
        var result = String(value.unicodeScalars.map {
            ($0 == "/" || $0 == "\\" || $0 == ":" || $0.value < 0x20 || $0.value == 0x7f) ? "_" : Character($0)
        }).trimmingCharacters(in: .whitespacesAndNewlines)
        while result.utf8.count > 180 { result.removeLast() }
        return result.isEmpty || result == "." || result == ".." ? "File" : result
    }

    private func uniqueName(_ requested: String, used: inout Set<String>) -> String {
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
}
