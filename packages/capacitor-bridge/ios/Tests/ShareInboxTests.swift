import Foundation
import XCTest
@testable import DeskFleetLocalFiles

final class ShareInboxTests: XCTestCase {
    func testSanitizesUnsafeFileNames() {
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("../report.pdf"), ".._report.pdf")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("  quarterly:plan.txt  "), "quarterly_plan.txt")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName("\\"), "_")
        XCTAssertEqual(ShareInboxStore.sanitizeFileName(".."), "File")
        XCTAssertLessThanOrEqual(ShareInboxStore.sanitizeFileName(String(repeating: "a", count: 240)).utf8.count, 180)
        XCTAssertLessThanOrEqual(ShareInboxStore.sanitizeFileName(String(repeating: "文", count: 120)).utf8.count, 180)
    }

    func testManifestRoundTripsThroughInboxDirectory() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let manifest = ShareInboxManifest(
            id: "share-1",
            createdAt: "2026-12-17T10:00:00Z",
            files: [ShareInboxFile(id: "file-1", name: "report.pdf", size: 12, mimeType: "application/pdf", asset: "asset-1")]
        )
        try ShareInboxStore.writeManifest(manifest, in: directory)
        let decoded = try ShareInboxStore.readManifest(in: directory)
        XCTAssertEqual(decoded.id, "share-1")
        XCTAssertEqual(decoded.files.first?.name, "report.pdf")
        XCTAssertEqual(decoded.files.first?.mimeType, "application/pdf")
    }
}
