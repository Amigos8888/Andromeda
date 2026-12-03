package app.sparta.messenger

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File

class MainActivity : TauriActivity() {

    private var activeWebView: WebView? = null
    private var notificationPromptedOnLaunch = false
    private var pendingCallAction: String? = null
    private var pendingCallRoomId: String? = null
    private var pendingCallCallerPubkey: String? = null
    private var pendingCallPeerId: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        // Инициализируем потокобезопасный нативный логгер и пишем стартовый снимок устройства
        AndromedaNativeLogger.init(this)
        AndromedaNativeLogger.logStartupSnapshotOnce(this)

        // По умолчанию аппаратные кнопки громкости управляют основным мультимедиа-потоком
        volumeControlStream = AudioManager.STREAM_MUSIC

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        }

        // Передаём управление Nostr-соединением обратно WebView (останавливаем нативный фоновый наблюдатель)
        AndromedaCallService.setUiAttached(this, true)

        AndromedaCallService.actionListener = { action, roomId ->
            runOnUiThread {
                dispatchCallActionToWebView(action, roomId, null, null)
            }
        }
        AndromedaCallService.stateListener = { eventType, mode, detail ->
            runOnUiThread {
                dispatchServiceEventToWebView(eventType, mode, detail)
            }
        }

        handleIncomingCallIntent(intent)

        // На Android 13+ мягко запрашиваем разрешение на уведомления сразу после запуска
        window.decorView.post {
            if (!notificationPromptedOnLaunch) {
                notificationPromptedOnLaunch = true
                ensureNotificationPermissionIfNeeded()
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingCallIntent(intent)
    }

    private fun handleIncomingCallIntent(incoming: Intent?) {
        if (incoming?.action == AndromedaCallService.ACTION_OPEN_DM_CHAT) {
            val peerId = incoming.getStringExtra(AndromedaCallService.EXTRA_CHAT_PEER_ID)
            incoming.action = Intent.ACTION_MAIN
            if (!peerId.isNullOrBlank()) {
                pendingCallAction = "open_dm_chat"
                pendingCallRoomId = null
                pendingCallCallerPubkey = null
                pendingCallPeerId = peerId
                if (activeWebView != null) {
                    dispatchCallActionToWebView("open_dm_chat", null, null, peerId)
                }
            }
            return
        }

        if (incoming?.action != AndromedaCallService.ACTION_ANSWER_INCOMING_CALL) {
            return
        }
        val roomId = incoming.getStringExtra(AndromedaCallService.EXTRA_ROOM_ID)
        val callerName = incoming.getStringExtra(AndromedaCallService.EXTRA_CALLER_NAME)
        val callerPubkey = incoming.getStringExtra(AndromedaCallService.EXTRA_CALLER_PUBKEY)
        incoming.action = Intent.ACTION_MAIN

        AndromedaCallService.dismissIncomingCall(this)
        volumeControlStream = AudioManager.STREAM_VOICE_CALL

        // Переводим фоновую службу в режим in_call прямо из активной Activity (требование Android 14+)
        val callTitle = if (!callerName.isNullOrBlank()) {
            "Andromeda • $callerName"
        } else {
            "Andromeda • Идёт разговор"
        }
        AndromedaCallService.startOrUpdate(
            this,
            AndromedaCallService.MODE_IN_CALL,
            callTitle,
            "Микрофон активен • Свёрнутый режим",
            false,
            System.currentTimeMillis(),
            6,
            6
        )

        pendingCallAction = "answer_incoming_call"
        pendingCallRoomId = roomId
        pendingCallCallerPubkey = callerPubkey
        pendingCallPeerId = null
        AndromedaNativeLogger.logInfo(
            type = "ANDROID_INCOMING_CALL_HANDOFF",
            module = "MainActivity",
            fields = mapOf(
                "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                "coldStart" to (activeWebView == null),
                "hasCallerPubkey" to !callerPubkey.isNullOrBlank(),
            )
        )
        if (activeWebView != null) {
            dispatchCallActionToWebView("answer_incoming_call", roomId, callerPubkey, null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        activeWebView = webView
        webView.settings.mediaPlaybackRequiresUserGesture = false
        webView.settings.domStorageEnabled = true
        webView.addJavascriptInterface(AndromedaJsBridge(), "__ANDROMEDA_ANDROID__")
    }

    override fun onPause() {
        super.onPause()
        // Критично: WryActivity.onPause() вызывает mWebView.onPause(), что замораживает
        // WebSockets (6 Nostr-релеев), WebRTC-звук, RNNoise Worklet и микрофон в фоне.
        // Сразу возвращаем таймеры и движок WebView в активное состояние для бесшовной работы в фоне.
        activeWebView?.let { wv ->
            wv.onResume()
            wv.resumeTimers()
        }
    }

    override fun onStop() {
        super.onStop()
        activeWebView?.resumeTimers()
    }

    override fun onResume() {
        super.onResume()
        AndromedaCallService.setUiAttached(this, true)
        activeWebView?.resumeTimers()
        AndromedaUpdater.resumePendingInstallIfPermitted(this)
    }

    override fun onDestroy() {
        AndromedaSoundPlayer.stopLoop("all")
        AndromedaCallService.actionListener = null
        AndromedaCallService.stateListener = null
        activeWebView = null
        // НЕ останавливаем AndromedaCallService при закрытии UI: если пользователь авторизован,
        // передаём эстафету нативному NostrBackgroundWatcher для приёма входящих звонков и сообщений.
        if (BackgroundRelayConfig.load(this) != null) {
            AndromedaCallService.setUiAttached(this, false)
        }
        AndromedaNativeLogger.flushAsync()
        super.onDestroy()
    }

    private fun dispatchCallActionToWebView(
        action: String,
        roomId: String? = null,
        callerPubkey: String? = null,
        peerId: String? = null,
    ) {
        val payload = JSONObject().apply {
            put("action", action)
            if (!roomId.isNullOrBlank()) {
                put("roomId", roomId)
            }
            if (!callerPubkey.isNullOrBlank()) {
                put("callerPubkey", callerPubkey)
            }
            if (!peerId.isNullOrBlank()) {
                put("peerId", peerId)
            }
        }
        val js = "window.dispatchEvent(new CustomEvent('andromeda-android-call-action',{detail:$payload}));"
        activeWebView?.evaluateJavascript(js, null)
    }

    private fun dispatchServiceEventToWebView(
        eventType: String,
        mode: String,
        detail: String?,
    ) {
        val payload = JSONObject().apply {
            put("event", eventType)
            put("mode", mode)
            if (!detail.isNullOrBlank()) {
                put("detail", detail)
            }
        }
        val js = "window.dispatchEvent(new CustomEvent('andromeda-android-fg-service-event',{detail:$payload}));"
        activeWebView?.evaluateJavascript(js, null)
    }

    private fun emitUpdateProgressToWebView(
        phase: String,
        percent: Int,
        downloadedBytes: Long,
        totalBytes: Long,
        error: String?,
    ) {
        val payload = JSONObject().apply {
            put("phase", phase)
            put("percent", percent)
            put("downloadedBytes", downloadedBytes)
            put("totalBytes", totalBytes)
            if (!error.isNullOrBlank()) {
                put("error", error)
            }
        }
        val js = "window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__ && window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__($payload);"
        runOnUiThread {
            activeWebView?.evaluateJavascript(js, null)
        }
    }

    private fun emitReleaseCheckResultToWebView(
        requestId: String,
        result: JSONObject,
    ) {
        result.put("requestId", requestId)
        val js = "window.__ANDROMEDA_ANDROID_RELEASE_CHECK__ && window.__ANDROMEDA_ANDROID_RELEASE_CHECK__($result);"
        runOnUiThread {
            activeWebView?.evaluateJavascript(js, null)
        }
    }

    private fun emitFileSaveResultToWebView(
        transferId: String,
        ok: Boolean,
        savedLocation: String?,
        error: String?,
    ) {
        val payload = JSONObject().apply {
            put("transferId", transferId)
            put("ok", ok)
            if (!savedLocation.isNullOrBlank()) {
                put("savedLocation", savedLocation)
            }
            if (!error.isNullOrBlank()) {
                put("error", error)
            }
        }
        val js = "window.__ANDROMEDA_ANDROID_FILE_SAVE__ && window.__ANDROMEDA_ANDROID_FILE_SAVE__($payload);"
        runOnUiThread {
            activeWebView?.evaluateJavascript(js, null)
        }
    }

    private fun hasLegacyStoragePermission(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) return true
        return ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.WRITE_EXTERNAL_STORAGE
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun hasNotificationPermission(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    private fun ensureNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (hasNotificationPermission()) return
        try {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { granted ->
                AndromedaNativeLogger.logInfo(
                    type = "ANDROID_PERMISSION_RESULT",
                    module = "MainActivity",
                    fields = mapOf(
                        "permission" to "POST_NOTIFICATIONS",
                        "granted" to (granted == true),
                    )
                )
                if (granted != true) {
                    dispatchServiceEventToWebView(
                        "permission_denied",
                        AndromedaCallService.currentServiceMode,
                        "POST_NOTIFICATIONS"
                    )
                }
            }
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_PERMISSION_ERROR",
                module = "MainActivity",
                message = err.message ?: "POST_NOTIFICATIONS request failed",
                err = err,
                fields = mapOf("permission" to "POST_NOTIFICATIONS")
            )
            dispatchServiceEventToWebView(
                "error",
                AndromedaCallService.currentServiceMode,
                err.message ?: "POST_NOTIFICATIONS request failed"
            )
        }
    }

    private fun isBatteryOptimizationIgnored(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
        return try {
            pm.isIgnoringBatteryOptimizations(packageName)
        } catch (_: Throwable) {
            true
        }
    }

    @SuppressLint("BatteryLife")
    private fun openIgnoreBatteryOptimizationDialog(): Boolean {
        if (isBatteryOptimizationIgnored()) return true
        return try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
            true
        } catch (_: Throwable) {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                true
            } catch (_: Throwable) {
                false
            }
        }
    }

    private fun applyScreenOrientation(mode: String) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        when (mode) {
            "landscape" -> {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                controller.systemBarsBehavior =
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(WindowInsetsCompat.Type.systemBars())
            }
            "portrait" -> {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                controller.show(WindowInsetsCompat.Type.systemBars())
            }
            else -> {
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                controller.show(WindowInsetsCompat.Type.systemBars())
            }
        }
    }

    private fun shareFileViaSheet(filePath: String) {
        val file = File(filePath)
        if (!file.exists()) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_DIAGNOSTICS_SHARE_ERROR",
                module = "MainActivity",
                message = "BlackBox zip file does not exist for sharing",
                fields = mapOf("fileName" to file.name)
            )
            return
        }
        val uri = FileProvider.getUriForFile(
            this,
            "${packageName}.fileprovider",
            file
        )
        val shareIntent = Intent(Intent.ACTION_SEND).apply {
            type = "application/zip"
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, "Andromeda BlackBox Diagnostics")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivity(Intent.createChooser(shareIntent, "Отправить чёрный ящик Andromeda"))
    }

    private inner class AndromedaJsBridge {

        @JavascriptInterface
        fun isNativeAndroid(): Boolean = true

        @JavascriptInterface
        fun isForegroundServiceRunning(): Boolean = AndromedaCallService.isRunning

        @JavascriptInterface
        fun getForegroundServiceMode(): String = AndromedaCallService.currentServiceMode

        @JavascriptInterface
        fun isNotificationPermissionGranted(): Boolean = hasNotificationPermission()

        @JavascriptInterface
        fun requestNotificationPermission() {
            runOnUiThread {
                ensureNotificationPermissionIfNeeded()
            }
        }

        @JavascriptInterface
        fun isIgnoringBatteryOptimizations(): Boolean = isBatteryOptimizationIgnored()

        @JavascriptInterface
        fun requestIgnoreBatteryOptimizations(): Boolean {
            var launched = false
            runOnUiThread {
                launched = openIgnoreBatteryOptimizationDialog()
            }
            return launched || !isBatteryOptimizationIgnored()
        }

        @JavascriptInterface
        fun saveBackgroundRelayConfig(
            inboxTagHash: String,
            selfPubkey: String,
            userId: String,
            relaysJson: String,
            friendsJson: String,
            bootstrapKeyHex: String,
            convKeysJson: String,
            msgSoundsMuted: Boolean,
        ) {
            BackgroundRelayConfig.save(
                this@MainActivity,
                inboxTagHash,
                selfPubkey,
                userId,
                relaysJson,
                friendsJson,
                bootstrapKeyHex,
                convKeysJson,
                msgSoundsMuted
            )
        }

        @JavascriptInterface
        fun clearBackgroundRelayConfig() {
            BackgroundRelayConfig.clear(this@MainActivity)
        }

        @JavascriptInterface
        fun startOrUpdateForegroundService(
            mode: String,
            title: String,
            subtitle: String,
            muted: Boolean,
            startedAtMs: Long,
            connectedRelays: Int,
            totalRelays: Int,
        ): Boolean {
            runOnUiThread {
                volumeControlStream = if (mode == AndromedaCallService.MODE_IN_CALL) {
                    AudioManager.STREAM_VOICE_CALL
                } else {
                    AudioManager.STREAM_MUSIC
                }
                AndromedaCallService.startOrUpdate(
                    this@MainActivity,
                    mode,
                    title,
                    subtitle,
                    muted,
                    startedAtMs,
                    connectedRelays,
                    totalRelays
                )
            }
            return true
        }

        @JavascriptInterface
        fun stopForegroundService() {
            runOnUiThread {
                volumeControlStream = AudioManager.STREAM_MUSIC
                AndromedaCallService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun showIncomingCallNotification(
            roomId: String,
            callerName: String,
            subtitle: String,
            timeoutMs: Long,
        ): Boolean {
            runOnUiThread {
                AndromedaCallService.showIncomingCall(
                    this@MainActivity,
                    roomId,
                    callerName,
                    subtitle,
                    timeoutMs
                )
            }
            return true
        }

        @JavascriptInterface
        fun dismissIncomingCallNotification() {
            runOnUiThread {
                AndromedaCallService.dismissIncomingCall(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun showMessageNotification(
            peerId: String,
            senderName: String,
            bodyText: String,
            playSound: Boolean,
        ): Boolean {
            runOnUiThread {
                AndromedaCallService.showMessageNotification(
                    this@MainActivity,
                    peerId,
                    senderName,
                    bodyText,
                    playSound
                )
            }
            return true
        }

        @JavascriptInterface
        fun playNativeSound(soundKind: String, volumePercent: Int, inCall: Boolean) {
            AndromedaSoundPlayer.playOneShot(soundKind, volumePercent, inCall)
        }

        @JavascriptInterface
        fun startNativeLoop(soundKind: String, volumePercent: Int) {
            AndromedaSoundPlayer.startLoop(soundKind, volumePercent)
        }

        @JavascriptInterface
        fun stopNativeLoop(soundKind: String) {
            AndromedaSoundPlayer.stopLoop(soundKind)
        }

        @JavascriptInterface
        fun consumePendingCallAction(): String {
            val action = pendingCallAction ?: return ""
            val roomId = pendingCallRoomId
            val callerPubkey = pendingCallCallerPubkey
            val peerId = pendingCallPeerId
            pendingCallAction = null
            pendingCallRoomId = null
            pendingCallCallerPubkey = null
            pendingCallPeerId = null
            return JSONObject().apply {
                put("action", action)
                if (!roomId.isNullOrBlank()) {
                    put("roomId", roomId)
                }
                if (!callerPubkey.isNullOrBlank()) {
                    put("callerPubkey", callerPubkey)
                }
                if (!peerId.isNullOrBlank()) {
                    put("peerId", peerId)
                }
            }.toString()
        }

        @JavascriptInterface
        fun beginFileSave(
            transferId: String,
            fileName: String,
            mimeType: String,
        ): Boolean {
            if (!hasLegacyStoragePermission()) {
                AndromedaNativeLogger.logWarn(
                    type = "ANDROID_FILE_SAVE_ERROR",
                    module = "MainActivity",
                    anomaly = true,
                    fields = mapOf(
                        "reason" to "legacy_storage_permission_missing",
                        "sdkInt" to Build.VERSION.SDK_INT,
                    )
                )
                runOnUiThread {
                    try {
                        requestPermissions(arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE)) { _ -> }
                    } catch (err: Throwable) {
                        AndromedaNativeLogger.logError(
                            type = "ANDROID_STORAGE_PERMISSION_ERROR",
                            module = "MainActivity",
                            message = err.message ?: "Failed to request legacy storage permission",
                            err = err
                        )
                    }
                }
                return false
            }
            return AndromedaFileSaver.beginSave(
                this@MainActivity,
                transferId,
                fileName,
                mimeType
            )
        }

        @JavascriptInterface
        fun appendFileSaveChunk(transferId: String, base64Chunk: String): Boolean {
            return AndromedaFileSaver.appendChunk(transferId, base64Chunk)
        }

        @JavascriptInterface
        fun commitFileSave(transferId: String): Boolean {
            return AndromedaFileSaver.commitSave(
                this@MainActivity,
                transferId
            ) { id, ok, savedLocation, error ->
                emitFileSaveResultToWebView(id, ok, savedLocation, error)
            }
        }

        @JavascriptInterface
        fun cancelFileSave(transferId: String) {
            AndromedaFileSaver.cancelSave(transferId)
        }

        @JavascriptInterface
        fun setScreenOrientation(mode: String) {
            runOnUiThread {
                applyScreenOrientation(mode)
            }
        }

        @JavascriptInterface
        fun shareDiagnosticFile(filePath: String) {
            runOnUiThread {
                try {
                    shareFileViaSheet(filePath)
                } catch (err: Throwable) {
                    AndromedaNativeLogger.logError(
                        type = "ANDROID_DIAGNOSTICS_SHARE_ERROR",
                        module = "MainActivity",
                        message = err.message ?: "Failed to launch Android Share Sheet for BlackBox",
                        err = err
                    )
                }
            }
        }

        @JavascriptInterface
        fun getDeviceDiagnosticsSnapshot(): String {
            return try {
                AndromedaNativeLogger.collectDeviceSnapshot(this@MainActivity).toString()
            } catch (_: Throwable) {
                "{}"
            }
        }

        @JavascriptInterface
        fun flushNativeDiagnostics(): Boolean {
            AndromedaNativeLogger.init(this@MainActivity)
            return AndromedaNativeLogger.flushSync(1_500L)
        }

        @JavascriptInterface
        fun readRecentNativeDiagnostics(maxLines: Int): String {
            return try {
                val lines = AndromedaNativeLogger.readRecentLines(this@MainActivity, maxLines)
                lines.joinToString("\n")
            } catch (_: Throwable) {
                ""
            }
        }

        @JavascriptInterface
        fun canRequestPackageInstalls(): Boolean {
            return AndromedaUpdater.canRequestPackageInstalls(this@MainActivity)
        }

        @JavascriptInterface
        fun checkLatestReleaseAsync(requestId: String): Boolean {
            AndromedaUpdater.checkLatestRelease(this@MainActivity) { result ->
                emitReleaseCheckResultToWebView(requestId, result)
            }
            return true
        }

        @JavascriptInterface
        fun downloadAndInstallApk(apkUrl: String, versionName: String): Boolean {
            AndromedaUpdater.downloadAndInstall(
                this@MainActivity,
                apkUrl,
                versionName
            ) { phase, percent, downloadedBytes, totalBytes, error ->
                emitUpdateProgressToWebView(
                    phase,
                    percent,
                    downloadedBytes,
                    totalBytes,
                    error
                )
            }
            return true
        }

        @JavascriptInterface
        fun openExternalUrl(url: String): Boolean {
            val trimmed = url.trim()
            if (trimmed.isEmpty() || trimmed.length > 2048 || trimmed.contains('\r') || trimmed.contains('\n')) {
                return false
            }
            val lower = trimmed.lowercase()
            if (!lower.startsWith("https://") && !lower.startsWith("http://")) {
                return false
            }
            runOnUiThread {
                try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(trimmed)).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    startActivity(intent)
                } catch (err: Throwable) {
                    AndromedaNativeLogger.logError(
                        type = "ANDROID_OPEN_URL_ERROR",
                        module = "MainActivity",
                        message = err.message ?: "Failed to open external URL",
                        err = err
                    )
                }
            }
            return true
        }
    }
}
