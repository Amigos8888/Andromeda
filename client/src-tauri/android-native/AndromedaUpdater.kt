package app.sparta.messenger

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Нативный OTA-загрузчик и установщик APK для Android:
 * - Проверяет актуальный релиз без лимитов GitHub API (через прямой редирект
 *   `/releases/latest` и статический `latest.json` с `User-Agent: Andromeda-Updater`,
 *   оставляя `api.github.com` только как резервный fallback).
 * - Скачивает прямой `.apk`-файл (`browser_download_url`) во внутренний кэш `cacheDir/updates/`
 *   с потоковым отображением прогресса загрузки в UI.
 * - Проверяет целостность файла (минимальный размер и ZIP/APK-сигнатуру `PK\x03\x04`).
 * - Запрашивает разрешение `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` при необходимости
 *   и автоматически запускает установщик после возврата в приложение (`onResume`).
 * - Открывает системный установщик Android через `FileProvider` (`Intent.ACTION_VIEW` /
 *   `Intent.ACTION_INSTALL_PACKAGE` с MIME `application/vnd.android.package-archive` и флагом
 *   `FLAG_GRANT_READ_URI_PERMISSION`).
 */
object AndromedaUpdater {

    private const val APK_MIME_TYPE = "application/vnd.android.package-archive"
    private const val MIN_VALID_APK_BYTES = 500_000L
    private const val UPDATER_USER_AGENT = "Andromeda-Updater"
    private const val GITHUB_REPO_URL = "https://github.com/Amigos8888/Andromeda"
    private const val GITHUB_LATEST_REDIRECT_URL =
        "https://github.com/Amigos8888/Andromeda/releases/latest"
    private const val UNIFIED_OTA_MANIFEST_URL =
        "https://github.com/Amigos8888/Andromeda/releases/latest/download/latest.json"
    private const val GITHUB_RELEASES_API_LATEST =
        "https://api.github.com/repos/Amigos8888/Andromeda/releases/latest"

    @Volatile
    private var downloading: Boolean = false

    @Volatile
    private var pendingInstallApkPath: String? = null

    @Volatile
    private var pendingInstallVersion: String? = null

    @Volatile
    private var pendingProgressCallback:
        ((phase: String, percent: Int, downloadedBytes: Long, totalBytes: Long, error: String?) -> Unit)? =
        null

    fun canRequestPackageInstalls(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
        return try {
            context.applicationContext.packageManager.canRequestPackageInstalls()
        } catch (err: Throwable) {
            AndromedaNativeLogger.logWarn(
                type = "ANDROID_OTA_PERMISSION_CHECK_ERROR",
                module = "AndromedaUpdater",
                anomaly = true,
                fields = mapOf("error" to (err.message ?: err.javaClass.simpleName))
            )
            false
        }
    }

