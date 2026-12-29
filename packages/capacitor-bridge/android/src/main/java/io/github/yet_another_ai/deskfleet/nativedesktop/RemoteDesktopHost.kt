package io.github.yet_another_ai.deskfleet.nativedesktop

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.SurfaceHolder
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.ViewTreeObserver
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.coordinatorlayout.widget.CoordinatorLayout
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.android.material.bottomsheet.BottomSheetBehavior
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.roundToInt

/**
 * In-activity native viewer hosted inside Capacitor's [CoordinatorLayout] via Material
 * [BottomSheetBehavior]: fullscreen (`STATE_EXPANDED`), bottom-half drawer
 * (`STATE_HALF_EXPANDED` with untouched top-half WebView), or detached (`STATE_HIDDEN`).
 */
internal class RemoteDesktopHost(
    private val activity: AppCompatActivity,
    val sessionId: String,
    private val onToggleDrawer: (Boolean) -> Unit,
    private val onDismissedToBackground: () -> Unit,
) : SurfaceHolder.Callback {

    private val density get() = activity.resources.displayMetrics.density
    private val container = ContainerView(activity)
    private val body = LinearLayout(activity)
    private val grabberBar = FrameLayout(activity)
    private val viewerFrame = FrameLayout(activity)
    private val sheetBehavior = GrabberOnlyBottomSheetBehavior().apply {
        isFitToContents = false
        halfExpandedRatio = 0.5f
        isHideable = true
        skipCollapsed = true
        isGestureInsetBottomIgnored = true
        dragHandle = grabberBar
    }
    private val controls: RemoteDesktopControls
    private val touch: RemoteDesktopTouch
    private val pointer: RemoteDesktopPointer
    private val clipboardSync = RemoteDesktopClipboard()
    private val clipboardManager = activity.getSystemService(ClipboardManager::class.java)
    private val clipListener = ClipboardManager.OnPrimaryClipChangedListener { syncLocalClipboardToRemote() }

    private var fullscreen = true
    private var inDrawer = false
    private var topInsetPx = 0
    private var remoteImeBottomPx = 0
    private var activeSurfaceId = 0L
    private var awaitingInitialShow = false
    private var hiding = false
    private var closeSent = false
    private var destroyed = false
    var isAttached = false
        private set

    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            if (!controls.closeKeyboard() && !inDrawer) requestClose()
        }
    }

    private val focusChangeListener = ViewTreeObserver.OnGlobalFocusChangeListener { _, newFocus ->
        if (!isAttached || destroyed) return@OnGlobalFocusChangeListener
        if (controls.hasFocusWithin(newFocus)) {
            syncLocalClipboardToRemote(onFocus = true)
        } else {
            pointer.reset()
            controls.release()
        }
        updateBackCallback()
    }

    private val hostLayoutListener = View.OnLayoutChangeListener { view, _, top, _, bottom, _, oldTop, _, oldBottom ->
        if (isAttached && inDrawer && (bottom - top) != (oldBottom - oldTop)) {
            updateBodyLayout(view)
        }
    }

    init {
        body.orientation = LinearLayout.VERTICAL
        buildGrabberBar()
        body.addView(grabberBar, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(GRABBER_HEIGHT_DP)))
        body.addView(viewerFrame, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        container.addView(body, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        container.layoutParams = CoordinatorLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
        ).apply { behavior = sheetBehavior }

        sheetBehavior.addBottomSheetCallback(object : BottomSheetBehavior.BottomSheetCallback() {
            override fun onStateChanged(bottomSheet: View, newState: Int) {
                if (!isAttached || destroyed || hiding) return
                when (newState) {
                    BottomSheetBehavior.STATE_HIDDEN -> if (!awaitingInitialShow) {
                        hideToBackground()
                        onDismissedToBackground()
                    }
                    BottomSheetBehavior.STATE_EXPANDED -> {
                        awaitingInitialShow = false
                        if (inDrawer) onToggleDrawer(false)
                    }
                    BottomSheetBehavior.STATE_HALF_EXPANDED -> {
                        awaitingInitialShow = false
                        if (!inDrawer) onToggleDrawer(true)
                    }
                }
            }

            override fun onSlide(bottomSheet: View, slideOffset: Float) = Unit
        })

        controls = RemoteDesktopControls(
            context = activity,
            sessionId = sessionId,
            container = viewerFrame,
            send = { command -> DeskFleetBridge.nativeSendCommand(sessionId, command) },
            emit = { event -> DeskFleetBridge.emitViewerAction(sessionId, event) },
            clipboard = { syncLocalClipboardToRemote(force = true) },
            close = ::requestClose,
            setFullscreen = { value ->
                fullscreen = value
                updateSystemBars()
            },
            onToggleDrawer = onToggleDrawer,
            onInsetsChanged = { topInset, remoteImeBottom ->
                if (topInset != topInsetPx || remoteImeBottom != remoteImeBottomPx) {
                    topInsetPx = topInset
                    remoteImeBottomPx = remoteImeBottom
                    if (isAttached && inDrawer) findCoordinatorLayout()?.let(::updateBodyLayout)
                }
            },
            onKeyboardFocusChanged = { updateBackCallback() },
        )
        controls.input.beforePaste = { syncLocalClipboardToRemote(beforePaste = true) }
        controls.surface.holder.addCallback(this)
        touch = RemoteDesktopTouch(controls.surface, controls).also { it.attach() }
        pointer = RemoteDesktopPointer(controls, container)
        controls.onRelease = touch::reset
    }

    fun present(inDrawer: Boolean, animated: Boolean) {
        if (destroyed) return
        val coordinator = findCoordinatorLayout() ?: return
        val wasAttached = isAttached
        this.inDrawer = inDrawer
        sheetBehavior.dragEnabled = inDrawer
        controls.setDrawer(inDrawer)
        applyBodyAppearance()
        updateBodyLayout(coordinator)

        val targetState = if (inDrawer) BottomSheetBehavior.STATE_HALF_EXPANDED else BottomSheetBehavior.STATE_EXPANDED
        if (!wasAttached) {
            awaitingInitialShow = animated
            sheetBehavior.state = if (animated) BottomSheetBehavior.STATE_HIDDEN else targetState
            coordinator.addView(container)
            isAttached = true
            try { clipboardManager?.addPrimaryClipChangedListener(clipListener) } catch (_: Exception) {}
            coordinator.addOnLayoutChangeListener(hostLayoutListener)
            container.viewTreeObserver.addOnGlobalFocusChangeListener(focusChangeListener)
            activity.onBackPressedDispatcher.addCallback(backCallback)
            ViewCompat.requestApplyInsets(viewerFrame)
            controls.surface.requestFocus()
            container.post {
                if (!isAttached || destroyed) return@post
                if (animated) sheetBehavior.state = targetState
                syncLocalClipboardToRemote(onFocus = true)
            }
        } else {
            awaitingInitialShow = false
            sheetBehavior.state = targetState
            ViewCompat.requestApplyInsets(viewerFrame)
        }

        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        updateSystemBars()
        updateBackCallback()
    }

    fun hideToBackground() {
        if (!isAttached) return
        hiding = true
        try {
            awaitingInitialShow = false
            controls.hideKeyboardSilently()
            pointer.reset()
            controls.release()
            detachContainer()
            activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            updateSystemBars()
        } finally {
            hiding = false
        }
    }

    fun applyViewerCommand(command: JSONObject) {
        if (destroyed) return
        when (command.optString("type")) {
            "ui" -> command.optJSONObject("state")?.let(controls::applyState)
            "start" -> {
                controls.resetSession()
                clipboardSync.resetSession()
                if (isAttached) syncLocalClipboardToRemote(onFocus = true)
            }
            "stop", "close" -> {
                pointer.reset()
                controls.onSessionStopped()
                clipboardSync.resetSession()
            }
        }
    }

    fun applyRemoteClipboard(payload: String) {
        if (destroyed || !isAttached) return
        val text = clipboardSync.acceptIncomingEvent(payload, controls.input.enabled, controls.clipboardSharing) ?: return
        try { clipboardManager?.setPrimaryClip(ClipData.newPlainText("DeskFleet", text)) } catch (_: Exception) {}
    }

    fun applyRemoteTextInputFocus(payload: String) {
        if (destroyed || !isAttached) return
        val focused = runCatching { JSONObject(payload).opt("focused") as? Boolean }.getOrNull()
        if (inDrawer && focused == true && !controls.isKeyboardFocused()) return
        controls.applyRemoteTextInputFocus(payload)
    }

    fun holdsKeyboardFocus(): Boolean = controls.isKeyboardFocused()

    fun onHostPause() {
        if (!isAttached || destroyed) return
        pointer.reset()
        controls.release()
    }

    fun onHostResume() {
        if (!isAttached || destroyed) return
        updateSystemBars()
    }

    fun prepareForExternalStop() {
        closeSent = true
        hideToBackground()
        destroyResources()
    }

    private fun requestClose() {
        controls.hideKeyboardSilently()
        pointer.reset()
        controls.release()
        if (!closeSent) {
            closeSent = true
            DeskFleetBridge.nativeTouch(sessionId, 7, 0.0, 0.0, 0.0, 0.0)
        }
        hideToBackground()
        destroyResources()
    }

    private fun detachContainer() {
        backCallback.isEnabled = false
        backCallback.remove()
        try { clipboardManager?.removePrimaryClipChangedListener(clipListener) } catch (_: Exception) {}
        findCoordinatorLayout()?.removeOnLayoutChangeListener(hostLayoutListener)
        if (container.viewTreeObserver.isAlive) {
            container.viewTreeObserver.removeOnGlobalFocusChangeListener(focusChangeListener)
        }
        (container.parent as? ViewGroup)?.removeView(container)
        container.translationY = 0f
        isAttached = false
        val surfaceId = activeSurfaceId
        if (surfaceId != 0L) {
            activeSurfaceId = 0L
            DeskFleetBridge.nativeSurfaceDestroyed(sessionId, surfaceId)
        }
    }

    private fun destroyResources() {
        if (destroyed) return
        destroyed = true
        controls.surface.holder.removeCallback(this)
        controls.destroy()
        clipboardSync.close()
    }

    private fun findCoordinatorLayout(): CoordinatorLayout? {
        val content = activity.findViewById<ViewGroup>(android.R.id.content) ?: return null
        for (i in 0 until content.childCount) {
            (content.getChildAt(i) as? CoordinatorLayout)?.let { return it }
        }
        return null
    }

    private fun buildGrabberBar() {
        grabberBar.visibility = View.GONE
        grabberBar.isClickable = true
        grabberBar.contentDescription = "Remote desktop drawer handle"
        grabberBar.addView(
            View(activity).apply { setBackgroundColor(0x26FFFFFF) },
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 1, Gravity.TOP),
        )
        grabberBar.addView(
            View(activity).apply {
                background = GradientDrawable().apply {
                    setColor(0x73FFFFFF)
                    cornerRadius = dp(2).toFloat()
                }
            },
            FrameLayout.LayoutParams(dp(36), dp(4), Gravity.CENTER),
        )
    }

    private fun applyBodyAppearance() {
        grabberBar.visibility = if (inDrawer) View.VISIBLE else View.GONE
        if (inDrawer) {
            val radius = dp(DRAWER_CORNER_RADIUS_DP).toFloat()
            body.background = GradientDrawable().apply {
                setColor(DRAWER_SURFACE_COLOR)
                cornerRadii = floatArrayOf(radius, radius, radius, radius, 0f, 0f, 0f, 0f)
            }
            body.elevation = dp(DRAWER_ELEVATION_DP).toFloat()
            body.outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height + radius.roundToInt(), radius)
                }
            }
            body.clipToOutline = true
        } else {
            body.setBackgroundColor(Color.BLACK)
            body.elevation = 0f
            body.outlineProvider = ViewOutlineProvider.BACKGROUND
            body.clipToOutline = false
        }
    }

    private fun updateBodyLayout(parent: View) {
        val parentHeight = (parent.height - parent.paddingTop - parent.paddingBottom).coerceAtLeast(0)
        val targetHeight: Int
        val liftY: Float
        if (inDrawer && parentHeight > 0) {
            val halfHeight = (parentHeight * 0.5f).roundToInt().coerceAtLeast(dp(MIN_DRAWER_HEIGHT_DP).coerceAtMost(parentHeight))
            if (remoteImeBottomPx > 0) {
                val safeTop = topInsetPx.coerceAtLeast(0)
                val available = (parentHeight - safeTop - remoteImeBottomPx).coerceAtLeast(0)
                targetHeight = halfHeight.coerceAtMost(available).coerceAtLeast(1)
                val maxLift = (parentHeight - halfHeight - safeTop).coerceAtLeast(0)
                liftY = -remoteImeBottomPx.coerceAtMost(maxLift).toFloat()
            } else {
                targetHeight = halfHeight
                liftY = 0f
            }
        } else {
            targetHeight = ViewGroup.LayoutParams.MATCH_PARENT
            liftY = 0f
        }
        val params = body.layoutParams as FrameLayout.LayoutParams
        if (params.height != targetHeight) {
            params.height = targetHeight
            body.layoutParams = params
        }
        container.translationY = liftY
    }

    private fun updateSystemBars() {
        val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
        controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (isAttached && !inDrawer && fullscreen) {
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun updateBackCallback() {
        backCallback.isEnabled = isAttached && (!inDrawer || controls.isKeyboardFocused())
    }

    private fun syncLocalClipboardToRemote(onFocus: Boolean = false, force: Boolean = false, beforePaste: Boolean = false) {
        if (destroyed || !isAttached || (!controls.input.enabled && !onFocus) || (!force && !controls.clipboardSharing)) return
        try {
            val clip = clipboardManager?.primaryClip
            val text = if (clip != null && clip.itemCount > 0) clip.getItemAt(0).text else null
            val command = when {
                onFocus -> clipboardSync.takeFocusCommand(text, controls.input.enabled, controls.clipboardSharing)
                beforePaste -> clipboardSync.takePasteCommand(text, controls.input.enabled, controls.clipboardSharing)
                else -> clipboardSync.takeOutgoingCommand(text, controls.input.enabled, controls.clipboardSharing, explicit = force)
            } ?: return
            DeskFleetBridge.nativeSendCommand(sessionId, command)
        } catch (_: Exception) {}
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        if (destroyed) return
        val id = nextSurfaceId.getAndIncrement()
        activeSurfaceId = id
        val frame = holder.surfaceFrame
        DeskFleetBridge.nativeSurfaceCreated(
            sessionId,
            holder.surface,
            frame.width().coerceAtLeast(1),
            frame.height().coerceAtLeast(1),
            id,
        )
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        if (!destroyed) DeskFleetBridge.nativeSurfaceChanged(sessionId, width, height)
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        val id = activeSurfaceId
        activeSurfaceId = 0L
        if (id != 0L) DeskFleetBridge.nativeSurfaceDestroyed(sessionId, id)
    }

    private fun dp(value: Int): Int = (value * density).roundToInt()

    private inner class ContainerView(context: Context) : FrameLayout(context) {
        override fun dispatchTouchEvent(event: MotionEvent): Boolean =
            pointer.dispatch(event) || super.dispatchTouchEvent(event)

        override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean =
            pointer.dispatch(event) || super.dispatchGenericMotionEvent(event)

        override fun dispatchKeyEvent(event: KeyEvent): Boolean =
            pointer.handlesNavigation(event) || controls.handleHardwareKey(event) || super.dispatchKeyEvent(event)

        override fun dispatchKeyShortcutEvent(event: KeyEvent): Boolean =
            controls.handleHardwareKey(event) || super.dispatchKeyShortcutEvent(event)

        override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
            super.onWindowFocusChanged(hasWindowFocus)
            if (!isAttached || destroyed) return
            if (hasWindowFocus) {
                updateSystemBars()
                post { syncLocalClipboardToRemote(onFocus = true) }
            } else {
                pointer.reset()
                controls.release()
            }
        }
    }

    private class GrabberOnlyBottomSheetBehavior : BottomSheetBehavior<View>() {
        var dragEnabled = false
        var dragHandle: View? = null
        private var draggingFromHandle = false

        override fun onInterceptTouchEvent(parent: CoordinatorLayout, child: View, event: MotionEvent): Boolean {
            if (!dragEnabled) return false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    val handle = dragHandle
                    draggingFromHandle = handle != null &&
                        handle.visibility == View.VISIBLE &&
                        parent.isPointInChildBounds(handle, event.x.roundToInt(), event.y.roundToInt())
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val allowed = draggingFromHandle
                    draggingFromHandle = false
                    if (!allowed) return false
                }
            }
            return draggingFromHandle && super.onInterceptTouchEvent(parent, child, event)
        }

        override fun onTouchEvent(parent: CoordinatorLayout, child: View, event: MotionEvent): Boolean {
            if (!dragEnabled || !draggingFromHandle) return false
            val handled = super.onTouchEvent(parent, child, event)
            if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
                draggingFromHandle = false
            }
            return handled
        }

        override fun onStartNestedScroll(
            coordinatorLayout: CoordinatorLayout,
            child: View,
            directTargetChild: View,
            target: View,
            axes: Int,
            type: Int,
        ): Boolean = false
    }

    companion object {
        private val nextSurfaceId = AtomicLong(1L)
        private const val GRABBER_HEIGHT_DP = 32
        private const val MIN_DRAWER_HEIGHT_DP = 160
        private const val DRAWER_CORNER_RADIUS_DP = 20
        private const val DRAWER_ELEVATION_DP = 16
        private const val DRAWER_SURFACE_COLOR = 0xFF141416.toInt()
    }
}
