package io.github.yet_another_ai.deskfleet.nativedesktop

import org.json.JSONObject
import java.net.URI

internal data class ActivePortForward(
    val peerId: String,
    val localPort: Int,
    val targetHost: String,
    val targetPort: Int,
    val openUrl: String = "http://localhost:$localPort",
) {
    val targetLabel: String
        get() = if (targetHost == "::1") "[::1]:$targetPort" else "$targetHost:$targetPort"
}

internal data class PortNotificationAction(
    val label: String,
    val url: String,
)

internal data class PortNotificationContent(
    val title: String,
    val text: String,
    val expandedText: String?,
    val primaryUrl: String,
    val actions: List<PortNotificationAction>,
)

internal class PortForwardingTracker {
    private val entries = LinkedHashMap<String, ActivePortForward>()

    @Synchronized
    fun recordCreate(requestJson: String, responseJson: String): Boolean {
        val request = runCatching { JSONObject(requestJson) }.getOrNull() ?: return false
        if (request.optString("op") != "create") return false
        val peerId = request.optString("peerId").takeIf { it.isNotEmpty() } ?: return false
        val targetHost = request.optString("targetHost").takeIf { it.isNotEmpty() } ?: "127.0.0.1"
        val targetPort = request.optInt("targetPort", -1)
        if (targetPort !in 1..65535) return false

        val response = runCatching { JSONObject(responseJson) }.getOrNull() ?: return false
        if (response.has("error") && !response.isNull("error")) return false
        val localPort = response.optJSONObject("result")?.optInt("localPort", -1) ?: -1
        if (localPort !in 1..65535) return false

        entries.remove(peerId)
        entries[peerId] = ActivePortForward(
            peerId = peerId,
            localPort = localPort,
            targetHost = targetHost,
            targetPort = targetPort,
        )
        return true
    }

    @Synchronized
    fun recordClose(requestJson: String): Boolean {
        val request = runCatching { JSONObject(requestJson) }.getOrNull() ?: return false
        if (request.optString("op") != "close") return false
        val peerId = request.optString("peerId").takeIf { it.isNotEmpty() } ?: return false
        return entries.remove(peerId) != null
    }

    @Synchronized
    fun recordEvent(payloadJson: String): Boolean {
        val payload = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return false
        if (payload.optString("kind") != "error") return false
        val peerId = payload.optString("peerId").takeIf { it.isNotEmpty() } ?: return false
        return entries.remove(peerId) != null
    }

    @Synchronized
    fun recordOpenedExternalUrl(rawUrl: String): Boolean {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return false
        if (!uri.scheme.equals("http", ignoreCase = true)) return false
        val host = uri.host?.lowercase() ?: return false
        if (host != "127.0.0.1" && host != "localhost" && host != "::1" && host != "[::1]") return false
        val port = uri.port
        if (port !in 1..65535) return false

        val match = entries.values.lastOrNull { it.localPort == port } ?: return false
        val normalizedUrl = buildLocalhostUrl(port, uri.rawPath, uri.rawQuery, uri.rawFragment)
        entries.remove(match.peerId)
        entries[match.peerId] = match.copy(openUrl = normalizedUrl)
        return true
    }

    @Synchronized
    fun removePeers(peerIds: Collection<String>): Boolean {
        var changed = false
        for (peerId in peerIds) {
            if (entries.remove(peerId) != null) changed = true
        }
        return changed
    }

    @Synchronized
    fun clear(): Boolean {
        if (entries.isEmpty()) return false
        entries.clear()
        return true
    }

    @Synchronized
    fun snapshot(): List<ActivePortForward> = entries.values.toList()
}

internal fun buildLocalhostUrl(port: Int, rawPath: String?, rawQuery: String?, rawFragment: String?): String =
    buildString {
        append("http://localhost:")
        append(port)
        if (!rawPath.isNullOrEmpty()) {
            if (!rawPath.startsWith("/")) append('/')
            append(rawPath)
        }
        if (!rawQuery.isNullOrEmpty()) {
            append('?')
            append(rawQuery)
        }
        if (!rawFragment.isNullOrEmpty()) {
            append('#')
            append(rawFragment)
        }
    }

internal fun buildPortNotificationContent(forwards: List<ActivePortForward>): PortNotificationContent? {
    if (forwards.isEmpty()) return null
    val ordered = forwards.asReversed()
    val primary = ordered.first()
    if (ordered.size == 1) {
        return PortNotificationContent(
            title = "Port forwarding active",
            text = "localhost:${primary.localPort} \u2192 ${primary.targetLabel}",
            expandedText = null,
            primaryUrl = primary.openUrl,
            actions = listOf(PortNotificationAction("Open localhost:${primary.localPort}", primary.openUrl)),
        )
    }
    return PortNotificationContent(
        title = "${ordered.size} forwarded ports active",
        text = ordered.joinToString(", ") { "localhost:${it.localPort}" },
        expandedText = ordered.joinToString("\n") { "localhost:${it.localPort} \u2192 ${it.targetLabel}" },
        primaryUrl = primary.openUrl,
        actions = ordered.take(3).map { PortNotificationAction("Open :${it.localPort}", it.openUrl) },
    )
}
