import Foundation
import XCTest
@testable import DeskFleetLocalFiles

final class ShareInboxTests: XCTestCase {
    private func makeWorkspace() throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("deskfleet-share-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    func testSanitizesFileNamesAndAppendsUserDefaultsBatches() throws {
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("../report.pdf"), ".._report.pdf")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("  quarterly:plan.txt  "), "quarterly_plan.txt")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName(".."), "File")
        XCTAssertLessThanOrEqual(ShareInboxStore.sanitizeFileName(String(repeating: "文", count: 120)).utf8.count, 180)

        let suite = "deskfleet.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        ShareInboxStore.appendShareTargetFiles([["uri": "file:///inbox/a/1", "name": "one.txt", "mimeType": "text/plain"]], to: defaults)
        ShareInboxStore.appendShareTargetFiles([["uri": "file:///inbox/b/2", "name": "two.pdf", "mimeType": "application/pdf"]], to: defaults)
        let files = try XCTUnwrap(defaults.dictionary(forKey: ShareInboxStore.userDefaultsKey)?["files"] as? [[String: Any]])
        XCTAssertEqual(files.compactMap { $0["name"] as? String }, ["one.txt", "two.pdf"])
    }

    func testResolvesInPlaceMergesBatchesStreamsReadOnlyAndDiscards() throws {
        let root = try makeWorkspace()
        let inbox = root.appendingPathComponent("inbox", isDirectory: true)
        let batchA = inbox.appendingPathComponent("batch-1", isDirectory: true)
        let batchB = inbox.appendingPathComponent("batch-2", isDirectory: true)
        let documents = root.appendingPathComponent("documents", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        let outside = root.appendingPathComponent("secret.txt")
        for dir in [batchA, batchB, documents, cache] { try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true) }

        let fileA = batchA.appendingPathComponent("notes.txt")
        let fileB = batchB.appendingPathComponent("notes.txt")
        let escapeLink = batchA.appendingPathComponent("escape")
        try Data("hello world".utf8).write(to: fileA)
        try Data("second".utf8).write(to: fileB)
        try Data("secret".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(at: escapeLink, withDestinationURL: outside)

        let resolved = try ShareInboxStore.resolveSharedFiles([
            SharedFileInput(uri: fileA.absoluteString, name: "notes.txt", mimeType: "text/plain"),
            SharedFileInput(uri: fileB.absoluteString, name: "notes.txt", mimeType: "text/plain"),
            SharedFileInput(uri: escapeLink.absoluteString, name: "secret.txt", mimeType: "text/plain"),
            SharedFileInput(uri: outside.absoluteString, name: "outside.txt", mimeType: "text/plain"),
            SharedFileInput(uri: batchA.appendingPathComponent("missing").absoluteString, name: "missing.txt", mimeType: nil),
        ], inboxRoot: inbox)

        XCTAssertEqual(resolved.id, "batch-1")
        XCTAssertEqual(resolved.files.map(\.name), ["notes.txt", "notes (1).txt"])
        XCTAssertEqual(resolved.files[0].path, "/@shared/batch-1/notes.txt")
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileA.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: batchB.path))

        let endpoint = try LocalFilesEndpoint(documents: documents, cache: cache, sharedRoot: inbox)
        defer { try? endpoint.close() }
        let listing = try endpoint.call("list", params: ["path": "/Documents"], data: nil)
        let roots = try XCTUnwrap((listing["value"] as? [String: Any])?["roots"] as? [[String: Any]])
        XCTAssertEqual(roots.map { $0["path"] as? String }, ["/Documents"])
        XCTAssertThrowsError(try endpoint.call("list", params: ["path": "/@shared/batch-1"], data: nil))
        XCTAssertThrowsError(try endpoint.call("begin", params: ["directory": "/@shared/batch-1", "name": "evil.txt", "kind": "file", "conflict": "ask"], data: nil))

        let opened = try endpoint.call("openRead", params: ["path": resolved.files[0].path], data: nil)
        let readId = try XCTUnwrap((opened["value"] as? [String: Any])?["readId"] as? String)
        let chunk = try endpoint.call("read", params: ["path": resolved.files[0].path, "readId": readId, "offset": 0, "length": 64], data: nil)
        XCTAssertEqual(String(data: try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(chunk["data"] as? String))), encoding: .utf8), "hello world")
        _ = try endpoint.call("closeRead", params: ["readId": readId], data: nil)

        try ShareInboxStore.discardShare(id: resolved.id, inboxRoot: inbox)
        XCTAssertFalse(FileManager.default.fileExists(atPath: batchA.path))
    }

    func testSweepStaleDirectoriesRemovesOnlyExpiredEntries() throws {
        let root = try makeWorkspace()
        let oldDir = root.appendingPathComponent("old-share", isDirectory: true)
        let freshDir = root.appendingPathComponent("fresh-share", isDirectory: true)
        try FileManager.default.createDirectory(at: oldDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: freshDir, withIntermediateDirectories: true)
        let now = Date()
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-48 * 60 * 60)], ofItemAtPath: oldDir.path)

        ShareInboxStore.sweepStaleDirectories(in: root, maxAge: 24 * 60 * 60, now: now)
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldDir.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshDir.path))
    }

    func testPrepareExportFilePersistsForOutOfProcessReadersAndSweepsExpiredExports() throws {
        let workspace = try makeWorkspace()
        let tempRoot = workspace.appendingPathComponent("tmp", isDirectory: true)
        let legacyCaches = workspace.appendingPathComponent("Caches", isDirectory: true)
        let staleLegacyDir = legacyCaches
            .appendingPathComponent(ShareInboxStore.exportFolderName, isDirectory: true)
            .appendingPathComponent("legacy-export", isDirectory: true)
        try FileManager.default.createDirectory(at: staleLegacyDir, withIntermediateDirectories: true)
        let now = Date()
        try FileManager.default.setAttributes([.modificationDate: now.addingTimeInterval(-7200)], ofItemAtPath: staleLegacyDir.path)

        let prepared = try ShareInboxStore.prepareExportFile(
            name: "Demo: v1.2.mp4",
            temporaryRoot: tempRoot,
            legacyCachesRoot: legacyCaches,
            maxAge: 3600,
            now: now
        )
        XCTAssertFalse(FileManager.default.fileExists(atPath: staleLegacyDir.path))
        XCTAssertEqual(prepared.sanitizedName, "Demo_ v1.2.mp4")

        let payload = Data([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])
        let handle = try FileHandle(forWritingTo: prepared.fileURL)
        try handle.write(contentsOf: payload)
        try handle.close()

        // File remains readable after share sheet dismissal until TTL expiration.
        XCTAssertEqual(try Data(contentsOf: prepared.fileURL), payload)
        ShareInboxStore.sweepShareExports(
            temporaryRoot: tempRoot,
            legacyCachesRoot: legacyCaches,
            maxAge: 3600,
            now: now.addingTimeInterval(120)
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: prepared.fileURL.path))

        ShareInboxStore.sweepShareExports(
            temporaryRoot: tempRoot,
            legacyCachesRoot: legacyCaches,
            maxAge: 3600,
            now: now.addingTimeInterval(3601)
        )
        XCTAssertFalse(FileManager.default.fileExists(atPath: prepared.directory.path))
    }
}
