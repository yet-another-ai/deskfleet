package io.github.yet_another_ai.deskfleet.nativedesktop

import android.annotation.SuppressLint
import android.view.MotionEvent
import android.view.SurfaceView

/** Forwards raw direct-touch snapshots to the shared Rust multi-touch state machine. */
internal class RemoteDesktopTouch(private val surface: SurfaceView, private val controls: RemoteDesktopControls) {
    private val sessionId = controls.sessionId
    private var active = false

    @SuppressLint("ClickableViewAccessibility")
    fun attach() {
        surface.setOnTouchListener { _, event ->
            if (event.isDesktopPointer()) return@setOnTouchListener false
            if (!controls.connected()) return@setOnTouchListener true
            val action = event.actionMasked
            if (action == MotionEvent.ACTION_DOWN) {
                active = true
                if (controls.input.enabled) controls.focusVideo()
            }
            // A focus/mode change ends this gesture even if the finger is still down.
            if (!active) return@setOnTouchListener true

            val cancelled = action == MotionEvent.ACTION_CANCEL
            val lifted = if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP) event.actionIndex else -1
            var count = 0
            var id0 = 0L; var x0 = 0.0; var y0 = 0.0
            var id1 = 0L; var x1 = 0.0; var y1 = 0.0
            var id2 = 0L; var x2 = 0.0; var y2 = 0.0
            if (!cancelled) {
                for (index in 0 until event.pointerCount) {
                    if (index == lifted) continue
                    val id = event.getPointerId(index).toLong()
                    val x = event.getX(index).toDouble()
                    val y = event.getY(index).toDouble()
                    when (count) {
                        0 -> { id0 = id; x0 = x; y0 = y }
                        1 -> { id1 = id; x1 = x; y1 = y }
                        2 -> { id2 = id; x2 = x; y2 = y }
                    }
                    count++
                    if (count == 3) break
                }
            }

            if (controls.dragging && (count >= 2 || cancelled)) controls.stopDrag()
            val flags = (if (controls.relative) 1 else 0) or
                (if (controls.reverseScroll) 2 else 0) or
                (if (controls.pinchZoom) 4 else 0) or
                (if (controls.dragging) 8 else 0)
            DeskFleetBridge.nativeTouchFrame(
                sessionId,
                cancelled, flags, surface.resources.displayMetrics.density.toDouble(), count,
                id0, x0, y0, id1, x1, y1, id2, x2, y2,
            )
            if (count == 0) active = false
            if (cancelled) controls.release()
            true
        }
    }

    fun reset() {
        active = false
        DeskFleetBridge.nativeTouchReset(sessionId)
    }
}
