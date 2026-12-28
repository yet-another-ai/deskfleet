package io.github.yet_another_ai.deskfleet.nativedesktop

import org.junit.Assert.assertArrayEquals
import org.junit.Test

class RemoteDesktopControlsInsetsTest {
    @Test
    fun resizedOverlayAboveImeDoesNotDoubleApplyBottomOrTopInsets() {
        // Window is 1080x2400; CoordinatorLayout already applied status bar (132px) and IME (870px)
        // so the overlay spans y=[132..1530] (height 1398).
        val gaps = RemoteDesktopControls.windowGapsPx(
            viewX = 0,
            viewY = 132,
            viewWidth = 1080,
            viewHeight = 1398,
            rootX = 0,
            rootY = 0,
            rootWidth = 1080,
            rootHeight = 2400,
        )
        assertArrayEquals(intArrayOf(0, 132, 0, 870), gaps)

        val overlap = RemoteDesktopControls.overlapInsetsPx(
            left = 0,
            top = 132,
            right = 0,
            bottom = 870,
            gapLeft = gaps[0],
            gapTop = gaps[1],
            gapRight = gaps[2],
            gapBottom = gaps[3],
        )
        assertArrayEquals(intArrayOf(0, 0, 0, 0), overlap)
    }

    @Test
    fun edgeToEdgeOverlayPreservesFullSystemBarAndImeOverlap() {
        val gaps = RemoteDesktopControls.windowGapsPx(
            viewX = 0,
            viewY = 0,
            viewWidth = 1080,
            viewHeight = 2400,
            rootX = 0,
            rootY = 0,
            rootWidth = 1080,
            rootHeight = 2400,
        )
        assertArrayEquals(intArrayOf(0, 0, 0, 0), gaps)

        val overlap = RemoteDesktopControls.overlapInsetsPx(
            left = 0,
            top = 132,
            right = 0,
            bottom = 870,
            gapLeft = gaps[0],
            gapTop = gaps[1],
            gapRight = gaps[2],
            gapBottom = gaps[3],
        )
        assertArrayEquals(intArrayOf(0, 132, 0, 870), overlap)
    }
}
