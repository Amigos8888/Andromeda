package app.sparta.messenger

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Нативный OTA-загрузчик и установщик APK для Android:
 * скачивает релиз с GitHub Releases во временную директорию cacheDir/updates/
 * с прогрессом в процентах и запускает системный установщик поверх через FileProvider.
 */
object AndromedaUpdater {

    @Volatile
    private var downloading: Boolean = false

    fun downloadAndInstall(
        context: Context,
        apkUrl: String,
        versionName: String,
        onProgress: (phase: String, percent: Int, downloadedBytes: Long, totalBytes: Long, error: String?) -> Unit,
    ) {
        if (downloading) {
            onProgress("downloading", 0, 0L, 0L, null)
            return
        }
        downloading = true

        val appCtx = context.applicationContext
        val safeVersion = versionName.replace(Regex("[^0-9A-Za-z._-]"), "").ifEmpty { "latest" }

        Thread {
            var tmpFile: File? = null
            try {
                val updatesDir = File(appCtx.cacheDir, "updates").apply { mkdirs() }
                // Чистим старые APK перед загрузкой новой версии
                updatesDir.listFiles()?.forEach { old ->
                    if (old.isFile) {
                        old.delete()
                    }
                }

                val targetFile = File(updatesDir, "Andromeda-v$safeVersion.apk")
                tmpFile = File(updatesDir, "Andromeda-v$safeVersion.apk.tmp")

                onProgress("downloading", 0, 0L, 0L, null)

                val connection = openFollowingRedirects(apkUrl)
                val totalBytes = connection.contentLengthLong.coerceAtLeast(0L)
                var downloadedBytes = 0L
                var lastEmitPct = -1
                var lastEmitTs = 0L

                connection.inputStream.use { input ->
                    FileOutputStream(tmpFile).use { output ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read == -1) break
                            output.write(buffer, 0, read)
                            downloadedBytes += read

                            val now = System.currentTimeMillis()
                            val pct = if (totalBytes > 0L) {
                                ((downloadedBytes * 99L) / totalBytes).toInt().coerceIn(0, 99)
                            } else {
                                50
                            }
                            if (pct != lastEmitPct && (now - lastEmitTs >= 120L || pct >= 99)) {
                                lastEmitPct = pct
                                lastEmitTs = now
                                onProgress("downloading", pct, downloadedBytes, totalBytes, null)
                            }
                        }
                        output.fd.sync()
                    }
                }
                connection.disconnect()

                if (downloadedBytes < 500_000L) {
                    throw IllegalStateException("Загруженный APK повреждён или слишком мал ($downloadedBytes байт)")
                }

                if (targetFile.exists()) {
                    targetFile.delete()
                }
                if (!tmpFile.renameTo(targetFile)) {
                    tmpFile.copyTo(targetFile, overwrite = true)
                    tmpFile.delete()
                }

                onProgress("installing", 100, downloadedBytes, totalBytes.coerceAtLeast(downloadedBytes), null)
                launchInstaller(appCtx, targetFile, onProgress)
            } catch (err: Throwable) {
                tmpFile?.delete()
                onProgress("error", 0, 0L, 0L, err.message ?: "Не удалось загрузить обновление APK")
            } finally {
                downloading = false
            }
        }.apply {
            name = "andromeda-ota-apk"
            isDaemon = true
            start()
        }
    }

    private fun openFollowingRedirects(startUrl: String): HttpURLConnection {
        var currentUrl = startUrl
        for (hop in 0 until 8) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 30_000
                requestMethod = "GET"
                setRequestProperty("User-Agent", "Andromeda-Android-Updater")
                setRequestProperty("Accept", "application/octet-stream, application/vnd.android.package-archive, */*")
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) {
                    throw IllegalStateException("Сервер вернул пустой редирект ($code)")
                }
                currentUrl = URL(URL(currentUrl), location).toString()
                continue
            }
            if (code !in 200..299) {
                conn.disconnect()
                throw IllegalStateException("Ошибка загрузки APK: HTTP $code")
            }
            return conn
        }
        throw IllegalStateException("Слишком много перенаправлений при загрузке APK")
    }

    private fun launchInstaller(
        context: Context,
        apkFile: File,
        onProgress: (phase: String, percent: Int, downloadedBytes: Long, totalBytes: Long, error: String?) -> Unit,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !context.packageManager.canRequestPackageInstalls()
        ) {
            val permIntent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(permIntent)
            onProgress(
                "permission_required",
                100,
                apkFile.length(),
                apkFile.length(),
                "Разрешите установку обновлений для Andromeda в открывшихся настройках и нажмите «Установить» ещё раз."
            )
            return
        }

        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(installIntent)
    }
}
