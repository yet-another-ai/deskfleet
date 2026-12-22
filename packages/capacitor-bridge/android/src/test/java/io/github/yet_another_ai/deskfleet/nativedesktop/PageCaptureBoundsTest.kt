package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PageCaptureBoundsTest {
    @Test
    fun convertsCssRectToClampedWindowPixels() {
        assertEquals(
            PageCaptureRectPx(left = 30, top = 160, right = 330, bottom = 310),
            clampPageCaptureRectPx(
                cssX = 10.0,
                cssY = 20.0,
                cssWidth = 100.0,
                cssHeight = 50.0,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 100,
                webViewWidth = 1080,
                webViewHeight = 2000,
                windowWidth = 1080,
                windowHeight = 2400,
            ),
        )
        assertEquals(
            PageCaptureRectPx(left = 0, top = 100, right = 1080, bottom = 2100),
            clampPageCaptureRectPx(
                cssX = -20.0,
                cssY = -10.0,
                cssWidth = 500.0,
                cssHeight = 1000.0,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 100,
                webViewWidth = 1080,
                webViewHeight = 2000,
                windowWidth = 1080,
                windowHeight = 2400,
            ),
        )
        assertEquals(
            PageCaptureRectPx(left = 0, top = 100, right = 1080, bottom = 2100),
            clampPageCaptureRectPx(
                cssX = null,
                cssY = null,
                cssWidth = null,
                cssHeight = null,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 100,
                webViewWidth = 1080,
                webViewHeight = 2000,
                windowWidth = 1080,
                windowHeight = 2400,
            ),
        )
    }

    @Test
    fun rejectsOutOfBoundsOrDegenerateRects() {
        assertNull(
            clampPageCaptureRectPx(
                cssX = 500.0,
                cssY = 0.0,
                cssWidth = 20.0,
                cssHeight = 20.0,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 0,
                webViewWidth = 1080,
                webViewHeight = 2000,
                windowWidth = 1080,
                windowHeight = 2000,
            ),
        )
        assertNull(
            clampPageCaptureRectPx(
                cssX = 0.0,
                cssY = 0.0,
                cssWidth = 0.0,
                cssHeight = 20.0,
                density = 3f,
                webViewLeft = 0,
                webViewTop = 0,
                webViewWidth = 1080,
                webViewHeight = 2000,
                windowWidth = 1080,
                windowHeight = 2000,
            ),
        )
    }
}
