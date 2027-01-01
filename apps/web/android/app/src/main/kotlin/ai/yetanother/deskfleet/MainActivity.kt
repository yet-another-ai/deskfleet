package ai.yetanother.deskfleet

import android.content.Intent
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import com.getcapacitor.BridgeActivity
import com.getcapacitor.BridgeWebViewClient

open class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Reopening from Recents replays the launch intent; drop stale share actions.
        if ((intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0 &&
            (intent?.action == Intent.ACTION_SEND || intent?.action == Intent.ACTION_SEND_MULTIPLE)
        ) {
            setIntent(Intent(Intent.ACTION_MAIN))
        }
        installSplashScreen()
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        bridge?.let { currentBridge ->
            currentBridge.webView.settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            currentBridge.setWebViewClient(object : BridgeWebViewClient(currentBridge) {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (!request.isForMainFrame) {
                        val url = request.url
                        val scheme = url.scheme?.lowercase()
                        val host = url.host?.lowercase()
                        if (
                            (scheme == "http" || scheme == "https") &&
                            url.userInfo.isNullOrEmpty() &&
                            (host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]")
                        ) {
                            return false
                        }
                    }
                    return super.shouldOverrideUrlLoading(view, request)
                }
            })
        }
    }
}

/**
 * Multi-instance peer window activity (`documentLaunchMode="always"`), allowing adjacent
 * split-screen and freeform windows while preserving `MainActivity`'s `singleTask` auth callback.
 */
class SessionWindowActivity : MainActivity()
