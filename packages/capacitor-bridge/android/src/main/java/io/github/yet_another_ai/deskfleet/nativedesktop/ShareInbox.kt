package io.github.yet_another_ai.deskfleet.nativedesktop

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.time.Instant
import java.util.UUID

internal data class SharedFileInput(
    val uri: String,
    val name: String,
    val mimeType: String? = null,
)

/**
 * Stages files received from `@capgo/capacitor-share-target` (`cacheDir/shared_files`) into
 * `cacheDir/deskfleet_share_inbox/<shareId>/` via atomic same-filesystem moves (zero extra copy),
 * then serves them read-only through `NativeFilesEndpoint`'s `/@shared` virtual root.
 */
internal object ShareInbox {
    const val SHARED_VIRTUAL_ROOT = "/@shared"
    const val INBOX_DIR_NAME = "deskfleet_share_inbox"
    const val CAPGO_CACHE_DIR_NAME = "shared_files"
    const val STALE_MAX_AGE_MS = 24L * 60 * 60 * 1000
    private const val MAX_SHARED_FILES = 50
    private val ID_PATTERN = Regex("^[0-9a-zA-Z-]{1,64}$")

    fun inboxRoot(context: Context): File = File(context.cacheDir, INBOX_DIR_NAME)
    fun sourceCacheRoot(context: Context): File = File(context.cacheDir, CAPGO_CACHE_DIR_NAME)

    fun validIdentifier(value: String?): String? =
        value?.takeIf { ID_PATTERN.matches(it) }

    fun sanitizeFileName(value: String): String {
        val cleaned = buildString(value.length) {
            for (ch in value) {
                if (ch == '/' || ch == '\\' || ch == ':' || ch.code < 0x20 || ch.code == 0x7f) append('_')
                else append(ch)
            }
        }.trim()
        var result = cleaned
        while (result.toByteArray(Charsets.UTF_8).size > 180) {
            result = result.dropLast(1)
        }
        return if (result.isEmpty() || result == "." || result == "..") "File" else result
    }

    fun unusedFileName(requested: String, used: MutableSet<String>): String {
        var candidate = requested
        var index = 1
        while (!used.add(candidate)) {
            candidate = NativeFilePaths.renamed(requested, false, index++)
        }
        return candidate
    }

    private fun resolveCacheFile(rawUri: String, canonicalCacheRoot: File): File? {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty() || trimmed.contains('\u0000')) return null
        val file = when {
            trimmed.startsWith("file:", ignoreCase = true) -> runCatching { File(URI(trimmed)) }.getOrNull()
            trimmed.startsWith("/") -> File(trimmed)
            else -> null
        } ?: return null
        val path = file.toPath()
        if (Files.isSymbolicLink(path) || !Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) return null
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return null
        val rootPath = canonicalCacheRoot.toPath()
        return if (canonical.toPath().startsWith(rootPath) && canonical.toPath() != rootPath) canonical else null
    }

    fun importFiles(
        inputs: List<SharedFileInput>,
        sourceCacheRoot: File,
        inboxRoot: File,
        now: Instant = Instant.now(),
        extensionForMime: (String) -> String? = { null },
    ): JSONObject {
        if (inputs.isEmpty()) throw NativeFileException("No shared files were provided")
        if (inputs.size > MAX_SHARED_FILES) throw NativeFileException("Too many shared files")

        Files.createDirectories(inboxRoot.toPath())
        val canonicalSourceRoot = sourceCacheRoot.canonicalFile
        val shareId = UUID.randomUUID().toString()
        val batchDir = File(inboxRoot, shareId)
        Files.createDirectories(batchDir.toPath())

        val usedNames = mutableSetOf<String>()
        val movedDestinations = mutableMapOf<File, File>()
        val files = JSONArray()
        try {
            for (input in inputs) {
                val existingMoved = runCatching {
                    val trimmed = input.uri.trim()
                    val candidate = if (trimmed.startsWith("file:", ignoreCase = true)) File(URI(trimmed)) else File(trimmed)
                    candidate.canonicalFile
                }.getOrNull()?.let { movedDestinations[it] }

                val source = if (existingMoved != null) null else resolveCacheFile(input.uri, canonicalSourceRoot)
                if (existingMoved == null && source == null) continue

                val mimeType = input.mimeType?.trim()?.takeIf { it.isNotEmpty() }
                var requested = input.name.trim().ifEmpty { source?.name ?: existingMoved!!.name }
                if (!requested.contains('.') && mimeType != null) {
                    extensionForMime(mimeType)?.trim()?.trimStart('.')?.takeIf { it.isNotEmpty() }?.let { ext ->
                        requested = "$requested.$ext"
                    }
                }
                val finalName = unusedFileName(sanitizeFileName(requested), usedNames)
                val destination = File(batchDir, finalName)

                if (existingMoved != null) {
                    Files.copy(existingMoved.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
                } else {
                    Files.move(source!!.toPath(), destination.toPath(), StandardCopyOption.REPLACE_EXISTING)
                    movedDestinations[source] = destination
                }

                val entry = JSONObject()
                    .put("id", UUID.randomUUID().toString())
                    .put("name", finalName)
                    .put("size", Files.size(destination.toPath()))
                    .put("path", "$SHARED_VIRTUAL_ROOT/$shareId/$finalName")
                if (mimeType != null) entry.put("mimeType", mimeType)
                files.put(entry)
            }
            if (files.length() == 0) throw NativeFileException("Shared files are no longer available")
            return JSONObject()
                .put("id", shareId)
                .put("createdAt", now.toString())
                .put("files", files)
        } catch (error: Exception) {
            batchDir.deleteRecursively()
            throw error
        }
    }

    fun discard(shareId: String, inboxRoot: File) {
        val valid = validIdentifier(shareId) ?: throw NativeFileException("Invalid shared file identifier")
        val directory = File(inboxRoot, valid)
        if (directory.exists()) directory.deleteRecursively()
    }

    fun sweepStale(inboxRoot: File, maxAgeMs: Long = STALE_MAX_AGE_MS, nowMs: Long = System.currentTimeMillis()) {
        val entries = inboxRoot.listFiles() ?: return
        val cutoff = nowMs - maxAgeMs
        for (entry in entries) {
            if (!entry.isDirectory || Files.isSymbolicLink(entry.toPath())) continue
            if (validIdentifier(entry.name) == null) continue
            if (entry.lastModified() < cutoff) entry.deleteRecursively()
        }
    }
}
