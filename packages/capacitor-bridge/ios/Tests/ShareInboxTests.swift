import Foundation
import XCTest
@testable import DeskFleetLocalFiles

final class ShareInboxTests: XCTestCase {
    private func makeWorkspace() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("deskfleet-share-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return dir
    }

    func testSanitizesUnsafeFileNames() {
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("../report.pdf"), ".._report.pdf")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("  quarterly:plan.txt  "), "quarterly_plan.txt")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("\\"), "_")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName(".."), "File")
        XCTAssertLessThanOrEqual(ShareInboxStore.sanitizeFileName(String(repeating: "a", count: 240)).utf8.count, 180)
        XCTAssertLessThanOrEqual(ShareInboxStore.sanitizeFileName(String(repeating: "文", count: 120)).utf8.count, 180)
    }

    func testAppendShareTargetFilesPreservesPreviousUnreadBatch() throws {
        let suite = "deskfleet.test.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        ShareInboxStore.appendShareTargetFiles([
            ["uri": "file:///inbox/a/1", "name": "one.txt", "mimeType": "text/plain"],
        ], to: defaults)
        ShareInboxStore.appendShareTargetFiles([
            ["uri": "file:///inbox/b/2", "name": "two.pdf", "mimeType": "application/pdf"],
        ], to: defaults)

        let payload = try XCTUnwrap(defaults.dictionary(forKey: ShareInboxStore.userDefaultsKey))
        let files = try XCTUnwrap(payload["files"] as? [[String: Any]])
        XCTAssertEqual(files.count, 2)
        XCTAssertEqual(files[0]["name"] as? String, "one.txt")
        XCTAssertEqual(files[1]["name"] as? String, "two.pdf")
    }

    func testImportStreamsThroughLocalFilesEndpointRejectsEscapesAndDiscardsCleanly() throws {
        let root = try makeWorkspace()
        let inbox = root.appendingPathComponent("inbox", isDirectory: true)
        let batch = inbox.appendingPathComponent("batch-1", isDirectory: true)
        let staged = root.appendingPathComponent("staged", isDirectory: true)
        let documents = root.appendingPathComponent("documents", isDirectory: true)
        let cache = root.appendingPathComponent("cache", isDirectory: true)
        let outside = root.appendingPathComponent("secret.txt")
        try FileManager.default.createDirectory(at: batch, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: staged, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)

        let fileA = batch.appendingPathComponent("asset-a")
        let fileB = batch.appendingPathComponent("asset-b")
        let escapeLink = batch.appendingPathComponent("escape")
        try Data("hello world".utf8).write(to: fileA)
        try Data("second".utf8).write(to: fileB)
        try Data("secret".utf8).write(to: outside)
        try FileManager.default.createSymbolicLink(at: escapeLink, withDestinationURL: outside)

        let imported = try ShareInboxStore.importSharedFiles([
            SharedFileInput(uri: fileA.absoluteString, name: "notes.txt", mimeType: "text/plain"),
            SharedFileInput(uri: fileB.absoluteString, name: "notes.txt", mimeType: "text/plain"),
            SharedFileInput(uri: escapeLink.absoluteString, name: "secret.txt", mimeType: "text/plain"),
            SharedFileInput(uri: outside.absoluteString, name: "outside.txt", mimeType: "text/plain"),
            SharedFileInput(uri: batch.appendingPathComponent("missing").absoluteString, name: "missing.txt", mimeType: nil),
        ], inboxRoot: inbox, stagedRoot: staged)

        XCTAssertEqual(imported.files.map(\.name), ["notes.txt", "notes (1).txt"])
        XCTAssertEqual(imported.files[0].size, 11)
        XCTAssertEqual(imported.files[0].path, "/@shared/\(imported.id)/notes.txt")
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileA.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileB.path))

        let endpoint = try LocalFilesEndpoint(documents: documents, cache: cache, sharedRoot: staged)
        defer { try? endpoint.close() }

        // `/@shared` is invisible when listing `/Documents` and cannot be written or listed.
        let listing = try endpoint.call("list", params: ["path": "/Documents"], data: nil)
        let listingValue = try XCTUnwrap(listing["value"] as? [String: Any])
        let roots = try XCTUnwrap(listingValue["roots"] as? [[String: Any]])
        XCTAssertEqual(roots.map { $0["path"] as? String }, ["/Documents"])
        XCTAssertThrowsError(try endpoint.call("list", params: ["path": "/@shared/\(imported.id)"], data: nil))
        XCTAssertThrowsError(try endpoint.call("begin", params: [
            "directory": "/@shared/\(imported.id)",
            "name": "evil.txt",
            "kind": "file",
            "conflict": "ask",
        ], data: nil))

        // Reading through LocalFilesEndpoint streams the staged bytes cleanly.
        let stat = try endpoint.call("stat", params: ["path": imported.files[0].path], data: nil)
        let statValue = try XCTUnwrap(stat["value"] as? [String: Any])
        XCTAssertEqual(statValue["size"] as? UInt64, 11)

        let opened = try endpoint.call("openRead", params: ["path": imported.files[0].path], data: nil)
        let readId = try XCTUnwrap((opened["value"] as? [String: Any])?["readId"] as? String)
        let chunk = try endpoint.call("read", params: [
            "path": imported.files[0].path,
            "readId": readId,
            "offset": 0,
            "length": 64,
        ], data: nil)
        let encoded = try XCTUnwrap(chunk["data"] as? String)
        XCTAssertEqual(String(data: try XCTUnwrap(Data(base64Encoded: encoded)), encoding: .utf8), "hello world")
        _ = try endpoint.call("closeRead", params: ["readId": readId], data: nil)

        try ShareInboxStore.discardShare(id: imported.id, stagedRoot: staged)
        XCTAssertFalse(FileManager.default.fileExists(atPath: staged.appendingPathComponent(imported.id).path))
    }

    func testSweepStaleDirectoriesRemovesOnlyExpiredEntries() throws {
        let root = try makeWorkspace()
        let oldDir = root.appendingPathComponent("old-share", isDirectory: true)
        let freshDir = root.appendingPathComponent("fresh-share", isDirectory: true)
        try FileManager.default.createDirectory(at: oldDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: freshDir, withIntermediateDirectories: true)
        let now = Date()
        try FileManager.default.setAttributes(
            [.modificationDate: now.addingTimeInterval(-48 * 60 * 60)],
            ofItemAtPath: oldDir.path
        )

        ShareInboxStore.sweepStaleDirectories(in: root, maxAge: 24 * 60 * 60, now: now)
        XCTAssertFalse(FileManager.default.fileExists(atPath: oldDir.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshDir.path))
    }
}
