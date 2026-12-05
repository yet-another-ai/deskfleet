package io.github.yet_another_ai.deskfleet.nativedesktop

import android.content.Context
import android.graphics.Rect
import android.util.AttributeSet
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.webkit.WebView
import com.getcapacitor.CapacitorWebView
import java.lang.ref.WeakReference

/**
 * `CapacitorWebView` subclass that wraps text-selection `ActionMode` callbacks to inject
 * DeskFleet's session search and quote items directly into the native floating selection bar
 * without registering a global `ACTION_PROCESS_TEXT` activity.
 */
class DeskFleetWebView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : CapacitorWebView(context, attrs) {
    private var selectionMenuController: WebViewSelectionMenuController? = null

    internal fun setSelectionMenuController(controller: WebViewSelectionMenuController?) {
        selectionMenuController = controller
    }

    override fun startActionMode(callback: ActionMode.Callback?, type: Int): ActionMode? {
        val wrapped = if (callback != null) {
            selectionMenuController?.wrapCallback(this, callback) ?: callback
        } else {
            null
        }
        return super.startActionMode(wrapped, type)
    }

    override fun startActionMode(callback: ActionMode.Callback?): ActionMode? {
        val wrapped = if (callback != null) {
            selectionMenuController?.wrapCallback(this, callback) ?: callback
        } else {
            null
        }
        return super.startActionMode(wrapped)
    }
}

internal class WebViewSelectionMenuController {
    @Volatile
    private var config: SelectionMenuConfig = SelectionMenuConfig.DISABLED
    private var webViewRef: WeakReference<DeskFleetWebView>? = null
    private var onAction: ((SelectionMenuAction, String?) -> Unit)? = null

    fun attach(
        webView: DeskFleetWebView,
        onAction: (SelectionMenuAction, String?) -> Unit,
    ) {
        detach()
        webViewRef = WeakReference(webView)
        this.onAction = onAction
        webView.setSelectionMenuController(this)
    }

    fun update(config: SelectionMenuConfig) {
        this.config = config
    }

    fun detach() {
        webViewRef?.get()?.setSelectionMenuController(null)
        webViewRef = null
        onAction = null
        config = SelectionMenuConfig.DISABLED
    }

    fun wrapCallback(webView: WebView, delegate: ActionMode.Callback): ActionMode.Callback2 =
        object : ActionMode.Callback2() {
            override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
                val created = delegate.onCreateActionMode(mode, menu)
                if (created) syncMenuItems(menu)
                return created
            }

            override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
                val prepared = delegate.onPrepareActionMode(mode, menu)
                val updated = syncMenuItems(menu)
                return prepared || updated
            }

            override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
                val action = SelectionMenuConfig.actionForItemId(item.itemId)
                    ?: return delegate.onActionItemClicked(mode, item)
                webView.evaluateJavascript(READ_SELECTION_SCRIPT) { raw ->
                    val selectedText = decodeJsSelectionString(raw)
                    onAction?.invoke(action, selectedText)
                    mode.finish()
                }
                return true
            }

            override fun onDestroyActionMode(mode: ActionMode) {
                delegate.onDestroyActionMode(mode)
            }

            override fun onGetContentRect(mode: ActionMode?, view: View?, outRect: Rect?) {
                if (delegate is ActionMode.Callback2) {
                    delegate.onGetContentRect(mode, view, outRect)
                } else {
                    super.onGetContentRect(mode, view, outRect)
                }
            }
        }

    private fun syncMenuItems(menu: Menu): Boolean {
        val hadSearch = menu.findItem(SelectionMenuConfig.SEARCH_ITEM_ID) != null
        val hadQuote = menu.findItem(SelectionMenuConfig.QUOTE_ITEM_ID) != null
        if (hadSearch) menu.removeItem(SelectionMenuConfig.SEARCH_ITEM_ID)
        if (hadQuote) menu.removeItem(SelectionMenuConfig.QUOTE_ITEM_ID)

        val items = config.resolvedItems(isEditable = isEditableMenu(menu))
        for (spec in items) {
            menu.add(Menu.NONE, spec.itemId, spec.order, spec.title)
                .setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
        }
        return hadSearch || hadQuote || items.isNotEmpty()
    }

    companion object {
        private const val READ_SELECTION_SCRIPT = "window.getSelection()?.toString() ?? ''"

        internal fun isEditableMenu(menu: Menu): Boolean =
            menu.findItem(android.R.id.cut) != null ||
                menu.findItem(android.R.id.paste) != null ||
                menu.findItem(android.R.id.pasteAsPlainText) != null
    }
}
