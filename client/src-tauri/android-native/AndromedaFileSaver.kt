package app.sparta.messenger

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

/**
 * Потокобезопасное сохранение файлов и фотографий из WebView в публичное хранилище Android
 * через MediaStore API / Scoped Storage (Pictures/Andromeda для изображений, Downloads/Andromeda для файлов).
 * Все дисковые операции и декодирование выполняются строго в фоновом потоке (без блокировки UI).
 */
object AndromedaFileSaver {

    private data class ActiveTransfer(
        val transferId: String,
        val fileName: String,
        val mimeType: String,
        val tempFile: File,
        var failed: Boolean = false,
        var errorMessage: String? = null,
    )

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val transfers = ConcurrentHashMap<String, ActiveTransfer>()

    fun beginSave(
        context: Context,
        transferId: String,
        rawFileName: String,
        rawMimeType: String,
    ): Boolean {
        val safeId = transferId.trim()
        if (safeId.isEmpty()) return false

        val sanitizedName = sanitizeFileName(rawFileName)
        val normalizedMime = rawMimeType.trim().ifEmpty { guessMimeFromName(sanitizedName) }
        val tmpDir = File(context.applicationContext.cacheDir, "andromeda_downloads_tmp")
        if (!tmpDir.exists()) {
            tmpDir.mkdirs()
        }
        val tempFile = File(tmpDir, "tmp_${safeId.replace(Regex("[^a-zA-Z0-9_-]"), "_")}.bin")
        if (tempFile.exists()) {
            tempFile.delete()
        }

        val transfer = ActiveTransfer(
            transferId = safeId,
            fileName = sanitizedName,
            mimeType = normalizedMime,
            tempFile = tempFile,
        )
        transfers[safeId] = transfer
        return true
    }

    fun appendChunk(transferId: String, base64Chunk: String): Boolean {
        val transfer = transfers[transferId] ?: return false
        if (transfer.failed) return false

        ioExecutor.execute {
            if (transfer.failed) return@execute
            try {
                val decoded = Base64.decode(base64Chunk, Base64.DEFAULT)
                FileOutputStream(transfer.tempFile, true).use { fos ->
                    fos.write(decoded)
                }
            } catch (err: Throwable) {
                transfer.failed = true
                transfer.errorMessage = err.message ?: "Ошибка записи фрагмента файла"
            }
        }
        return true
    }

    fun cancelSave(transferId: String) {
        val transfer = transfers.remove(transferId) ?: return
        ioExecutor.execute {
            try {
                transfer.tempFile.delete()
            } catch (_: Throwable) {
                // Игнорируем
            }
        }
    }

