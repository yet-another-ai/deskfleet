package io.github.yet_another_ai.deskfleet.nativedesktop

import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.util.Base64

class ShareInboxTest {
    private val root = Files.createTempDirectory("deskfleet-android-share-test").toFile()
    private val cacheRoot = File(root, ShareInbox.CAPGO_CACHE_DIR_NAME).apply { mkdirs() }
    private val inboxRoot = File(root, ShareInbox.INBOX_DIR_NAME)

    @After
    fun cleanup() { root.deleteRecursively() }

    @Test
    fun movesCachedFilesInPlaceDeduplicatesNamesAndStreamsReadOnlyThroughSharedRoot() {
        val first = File(cacheRoot, "share-1.tmp").apply { writeText("first pdf") }
        val second = File(cacheRoot, "share-2.tmp").apply { writeText("second pdf") }
        val photo = File(cacheRoot, "share-3.tmp").apply { writeText("jpeg-bytes") }

        val share = ShareInbox.importFiles(
            inputs = listOf(
                SharedFileInput(uri = first.absolutePath, name = "report.pdf", mimeType = "application/pdf"),
                SharedFileInput(uri = second.toURI().toString(), name = "report.pdf", mimeType = "application/pdf"),
                SharedFileInput(uri = photo.absolutePath, name = "IMG_001", mimeType = "image/jpeg"),
            ),
            sourceCacheRoot = cacheRoot,
            inboxRoot = inboxRoot,
            now = Instant.parse("2026-12-22T00:00:00Z"),
            extensionForMime = { if (it == "image/jpeg") "jpg" else null },
        )

        // Source cache files were moved atomically (no second copy left behind).
        assertFalse(first.exists())
        assertFalse(second.exists())
        assertFalse(photo.exists())

        val shareId = share.getString("id")
        val files = share.getJSONArray("files")
        assertEquals(3, files.length())
        assertEquals("report.pdf", files.getJSONObject(0).getString("name"))
        assertEquals("report (1).pdf", files.getJSONObject(1).getString("name"))
        assertEquals("IMG_001.jpg", files.getJSONObject(2).getString("name"))
        val virtualPath = files.getJSONObject(1).getString("path")
        assertEquals("/@shared/$shareId/report (1).pdf", virtualPath)

        // NativeFilesEndpoint exposes /@shared read-only and hides it from user roots/listing.
        val endpoint = NativeFilesEndpoint(File(root, "Documents"), File(root, "endpoint-cache").apply { mkdirs() }, inboxRoot)
        try {
            val listing = endpoint.call("list", JSONObject(), null).getJSONObject("value")
            assertEquals(1, listing.getJSONArray("roots").length())
            assertThrows(NativeFileException::class.java) {
                endpoint.call("list", JSONObject().put("path", "/@shared"), null)
            }
            assertThrows(NativeFileException::class.java) {
                endpoint.call("begin", JSONObject().put("directory", "/@shared/$shareId").put("name", "x").put("kind", "file").put("conflict", "ask"), null)
            }

            val stat = endpoint.call("stat", JSONObject().put("path", virtualPath), null).getJSONObject("value")
            assertEquals(10L, stat.getLong("size"))
            val readId = endpoint.call("openRead", JSONObject().put("path", virtualPath), null).getJSONObject("value").getString("readId")
            val reply = endpoint.call("read", JSONObject().put("readId", readId).put("path", virtualPath).put("offset", 0).put("length", 10), null)
            assertEquals("second pdf", String(Base64.getDecoder().decode(reply.getString("data"))))
            endpoint.call("closeRead", JSONObject().put("readId", readId), null)
        } finally { endpoint.close() }

        ShareInbox.discard(shareId, inboxRoot)
        assertFalse(File(inboxRoot, shareId).exists())
    }

    @Test
    fun rejectsOutOfCacheFilesSymlinksAndInvalidIdentifiers() {
        val secret = File(root, "secret.txt").apply { writeText("private") }
        val link = File(cacheRoot, "escape-link")
        Files.createSymbolicLink(link.toPath(), secret.toPath())

        assertThrows(NativeFileException::class.java) {
            ShareInbox.importFiles(
                inputs = listOf(
                    SharedFileInput(uri = secret.absolutePath, name = "secret.txt"),
                    SharedFileInput(uri = link.absolutePath, name = "escape.txt"),
                ),
                sourceCacheRoot = cacheRoot,
                inboxRoot = inboxRoot,
            )
        }
        assertThrows(NativeFileException::class.java) { ShareInbox.discard("../outside", inboxRoot) }
    }

    @Test
    fun sweepsStaleInboxDirectoriesOlderThan24Hours() {
        val nowMs = Instant.parse("2026-12-22T00:00:00Z").toEpochMilli()
        val stale = File(inboxRoot, "11111111-2222-3333-4444-555555555555").apply {
            mkdirs()
            setLastModified(nowMs - 48L * 60 * 60 * 1000)
        }
        val fresh = File(inboxRoot, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").apply {
            mkdirs()
            setLastModified(nowMs - 60 * 1000)
        }
        ShareInbox.sweepStale(inboxRoot, nowMs = nowMs)
        assertFalse(stale.exists())
        assertTrue(fresh.exists())
    }
}
