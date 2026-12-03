package app.sparta.messenger

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build

/**
 * Безопасный переход на официальную страницу релиза Andromeda на GitHub в системном браузере.
 * Не запрашивает REQUEST_INSTALL_PACKAGES и не выполняет встроенную установку APK из приложения,
 * что исключает ложные срабатывания Google Play Protect.
 */
object AndromedaUpdater {

    private const val RELEASES_BASE_URL = "https://github.com/Amigos8888/Andromeda/releases"

    fun openReleaseInBrowser(
        context: Context,
        releaseUrl: String,
        versionName: String,
    ): Boolean {
        AndromedaNativeLogger.init(context)
        val safeVersion = versionName.replace(Regex("[^0-9A-Za-z._-]"), "")
        val targetUrl = resolveSafeReleaseUrl(releaseUrl, safeVersion)

        return try {
            val browserIntent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(browserIntent)
            AndromedaNativeLogger.logInfo(
                type = "ANDROID_OTA_BROWSER_OPENED",
                module = "AndromedaUpdater",
                fields = mapOf(
                    "targetVersion" to safeVersion.ifEmpty { "latest" },
                    "sdkInt" to Build.VERSION.SDK_INT,
                )
            )
            true
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_OTA_UPDATE_ERROR",
                module = "AndromedaUpdater",
                message = err.message ?: "Не удалось открыть страницу обновления в браузере",
                err = err,
                fields = mapOf(
                    "stage" to "open_browser",
                    "targetVersion" to safeVersion.ifEmpty { "latest" },
                    "sdkInt" to Build.VERSION.SDK_INT,
                )
            )
            false
        }
    }

    private fun resolveSafeReleaseUrl(rawUrl: String, safeVersion: String): String {
        val trimmed = rawUrl.trim()
        val lower = trimmed.lowercase()
        if (lower.startsWith("https://github.com/amigos8888/andromeda/releases/") &&
            !lower.endsWith(".apk")
        ) {
            return trimmed
        }
        return if (safeVersion.isNotEmpty()) {
            "$RELEASES_BASE_URL/tag/v$safeVersion"
        } else {
            "$RELEASES_BASE_URL/latest"
        }
    }
}
