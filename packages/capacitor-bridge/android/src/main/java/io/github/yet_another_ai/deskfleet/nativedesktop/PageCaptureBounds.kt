package io.github.yet_another_ai.deskfleet.nativedesktop

import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

internal data class PageCaptureRectPx(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
) {
    val width: Int get() = right - left
    val height: Int get() = bottom - top
}

/**
 * Converts optional CSS-pixel coordinates relative to the WebView into physical pixel
 * bounds in the Activity Window coordinate space, clamped to both the WebView and window.
 */
internal fun clampPageCaptureRectPx(
    cssX: Double?,
    cssY: Double?,
    cssWidth: Double?,
    cssHeight: Double?,
    density: Float,
    webViewLeft: Int,
    webViewTop: Int,
    webViewWidth: Int,
    webViewHeight: Int,
    windowWidth: Int,
    windowHeight: Int,
): PageCaptureRectPx? {
    if (webViewWidth <= 0 || webViewHeight <= 0 || windowWidth <= 0 || windowHeight <= 0) return null
    val minLeft = max(0, webViewLeft)
    val minTop = max(0, webViewTop)
    val maxRight = min(windowWidth, webViewLeft + webViewWidth)
    val maxBottom = min(windowHeight, webViewTop + webViewHeight)
    if (maxRight <= minLeft || maxBottom <= minTop) return null

    if (cssX == null || cssY == null || cssWidth == null || cssHeight == null) {
        return PageCaptureRectPx(minLeft, minTop, maxRight, maxBottom)
    }
    if (!cssX.isFinite() || !cssY.isFinite() || !cssWidth.isFinite() || !cssHeight.isFinite()) return null
    if (cssWidth <= 0.0 || cssHeight <= 0.0 || !density.isFinite() || density <= 0f) return null

    val scale = density.toDouble()
    val rawLeft = webViewLeft + floor(cssX * scale).toInt()
    val rawTop = webViewTop + floor(cssY * scale).toInt()
    val rawRight = webViewLeft + ceil((cssX + cssWidth) * scale).toInt()
    val rawBottom = webViewTop + ceil((cssY + cssHeight) * scale).toInt()

    val left = max(minLeft, min(rawLeft, maxRight))
    val top = max(minTop, min(rawTop, maxBottom))
    val right = max(minLeft, min(rawRight, maxRight))
    val bottom = max(minTop, min(rawBottom, maxBottom))
    if (right <= left || bottom <= top) return null
    return PageCaptureRectPx(left, top, right, bottom)
}
