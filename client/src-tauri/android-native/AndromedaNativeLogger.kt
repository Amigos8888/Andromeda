package app.sparta.messenger

import android.Manifest
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.ArrayDeque
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Потокобезопасный асинхронный нативный JSONL-логгер Android для «Чёрного ящика» Andromeda.
 *
 * Ключевые свойства:
 * - Не блокирует UI-поток и не тратит батарею в простое (нет фонового поллинга: сброс буфера
 *   планируется однократно только при поступлении новых событий).
 * - Пишет в единую постоянную директорию `<filesDir>/diagnostics/` (`app_data_dir()/files/diagnostics/`),
 *   полностью совместимую с `diagnostics.rs` и `blackBox.ts`.
 * - Ротация файлов строго ограничена лимитом не более 5 файлов и не более 15 МБ суммарно
 *   (до 3 МБ на файл с автоматическим переключением сегмента).
 * - Многоуровневый скраббинг гарантирует отсутствие `nsec`, `conversationKey`, `bootstrapKey`,
 *   учётных данных и текстов переписок.
 */
object AndromedaNativeLogger {

    private const val DIAGNOSTICS_SUBDIR = "diagnostics"
    private const val FILE_PREFIX = "android-native-"
    private const val FILE_SUFFIX = ".jsonl"
    private const val VERSION_MARKER_FILE = "last_logged_version.txt"
    private const val MAX_NATIVE_FILES = 5
    private const val MAX_SINGLE_FILE_BYTES = 3L * 1024L * 1024L // 3 МБ на сегмент (5 x 3 МБ <= 15 МБ)
    private const val MAX_TOTAL_BYTES = 15L * 1024L * 1024L // не более 5 файлов и <= 15 МБ
    private const val MAX_QUEUE_CAPACITY = 256
    private const val BATCH_FLUSH_THRESHOLD = 16
    private const val NORMAL_FLUSH_DELAY_MS = 1_500L
    private const val ANOMALY_FLUSH_DELAY_MS = 350L
    private const val MAX_RECENT_MEMORY = 48
    private const val MAX_STRING_LEN = 400

    private val NSEC_REGEX = Regex("nsec1[0-9a-z]{20,}", RegexOption.IGNORE_CASE)
    private val SENSITIVE_KEY_REGEX = Regex(
        "(nsec|secret|password|credential|token|privatekey|convkey|conversationkey|bootstrapkey|sharedsecret|keyhex|chattext|messagebody|plaintext|bodytext|ciphertext|displaybody|rawtext)",
        RegexOption.IGNORE_CASE
    )
    private val HEX_64_REGEX = Regex("\\b[0-9a-fA-F]{64}\\b")

    @Volatile
    private var appContext: Context? = null

    private val startupSnapshotLogged = AtomicBoolean(false)
    private val versionSynced = AtomicBoolean(false)
    private val flushScheduled = AtomicBoolean(false)
    private val fileSegmentIndex = AtomicInteger(0)
    private val droppedCount = AtomicInteger(0)

    private val writeQueue = LinkedBlockingQueue<String>(MAX_QUEUE_CAPACITY)
    private val recentLock = Any()
    private val recentLines = ArrayDeque<String>(MAX_RECENT_MEMORY)

    private val fileWriteLock = Any()
    private var currentFile: File? = null
    private val sessionStamp: String = formatUtcStamp(System.currentTimeMillis())
    private val pid: Int = Process.myPid()

