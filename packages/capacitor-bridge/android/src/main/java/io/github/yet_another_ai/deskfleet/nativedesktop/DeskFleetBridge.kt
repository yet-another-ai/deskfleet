package io.github.yet_another_ai.deskfleet.nativedesktop

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.service.chooser.ChooserAction
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.PixelCopy
import android.view.Surface
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.widget.Toast
import androidx.activity.result.ActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import com.longbridge.nsh.NshView
import org.json.JSONObject

@CapacitorPlugin(
    name = "DeskFleetBridge",
    permissions = [Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "audio")],
)
class DeskFleetBridge : Plugin() {
    private val bridgeId = UUID.randomUUID()
    private val ownedPortPeers = ConcurrentHashMap.newKeySet<String>()
    private var speechInput: SpeechInput? = null
    private var nativeFiles: NativeFilesBridge? = null
    private var firebaseTelemetry: FirebaseTelemetryBridge? = null
    private val portsExecutor = Executors.newCachedThreadPool()
    private val shareExecutor = Executors.newSingleThreadExecutor()
    private val shareExports = ConcurrentHashMap<String, ShareExportSession>()
    private val shareExportsLock = Any()
    @Volatile private var shareExportsDisposed = false

    private data class ShareExportSession(
        val directory: File,
        val file: File,
        val mimeType: String,
        val output: java.io.FileOutputStream,
    )

    private fun storeShareExport(exportId: String, session: ShareExportSession): Boolean {
        synchronized(shareExportsLock) {
            if (shareExportsDisposed) return false
            shareExports[exportId] = session
            return true
        }
    }

    private fun shareExport(exportId: String): ShareExportSession? {
        synchronized(shareExportsLock) {
            return if (shareExportsDisposed) null else shareExports[exportId]
        }
    }

    private fun removeShareExport(exportId: String): ShareExportSession? {
        synchronized(shareExportsLock) {
            return shareExports.remove(exportId)
        }
    }

    private fun takeShareExports(): List<ShareExportSession> {
        synchronized(shareExportsLock) {
            shareExportsDisposed = true
            return shareExports.values.toList().also { shareExports.clear() }
        }
    }

    override fun load() {
        super.load()
        appContext = context.applicationContext
        liveBridges.add(this)
        shareExecutor.execute {
            runCatching { ShareInbox.sweepStale(ShareInbox.inboxRoot(context)) }
            runCatching { ShareInbox.sweepStale(File(context.cacheDir, SHARE_EXPORT_DIR), maxAgeMs = 3_600_000L) }
        }
        Handler(Looper.getMainLooper()).post {
            relayAuthCallback(activity?.intent)
            (bridge?.webView as? DeskFleetWebView)?.onSelectionMenuAction = { action, selectedText ->
                val data = JSObject().put("action", action)
                if (!selectedText.isNullOrBlank()) data.put("selectedText", selectedText)
                notifyListeners("selectionMenuAction", data)
            }
        }
    }

    @PluginMethod
    fun windowBootstrap(call: PluginCall) {
        Handler(Looper.getMainLooper()).post {
            val response = JSObject().put("supportsMultipleWindows", true)
            val intent = activity?.intent
            val sessionId = intent?.getStringExtra(EXTRA_SESSION_ID)?.trim()?.takeIf { it.isNotEmpty() }
            if (intent != null && sessionId != null) {
                val target = JSObject().put("sessionId", sessionId)
                intent.getStringExtra(EXTRA_TEAM_ID)?.trim()?.takeIf { it.isNotEmpty() }?.let { target.put("teamId", it) }
                intent.getStringExtra(EXTRA_MACHINE_ID)?.trim()?.takeIf { it.isNotEmpty() }?.let { target.put("machineId", it) }
                intent.removeExtra(EXTRA_SESSION_ID)
                intent.removeExtra(EXTRA_TEAM_ID)
                intent.removeExtra(EXTRA_MACHINE_ID)
                response.put("initialSession", target)
            }
            call.resolve(response)
        }
    }

    @PluginMethod
    fun getAppIcon(call: PluginCall) {
        call.resolve(currentAppIconState())
    }

    @PluginMethod
    fun setAppIcon(call: PluginCall) {
        val icon = call.getString("icon")?.trim()
        if (icon != "default" && icon != "christmas") {
            call.reject("Unsupported app icon variant")
            return
        }
        val pkg = context.packageName
        val pm = context.packageManager
        val defaultAlias = ComponentName(pkg, LAUNCHER_DEFAULT_ALIAS)
        val christmasAlias = ComponentName(pkg, LAUNCHER_CHRISTMAS_ALIAS)
        if (!hasLauncherAliases(pm, defaultAlias, christmasAlias)) {
            call.resolve(JSObject().put("supported", false).put("current", "default").put("mayRestart", true))
            return
        }
        runCatching {
            val enableTarget = if (icon == "christmas") christmasAlias else defaultAlias
            val disableOther = if (icon == "christmas") defaultAlias else christmasAlias
            pm.setComponentEnabledSetting(
                enableTarget,
                PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                PackageManager.DONT_KILL_APP,
            )
            pm.setComponentEnabledSetting(
                disableOther,
                PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                PackageManager.DONT_KILL_APP,
            )
        }.fold(
            {
                call.resolve(
                    JSObject()
                        .put("supported", true)
                        .put("current", icon)
                        .put("mayRestart", true),
                )
            },
            { call.reject(it.message ?: "Failed to update app icon") },
        )
    }

