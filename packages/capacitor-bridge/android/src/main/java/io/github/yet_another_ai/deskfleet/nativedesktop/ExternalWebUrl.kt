package io.github.yet_another_ai.deskfleet.nativedesktop

import java.net.URI
import java.net.URISyntaxException

internal fun externalWebUrl(value: String?): String? {
    if (value == null) return null
    val uri = try {
        URI(value)
    } catch (_: URISyntaxException) {
        return null
    }
    val scheme = uri.scheme?.lowercase()
    if ((scheme != "https" && scheme != "http") || uri.rawAuthority.isNullOrEmpty()) return null
    // Android resolves ACTION_VIEW schemes case-sensitively.
    return scheme + value.substring(uri.scheme.length)
}