    private val writerExecutor: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "andromeda-native-log").apply {
            isDaemon = true
            priority = Thread.MIN_PRIORITY + 1
        }
    }

    fun init(context: Context?) {
        val ctx = context?.applicationContext ?: return
        if (appContext == null) {
            appContext = ctx
        }
        ensureVersionSync(ctx)
    }

    /**
     * Изолирует логи «Чёрного ящика» по текущей версии сборки:
     * - если `last_logged_version.txt` совпадает с текущей версией — логи сохраняются;
     * - если версия изменилась (обновление/откат) — полностью удаляет старые `.jsonl`/`.zip`
     *   и сбрасывает буферы памяти до записи новых событий.
     */
    private fun ensureVersionSync(ctx: Context) {
        if (versionSynced.get()) return
        val currentVersion = resolveAppVersion()
        if (currentVersion == "unknown") return
        val dir = resolveDiagnosticsDir(ctx) ?: return

        synchronized(fileWriteLock) {
            if (versionSynced.get()) return
            try {
                val marker = File(dir, VERSION_MARKER_FILE)
                val stored = if (marker.isFile) {
                    marker.readText(Charsets.UTF_8).trim()
                } else {
                    ""
                }

                if (stored != currentVersion) {
                    writeQueue.clear()
                    synchronized(recentLock) {
                        recentLines.clear()
                    }
                    droppedCount.set(0)
                    currentFile = null
                    fileSegmentIndex.set(0)
                    startupSnapshotLogged.set(false)

                    purgeFilesWithSuffix(dir, FILE_SUFFIX)
                    purgeFilesWithSuffix(File(ctx.cacheDir, DIAGNOSTICS_SUBDIR), FILE_SUFFIX)
                    purgeFilesWithSuffix(File(ctx.cacheDir, DIAGNOSTICS_SUBDIR), ".zip")
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                        purgeFilesWithSuffix(File(ctx.dataDir, DIAGNOSTICS_SUBDIR), FILE_SUFFIX)
                        try {
                            val dataCrash = File(ctx.dataDir, "crash.log")
                            if (dataCrash.isFile) dataCrash.delete()
                        } catch (_: Throwable) {
                            // Игнорируем
                        }
                    }
                    try {
                        val filesCrash = File(ctx.filesDir, "crash.log")
                        if (filesCrash.isFile) filesCrash.delete()
                    } catch (_: Throwable) {
                        // Игнорируем
                    }

                    val tmpMarker = File(dir, "$VERSION_MARKER_FILE.tmp")
                    tmpMarker.writeText(currentVersion, Charsets.UTF_8)
                    if (!tmpMarker.renameTo(marker)) {
                        marker.writeText(currentVersion, Charsets.UTF_8)
                        tmpMarker.delete()
                    }
                }
            } catch (_: Throwable) {
                // Ошибка синхронизации версии диагностики никогда не роняет приложение
            } finally {
                versionSynced.set(true)
            }
        }
    }

    private fun purgeFilesWithSuffix(dir: File, suffix: String) {
        try {
            if (!dir.isDirectory) return
            dir.listFiles { file ->
                file.isFile && file.name.endsWith(suffix, ignoreCase = true)
            }?.forEach { file ->
                try {
                    file.delete()
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
    }

    private fun matchesCurrentVersion(line: String, expectedVersion: String): Boolean {
        if (expectedVersion == "unknown") return true
        return try {
            JSONObject(line).optString("v", "") == expectedVersion
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Записывает стартовый снимок состояния устройства и разрешений один раз за жизненный цикл процесса.
     */
    fun logStartupSnapshotOnce(context: Context) {
        init(context)
        if (!startupSnapshotLogged.compareAndSet(false, true)) return
        try {
            val snapshot = collectDeviceSnapshot(context.applicationContext)
            logEvent(
                type = "ANDROID_DEVICE_SNAPSHOT",
                module = "System",
                level = "info",
                anomaly = false,
                fields = mapOf(
                    "manufacturer" to snapshot.optString("manufacturer"),
                    "brand" to snapshot.optString("brand"),
                    "model" to snapshot.optString("model"),
                    "device" to snapshot.optString("device"),
                    "abi" to snapshot.optString("abi"),
                    "androidVersion" to snapshot.optString("androidVersion"),
                    "sdkInt" to snapshot.optInt("sdkInt"),
                    "appVersionCode" to snapshot.optInt("appVersionCode"),
                    "permissions" to snapshot.optJSONObject("permissions"),
                )
            )
        } catch (_: Throwable) {
            // Диагностика никогда не должна влиять на запуск приложения
        }
    }

    /**
     * Собирает обезличенный снимок модели устройства, версии Android SDK и статуса ключевых разрешений.
     * Не содержит IMEI, серийных номеров, Android ID или персональных данных пользователя.
     */
    fun collectDeviceSnapshot(context: Context): JSONObject {
        val ctx = context.applicationContext
        val permissions = JSONObject()

        val hasRecordAudio = try {
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) ==
                PackageManager.PERMISSION_GRANTED
        } catch (_: Throwable) {
            false
        }

        val hasPostNotifications = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            try {
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) ==
                    PackageManager.PERMISSION_GRANTED
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }

        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val notificationsEnabled = try {
            nm?.areNotificationsEnabled() ?: false
        } catch (_: Throwable) {
            false
        }

        val fullScreenIntentAllowed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                nm?.canUseFullScreenIntent() ?: false
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }

        val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val ignoringBatteryOpt = try {
            pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: false
        } catch (_: Throwable) {
            false
        }
        val powerSaveMode = try {
            pm?.isPowerSaveMode ?: false
        } catch (_: Throwable) {
            false
        }

        val backgroundRestricted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                am?.isBackgroundRestricted ?: false
            } catch (_: Throwable) {
                false
            }
        } else {
            false
        }

        permissions.put("recordAudio", hasRecordAudio)
        permissions.put("postNotifications", hasPostNotifications)
        permissions.put("notificationsEnabled", notificationsEnabled)
        permissions.put("fullScreenIntent", fullScreenIntentAllowed)
        permissions.put("ignoringBatteryOptimizations", ignoringBatteryOpt)
        permissions.put("powerSaveMode", powerSaveMode)
        permissions.put("backgroundRestricted", backgroundRestricted)

        val primaryAbi = try {
            Build.SUPPORTED_ABIS?.firstOrNull().orEmpty().ifBlank { "unknown" }
        } catch (_: Throwable) {
            "unknown"
        }

        val webviewVersion = try {
            WebViewCompat.getCurrentWebViewPackage(ctx)?.versionName.orEmpty().trim()
        } catch (_: Throwable) {
            ""
        }

        return JSONObject().apply {
            put("manufacturer", (Build.MANUFACTURER ?: "unknown").trim().take(48))
            put("brand", (Build.BRAND ?: "unknown").trim().take(48))
            put("model", (Build.MODEL ?: "unknown").trim().take(64))
            put("device", (Build.DEVICE ?: "unknown").trim().take(48))
            put("abi", primaryAbi.take(32))
            put("androidVersion", (Build.VERSION.RELEASE ?: "unknown").trim().take(24))
            put("sdkInt", Build.VERSION.SDK_INT)
            put("appVersion", resolveAppVersion())
            put("appVersionCode", resolveAppVersionCode())
            if (webviewVersion.isNotEmpty()) {
                put("webviewVersion", webviewVersion.take(48))
            }
            put("permissions", permissions)
        }
    }

    fun maskId(raw: String?): String {
        val clean = raw?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        return if (clean.length <= 8) clean else clean.substring(0, 8)
    }

    fun logInfo(
        type: String,
        module: String,
        fields: Map<String, Any?> = emptyMap(),
    ) {
        logEvent(type = type, module = module, level = "info", anomaly = false, fields = fields)
    }

    fun logWarn(
        type: String,
        module: String,
        fields: Map<String, Any?> = emptyMap(),
        anomaly: Boolean = false,
    ) {
        logEvent(type = type, module = module, level = "warn", anomaly = anomaly, fields = fields)
    }

    fun logError(
        type: String,
        module: String,
        message: String,
        err: Throwable? = null,
        fields: Map<String, Any?> = emptyMap(),
    ) {
        val merged = LinkedHashMap<String, Any?>(fields.size + 3)
        merged["message"] = message
        if (err != null) {
            merged["exception"] = err.javaClass.simpleName
            val errMsg = err.message
            if (!errMsg.isNullOrBlank() && errMsg != message) {
                merged["exceptionMessage"] = errMsg
            }
        }
        merged.putAll(fields)
        logEvent(type = type, module = module, level = "error", anomaly = true, fields = merged)
    }

    fun logEvent(
        type: String,
        module: String,
        level: String = "info",
        anomaly: Boolean = false,
        fields: Map<String, Any?> = emptyMap(),
    ) {
        try {
            val entry = JSONObject()
            entry.put("type", sanitizeString(type, 64))
            entry.put("ts", formatIsoUtc(System.currentTimeMillis()))
            entry.put("v", resolveAppVersion())
            entry.put("os", "android")
            entry.put("source", "android_native")
            entry.put("module", sanitizeString(module, 48))
            entry.put("level", level)
            if (anomaly) {
                entry.put("ANOMALY", true)
            }

            for ((rawKey, rawValue) in fields) {
                val key = rawKey.trim()
                if (key.isEmpty() || key == "type" || key == "ts" || key == "v" || key == "os") {
                    continue
                }
                if (SENSITIVE_KEY_REGEX.containsMatchIn(key)) {
                    entry.put(key, "[REDACTED]")
                } else {
                    val safeVal = sanitizeAny(rawValue, 0)
                    if (safeVal != null) {
                        entry.put(key, safeVal)
                    }
                }
            }

            val line = scrubLine(entry.toString())
            synchronized(recentLock) {
                if (recentLines.size >= MAX_RECENT_MEMORY) {
                    recentLines.removeFirst()
                }
                recentLines.addLast(line)
            }

            if (!writeQueue.offer(line)) {
                writeQueue.poll()
                writeQueue.offer(line)
                droppedCount.incrementAndGet()
            }

            scheduleFlush(
                immediate = writeQueue.size >= BATCH_FLUSH_THRESHOLD,
                urgent = anomaly,
            )
        } catch (_: Throwable) {
            // Логгер никогда не должен ронять нативные модули
        }
    }

    /**
     * Запускает немедленный асинхронный сброс буфера на диск без блокировки вызывающего потока.
     */
    fun flushAsync() {
        scheduleFlush(immediate = true, urgent = true)
    }

    /**
     * Синхронно сбрасывает накопленную очередь на диск (вызывается перед экспортом «Чёрного ящика»
     * и при завершении Activity/Service).
     */
    fun flushSync(timeoutMs: Long = 1_500L): Boolean {
        return try {
            val future = writerExecutor.submit {
                drainQueueToDisk()
            }
            future.get(timeoutMs.coerceIn(100L, 5_000L), TimeUnit.MILLISECONDS)
            true
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Возвращает до `maxLines` последних JSONL-строк нативных логов (после сброса буфера),
     * с приоритетом свежих записей для включения в текстовый «Лог для ИИ».
     */
    fun readRecentLines(context: Context?, maxLines: Int = 25): List<String> {
        init(context)
        flushSync(1_000L)
        val limit = maxLines.coerceIn(1, 60)
        val currentVersion = resolveAppVersion()

        val memSnapshot: List<String> = synchronized(recentLock) {
            recentLines.filter { matchesCurrentVersion(it, currentVersion) }
        }
        if (memSnapshot.size >= limit) {
            return memSnapshot.takeLast(limit)
        }

        val diskLines = readTailFromDisk(limit, currentVersion)
        if (diskLines.isEmpty()) {
            return memSnapshot.takeLast(limit)
        }

        val merged = LinkedHashSet<String>(limit * 2)
        for (line in diskLines) {
            merged.add(line)
        }
        for (line in memSnapshot) {
            merged.add(line)
        }
        return merged.toList().takeLast(limit)
    }

    fun resolveDiagnosticsDir(context: Context? = appContext): File? {
        val ctx = context?.applicationContext ?: return null
        return try {
            val dir = File(ctx.filesDir, DIAGNOSTICS_SUBDIR)
            if (!dir.exists()) {
                dir.mkdirs()
            }
            if (dir.isDirectory) dir else null
        } catch (_: Throwable) {
            null
        }
    }

    private fun scheduleFlush(immediate: Boolean, urgent: Boolean) {
        if (immediate) {
            flushScheduled.set(false)
            try {
                writerExecutor.execute { drainQueueToDisk() }
            } catch (_: Throwable) {
                // Игнорируем
            }
            return
        }
        if (flushScheduled.compareAndSet(false, true)) {
            val delay = if (urgent) ANOMALY_FLUSH_DELAY_MS else NORMAL_FLUSH_DELAY_MS
            try {
                writerExecutor.schedule(
                    {
                        flushScheduled.set(false)
                        drainQueueToDisk()
                    },
                    delay,
                    TimeUnit.MILLISECONDS
                )
            } catch (_: Throwable) {
                flushScheduled.set(false)
            }
        }
    }

    private fun drainQueueToDisk() {
        val batch = ArrayList<String>(32)
        writeQueue.drainTo(batch, 128)
        if (batch.isEmpty()) return

        val dropped = droppedCount.getAndSet(0)
        if (dropped > 0) {
            val dropNotice = JSONObject().apply {
                put("type", "ANDROID_NATIVE_LOG_DROPPED")
                put("ts", formatIsoUtc(System.currentTimeMillis()))
                put("v", resolveAppVersion())
                put("os", "android")
                put("source", "android_native")
                put("module", "AndromedaNativeLogger")
                put("level", "warn")
                put("ANOMALY", true)
                put("droppedCount", dropped)
            }.toString()
            batch.add(dropNotice)
        }

        val dir = resolveDiagnosticsDir() ?: return
        synchronized(fileWriteLock) {
            try {
                val target = resolveWritableLogFile(dir)
                BufferedOutputStream(FileOutputStream(target, true), 8 * 1024).use { bos ->
                    for (line in batch) {
                        bos.write(line.toByteArray(Charsets.UTF_8))
                        bos.write('\n'.code)
                    }
                    bos.flush()
                }
                pruneNativeLogFiles(dir, target.name)
            } catch (_: Throwable) {
                // Не прерываем работу при ошибках файловой системы (например, нехватка места)
            }
        }

        if (writeQueue.isNotEmpty()) {
            scheduleFlush(
                immediate = writeQueue.size >= BATCH_FLUSH_THRESHOLD,
                urgent = false,
            )
        }
    }

    private fun resolveWritableLogFile(dir: File): File {
        val existing = currentFile
        if (existing != null && existing.parentFile == dir) {
            if (!existing.exists() || existing.length() < MAX_SINGLE_FILE_BYTES) {
                return existing
            }
            val nextSeg = fileSegmentIndex.incrementAndGet()
            val rotated = File(dir, "${FILE_PREFIX}${sessionStamp}-${pid}-${nextSeg}${FILE_SUFFIX}")
            currentFile = rotated
            return rotated
        }
        val initial = File(dir, "${FILE_PREFIX}${sessionStamp}-${pid}${FILE_SUFFIX}")
        currentFile = initial
        return initial
    }

    private fun pruneNativeLogFiles(dir: File, keepFileName: String) {
        val files = dir.listFiles { file ->
            file.isFile &&
                file.name.startsWith(FILE_PREFIX) &&
                file.name.endsWith(FILE_SUFFIX)
        } ?: return

        if (files.size <= 1) return

        val sorted = files.sortedBy { it.lastModified() }
        var totalBytes = sorted.sumOf { it.length() }
        var remainingCount = sorted.size

        for (file in sorted) {
            if (file.name == keepFileName) continue
            if (remainingCount > MAX_NATIVE_FILES || totalBytes > MAX_TOTAL_BYTES) {
                val sz = file.length()
                if (file.delete()) {
                    remainingCount -= 1
                    totalBytes = (totalBytes - sz).coerceAtLeast(0L)
                }
            } else {
                break
            }
        }
    }

    private fun readTailFromDisk(maxLines: Int, expectedVersion: String): List<String> {
        val dir = resolveDiagnosticsDir() ?: return emptyList()
        return synchronized(fileWriteLock) {
            try {
                val files = dir.listFiles { file ->
                    file.isFile &&
                        file.name.startsWith(FILE_PREFIX) &&
                        file.name.endsWith(FILE_SUFFIX)
                }?.sortedByDescending { it.lastModified() } ?: return emptyList()

                val latest = files.firstOrNull() ?: return emptyList()
                val ring = ArrayDeque<String>(maxLines + 1)
                latest.bufferedReader(Charsets.UTF_8).useLines { seq ->
                    for (raw in seq) {
                        val trimmed = raw.trim()
                        if (trimmed.isEmpty()) continue
                        if (!matchesCurrentVersion(trimmed, expectedVersion)) continue
                        if (ring.size >= maxLines) {
                            ring.removeFirst()
                        }
                        ring.addLast(scrubLine(trimmed))
                    }
                }
                ArrayList(ring)
            } catch (_: Throwable) {
                emptyList()
            }
        }
    }

    private fun sanitizeAny(value: Any?, depth: Int): Any? {
        if (value == null) return null
        if (depth > 4) return "[depth-limit]"
        return when (value) {
            is Boolean, is Int, is Long -> value
            is Double -> if (value.isFinite()) value else null
            is Float -> if (value.isFinite()) value.toDouble() else null
            is String -> sanitizeString(value, MAX_STRING_LEN)
            is JSONObject -> sanitizeJsonObject(value, depth + 1)
            is JSONArray -> sanitizeJsonArray(value, depth + 1)
            is Map<*, *> -> {
                val obj = JSONObject()
                for ((k, v) in value) {
                    val key = k?.toString()?.trim().orEmpty()
                    if (key.isEmpty()) continue
                    if (SENSITIVE_KEY_REGEX.containsMatchIn(key)) {
                        obj.put(key, "[REDACTED]")
                    } else {
                        val sv = sanitizeAny(v, depth + 1)
                        if (sv != null) obj.put(key, sv)
                    }
                }
                obj
            }
            is Collection<*> -> {
                val arr = JSONArray()
                var count = 0
                for (item in value) {
                    if (count >= 24) break
                    val sv = sanitizeAny(item, depth + 1)
                    if (sv != null) arr.put(sv)
                    count += 1
                }
                arr
            }
            else -> sanitizeString(value.toString(), MAX_STRING_LEN)
        }
    }

    private fun sanitizeJsonObject(src: JSONObject, depth: Int): JSONObject {
        val out = JSONObject()
        val keys = src.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (SENSITIVE_KEY_REGEX.containsMatchIn(key)) {
                out.put(key, "[REDACTED]")
            } else {
                val v = sanitizeAny(src.opt(key), depth)
                if (v != null) out.put(key, v)
            }
        }
        return out
    }

    private fun sanitizeJsonArray(src: JSONArray, depth: Int): JSONArray {
        val out = JSONArray()
        val limit = minOf(src.length(), 24)
        for (i in 0 until limit) {
            val v = sanitizeAny(src.opt(i), depth)
            if (v != null) out.put(v)
        }
        return out
    }

    private fun sanitizeString(raw: String, maxLen: Int): String {
        val singleLine = raw
            .replace('\r', ' ')
            .replace('\n', ' ')
            .trim()
        val noNsec = NSEC_REGEX.replace(singleLine, "[REDACTED_NSEC]")
        val noHexKey = HEX_64_REGEX.replace(noNsec, "[REDACTED_HEX64]")
        return if (noHexKey.length > maxLen) noHexKey.substring(0, maxLen) else noHexKey
    }

    private fun scrubLine(rawLine: String): String {
        return NSEC_REGEX
            .replace(rawLine.replace('\r', ' ').replace('\n', ' '), "[REDACTED_NSEC]")
    }

    private fun resolveAppVersion(): String {
        return try {
            BuildConfig.VERSION_NAME.ifBlank { "unknown" }
        } catch (_: Throwable) {
            "unknown"
        }
    }

    private fun resolveAppVersionCode(): Int {
        return try {
            BuildConfig.VERSION_CODE
        } catch (_: Throwable) {
            0
        }
    }

    private fun formatIsoUtc(millis: Long): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date(millis))
    }

    private fun formatUtcStamp(millis: Long): String {
        val sdf = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date(millis))
    }
}