    private fun hasLauncherAliases(pm: PackageManager, defaultAlias: ComponentName, christmasAlias: ComponentName): Boolean {
        val flags = PackageManager.MATCH_DISABLED_COMPONENTS
        return runCatching {
            pm.getActivityInfo(defaultAlias, flags)
            pm.getActivityInfo(christmasAlias, flags)
            true
        }.getOrDefault(false)
    }

    private fun currentAppIconState(): JSObject {
        val pkg = context.packageName
        val pm = context.packageManager
        val defaultAlias = ComponentName(pkg, LAUNCHER_DEFAULT_ALIAS)
        val christmasAlias = ComponentName(pkg, LAUNCHER_CHRISTMAS_ALIAS)
        if (!hasLauncherAliases(pm, defaultAlias, christmasAlias)) {
            return JSObject().put("supported", false).put("current", "default").put("mayRestart", true)
        }
        val christmasEnabled = pm.getComponentEnabledSetting(christmasAlias) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED
        return JSObject()
            .put("supported", true)
            .put("current", if (christmasEnabled) "christmas" else "default")
            .put("mayRestart", true)
    }

    @PluginMethod
    fun openSessionWindow(call: PluginCall) {
        val sessionId = call.getString("sessionId")?.trim()?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing session ID")
        val currentActivity = activity ?: return call.reject("Activity unavailable")
        runCatching {
            val intent = Intent().apply {
                setClassName(currentActivity.packageName, SESSION_WINDOW_CLASS)
                addFlags(Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT or Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
                putExtra(EXTRA_SESSION_ID, sessionId)
                call.getString("teamId")?.trim()?.takeIf { it.isNotEmpty() }?.let { putExtra(EXTRA_TEAM_ID, it) }
                call.getString("machineId")?.trim()?.takeIf { it.isNotEmpty() }?.let { putExtra(EXTRA_MACHINE_ID, it) }
            }
            currentActivity.startActivity(intent)
        }.fold({ call.resolve() }, { call.reject(it.message ?: "Failed to open session window") })
    }

    override fun handleOnNewIntent(intent: Intent?) {
        super.handleOnNewIntent(intent)
        Handler(Looper.getMainLooper()).post { relayAuthCallback(intent) }
    }

    private fun relayAuthCallback(intent: Intent?) {
        if (intent == null || intent.getBooleanExtra(EXTRA_AUTH_RELAYED, false)) return
        if (intent.action != Intent.ACTION_VIEW || !intent.data?.scheme.equals("ai.yetanother.deskfleet", ignoreCase = true)) return
        val relayed = Intent(intent).putExtra(EXTRA_AUTH_RELAYED, true)
        for (other in liveBridges) if (other !== this) other.bridge?.onNewIntent(relayed)
    }

    @PluginMethod
    fun setSelectionMenu(call: PluginCall) {
        val config = SelectionMenuConfig(
            canSearch = call.getBoolean("canSearch") ?: false,
            canQuote = call.getBoolean("canQuote") ?: false,
            searchLabel = call.getString("searchLabel") ?: "",
            quoteLabel = call.getString("quoteLabel") ?: "",
        )
        Handler(Looper.getMainLooper()).post {
            (bridge?.webView as? DeskFleetWebView)?.selectionMenuConfig = config
            call.resolve()
        }
    }

    @PluginMethod
    fun setTerminalKeyboard(call: PluginCall) {
        val active = call.getBoolean("active") ?: false
        Handler(Looper.getMainLooper()).post {
            (bridge?.webView as? DeskFleetWebView)?.setTerminalKeyboardActive(active)
            call.resolve()
        }
    }

    private fun files(): NativeFilesBridge = nativeFiles ?: NativeFilesBridge(context).also { nativeFiles = it }
    private fun telemetry(): FirebaseTelemetryBridge =
        firebaseTelemetry ?: FirebaseTelemetryBridge(context).also { firebaseTelemetry = it }

    @PluginMethod
    fun shareFileBegin(call: PluginCall) {
        if (shareExportsDisposed) return call.reject("Share export is unavailable")
        val safeName = ShareInbox.sanitizeFileName(call.getString("name") ?: "File")
        val explicitMime = call.getString("mimeType")?.substringBefore(';')?.trim()?.lowercase()
        shareExecutor.execute {
            if (shareExportsDisposed) return@execute call.reject("Share export is unavailable")
            try {
                val root = File(context.cacheDir, SHARE_EXPORT_DIR)
                ShareInbox.sweepStale(root, maxAgeMs = 3_600_000L)
                val dir = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
                val stagedFile = File(dir, safeName)
                val output = java.io.FileOutputStream(stagedFile)
                val ext = safeName.substringAfterLast('.', "").lowercase()
                val mimeType = explicitMime?.takeIf { it.contains('/') && it != "application/octet-stream" }
                    ?: ext.takeIf { it.isNotEmpty() }?.let { MimeTypeMap.getSingleton().getMimeTypeFromExtension(it) }
                    ?: "*/*"
                val exportId = UUID.randomUUID().toString()
                val session = ShareExportSession(dir, stagedFile, mimeType, output)
                if (!storeShareExport(exportId, session)) {
                    runCatching { output.close() }
                    dir.deleteRecursively()
                    return@execute call.reject("Share export is unavailable")
                }
                call.resolve(JSObject().put("exportId", exportId))
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not prepare file for sharing")
            }
        }
    }

    @PluginMethod
    fun shareFileAppend(call: PluginCall) {
        val exportId = call.getString("exportId") ?: return call.reject("Missing share export id")
        val encoded = call.getString("dataBase64") ?: return call.reject("Missing share export chunk")
        shareExecutor.execute {
            val session = shareExport(exportId) ?: return@execute call.reject("Share export is closed")
            try {
                session.output.write(Base64.decode(encoded, Base64.DEFAULT))
                call.resolve()
            } catch (error: Exception) {
                call.reject(error.message ?: "Could not write share export chunk")
            }
        }
    }

    @PluginMethod
    fun shareFilePresent(call: PluginCall) {
        val exportId = call.getString("exportId") ?: return call.reject("Missing share export id")
        shareExecutor.execute {
            val session = removeShareExport(exportId) ?: return@execute call.reject("Share export is closed")
            try {
                session.output.flush()
                session.output.close()
            } catch (error: Exception) {
                session.directory.deleteRecursively()
                return@execute call.reject(error.message ?: "Could not finalize share export")
            }
            val stagedFile = session.file
            val mimeType = session.mimeType
            Handler(Looper.getMainLooper()).post {
                val currentActivity = activity ?: run {
                    session.directory.deleteRecursively()
                    return@post call.reject("Activity unavailable")
                }
                runCatching {
                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", stagedFile)
                    val sendIntent = Intent(Intent.ACTION_SEND).apply {
                        type = mimeType
                        putExtra(Intent.EXTRA_STREAM, uri)
                        putExtra(Intent.EXTRA_TITLE, stagedFile.name)
                        clipData = ClipData.newUri(context.contentResolver, stagedFile.name, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    val chooser = Intent.createChooser(sendIntent, stagedFile.name)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    if (mimeType.startsWith("image/") && mimeType != "image/svg+xml") {
                        val saveIntent = Intent(context, SaveSharedImageReceiver::class.java).apply {
                            action = ACTION_SAVE_SHARED_IMAGE
                            putExtra(EXTRA_SHARE_SOURCE_PATH, stagedFile.absolutePath)
                            putExtra(EXTRA_SHARE_DISPLAY_NAME, stagedFile.name)
                            putExtra(EXTRA_SHARE_MIME_TYPE, mimeType)
                        }
                        val pendingIntent = PendingIntent.getBroadcast(
                            context,
                            stagedFile.absolutePath.hashCode(),
                            saveIntent,
                            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                        )
                        val saveAction = ChooserAction.Builder(
                            Icon.createWithResource(context, R.drawable.ic_deskfleet_save_photo),
                            context.getString(R.string.deskfleet_save_to_photos),
                            pendingIntent,
                        ).build()
                        chooser.putExtra(Intent.EXTRA_CHOOSER_CUSTOM_ACTIONS, arrayOf(saveAction))
                    }
                    currentActivity.startActivity(chooser)
                }.fold({ call.resolve() }, {
                    session.directory.deleteRecursively()
                    call.reject(it.message ?: "Failed to open share sheet")
                })
            }
        }
    }

    @PluginMethod
    fun shareFileAbort(call: PluginCall) {
        val exportId = call.getString("exportId") ?: return call.reject("Missing share export id")
        shareExecutor.execute {
            removeShareExport(exportId)?.let { session ->
                runCatching { session.output.close() }
                session.directory.deleteRecursively()
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun setTelemetryConsent(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: false
        call.resolve(JSObject().put("configured", telemetry().setConsent(enabled)))
    }

    @PluginMethod
    fun setTelemetryUserId(call: PluginCall) {
        val userId = call.getString("userId")
        call.resolve(JSObject().put("configured", telemetry().setUserId(userId)))
    }

    @PluginMethod
    fun logTelemetryEvent(call: PluginCall) {
        val name = call.getString("name")?.takeIf { it.isNotBlank() }
            ?: return call.reject("Missing telemetry event name")
        val params = call.getObject("params")
        call.resolve(JSObject().put("configured", telemetry().logEvent(name, params)))
    }

    @PluginMethod
    fun haptic(call: PluginCall) {
        val constant = if (call.getString("kind") == "activate") {
            HapticFeedbackConstants.LONG_PRESS
        } else {
            HapticFeedbackConstants.SEGMENT_FREQUENT_TICK
        }
        Handler(Looper.getMainLooper()).post {
            val view = bridge?.webView ?: activity?.window?.decorView
            val flags = HapticFeedbackConstants.FLAG_IGNORE_VIEW_SETTING
            if (view?.performHapticFeedback(constant, flags) == false && constant != HapticFeedbackConstants.LONG_PRESS) {
                view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK, flags)
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun capturePage(call: PluginCall) {
        val cssX = call.getDouble("x")
        val cssY = call.getDouble("y")
        val cssWidth = call.getDouble("width")
        val cssHeight = call.getDouble("height")
        Handler(Looper.getMainLooper()).post {
            val window = activity?.window
            val webView = bridge?.webView
            val decor = window?.decorView
            if (window == null || webView == null || decor == null) {
                call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                return@post
            }
            val location = IntArray(2)
            webView.getLocationInWindow(location)
            val crop = clampPageCaptureRectPx(
                cssX = cssX,
                cssY = cssY,
                cssWidth = cssWidth,
                cssHeight = cssHeight,
                density = webView.resources.displayMetrics.density,
                webViewLeft = location[0],
                webViewTop = location[1],
                webViewWidth = webView.width,
                webViewHeight = webView.height,
                windowWidth = decor.width,
                windowHeight = decor.height,
            )
            if (crop == null) {
                call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                return@post
            }
            val bitmap = Bitmap.createBitmap(crop.width, crop.height, Bitmap.Config.ARGB_8888)
            val sourceRect = Rect(crop.left, crop.top, crop.right, crop.bottom)
            try {
                PixelCopy.request(
                    window,
                    sourceRect,
                    bitmap,
                    { result ->
                        if (result != PixelCopy.SUCCESS) {
                            bitmap.recycle()
                            call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                            return@request
                        }
                        try {
                            portsExecutor.execute {
                                try {
                                    val output = ByteArrayOutputStream()
                                    if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
                                        call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                                        return@execute
                                    }
                                    val encoded = Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
                                    call.resolve(JSObject().put("pngBase64", encoded))
                                } catch (_: Exception) {
                                    call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                                } finally {
                                    bitmap.recycle()
                                }
                            }
                        } catch (_: Exception) {
                            bitmap.recycle()
                            call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
                        }
                    },
                    Handler(Looper.getMainLooper()),
                )
            } catch (_: Exception) {
                bitmap.recycle()
                call.resolve(JSObject().put("pngBase64", JSONObject.NULL))
            }
        }
    }

    @PluginMethod
    fun filesOpen(call: PluginCall) = files().open(call)

    @PluginMethod
    fun filesCall(call: PluginCall) = files().call(call)

    @PluginMethod
    fun filesClose(call: PluginCall) = files().close(call)

    @PluginMethod
    fun shareImport(call: PluginCall) {
        val rawFiles = call.getArray("files") ?: return call.reject("Missing shared files")
        val inputs = buildList {
            for (index in 0 until rawFiles.length()) {
                val entry = rawFiles.optJSONObject(index) ?: continue
                val uri = entry.optString("uri").trim()
                if (uri.isEmpty()) continue
                add(SharedFileInput(uri = uri, name = entry.optString("name"), mimeType = entry.optString("mimeType").takeIf { it.isNotEmpty() }))
            }
        }
        shareExecutor.execute {
            runCatching {
                ShareInbox.importFiles(
                    inputs = inputs,
                    sourceCacheRoot = ShareInbox.sourceCacheRoot(context),
                    inboxRoot = ShareInbox.inboxRoot(context),
                    extensionForMime = { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) },
                )
            }.fold(
                { share -> call.resolve(JSObject().put("share", JSObject.fromJSONObject(share))) },
                { call.reject(it.message ?: "Could not import shared files") },
            )
        }
    }

    @PluginMethod
    fun shareDiscard(call: PluginCall) {
        val shareId = call.getString("shareId")?.trim() ?: return call.reject("Missing share identifier")
        shareExecutor.execute {
            runCatching { ShareInbox.discard(shareId, ShareInbox.inboxRoot(context)) }.fold(
                { call.resolve() },
                { call.reject(it.message ?: "Could not discard shared files") },
            )
        }
    }

    @PluginMethod
    fun filesChooseDirectory(call: PluginCall) {
        val currentActivity = activity ?: return call.reject("Activity unavailable")
        files().choose(
            call,
            dispatch = { task -> currentActivity.runOnUiThread { task() } },
            launch = { intent, receive ->
                // Capacitor shares lastPluginCallId across activity callbacks. A separate
                // registry key binds even a late result to this exact folder request.
                val launcher = currentActivity.activityResultRegistry.register(
                    "deskfleet-files-${UUID.randomUUID()}",
                    ActivityResultContracts.StartActivityForResult(),
                    { result -> receive(result) },
                )
                try { launcher.launch(intent) }
                catch (error: Exception) { launcher.unregister(); throw error }
                val unregister: () -> Unit = { currentActivity.runOnUiThread { launcher.unregister() } }
                unregister
            },
        )
    }

    private fun speech(): SpeechInput = speechInput ?: SpeechInput(context) {
        notifyListeners("speechEvent", it)
    }.also { speechInput = it }

    @PluginMethod
    fun speechStatus(call: PluginCall) {
        Handler(Looper.getMainLooper()).post {
            call.resolve(JSObject().put("supported", speech().isSupported()))
        }
    }

    @PluginMethod
    fun startSpeech(call: PluginCall) {
        val sessionId = call.getString("sessionId")?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing speech session ID")
        val locale = call.getString("locale")?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing speech locale")
        Handler(Looper.getMainLooper()).post {
            speech().prepare(sessionId, locale)
            if (getPermissionState("audio") != PermissionState.GRANTED) {
                requestPermissionForAlias("audio", call, "handleSpeechPermission")
            } else {
                speech().start(sessionId)
                call.resolve()
            }
        }
    }

    @PermissionCallback
    private fun handleSpeechPermission(call: PluginCall) {
        val sessionId = call.getString("sessionId") ?: return call.resolve()
        Handler(Looper.getMainLooper()).post {
            if (getPermissionState("audio") == PermissionState.GRANTED) speech().start(sessionId)
            else speech().fail(sessionId, "permission-denied")
            call.resolve()
        }
    }

    @PluginMethod
    fun stopSpeech(call: PluginCall) {
        Handler(Looper.getMainLooper()).post {
            call.getString("sessionId")?.let { speechInput?.stop(it) }
            call.resolve()
        }
    }

    @PluginMethod
    fun cancelSpeech(call: PluginCall) {
        Handler(Looper.getMainLooper()).post {
            call.getString("sessionId")?.let { speechInput?.cancel(it) }
            call.resolve()
        }
    }

    @Suppress("unused")
    fun onViewerEvent(sessionId: String, payload: String) {
        mainHandler.post {
            val entry = sessions[sessionId]
            if (entry != null && entry.presentation != "hidden") {
                if (payload.contains("\"type\":\"clipboard\"")) {
                    entry.host.applyRemoteClipboard(payload)
                } else if (payload.contains("\"type\":\"textInputFocus\"")) {
                    val focused = runCatching { JSONObject(payload).optBoolean("focused") }.getOrDefault(false)
                    if (!focused || entry.presentation != "drawer" || entry.host.holdsKeyboardFocus()) {
                        entry.host.applyRemoteTextInputFocus(payload)
                    }
                }
            }
            notifyListeners("viewerEvent", JSObject().put("sessionId", sessionId).put("payload", payload))
        }
    }

    @Suppress("unused")
    fun onPortsEvent(payload: String) {
        notifyListeners("portsEvent", JSObject().put("payload", payload))
    }

    @PluginMethod
    fun portsCall(call: PluginCall) {
        val request = call.getString("request")?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing port forwarding request")
        val parsed = runCatching { JSONObject(request) }.getOrNull()
        val op = parsed?.optString("op")
        val peerId = parsed?.optString("peerId")?.takeIf { it.isNotEmpty() }
        portsExecutor.execute {
            val createGeneration = if (op == "create" && peerId != null) {
                PortForwardingService.tracker.beginCreate(peerId)
            } else {
                null
            }
            runCatching {
                synchronized(portsLock) {
                    if (!portsInitialized) {
                        nativePortsInit(PortsEventRelay)
                        portsInitialized = true
                    }
                }
                val response = nativePortsCall(request)
                if (op == "create" && peerId != null) {
                    if (PortForwardingService.tracker.recordCreate(request, response, createGeneration)) {
                        ownedPortPeers.add(peerId)
                        PortForwardingService.sync(context)
                    }
                } else if (op == "close" && peerId != null) {
                    ownedPortPeers.remove(peerId)
                    if (PortForwardingService.tracker.recordClose(request)) {
                        PortForwardingService.sync(context)
                    }
                }
                response
            }.fold(
                { response -> call.resolve(JSObject().put("response", response)) },
                {
                    if (op == "create" && peerId != null) {
                        PortForwardingService.tracker.cancelCreate(peerId)
                    }
                    call.reject(it.message ?: "Failed to invoke port forwarding")
                },
            )
        }
    }

    @PluginMethod
    fun getInstallSource(call: PluginCall) {
        runCatching {
            val installer = context.packageManager.getInstallSourceInfo(context.packageName).installingPackageName
            call.resolve(JSObject().put("installerPackageName", installer))
        }.getOrElse { call.reject(it.message ?: "Failed to read install source") }
    }

    @PluginMethod
    fun getNetworkCost(call: PluginCall) {
        val manager = context.getSystemService(ConnectivityManager::class.java)
            ?: return call.reject("Network status unavailable")
        call.resolve(JSObject().put("metered", manager.isActiveNetworkMetered))
    }

    @PluginMethod
    fun openExternal(call: PluginCall) {
        val url = externalWebUrl(call.getString("url")) ?: return call.reject("Invalid external URL")
        val currentActivity = activity ?: return call.reject("Activity unavailable")
        if (PortForwardingService.tracker.recordOpenedExternalUrl(url)) {
            PortForwardingService.sync(context)
        }
        runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                putExtras(Bundle().apply { putBinder("android.support.customtabs.extra.SESSION", null) })
            }
            currentActivity.startActivity(intent)
        }.fold({ call.resolve() }, { call.reject(it.message ?: "Failed to open URL") })
    }

    @PluginMethod
    fun open(call: PluginCall) {
        val sessionId = callSessionId(call)
        mainHandler.post {
            val currentActivity = activity as? AppCompatActivity
                ?: return@post call.reject("Activity unavailable")
            runCatching {
                sessions.remove(sessionId)?.host?.prepareForExternalStop()
                lateinit var entry: AndroidViewerSession
                val host = RemoteDesktopHost(
                    activity = currentActivity,
                    sessionId = sessionId,
                    onToggleDrawer = { wantDrawer -> presentSession(entry, inDrawer = wantDrawer, animated = true) },
                    onDismissedToBackground = { notifyPresentationChanged(entry, "hidden") },
                )
                entry = AndroidViewerSession(sessionId, bridgeId, WeakReference(this), host)
                sessions[sessionId] = entry
                nativeStart(sessionId, this)
                presentSession(entry, inDrawer = false, animated = false)
            }.fold({ call.resolve() }, { call.reject(it.message ?: "Failed to open native desktop") })
        }
    }

    @PluginMethod
    fun present(call: PluginCall) {
        val sessionId = callSessionId(call)
        mainHandler.post {
            val entry = sessions[sessionId] ?: return@post call.reject("Viewer session not found")
            runCatching { presentSession(entry, inDrawer = false, animated = true) }
                .fold({ call.resolve() }, { call.reject(it.message ?: "Failed to present native desktop") })
        }
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val command = call.getString("command")?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing command payload")
        val sessionId = callSessionId(call)
        val ownerId = bridgeId
        mainHandler.post {
            val entry = sessions[sessionId]
            if (entry == null || entry.ownerBridgeId != ownerId) {
                return@post call.reject("Viewer session is no longer active in this window")
            }
            runCatching {
                entry.host.applyViewerCommand(JSONObject(command))
                nativeSendCommand(sessionId, command)
            }.fold({ call.resolve() }, { call.reject(it.message ?: "Failed to send command") })
        }
    }

    @PluginMethod
    fun close(call: PluginCall) {
        val sessionId = callSessionId(call)
        val ownerId = bridgeId
        mainHandler.post {
            val entry = sessions[sessionId]
            if (entry == null || entry.ownerBridgeId != ownerId) return@post call.resolve()
            sessions.remove(sessionId)
            retireSession(entry) { call.resolve() }
        }
    }

    @PluginMethod
    fun testNat(call: PluginCall) {
        val server = call.getString("server")?.takeIf { it.isNotEmpty() }
            ?: return call.reject("Missing STUN server")
        Thread {
            runCatching { JSObject(nativeTestNat(server)) }
                .fold(
                    { response ->
                        val error = response.getString("error")
                        if (!error.isNullOrEmpty()) call.reject(error)
                        else response.getJSObject("result")?.let(call::resolve) ?: call.reject("Missing NAT test result")
                    },
                    { call.reject(it.message ?: "Failed to test NAT") },
                )
        }.start()
    }

    @PluginMethod
    fun outlineAudioStatus(call: PluginCall) {
        val active = OutlineAudioCaptureService.isActive
        if (active) activeOutlinePlugin = WeakReference(this)
        call.resolve(JSObject().put("supported", true).put("active", active))
    }

    @PluginMethod
    fun startOutlineAudio(call: PluginCall) {
        activeOutlinePlugin = WeakReference(this)
        if (OutlineAudioCaptureService.isActive) {
            return call.resolve(JSObject().put("started", true))
        }
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            return requestPermissionForAlias("audio", call, "handleOutlineAudioPermission")
        }
        launchOutlineAudioProjectionPrompt(call)
    }

    @PluginMethod
    fun stopOutlineAudio(call: PluginCall) {
        OutlineAudioCaptureService.stop(context)
        call.resolve()
    }

    @PermissionCallback
    private fun handleOutlineAudioPermission(call: PluginCall) {
        if (getPermissionState("audio") != PermissionState.GRANTED) {
            return call.reject("Audio capture permission denied.", "permission-denied")
        }
        launchOutlineAudioProjectionPrompt(call)
    }

    private fun launchOutlineAudioProjectionPrompt(call: PluginCall) {
        val manager = activity?.getSystemService(MediaProjectionManager::class.java)
            ?: return call.reject("Screen capture service unavailable.", "unavailable")
        val intent = manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        startActivityForResult(call, intent, "handleOutlineAudioProjectionResult")
    }

    @ActivityCallback
    private fun handleOutlineAudioProjectionResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            return call.resolve(JSObject().put("started", false))
        }
        pendingOutlineStartCall = call
        runCatching {
            ContextCompat.startForegroundService(context, OutlineAudioCaptureService.createStartIntent(context, data))
        }.onFailure { err ->
            pendingOutlineStartCall = null
            call.reject(err.message ?: "Failed to start system audio capture", "unavailable")
        }
    }

    private fun emitOutlineSpectrum(sampleRate: Int, binsBase64: String) {
        notifyListeners("outlineAudioBands", JSObject().put("sampleRate", sampleRate).put("bins", binsBase64))
    }

    private fun emitOutlineStopped() {
        notifyListeners("outlineAudioStopped", JSObject())
    }

    override fun handleOnResume() {
        super.handleOnResume()
        val ownerId = bridgeId
        mainHandler.post {
            for (entry in sessions.values) {
                if (entry.ownerBridgeId == ownerId && entry.host.isAttached) entry.host.onHostResume()
            }
        }
    }

    override fun handleOnPause() {
        val ownerId = bridgeId
        mainHandler.post {
            speechInput?.pause()
            for (entry in sessions.values) {
                if (entry.ownerBridgeId == ownerId && entry.host.isAttached) entry.host.onHostPause()
            }
        }
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        liveBridges.remove(this)
        val ownerId = bridgeId
        mainHandler.post {
            speechInput?.dispose()
            (bridge?.webView as? DeskFleetWebView)?.apply {
                selectionMenuConfig = SelectionMenuConfig.DISABLED
                onSelectionMenuAction = null
            }
            val owned = sessions.values.filter { it.ownerBridgeId == ownerId }
            for (entry in owned) {
                if (sessions.remove(entry.sessionId, entry)) retireSession(entry)
            }
        }
        nativeFiles?.dispose()
        if (liveBridges.isEmpty()) {
            synchronized(portsLock) {
                if (portsInitialized) {
                    portsInitialized = false
                    runCatching { nativePortsCloseAll() }
                }
            }
            PortForwardingService.tracker.clear()
            PortForwardingService.sync(context)
            OutlineAudioCaptureService.stop(context)
        } else {
            for (peerId in ownedPortPeers) {
                runCatching { nativePortsCall(JSONObject().put("op", "close").put("peerId", peerId).toString()) }
            }
            if (PortForwardingService.tracker.removePeers(ownedPortPeers)) {
                PortForwardingService.sync(context)
            }
        }
        portsExecutor.shutdown()
        // Refuse new exports and drain without blocking the activity thread.
        // All map ownership transfers go through shareExportsLock helpers so
        // present/abort cannot claim the same session teardown is closing.
        for (session in takeShareExports()) {
            runCatching { session.output.close() }
            session.directory.deleteRecursively()
        }
        shareExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    private object PortsEventRelay {
        @Suppress("unused")
        fun onPortsEvent(payload: String) {
            val parsed = runCatching { JSONObject(payload) }.getOrNull()
            val kind = parsed?.optString("kind").orEmpty()
            val peerId = parsed?.optString("peerId")?.takeIf { it.isNotEmpty() }
            val trackerChanged = PortForwardingService.tracker.recordEvent(kind, peerId)
            if (kind == "serviceTimeout") {
                for (b in liveBridges) b.ownedPortPeers.clear()
            } else if (kind == "error" && peerId != null) {
                for (b in liveBridges) b.ownedPortPeers.remove(peerId)
            }
            if (trackerChanged) {
                appContext?.let { PortForwardingService.sync(it) }
            }
            for (b in liveBridges) b.onPortsEvent(payload)
        }
    }

    companion object {
        init {
            // The viewer and NSH share one native library and one set of runtime globals.
            System.loadLibrary("nsh")
        }

        private const val SESSION_WINDOW_CLASS = "ai.yetanother.deskfleet.SessionWindowActivity"
        private const val LAUNCHER_DEFAULT_ALIAS = "ai.yetanother.deskfleet.MainActivityDefault"
        private const val LAUNCHER_CHRISTMAS_ALIAS = "ai.yetanother.deskfleet.MainActivityChristmas"
        private const val EXTRA_SESSION_ID = "ai.yetanother.deskfleet.extra.SESSION_ID"
        private const val EXTRA_TEAM_ID = "ai.yetanother.deskfleet.extra.TEAM_ID"
        private const val EXTRA_MACHINE_ID = "ai.yetanother.deskfleet.extra.MACHINE_ID"
        private const val EXTRA_AUTH_RELAYED = "ai.yetanother.deskfleet.extra.AUTH_RELAYED"
        private const val SHARE_EXPORT_DIR = "deskfleet_share_export"
        internal const val ACTION_SAVE_SHARED_IMAGE = "io.github.yet_another_ai.deskfleet.action.SAVE_SHARED_IMAGE"
        internal const val EXTRA_SHARE_SOURCE_PATH = "sourcePath"
        internal const val EXTRA_SHARE_DISPLAY_NAME = "displayName"
        internal const val EXTRA_SHARE_MIME_TYPE = "mimeType"
        internal val savePhotoExecutor = Executors.newSingleThreadExecutor()
        private val liveBridges = CopyOnWriteArraySet<DeskFleetBridge>()
        private val portsLock = Any()
        private val mainHandler = Handler(Looper.getMainLooper())
        private val teardownExecutor = Executors.newSingleThreadExecutor()
        private val sessions = ConcurrentHashMap<String, AndroidViewerSession>()
        @Volatile private var appContext: Context? = null
        @Volatile private var portsInitialized = false

        // Activity results and service start commands both run on the main thread.
        private var pendingOutlineStartCall: PluginCall? = null

        @Volatile private var activeOutlinePlugin: WeakReference<DeskFleetBridge>? = null

        internal class AndroidViewerSession(
            val sessionId: String,
            val ownerBridgeId: UUID,
            val plugin: WeakReference<DeskFleetBridge>,
            val host: RemoteDesktopHost,
            var presentation: String = "hidden",
        )

        private fun callSessionId(call: PluginCall): String =
            call.getString("sessionId")?.takeIf { it.isNotEmpty() } ?: "default"

        private fun presentSession(entry: AndroidViewerSession, inDrawer: Boolean, animated: Boolean) {
            if (sessions[entry.sessionId] !== entry) return
            for (other in sessions.values) {
                if (other.sessionId != entry.sessionId && other.ownerBridgeId == entry.ownerBridgeId && other.host.isAttached) {
                    other.host.hideToBackground()
                    notifyPresentationChanged(other, "hidden")
                }
            }
            entry.host.present(inDrawer = inDrawer, animated = animated)
            notifyPresentationChanged(entry, if (inDrawer) "drawer" else "fullscreen")
        }

        private fun notifyPresentationChanged(entry: AndroidViewerSession, presentation: String) {
            if (entry.presentation == presentation) return
            entry.presentation = presentation
            emitViewerEvent(
                entry.sessionId,
                "{\"type\":\"presentationChanged\",\"presentation\":\"$presentation\"}",
            )
        }

        private fun emitViewerEvent(sessionId: String, payload: String) {
            val work: () -> Unit = {
                sessions[sessionId]?.plugin?.get()?.notifyListeners(
                    "viewerEvent",
                    JSObject().put("sessionId", sessionId).put("payload", payload),
                )
            }
            if (Looper.myLooper() == Looper.getMainLooper()) work() else mainHandler.post(work)
        }

        private fun retireSession(entry: AndroidViewerSession, onComplete: (() -> Unit)? = null) {
            entry.host.prepareForExternalStop()
            val id = entry.sessionId
            teardownExecutor.execute {
                runCatching { nativeStop(id) }
                if (onComplete != null) mainHandler.post(onComplete)
            }
        }

        internal fun completeOutlineAudioStart(started: Boolean, errorMessage: String?) {
            val call = pendingOutlineStartCall ?: return
            pendingOutlineStartCall = null
            if (started) call.resolve(JSObject().put("started", true))
            else call.reject(errorMessage ?: "Failed to start system audio capture", "unavailable")
        }

        internal fun onOutlineAudioSpectrum(sampleRate: Int, binsBase64: String) {
            if (liveBridges.isNotEmpty()) for (b in liveBridges) b.emitOutlineSpectrum(sampleRate, binsBase64)
            else activeOutlinePlugin?.get()?.emitOutlineSpectrum(sampleRate, binsBase64)
        }

        internal fun onPortForwardingTimeout() {
            PortForwardingService.tracker.drain()
            for (b in liveBridges) b.ownedPortPeers.clear()
            teardownExecutor.execute {
                synchronized(portsLock) {
                    if (portsInitialized) {
                        runCatching { nativePortsCloseAll() }
                    }
                }
            }
            val payload = buildServiceTimeoutEventJson()
            for (b in liveBridges) b.onPortsEvent(payload)
        }

        internal fun onOutlineAudioStopped() {
            if (liveBridges.isNotEmpty()) for (b in liveBridges) b.emitOutlineStopped()
            else activeOutlinePlugin?.get()?.emitOutlineStopped()
        }

        internal fun emitViewerAction(sessionId: String, event: JSONObject) {
            emitViewerEvent(sessionId, event.toString())
        }

        @JvmStatic external fun nativeStart(sessionId: String, callback: Any)
        @JvmStatic external fun nativeSendCommand(sessionId: String, commandJson: String)
        @JvmStatic external fun nativeStop(sessionId: String)
        @JvmStatic external fun nativeSurfaceCreated(sessionId: String, surface: Surface, width: Int, height: Int, surfaceId: Long)
        @JvmStatic external fun nativeSurfaceChanged(sessionId: String, width: Int, height: Int)
        @JvmStatic external fun nativeSurfaceDestroyed(sessionId: String, surfaceId: Long)
        @JvmStatic external fun nativePointer(sessionId: String, phase: Int, buttons: Int, x: Double, y: Double)
        @JvmStatic external fun nativeTouch(sessionId: String, kind: Int, x: Double, y: Double, dx: Double, dy: Double)
        @JvmStatic external fun nativeTouchFrame(
            sessionId: String,
            cancelled: Boolean, flags: Int, density: Double, count: Int,
            id0: Long, x0: Double, y0: Double,
            id1: Long, x1: Double, y1: Double,
            id2: Long, x2: Double, y2: Double,
        )
        @JvmStatic external fun nativeTouchReset(sessionId: String)
        @JvmStatic external fun nativePhysicalKeyCode(scan: Int): String?
        @JvmStatic external fun nativeInputSequence(sessionId: String, eventsJson: String)
        @JvmStatic external fun nativeControlsOwnFocus(handle: Long): Boolean
        @JvmStatic external fun nativeControlEffects(state: String, action: String): String
        @JvmStatic external fun nativeMountViewer(container: ViewGroup, keyboard: View, overlay: NshView): SurfaceView
        @JvmStatic external fun nativeControlsHit(handle: Long, x: Float, y: Float): Boolean
        @JvmStatic external fun nativeAttachControls(sessionId: String, view: NshView, callback: Any, stateJson: String): Long
        @JvmStatic external fun nativeUpdateControls(handle: Long, stateJson: String)
        @JvmStatic external fun nativeDetachControls(handle: Long)
        @JvmStatic external fun nativeTestNat(server: String): String
        @JvmStatic external fun nativePortsInit(callback: Any)
        @JvmStatic external fun nativePortsCall(requestJson: String): String
        @JvmStatic external fun nativePortsCloseAll()
    }
}

class SaveSharedImageReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != DeskFleetBridge.ACTION_SAVE_SHARED_IMAGE) return
        val sourcePath = intent.getStringExtra(DeskFleetBridge.EXTRA_SHARE_SOURCE_PATH) ?: return
        val displayName = intent.getStringExtra(DeskFleetBridge.EXTRA_SHARE_DISPLAY_NAME) ?: "image.png"
        val mimeType = intent.getStringExtra(DeskFleetBridge.EXTRA_SHARE_MIME_TYPE) ?: "image/png"
        val appContext = context.applicationContext
        val pending = goAsync()
        DeskFleetBridge.savePhotoExecutor.execute {
            val saved = runCatching {
                val exportRoot = File(appContext.cacheDir, "deskfleet_share_export").canonicalFile
                val sourceFile = File(sourcePath).canonicalFile
                require(sourceFile.path.startsWith(exportRoot.path + File.separator) && sourceFile.isFile) {
                    "Shared image is no longer available"
                }
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/DeskFleet")
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val resolver = appContext.contentResolver
                val itemUri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                    ?: error("Could not create MediaStore entry")
                try {
                    resolver.openOutputStream(itemUri)?.use { out ->
                        sourceFile.inputStream().use { input -> input.copyTo(out) }
                    } ?: error("Could not open MediaStore output stream")
                    values.clear()
                    values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                    resolver.update(itemUri, values, null, null)
                } catch (error: Exception) {
                    runCatching { resolver.delete(itemUri, null, null) }
                    throw error
                }
            }.isSuccess
            Handler(Looper.getMainLooper()).post {
                val messageRes = if (saved) R.string.deskfleet_saved_to_photos else R.string.deskfleet_save_to_photos_failed
                Toast.makeText(appContext, messageRes, Toast.LENGTH_SHORT).show()
                pending.finish()
            }
        }
    }
}
