package app.sparta.messenger

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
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

    @Volatile
    private var inActiveCall: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        AndromedaCallService.actionListener = { action ->
            runOnUiThread {
                dispatchCallActionToWebView(action)
            }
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

    override fun onResume() {
        super.onResume()
        activeWebView?.resumeTimers()
    }

    override fun onDestroy() {
        if (isFinishing) {
            AndromedaCallService.actionListener = null
            AndromedaCallService.stop(this)
        }
        super.onDestroy()
    }

    private fun dispatchCallActionToWebView(action: String) {
        val safeAction = JSONObject.quote(action)
        val js = "window.dispatchEvent(new CustomEvent('andromeda-android-call-action',{detail:{action:$safeAction}}));"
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
            if (error != null) {
                put("error", error)
            }
        }
        val js = "window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__ && window.__ANDROMEDA_ANDROID_UPDATE_PROGRESS__($payload);"
        runOnUiThread {
            activeWebView?.evaluateJavascript(js, null)
        }
    }

    private fun ensureNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            try {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { _ -> }
            } catch (_: Throwable) {
                // Игнорируем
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
        if (!file.exists()) return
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
        fun startOrUpdateCallService(
            title: String,
            subtitle: String,
            muted: Boolean,
            startedAtMs: Long,
        ) {
            inActiveCall = true
            runOnUiThread {
                ensureNotificationPermissionIfNeeded()
                AndromedaCallService.startOrUpdate(
                    this@MainActivity,
                    title,
                    subtitle,
                    muted,
                    startedAtMs
                )
            }
        }

        @JavascriptInterface
        fun stopCallService() {
            inActiveCall = false
            runOnUiThread {
                AndromedaCallService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun setScreenOrientation(mode: String) {
            runOnUiThread {
                applyScreenOrientation(mode)
            }
        }

        @JavascriptInterface
        fun downloadAndInstallApk(apkUrl: String, versionName: String) {
            AndromedaUpdater.downloadAndInstall(
                this@MainActivity,
                apkUrl,
                versionName
            ) { phase, percent, downloadedBytes, totalBytes, error ->
                emitUpdateProgressToWebView(phase, percent, downloadedBytes, totalBytes, error)
            }
        }

        @JavascriptInterface
        fun shareDiagnosticFile(filePath: String) {
            runOnUiThread {
                try {
                    shareFileViaSheet(filePath)
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            runOnUiThread {
                ensureNotificationPermissionIfNeeded()
            }
        }
    }
}
