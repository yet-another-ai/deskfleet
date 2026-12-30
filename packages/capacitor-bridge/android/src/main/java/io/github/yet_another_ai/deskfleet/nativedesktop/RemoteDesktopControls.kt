package io.github.yet_another_ai.deskfleet.nativedesktop

import android.app.Activity
import android.content.res.Configuration
import android.graphics.RectF
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.longbridge.nsh.NshView
import org.json.JSONArray
import org.json.JSONObject

/** Platform adapter for the shared NSH TSX controls; UI state and layout live in TSX. */
internal class RemoteDesktopControls(
    private val context: Activity,
    val sessionId: String,
    private val container: ViewGroup,
    private val send: (String) -> Unit,
    private val emit: (JSONObject) -> Unit,
    private val clipboard: () -> Unit,
    private val close: () -> Unit,
    private val setFullscreen: (Boolean) -> Unit,
    private val onToggleDrawer: (Boolean) -> Unit,
    private val onInsetsChanged: (topInsetPx: Int, remoteImeBottomPx: Int) -> Unit,
    private val onKeyboardFocusChanged: (Boolean) -> Unit,
) {
    private val density get() = context.resources.displayMetrics.density
    val input = RemoteDesktopInput(send) { events ->
        DeskFleetBridge.nativeInputSequence(sessionId, JSONArray(events).toString())
    }
    var onRelease: () -> Unit = {}
    var relative = false
        private set
    var reverseScroll = false
        private set
    var clipboardSharing = true
        private set
    var autoKeyboard = true
        private set
    var dragging = false
        private set
    private var relativeMouseBeforeDrag: Boolean? = null
    /** Local presentation zoom; it does not need input control. */
    var pinchZoom = true
        private set
    private var paused = false
    private var fullscreen = true
    private var drawer = false
    private var keyboardOpen = false
    private var imeVisible = false
    private var remoteImeBottomPx = 0
    private var suppressingKeyboardDismiss = false
    private var inputSecure = false
    private var composingText = ""
    private var textFocus = defaultTextFocus()
    private var destroyed = false
    private var nativeHandle = 0L
    private var ui = JSONObject().put("status", "connecting").put("title", "")
        .put("displays", JSONArray()).put("displayId", 0).put("control", false)
        .put("inputReady", false).put("secureAttention", false)
    private var safe = RectF()
    private var lastInsets: WindowInsetsCompat? = null
    private val keyboard = RemoteDesktopKeyboard(context, input)
    private val overlay = NshView(context)
    val surface = DeskFleetBridge.nativeMountViewer(container, keyboard, overlay)

    init {
        overlay.setErrorListener { message ->
            if (!destroyed) emit(JSONObject().put("type", "error").put("error", message))
        }
        nativeHandle = DeskFleetBridge.nativeAttachControls(sessionId, overlay, this, snapshot().toString())
        overlay.runRustApp("deskfleet")
        surface.isFocusableInTouchMode = true
        surface.requestFocus()
        keyboard.preIme = { event -> handleHardwareKey(event, beforeIme = true) }
        keyboard.onInput = ::publish
        keyboard.onComposingTextChanged = { text ->
            if (composingText != text) {
                composingText = text
                publish()
            }
        }
        keyboard.setOnFocusChangeListener { _, hasFocus ->
            // NSH overlay / panel focus can blur the hidden editor without releasing IME.
            if (!hasFocus && (keyboardOpen || overlayOwnsKeyboard())) {
                onKeyboardFocusChanged(true)
                return@setOnFocusChangeListener
            }
            onKeyboardFocusChanged(hasFocus)
            if (!hasFocus && imeVisible) {
                imeVisible = false
                lastInsets?.let(::applyInsets) ?: run {
                    onInsetsChanged(0, 0)
                    publish()
                }
            }
        }
        container.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
            lastInsets?.let { safe = computeSafeInsets(it, remoteImeBottomPx) }
            publish()
        }
        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            val effective = ViewCompat.getRootWindowInsets(container) ?: insets
            lastInsets = effective
            applyInsets(effective)
            insets
        }
    }

    fun setDrawer(enabled: Boolean) {
        if (drawer == enabled) return
        drawer = enabled
        lastInsets?.let(::applyInsets) ?: publish()
    }

    fun applyState(value: JSONObject) {
        if (destroyed) return
        val wasEnabled = input.enabled
        val wasConnected = connected()
        val oldDisplay = ui.optInt("displayId", -1)
        ui = value
        if (wasConnected && !connected()) resetSession()
        input.pasteCode = if (ui.optString("platform") == "darwin") "MetaLeft" else "ControlLeft"
        if (input.pasteCode == "MetaLeft") input.pasteShift = false
        dispatchAction(JSONObject().put("type", "sessionChanged").put("value", JSONObject()
            .put("wasEnabled", wasEnabled).put("displayChanged", oldDisplay != ui.optInt("displayId", -1))).toString())
    }

    fun resetSession() {
        textFocus = defaultTextFocus()
        keyboardOpen = false
        inputSecure = false
        composingText = ""
        keyboard.secure = false
        keyboard.cancelComposition()
    }

    fun onSessionStopped() {
        if (destroyed) return
        ui.put("inputReady", false)
        input.enabled = false
        resetSession()
        release()
        hideKeyboardSilently()
        publish()
    }

    fun applyRemoteTextInputFocus(payload: String) {
        if (destroyed) return
        val obj = runCatching { JSONObject(payload) }.getOrNull() ?: return
        if (obj.optString("type") != "textInputFocus") return
        val focused = obj.opt("focused") as? Boolean ?: return
        // Drawer keeps the top-half WebView interactive; don't steal its keyboard unless
        // the viewer already owns IME. Blur still clears remote text-focus state.
        if (focused && drawer && !isKeyboardFocused()) return
        val secure = obj.opt("secure") as? Boolean ?: false
        val activated = obj.opt("activated") as? Boolean ?: false
        val cfg = context.resources.configuration
        val hardwareKeyboard = cfg.keyboard != Configuration.KEYBOARD_NOKEYS &&
            cfg.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO
        dispatchAction(JSONObject().put("type", "remoteTextInputFocus").put("value", JSONObject()
            .put("focused", focused).put("secure", secure).put("activated", activated)
            .put("hardwareKeyboard", hardwareKeyboard)).toString())
    }

    /** Called by Rust on its engine thread, with all Android work queued on the UI thread. */
    @Suppress("unused")
    fun onControlsAction(payload: String) {
        container.post {
            if (!destroyed) dispatchAction(payload)
        }
    }

    /** Evaluate and execute on the UI thread so each action sees the preceding effects. */
    private fun dispatchAction(payload: String) {
        val effects = JSONArray(DeskFleetBridge.nativeControlEffects(snapshot().toString(), payload))
        for (index in 0 until effects.length()) executeEffect(effects.getJSONObject(index))
        input.enabled = available() && !paused
        publish()
    }

    private fun executeEffect(effect: JSONObject) {
        when (effect.getString("type")) {
            "release" -> release(effect.getBoolean("value"))
            "paused" -> {
                paused = effect.getBoolean("value")
                send(JSONObject().put("type", "pauseInput").put("paused", paused).toString())
            }
            "relativeMouse" -> relative = effect.getBoolean("value")
            "relativeMouseBeforeDrag" -> {
                relativeMouseBeforeDrag =
                    if (effect.isNull("value")) null else effect.getBoolean("value")
            }
            "dragButton" -> {
                dragging = effect.getBoolean("value")
                DeskFleetBridge.nativeTouch(sessionId, if (dragging) 11 else 12, 0.0, 0.0, 0.0, 0.0)
            }
            "resetPointer" -> resetPointer()
            "modifiers" -> {
                val values = effect.getJSONArray("value")
                input.setModifiers(List(values.length()) { values.getBoolean(it) })
            }
            "chord" -> {
                val codes = effect.getJSONArray("value")
                // The ordered chord batch releases the remote; only reset local gestures here.
                onRelease()
                dragging = false
                relativeMouseBeforeDrag = null
                keyboard.cancelComposition()
                input.chord(List(codes.length()) { codes.getString(it) })
            }
            "text" -> input.text(effect.getString("value"))
            "fullscreen" -> {
                fullscreen = effect.getBoolean("value")
                setFullscreen(fullscreen)
            }
            "drawer" -> {
                val target = effect.getBoolean("value")
                if (target != drawer) onToggleDrawer(target)
            }
            "keyboard" -> setKeyboardOpen(effect.getBoolean("value"))
            "keyboardSecure" -> {
                inputSecure = effect.getBoolean("value")
                keyboard.secure = inputSecure
                input.secure = inputSecure
            }
            "textFocus" -> textFocus = effect.getJSONObject("value")
            "autoKeyboard" -> autoKeyboard = effect.getBoolean("value")
            "pasteShift" -> input.pasteShift = effect.getBoolean("value")
            "reverseScroll" -> reverseScroll = effect.getBoolean("value")
            "clipboardSharing" -> clipboardSharing = effect.getBoolean("value")
            "syncClipboard" -> clipboard()
            "pinchZoom" -> pinchZoom = effect.getBoolean("value")
            "resetZoom" -> resetZoom()
            "secureAttention" -> input.secureAttention()
            "emit" -> emit(effect.getJSONObject("value"))
            "close" -> close()
        }
    }

    fun release(preserveModifiers: Boolean = false) {
        onRelease()
        stopDrag()
        input.release(preserveModifiers)
        keyboard.cancelComposition()
        publish()
    }

    fun stopDrag() {
        if (!dragging) return
        dragging = false
        // Cancelled outside ToggleDrag — do not restore mouse mode from a stale snapshot.
        relativeMouseBeforeDrag = null
        DeskFleetBridge.nativeTouch(sessionId, 12, 0.0, 0.0, 0.0, 0.0)
        publish()
    }

    fun isKeyboardFocused(): Boolean = keyboardOpen || overlayOwnsKeyboard() || keyboard.hasFocus()

    private fun overlayOwnsKeyboard(): Boolean =
        overlay.hasFocus() || (nativeHandle != 0L && DeskFleetBridge.nativeControlsOwnFocus(nativeHandle))

    fun hasFocusWithin(view: View?): Boolean {
        var current = view
        while (current != null) {
            if (current === container) return true
            current = current.parent as? View
        }
        return false
    }

    fun closeKeyboard(): Boolean {
        if (overlay.handleBack()) return true
        if (keyboardOpen || keyboard.hasFocus()) {
            dispatchAction(JSONObject().put("type", "keyboardHidden").toString())
            hideKeyboard()
            return true
        }
        return false
    }

    fun hideKeyboardSilently() {
        suppressingKeyboardDismiss = true
        try {
            keyboardOpen = false
            imeVisible = false
            remoteImeBottomPx = 0
            hideKeyboard()
            onInsetsChanged(
                lastInsets?.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())?.top ?: 0,
                0,
            )
        } finally {
            suppressingKeyboardDismiss = false
        }
    }

    fun focusVideo() {
        if (input.enabled && !keyboardOpen && !keyboard.hasFocus()) surface.requestFocus()
    }

    fun handleHardwareKey(event: KeyEvent, beforeIme: Boolean = false): Boolean {
        if (!input.enabled || destroyed || !surface.hasWindowFocus()) return false
        if (keyboardOpen || (!keyboard.hasFocus() && DeskFleetBridge.nativeControlsOwnFocus(nativeHandle))) return false
        return keyboard.handleHardware(event, beforeIme)
    }

    fun destroy() {
        if (destroyed) return
        release()
        destroyed = true
        DeskFleetBridge.nativeDetachControls(nativeHandle)
        nativeHandle = 0
        overlay.destroy()
    }

    fun connected() = ui.optString("status") == "connected"
    private fun available() = connected() && ui.optBoolean("control") && ui.optBoolean("inputReady")

    private fun resetPointer() = DeskFleetBridge.nativeTouch(sessionId, 14, 0.0, 0.0, 0.0, 0.0)

    private fun resetZoom() = DeskFleetBridge.nativeTouch(sessionId, 17, 0.0, 0.0, 0.0, 0.0)

    private fun setKeyboardOpen(open: Boolean) {
        keyboardOpen = open
        onKeyboardFocusChanged(open)
        if (!open) hideKeyboard()
    }

    private fun hideKeyboard() {
        keyboardOpen = false
        onKeyboardFocusChanged(false)
        keyboard.cancelComposition()
        val token = overlay.windowToken ?: keyboard.windowToken ?: container.windowToken
        if (token != null) {
            context.getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(token, 0)
        }
        if (overlay.hasFocus() || keyboard.hasFocus()) surface.requestFocus()
    }

    private fun applyInsets(insets: WindowInsetsCompat) {
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
        val rawImeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
        val remoteImeActive = rawImeVisible && (keyboardOpen || overlayOwnsKeyboard())
        val hiddenByUser = imeVisible && !rawImeVisible && keyboardOpen && !suppressingKeyboardDismiss
        if (hiddenByUser) {
            keyboardOpen = false
            onKeyboardFocusChanged(false)
            surface.requestFocus()
        }
        imeVisible = remoteImeActive
        remoteImeBottomPx = if (remoteImeActive) ime.bottom else 0
        onInsetsChanged(bars.top, remoteImeBottomPx)
        safe = computeSafeInsets(insets, remoteImeBottomPx)
        if (hiddenByUser) dispatchAction(JSONObject().put("type", "keyboardHidden").toString())
        else publish()
    }

    private fun computeSafeInsets(insets: WindowInsetsCompat, activeImeBottomPx: Int): RectF {
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        val gaps = overlayWindowGaps()
        val rawBottom = if (drawer && activeImeBottomPx > 0) 0 else maxOf(bars.bottom, activeImeBottomPx)
        val rawTop = if (drawer) 0 else bars.top
        val overlap = overlapInsetsPx(
            bars.left, rawTop, bars.right, rawBottom,
            gaps[0], gaps[1], gaps[2], gaps[3],
        )
        return RectF(
            overlap[0] / density,
            overlap[1] / density,
            overlap[2] / density,
            overlap[3] / density,
        )
    }

    private fun overlayWindowGaps(): IntArray {
        val root = overlay.rootView
        if (root === overlay || (root.width == 0 && root.height == 0) || (overlay.width == 0 && overlay.height == 0)) {
            return intArrayOf(0, 0, 0, 0)
        }
        val at = IntArray(2)
        val rootAt = IntArray(2)
        overlay.getLocationInWindow(at)
        root.getLocationInWindow(rootAt)
        return windowGapsPx(at[0], at[1], overlay.width, overlay.height, rootAt[0], rootAt[1], root.width, root.height)
    }

    fun hitTest(x: Float, y: Float): Boolean =
        DeskFleetBridge.nativeControlsHit(nativeHandle, x / density, y / density)

    private fun snapshot(): JSONObject {
        val modifiers = listOf("ControlLeft", "AltLeft", "ShiftLeft", "MetaLeft").map { it in input.modifiers }
        return JSONObject().put("ui", ui).put("mobile", true).put("paused", paused)
            .put("reverseScroll", reverseScroll).put("clipboardSharing", clipboardSharing)
            .put("fullscreen", fullscreen).put("canDrawer", true).put("drawer", drawer)
            .put("dark", context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES)
            .put("pinchZoom", pinchZoom).put("relativeMouse", relative)
            .put("relativeMouseBeforeDrag", relativeMouseBeforeDrag ?: JSONObject.NULL)
            .put("keyboardOpen", keyboardOpen).put("autoKeyboard", autoKeyboard)
            .put("inputSecure", inputSecure).put("composingText", composingText)
            .put("textFocus", textFocus)
            .put("pasteShift", input.pasteShift).put("dragging", dragging)
            .put("modifiers", JSONArray(modifiers))
            .put("insets", JSONArray(listOf(safe.left, safe.top, safe.right, safe.bottom)))
    }

    private fun publish() {
        if (!destroyed && nativeHandle != 0L) DeskFleetBridge.nativeUpdateControls(nativeHandle, snapshot().toString())
    }

    companion object {
        private fun defaultTextFocus(): JSONObject = JSONObject()
            .put("remoteFocused", false).put("secure", false)
            .put("autoOpened", false).put("dismissed", false)

        internal fun windowGapsPx(
            viewX: Int,
            viewY: Int,
            viewWidth: Int,
            viewHeight: Int,
            rootX: Int,
            rootY: Int,
            rootWidth: Int,
            rootHeight: Int,
        ): IntArray = intArrayOf(
            (viewX - rootX).coerceAtLeast(0),
            (viewY - rootY).coerceAtLeast(0),
            ((rootX + rootWidth) - (viewX + viewWidth)).coerceAtLeast(0),
            ((rootY + rootHeight) - (viewY + viewHeight)).coerceAtLeast(0),
        )

        internal fun overlapInsetsPx(
            left: Int,
            top: Int,
            right: Int,
            bottom: Int,
            gapLeft: Int,
            gapTop: Int,
            gapRight: Int,
            gapBottom: Int,
        ): IntArray = intArrayOf(
            (left - gapLeft).coerceAtLeast(0),
            (top - gapTop).coerceAtLeast(0),
            (right - gapRight).coerceAtLeast(0),
            (bottom - gapBottom).coerceAtLeast(0),
        )
    }
}