    fun commitSave(
        context: Context,
        transferId: String,
        onResult: (transferId: String, ok: Boolean, savedLocation: String?, error: String?) -> Unit,
    ): Boolean {
        val transfer = transfers[transferId] ?: return false
        val appCtx = context.applicationContext

        ioExecutor.execute {
            transfers.remove(transferId)
            try {
                if (transfer.failed) {
                    cleanupTempFile(transfer.tempFile)
                    onResult(transferId, false, null, transfer.errorMessage ?: "Ошибка подготовки файла")
                    return@execute
                }
                if (!transfer.tempFile.exists() || transfer.tempFile.length() <= 0L) {
                    cleanupTempFile(transfer.tempFile)
                    onResult(transferId, false, null, "Файл пустой или не был передан")
                    return@execute
                }

                val isImage = transfer.mimeType.startsWith("image/", ignoreCase = true)
                val locationLabel = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    saveViaMediaStoreApi29(appCtx, transfer, isImage)
                } else {
                    saveViaLegacyPublicStorage(appCtx, transfer, isImage)
                }

                cleanupTempFile(transfer.tempFile)
                onResult(transferId, true, locationLabel, null)
            } catch (err: Throwable) {
                cleanupTempFile(transfer.tempFile)
                onResult(
                    transferId,
                    false,
                    null,
                    err.message ?: "Не удалось сохранить файл на устройство"
                )
            }
        }
        return true
    }

    private fun saveViaMediaStoreApi29(
        context: Context,
        transfer: ActiveTransfer,
        isImage: Boolean,
    ): String {
        val resolver = context.contentResolver
        val collection = if (isImage) {
            MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val relativeDir = if (isImage) {
            "${Environment.DIRECTORY_PICTURES}/Andromeda"
        } else {
            "${Environment.DIRECTORY_DOWNLOADS}/Andromeda"
        }

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, transfer.fileName)
            put(MediaStore.MediaColumns.MIME_TYPE, transfer.mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relativeDir)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val uri = resolver.insert(collection, values)
            ?: throw IllegalStateException("MediaStore не вернул URI для сохранения")

        try {
            resolver.openOutputStream(uri)?.use { out ->
                FileInputStream(transfer.tempFile).use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read == -1) break
                        out.write(buffer, 0, read)
                    }
                    out.flush()
                }
            } ?: throw IllegalStateException("Не удалось открыть поток записи MediaStore")

            val doneValues = ContentValues().apply {
                put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            resolver.update(uri, doneValues, null, null)
        } catch (err: Throwable) {
            try {
                resolver.delete(uri, null, null)
            } catch (_: Throwable) {
                // Игнорируем
            }
            throw err
        }

        return if (isImage) {
            "Галерея (Pictures/Andromeda)"
        } else {
            "Загрузки (Downloads/Andromeda)"
        }
    }

    @Suppress("DEPRECATION")
    private fun saveViaLegacyPublicStorage(
        context: Context,
        transfer: ActiveTransfer,
        isImage: Boolean,
    ): String {
        val baseDir = Environment.getExternalStoragePublicDirectory(
            if (isImage) Environment.DIRECTORY_PICTURES else Environment.DIRECTORY_DOWNLOADS
        )
        val targetDir = File(baseDir, "Andromeda")
        if (!targetDir.exists()) {
            targetDir.mkdirs()
        }

        var targetFile = File(targetDir, transfer.fileName)
        if (targetFile.exists()) {
            val dotIdx = transfer.fileName.lastIndexOf('.')
            val baseName = if (dotIdx > 0) transfer.fileName.substring(0, dotIdx) else transfer.fileName
            val ext = if (dotIdx > 0) transfer.fileName.substring(dotIdx) else ""
            var counter = 1
            while (targetFile.exists() && counter < 500) {
                targetFile = File(targetDir, "${baseName}_$counter$ext")
                counter += 1
            }
        }

        FileInputStream(transfer.tempFile).use { input ->
            FileOutputStream(targetFile).use { out ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read == -1) break
                    out.write(buffer, 0, read)
                }
                out.flush()
            }
        }

        try {
            MediaScannerConnection.scanFile(
                context,
                arrayOf(targetFile.absolutePath),
                arrayOf(transfer.mimeType),
                null
            )
        } catch (_: Throwable) {
            // Игнорируем ошибку индексации
        }

        return if (isImage) {
            "Галерея (Pictures/Andromeda)"
        } else {
            "Загрузки (Downloads/Andromeda)"
        }
    }

    private fun cleanupTempFile(file: File) {
        try {
            if (file.exists()) {
                file.delete()
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val trimmed = raw.trim().replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_")
        val safe = trimmed.take(120).trim('.').trim()
        return if (safe.isNotEmpty()) safe else "andromeda_file_${System.currentTimeMillis()}"
    }

    private fun guessMimeFromName(name: String): String {
        val lower = name.lowercase()
        return when {
            lower.endsWith(".png") -> "image/png"
            lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
            lower.endsWith(".webp") -> "image/webp"
            lower.endsWith(".gif") -> "image/gif"
            lower.endsWith(".mp4") -> "video/mp4"
            lower.endsWith(".pdf") -> "application/pdf"
            lower.endsWith(".zip") -> "application/zip"
            lower.endsWith(".txt") -> "text/plain"
            else -> "application/octet-stream"
        }
    }
}
