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

internal const val DEFAULT_PORT_SERVICE_TIMEOUT_MESSAGE =
    "Port forwarding stopped because Android reached its background service time limit."

internal class PortForwardingTracker {
    private val entries = LinkedHashMap<String, ActivePortForward>()
    private val inFlightCreates = HashMap<String, Long>()
    private var generation = 0L

    @Synchronized
    fun beginCreate(peerId: String): Long {
        if (peerId.isNotEmpty()) {
            inFlightCreates[peerId] = generation
        }
        return generation
    }

    @Synchronized
    fun cancelCreate(peerId: String) {
        inFlightCreates.remove(peerId)
    }

    @Synchronized
    fun recordCreate(
        requestJson: String,
        responseJson: String,
        createGeneration: Long? = null,
    ): Boolean {
        val request = runCatching { JSONObject(requestJson) }.getOrNull() ?: return false
        if (request.optString("op") != "create") return false
        val peerId = request.optString("peerId").takeIf { it.isNotEmpty() } ?: return false
        val inFlightGen = inFlightCreates.remove(peerId)
        if (createGeneration != null && (createGeneration != generation || inFlightGen != createGeneration)) {
            return false
        }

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
        inFlightCreates.remove(peerId)
        return entries.remove(peerId) != null
    }

    @Synchronized
    fun recordEvent(kind: String, peerId: String?): Boolean {
        if (kind == "serviceTimeout") {
            return clear()
        }
        if (kind != "error" || peerId.isNullOrEmpty()) return false
        inFlightCreates.remove(peerId)
        return entries.remove(peerId) != null
    }

    @Synchronized
    fun recordEvent(payloadJson: String): Boolean {
        val payload = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return false
        return recordEvent(
            kind = payload.optString("kind"),
            peerId = payload.optString("peerId").takeIf { it.isNotEmpty() },
        )
    }

    @Synchronized
    fun recordOpenedExternalUrl(rawUrl: String): Boolean {
        val uri = runCatching { URI(rawUrl.trim()) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!uri.rawUserInfo.isNullOrEmpty()) return false
        val host = uri.host?.lowercase() ?: return false
        if (host != "127.0.0.1" && host != "localhost" && host != "::1" && host != "[::1]") return false
        val defaultPort = if (scheme == "https") 443 else 80
        val port = if (uri.port == -1) defaultPort else uri.port
        if (port !in 1..65535) return false

        val match = entries.values.lastOrNull { it.localPort == port } ?: return false
        val normalizedHost = if (host == "127.0.0.1" && match.targetHost != "localhost") "127.0.0.1" else "localhost"
        val normalizedUrl = buildLoopbackOpenUrl(
            scheme = scheme,
            host = normalizedHost,
            port = port,
            rawPath = uri.rawPath,
            rawQuery = uri.rawQuery,
            rawFragment = uri.rawFragment,
        )
        entries.remove(match.peerId)
        entries[match.peerId] = match.copy(openUrl = normalizedUrl)
        return true
    }

    @Synchronized
    fun removePeers(peerIds: Collection<String>): Boolean {
        var changed = false
        for (peerId in peerIds) {
            inFlightCreates.remove(peerId)
            if (entries.remove(peerId) != null) changed = true
        }
        return changed
    }

    @Synchronized
    fun drain(): List<ActivePortForward> {
        val drained = entries.values.toList()
        generation += 1
        entries.clear()
        inFlightCreates.clear()
        return drained
    }

    @Synchronized
    fun clear(): Boolean {
        generation += 1
        inFlightCreates.clear()
        if (entries.isEmpty()) return false
        entries.clear()
        return true
    }

    @Synchronized
    fun snapshot(): List<ActivePortForward> = entries.values.toList()
}

internal fun buildServiceTimeoutEventJson(
    error: String = DEFAULT_PORT_SERVICE_TIMEOUT_MESSAGE,
): String =
    JSONObject()
        .put("kind", "serviceTimeout")
        .put("error", error)
        .toString()

internal fun buildLoopbackOpenUrl(
    scheme: String,
    host: String,
    port: Int,
    rawPath: String?,
    rawQuery: String?,
    rawFragment: String?,
): String =
    buildString {
        append(scheme)
        append("://")
        append(host)
        val defaultPort = if (scheme == "https") 443 else 80
        if (port != defaultPort) {
            append(':')
            append(port)
        }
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
