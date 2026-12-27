package io.github.yet_another_ai.deskfleet.nativedesktop

import android.content.Context
import android.graphics.Rect
import android.os.LocaleList
import android.text.InputType
import android.util.AttributeSet
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import com.getcapacitor.CapacitorWebView
import org.json.JSONArray

internal data class SelectionMenuConfig(
    val canSearch: Boolean = false,
    val canQuote: Boolean = false,
    val searchLabel: String = "",
    val quoteLabel: String = "",
) {
    fun resolvedItems(isEditable: Boolean): List<Triple<String, Int, String>> {
        if (isEditable) return emptyList()
        return buildList(2) {
            searchLabel.trim().takeIf { canSearch && it.isNotEmpty() }?.let { add(Triple("search", SEARCH_ITEM_ID, it)) }
            quoteLabel.trim().takeIf { canQuote && it.isNotEmpty() }?.let { add(Triple("quote", QUOTE_ITEM_ID, it)) }
        }
    }

    companion object {
        val DISABLED = SelectionMenuConfig()
        const val SEARCH_ITEM_ID = 0x4446_5301
        const val QUOTE_ITEM_ID = 0x4446_5302
        // Match WebView's Copy order (3) so Search and Quote land directly after Copy on the primary floating bar.
        const val ITEM_ORDER = 3
    }
}

internal fun decodeJsSelectionString(raw: String?): String? {
    if (raw == null || raw.length < 2 || raw.first() != '"' || raw.last() != '"') return null
    return runCatching {
        val array = JSONArray("[$raw]")
        if (array.length() != 1 || array.isNull(0)) null else array.optString(0).takeIf { it.isNotBlank() }
    }.getOrNull()
}

internal object TerminalKeyboardEditorConfig {
    const val TERMINAL_INPUT_TYPE =
        InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS

    const val TERMINAL_IME_FLAGS =
        EditorInfo.IME_FLAG_FORCE_ASCII or
            EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING

    const val TERMINAL_LOCALE_TAGS = "en-US"

    fun resolveInputType(existing: Int, terminalActive: Boolean): Int =
        if (terminalActive) TERMINAL_INPUT_TYPE else existing

    fun resolveImeOptions(existing: Int, terminalActive: Boolean): Int =
        if (terminalActive) existing or TERMINAL_IME_FLAGS else existing
}

/**
 * `CapacitorWebView` subclass that wraps text-selection `ActionMode` callbacks to inject
 * DeskFleet's search and quote items directly into the native floating selection bar,
 * and applies Termux-style ASCII `EditorInfo` hints while the remote terminal owns focus.
 */
class DeskFleetWebView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : CapacitorWebView(context, attrs) {
    @Volatile internal var selectionMenuConfig = SelectionMenuConfig.DISABLED
    @Volatile private var terminalKeyboardActive: Boolean = false
    internal var onSelectionMenuAction: ((String, String?) -> Unit)? = null

    internal fun setTerminalKeyboardActive(active: Boolean) {
        if (terminalKeyboardActive == active) return
        terminalKeyboardActive = active
        if (hasFocus()) {
            context.getSystemService(InputMethodManager::class.java)?.restartInput(this)
        }
    }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(outAttrs) ?: return null
        if (terminalKeyboardActive) {
            outAttrs.inputType = TerminalKeyboardEditorConfig.resolveInputType(outAttrs.inputType, true)
            outAttrs.imeOptions = TerminalKeyboardEditorConfig.resolveImeOptions(outAttrs.imeOptions, true)
            outAttrs.hintLocales = LocaleList.forLanguageTags(TerminalKeyboardEditorConfig.TERMINAL_LOCALE_TAGS)
        }
        return connection
    }

    override fun startActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? =
        super.startActionMode(callback?.let(::wrapCallback), type)

    override fun startActionMode(callback: ActionMode.Callback?): ActionMode? =
        super.startActionMode(callback?.let(::wrapCallback))

    private fun wrapCallback(delegate: ActionMode.Callback): ActionMode.Callback2 = object : ActionMode.Callback2() {
        override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean =
            delegate.onCreateActionMode(mode, menu).also { if (it) syncMenu(menu) }

        override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean =
            delegate.onPrepareActionMode(mode, menu) || syncMenu(menu)

        override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
            val action = when (item.itemId) {
                SelectionMenuConfig.SEARCH_ITEM_ID -> "search"
                SelectionMenuConfig.QUOTE_ITEM_ID -> "quote"
                else -> return delegate.onActionItemClicked(mode, item)
            }
            evaluateJavascript("window.getSelection()?.toString() ?? ''") { raw ->
                onSelectionMenuAction?.invoke(action, decodeJsSelectionString(raw))
                mode.finish()
            }
            return true
        }

        override fun onDestroyActionMode(mode: ActionMode) = delegate.onDestroyActionMode(mode)

        override fun onGetContentRect(mode: ActionMode?, view: View?, outRect: Rect?) {
            if (delegate is ActionMode.Callback2) delegate.onGetContentRect(mode, view, outRect)
            else super.onGetContentRect(mode, view, outRect)
        }
    }

    private fun syncMenu(menu: Menu): Boolean {
        val hadSearch = menu.findItem(SelectionMenuConfig.SEARCH_ITEM_ID) != null
        val hadQuote = menu.findItem(SelectionMenuConfig.QUOTE_ITEM_ID) != null
        if (hadSearch) menu.removeItem(SelectionMenuConfig.SEARCH_ITEM_ID)
        if (hadQuote) menu.removeItem(SelectionMenuConfig.QUOTE_ITEM_ID)

        val isEditable = menu.findItem(android.R.id.cut) != null ||
            menu.findItem(android.R.id.paste) != null ||
            menu.findItem(android.R.id.pasteAsPlainText) != null
        val items = selectionMenuConfig.resolvedItems(isEditable)
        for ((_, itemId, title) in items) {
            menu.add(Menu.NONE, itemId, SelectionMenuConfig.ITEM_ORDER, title)
                .setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
        }
        return hadSearch || hadQuote || items.isNotEmpty()
    }
}