    /**
     * Вызывается из `MainActivity.onResume()`: если пользователь только что выдал
     * разрешение на установку из неизвестных источников, сразу запускает установку
     * уже скачанного APK без повторной загрузки.
     */
    fun resumePendingInstallIfPermitted(context: Context) {
        val path = pendingInstallApkPath ?: return
        val version = pendingInstallVersion ?: "latest"
        val callback = pendingProgressCallback ?: return
        if (!canRequestPackageInstalls(context)) {
            return
        }
        val apkFile = File(path)
        if (!isValidCachedApk(apkFile)) {
            pendingInstallApkPath = null
            pendingInstallVersion = null
            return
        }
        pendingInstallApkPath = null
        pendingInstallVersion = null
        try {
            val size = apkFile.length()
            callback("installing", 100, size, size, null)
            launchInstaller(context.applicationContext, apkFile, version, callback)
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_OTA_UPDATE_ERROR",
                module = "AndromedaUpdater",
                message = err.message ?: "Не удалось запустить установщик после выдачи разрешения",
                err = err,
                fields = mapOf(
                    "stage" to "resume_after_permission",
                    "targetVersion" to version,
                )
            )
            callback("error", 0, 0L, 0L, err.message ?: "Не удалось запустить установщик APK")
        }
    }

    fun downloadAndInstall(
        context: Context,
        apkUrl: String,
        versionName: String,
        onProgress: (phase: String, percent: Int, downloadedBytes: Long, totalBytes: Long, error: String?) -> Unit,
    ) {
        AndromedaNativeLogger.init(context)
        val trimmedUrl = apkUrl.trim()
        if (!trimmedUrl.startsWith("https://", ignoreCase = true)) {
            val errMsg = "Некорректная ссылка на APK-файл обновления"
            AndromedaNativeLogger.logError(
                type = "ANDROID_OTA_UPDATE_ERROR",
                module = "AndromedaUpdater",
                message = errMsg,
                fields = mapOf("stage" to "validate_url", "targetVersion" to versionName)
            )
            onProgress("error", 0, 0L, 0L, errMsg)
            return
        }

        if (downloading) {
            onProgress("downloading", 0, 0L, 0L, null)
            return
        }
        downloading = true
        pendingProgressCallback = onProgress

        val appCtx = context.applicationContext
        val safeVersion = versionName.replace(Regex("[^0-9A-Za-z._-]"), "").ifEmpty { "latest" }
        val urlHost = try {
            URL(trimmedUrl).host.orEmpty()
        } catch (_: Throwable) {
            "invalid_url"
        }

        AndromedaNativeLogger.logInfo(
            type = "ANDROID_OTA_UPDATE_STARTED",
            module = "AndromedaUpdater",
            fields = mapOf(
                "targetVersion" to safeVersion,
                "urlHost" to urlHost,
                "sdkInt" to Build.VERSION.SDK_INT,
            )
        )

        Thread {
            var tmpFile: File? = null
            var stage = "prepare"
            var downloadedBytes = 0L
            var totalBytes = 0L
            try {
                val updatesDir = File(appCtx.cacheDir, "updates").apply { mkdirs() }
                val targetFile = File(updatesDir, "Andromeda-v$safeVersion.apk")

                // Если именно эта версия уже скачана в кэш и валидна (например, после выдачи разрешения),
                // сразу запускаем системный установщик без повторного скачивания.
                if (isValidCachedApk(targetFile) && pendingInstallApkPath == targetFile.absolutePath) {
                    val cachedBytes = targetFile.length()
                    onProgress("installing", 100, cachedBytes, cachedBytes, null)
                    launchInstaller(appCtx, targetFile, safeVersion, onProgress)
                    return@Thread
                }

                // Очищаем устаревшие APK-файлы и незавершённые временные загрузки
                updatesDir.listFiles()?.forEach { old ->
                    if (old.isFile) {
                        old.delete()
                    }
                }
                pendingInstallApkPath = null
                pendingInstallVersion = null

                tmpFile = File(updatesDir, "Andromeda-v$safeVersion.apk.tmp")
                onProgress("downloading", 0, 0L, 0L, null)

                stage = "connect"
                val connection = openFollowingRedirects(trimmedUrl)
                try {
                    totalBytes = connection.contentLengthLong.coerceAtLeast(0L)
                    var lastEmitPct = -1
                    var lastEmitTs = 0L

                    stage = "download"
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
                                    // При chunked-передаче без Content-Length плавно отображаем прогресс до 95%
                                    (10 + (downloadedBytes / (512L * 1024L)).toInt() * 5).coerceIn(10, 95)
                                }
                                val shouldEmit = if (totalBytes > 0L) {
                                    pct != lastEmitPct && (now - lastEmitTs >= 120L || pct >= 99)
                                } else {
                                    now - lastEmitTs >= 250L
                                }
                                if (shouldEmit) {
                                    lastEmitPct = pct
                                    lastEmitTs = now
                                    onProgress("downloading", pct, downloadedBytes, totalBytes, null)
                                }
                            }
                            output.fd.sync()
                        }
                    }
                } finally {
                    connection.disconnect()
                }

                stage = "verify"
                if (!isValidCachedApk(tmpFile)) {
                    throw IllegalStateException(
                        "Загруженный APK повреждён или не является установочным пакетом ($downloadedBytes байт)"
                    )
                }

                stage = "finalize_file"
                if (targetFile.exists()) {
                    targetFile.delete()
                }
                if (!tmpFile.renameTo(targetFile)) {
                    tmpFile.copyTo(targetFile, overwrite = true)
                    tmpFile.delete()
                }

                stage = "launch_installer"
                val finalSize = targetFile.length().coerceAtLeast(downloadedBytes)
                onProgress("installing", 100, finalSize, totalBytes.coerceAtLeast(finalSize), null)
                launchInstaller(appCtx, targetFile, safeVersion, onProgress)
            } catch (err: Throwable) {
                tmpFile?.delete()
                AndromedaNativeLogger.logError(
                    type = "ANDROID_OTA_UPDATE_ERROR",
                    module = "AndromedaUpdater",
                    message = err.message ?: "Не удалось загрузить или установить обновление APK",
                    err = err,
                    fields = mapOf(
                        "stage" to stage,
                        "targetVersion" to safeVersion,
                        "urlHost" to urlHost,
                        "downloadedBytes" to downloadedBytes,
                        "totalBytes" to totalBytes,
                        "sdkInt" to Build.VERSION.SDK_INT,
                    )
                )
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

    private fun isValidCachedApk(file: File?): Boolean {
        if (file == null || !file.isFile || file.length() < MIN_VALID_APK_BYTES) {
            return false
        }
        return try {
            FileInputStream(file).use { fis ->
                val magic = ByteArray(4)
                val read = fis.read(magic)
                read == 4 &&
                    magic[0] == 0x50.toByte() &&
                    magic[1] == 0x4B.toByte() &&
                    magic[2] == 0x03.toByte() &&
                    magic[3] == 0x04.toByte()
            }
        } catch (err: Throwable) {
            AndromedaNativeLogger.logWarn(
                type = "ANDROID_OTA_VERIFY_ERROR",
                module = "AndromedaUpdater",
                anomaly = true,
                fields = mapOf("error" to (err.message ?: err.javaClass.simpleName))
            )
            false
        }
    }

    fun checkLatestRelease(
        context: Context,
        onResult: (JSONObject) -> Unit,
    ) {
        AndromedaNativeLogger.init(context)
        Thread {
            try {
                val resolved = resolveLatestReleaseWithoutApiLimits()
                onResult(resolved)
            } catch (err: Throwable) {
                AndromedaNativeLogger.logWarn(
                    type = "ANDROID_OTA_CHECK_ERROR",
                    module = "AndromedaUpdater",
                    anomaly = false,
                    fields = mapOf(
                        "error" to (err.message ?: err.javaClass.simpleName),
                    )
                )
                val out = JSONObject().apply {
                    put("ok", false)
                    put("error", err.message ?: "Не удалось проверить обновления")
                }
                onResult(out)
            }
        }.apply {
            name = "andromeda-ota-check"
            isDaemon = true
            start()
        }
    }

    private fun normalizeSemver(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        val cleaned = raw.trim().removePrefix("v").removePrefix("V")
            .substringBefore('?').substringBefore('#').substringBefore('/').trim()
        val match = Regex("^(\\d+\\.\\d+\\.\\d+)").find(cleaned) ?: return null
        return match.groupValues[1]
    }

    private fun extractVersionFromReleaseUrl(url: String?): String? {
        if (url.isNullOrBlank()) return null
        val idx = url.indexOf("/releases/tag/")
        if (idx < 0) return null
        return normalizeSemver(url.substring(idx + "/releases/tag/".length))
    }

    private fun buildDirectApkUrl(version: String): String =
        "$GITHUB_REPO_URL/releases/download/v$version/Andromeda-v$version.apk"

    private fun buildDirectDesktopUrl(version: String): String =
        "$GITHUB_REPO_URL/releases/download/v$version/Andromeda-v$version-setup.exe"

    private fun buildTagManifestUrl(version: String): String =
        "$GITHUB_REPO_URL/releases/download/v$version/latest.json"

    private fun resolveTagViaRedirect(): String? {
        val ts = System.currentTimeMillis()
        val startUrl = "$GITHUB_LATEST_REDIRECT_URL?t=$ts"
        for (method in listOf("HEAD", "GET")) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL(startUrl).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 10_000
                    readTimeout = 10_000
                    requestMethod = method
                    useCaches = false
                    setRequestProperty("User-Agent", UPDATER_USER_AGENT)
                    setRequestProperty("Cache-Control", "no-cache, no-store")
                    setRequestProperty("Pragma", "no-cache")
                }
                val code = conn.responseCode
                if (code in listOf(301, 302, 303, 307, 308)) {
                    val loc = conn.getHeaderField("Location")
                    val ver = extractVersionFromReleaseUrl(loc)
                    if (ver != null) return ver
                } else if (code in 200..299) {
                    val ver = extractVersionFromReleaseUrl(conn.url?.toString())
                    if (ver != null) return ver
                }
            } catch (_: Throwable) {
                // Попробуем следующий метод / шаг
            } finally {
                conn?.disconnect()
            }
        }
        return null
    }

    private fun fetchJsonFollowingRedirects(
        startUrl: String,
        acceptHeader: String,
    ): Pair<Int, String?> {
        var currentUrl = startUrl
        for (hop in 0 until 8) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 12_000
                readTimeout = 12_000
                requestMethod = "GET"
                useCaches = false
                setRequestProperty("User-Agent", UPDATER_USER_AGENT)
                setRequestProperty("Cache-Control", "no-cache, no-store")
                setRequestProperty("Pragma", "no-cache")
                setRequestProperty("Accept", acceptHeader)
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) {
                    return Pair(code, null)
                }
                currentUrl = URL(URL(currentUrl), location).toString()
                continue
            }
            val body = try {
                if (code in 200..299) {
                    conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                } else {
                    null
                }
            } finally {
                conn.disconnect()
            }
            return Pair(code, body)
        }
        return Pair(0, null)
    }

    private fun parseManifestJson(rawJson: String, source: String): JSONObject? {
        return try {
            val manifest = JSONObject(rawJson)
            val platforms = manifest.optJSONObject("platforms")
            val androidEntry = platforms?.optJSONObject("android-aarch64")
            val windowsEntry = platforms?.optJSONObject("windows-x86_64")
            val version = normalizeSemver(
                androidEntry?.optString("version")?.takeIf { it.isNotBlank() }
                    ?: manifest.optString("version")
            ) ?: return null
            val notes = manifest.optString("notes", "").trim()
            val apkUrl = androidEntry?.optString("url", "")
                ?.trim()
                ?.takeIf { it.startsWith("https://", ignoreCase = true) && it.contains(".apk", ignoreCase = true) }
                ?: buildDirectApkUrl(version)
            val apkSizeBytes = androidEntry?.optLong("size", 0L)?.coerceAtLeast(0L) ?: 0L
            val desktopUrl = windowsEntry?.optString("url", "")
                ?.trim()
                ?.takeIf { it.startsWith("https://", ignoreCase = true) }
                ?: buildDirectDesktopUrl(version)
            val apkName = apkUrl.substringAfterLast('/').substringBefore('?')
                .ifBlank { "Andromeda-v$version.apk" }
            JSONObject().apply {
                put("ok", true)
                put("source", source)
                put("version", version)
                put("notes", notes)
                put("apkUrl", apkUrl)
                put("apkName", apkName)
                put("apkSizeBytes", apkSizeBytes)
                put("desktopUrl", desktopUrl)
                put("releaseUrl", "$GITHUB_REPO_URL/releases/tag/v$version")
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun resolveLatestReleaseWithoutApiLimits(): JSONObject {
        val ts = System.currentTimeMillis()

        // 1) Прямой редирект `/releases/latest` (0 лимитов GitHub API) -> `latest.json` этого тега
        val redirectVersion = resolveTagViaRedirect()
        if (redirectVersion != null) {
            val (_, tagManifestBody) = fetchJsonFollowingRedirects(
                "${buildTagManifestUrl(redirectVersion)}?t=$ts",
                "application/json"
            )
            if (!tagManifestBody.isNullOrBlank()) {
                val parsed = parseManifestJson(tagManifestBody, "redirect_manifest")
                if (parsed != null) return parsed
            }
            return JSONObject().apply {
                put("ok", true)
                put("source", "redirect")
                put("version", redirectVersion)
                put("notes", "")
                put("apkUrl", buildDirectApkUrl(redirectVersion))
                put("apkName", "Andromeda-v$redirectVersion.apk")
                put("apkSizeBytes", 0L)
                put("desktopUrl", buildDirectDesktopUrl(redirectVersion))
                put("releaseUrl", "$GITHUB_REPO_URL/releases/tag/v$redirectVersion")
            }
        }

        // 2) Прямой статический манифест `/releases/latest/download/latest.json` (0 лимитов API)
        val (_, latestManifestBody) = fetchJsonFollowingRedirects(
            "$UNIFIED_OTA_MANIFEST_URL?t=$ts",
            "application/json"
        )
        if (!latestManifestBody.isNullOrBlank()) {
            val parsed = parseManifestJson(latestManifestBody, "manifest")
            if (parsed != null) return parsed
        }

        // 3) Резервный fallback на GitHub API с корректным `User-Agent: Andromeda-Updater`
        val (apiCode, apiBody) = fetchJsonFollowingRedirects(
            "$GITHUB_RELEASES_API_LATEST?t=$ts",
            "application/vnd.github+json"
        )
        if (apiCode in 200..299 && !apiBody.isNullOrBlank()) {
            val data = JSONObject(apiBody)
            val ver = normalizeSemver(data.optString("tag_name"))
            if (ver != null) {
                var apkUrl = buildDirectApkUrl(ver)
                var apkName = "Andromeda-v$ver.apk"
                var apkSize = 0L
                var desktopUrl = buildDirectDesktopUrl(ver)
                val assets = data.optJSONArray("assets")
                if (assets != null) {
                    for (i in 0 until assets.length()) {
                        val a = assets.optJSONObject(i) ?: continue
                        val name = a.optString("name", "")
                        val dl = a.optString("browser_download_url", "")
                        if (!dl.startsWith("https://", ignoreCase = true)) continue
                        if (name.endsWith(".apk", ignoreCase = true)) {
                            apkUrl = dl
                            apkName = name
                            apkSize = a.optLong("size", 0L).coerceAtLeast(0L)
                        } else if (name.endsWith(".exe", ignoreCase = true)) {
                            desktopUrl = dl
                        }
                    }
                }
                return JSONObject().apply {
                    put("ok", true)
                    put("source", "github_api_fallback")
                    put("version", ver)
                    put("notes", data.optString("body", "").trim())
                    put("apkUrl", apkUrl)
                    put("apkName", apkName)
                    put("apkSizeBytes", apkSize)
                    put("desktopUrl", desktopUrl)
                    put(
                        "releaseUrl",
                        data.optString("html_url", "")
                            .ifBlank { "$GITHUB_REPO_URL/releases/tag/v$ver" }
                    )
                }
            }
        }

        throw IllegalStateException(
            if (apiCode == 403 || apiCode == 429) {
                "Сервер обновлений временно недоступен, повторите попытку чуть позже"
            } else {
                "Не удалось связаться с GitHub для проверки обновлений"
            }
        )
    }

    private fun openFollowingRedirects(startUrl: String): HttpURLConnection {
        var currentUrl = startUrl
        for (hop in 0 until 8) {
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 30_000
                requestMethod = "GET"
                useCaches = false
                setRequestProperty("User-Agent", UPDATER_USER_AGENT)
                setRequestProperty("Cache-Control", "no-cache, no-store")
                setRequestProperty("Pragma", "no-cache")
                setRequestProperty(
                    "Accept",
                    "application/octet-stream, $APK_MIME_TYPE, */*"
                )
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

    @Suppress("DEPRECATION")
    private fun launchInstaller(
        context: Context,
        apkFile: File,
        targetVersion: String,
        onProgress: (phase: String, percent: Int, downloadedBytes: Long, totalBytes: Long, error: String?) -> Unit,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !canRequestPackageInstalls(context)
        ) {
            pendingInstallApkPath = apkFile.absolutePath
            pendingInstallVersion = targetVersion
            pendingProgressCallback = onProgress

            AndromedaNativeLogger.logWarn(
                type = "ANDROID_OTA_PERMISSION_REQUIRED",
                module = "AndromedaUpdater",
                anomaly = true,
                fields = mapOf(
                    "targetVersion" to targetVersion,
                    "apkBytes" to apkFile.length(),
                    "sdkInt" to Build.VERSION.SDK_INT,
                )
            )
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
                "Разрешите установку обновлений из этого источника в открывшихся настройках — после возврата установка продолжится автоматически."
            )
            return
        }

        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )

        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, APK_MIME_TYPE)
            clipData = ClipData.newRawUri("apk", apkUri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

        try {
            context.startActivity(viewIntent)
        } catch (viewErr: Throwable) {
            AndromedaNativeLogger.logWarn(
                type = "ANDROID_OTA_VIEW_INTENT_FALLBACK",
                module = "AndromedaUpdater",
                anomaly = false,
                fields = mapOf(
                    "targetVersion" to targetVersion,
                    "reason" to (viewErr.message ?: viewErr.javaClass.simpleName),
                )
            )
            val installIntent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
                data = apkUri
                clipData = ClipData.newRawUri("apk", apkUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                putExtra(Intent.EXTRA_NOT_UNKNOWN_SOURCE, true)
                putExtra(Intent.EXTRA_RETURN_RESULT, false)
            }
            context.startActivity(installIntent)
        }

        pendingInstallApkPath = null
        pendingInstallVersion = null
        AndromedaNativeLogger.logInfo(
            type = "ANDROID_OTA_INSTALLER_LAUNCHED",
            module = "AndromedaUpdater",
            fields = mapOf(
                "targetVersion" to targetVersion,
                "apkBytes" to apkFile.length(),
            )
        )
    }
}
