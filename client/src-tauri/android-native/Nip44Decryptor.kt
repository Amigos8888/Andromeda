package app.sparta.messenger

import android.util.Base64
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Чистая Kotlin-реализация дешифрования NIP-44 v2 (HKDF-SHA256 + HMAC-SHA256 + RFC 8439 ChaCha20)
 * без внешних Gradle-зависимостей (совместимо с Android API 24–37).
 * Используется фоновым наблюдателем NostrBackgroundWatcher для расшифровки входящих сообщений
 * при закрытом UI без хранения приватного ключа nsec.
 */
object Nip44Decryptor {

    fun hexToBytes(hex: String): ByteArray? {
        val clean = hex.trim()
        if (clean.length != 64) return null
        val out = ByteArray(32)
        for (i in 0 until 32) {
            val hi = Character.digit(clean[i * 2], 16)
            val lo = Character.digit(clean[i * 2 + 1], 16)
            if (hi == -1 || lo == -1) return null
            out[i] = ((hi shl 4) or lo).toByte()
        }
        return out
    }

    fun decrypt(payloadBase64: String, conversationKey: ByteArray): String? {
        if (conversationKey.size != 32) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "Invalid conversation key length",
                fields = mapOf("reason" to "invalid_key_length", "keyBytes" to conversationKey.size)
            )
            return null
        }
        if (payloadBase64.length < 132 || payloadBase64.startsWith("#")) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "Invalid NIP-44 payload format",
                fields = mapOf(
                    "reason" to "invalid_payload_format",
                    "payloadLen" to payloadBase64.length,
                    "hasHashPrefix" to payloadBase64.startsWith("#")
                )
            )
            return null
        }

        val data = try {
            Base64.decode(payloadBase64, Base64.DEFAULT)
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "Base64 decode failed",
                err = err,
                fields = mapOf("reason" to "base64_decode_failed", "payloadLen" to payloadBase64.length)
            )
            return null
        }
        if (data.size < 99) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "Decoded NIP-44 payload too short",
                fields = mapOf("reason" to "payload_too_short", "decodedLen" to data.size)
            )
            return null
        }
        val version = data[0].toInt() and 0xFF
        if (version != 2) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "Unsupported NIP-44 version",
                fields = mapOf("reason" to "unsupported_version", "version" to version)
            )
            return null
        }

        val nonce = data.copyOfRange(1, 33)
        val ciphertext = data.copyOfRange(33, data.size - 32)
        val mac = data.copyOfRange(data.size - 32, data.size)

        val okm = hkdfExpandSha256(conversationKey, nonce, 76)
        if (okm == null) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "HKDF-SHA256 expansion failed",
                fields = mapOf("reason" to "hkdf_failed")
            )
            return null
        }
        val chachaKey = okm.copyOfRange(0, 32)
        val chachaNonce = okm.copyOfRange(32, 44)
        val hmacKey = okm.copyOfRange(44, 76)

        val expectedMac = hmacSha256(hmacKey, nonce, ciphertext)
        if (expectedMac == null) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "HMAC-SHA256 calculation failed",
                fields = mapOf("reason" to "hmac_compute_failed")
            )
            return null
        }
        if (!MessageDigest.isEqual(expectedMac, mac)) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "NIP-44 MAC verification failed",
                fields = mapOf("reason" to "hmac_mismatch", "decodedLen" to data.size)
            )
            return null
        }

        val padded = chacha20Xor(chachaKey, chachaNonce, ciphertext, 0)
        val unpadded = unpadNip44(padded)
        if (unpadded == null) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_NIP44_DECRYPT_ERROR",
                module = "Nip44Decryptor",
                message = "NIP-44 unpad failed",
                fields = mapOf("reason" to "unpad_failed", "paddedLen" to padded.size)
            )
        }
        return unpadded
    }

    private fun hkdfExpandSha256(prk: ByteArray, info: ByteArray, length: Int): ByteArray? {
        val mac = try {
            Mac.getInstance("HmacSHA256").apply {
                init(SecretKeySpec(prk, "HmacSHA256"))
            }
        } catch (_: Throwable) {
            return null
        }

        val out = ByteArray(length)
        var prev = ByteArray(0)
        var offset = 0
        var counter: Byte = 1

        while (offset < length) {
            mac.reset()
            if (prev.isNotEmpty()) {
                mac.update(prev)
            }
            mac.update(info)
            mac.update(counter)
            prev = mac.doFinal()
            val copyLen = minOf(prev.size, length - offset)
            System.arraycopy(prev, 0, out, offset, copyLen)
            offset += copyLen
            counter = (counter + 1).toByte()
        }
        return out
    }

    private fun hmacSha256(key: ByteArray, part1: ByteArray, part2: ByteArray): ByteArray? {
        return try {
            val mac = Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(key, "HmacSHA256"))
            mac.update(part1)
            mac.update(part2)
            mac.doFinal()
        } catch (_: Throwable) {
            null
        }
    }

    private fun unpadNip44(padded: ByteArray): String? {
        if (padded.size < 34) return null
        val firstTwo = ((padded[0].toInt() and 0xFF) shl 8) or (padded[1].toInt() and 0xFF)
        val unpaddedLen: Int
        val prefixLen: Int
        if (firstTwo == 0) {
            if (padded.size < 6) return null
            unpaddedLen = ((padded[2].toInt() and 0xFF) shl 24) or
                ((padded[3].toInt() and 0xFF) shl 16) or
                ((padded[4].toInt() and 0xFF) shl 8) or
                (padded[5].toInt() and 0xFF)
            if (unpaddedLen < 65_536) return null
            prefixLen = 6
        } else {
            unpaddedLen = firstTwo
            prefixLen = 2
        }
        if (unpaddedLen < 1 || prefixLen + unpaddedLen > padded.size) {
            return null
        }
        return String(padded, prefixLen, unpaddedLen, Charsets.UTF_8)
    }

    private fun chacha20Xor(
        key: ByteArray,
        nonce: ByteArray,
        input: ByteArray,
        initialCounter: Int,
    ): ByteArray {
        val output = ByteArray(input.size)
        val state = IntArray(16)
        val working = IntArray(16)
        val keystream = ByteArray(64)

        // "expand 32-byte k"
        state[0] = 0x61707865
        state[1] = 0x3320646e
        state[2] = 0x79622d32
        state[3] = 0x6b206574
        for (i in 0 until 8) {
            state[4 + i] = readLittleEndianInt(key, i * 4)
        }
        state[13] = readLittleEndianInt(nonce, 0)
        state[14] = readLittleEndianInt(nonce, 4)
        state[15] = readLittleEndianInt(nonce, 8)

        var counter = initialCounter
        var offset = 0
        while (offset < input.size) {
            state[12] = counter
            System.arraycopy(state, 0, working, 0, 16)

            for (round in 0 until 10) {
                quarterRound(working, 0, 4, 8, 12)
                quarterRound(working, 1, 5, 9, 13)
                quarterRound(working, 2, 6, 10, 14)
                quarterRound(working, 3, 7, 11, 15)

                quarterRound(working, 0, 5, 10, 15)
                quarterRound(working, 1, 6, 11, 12)
                quarterRound(working, 2, 7, 8, 13)
                quarterRound(working, 3, 4, 9, 14)
            }

            for (i in 0 until 16) {
                writeLittleEndianInt(keystream, i * 4, working[i] + state[i])
            }

            val blockLen = minOf(64, input.size - offset)
            for (i in 0 until blockLen) {
                output[offset + i] = (input[offset + i].toInt() xor keystream[i].toInt()).toByte()
            }
            offset += blockLen
            counter += 1
        }
        return output
    }

    private fun quarterRound(x: IntArray, a: Int, b: Int, c: Int, d: Int) {
        x[a] += x[b]; x[d] = Integer.rotateLeft(x[d] xor x[a], 16)
        x[c] += x[d]; x[b] = Integer.rotateLeft(x[b] xor x[c], 12)
        x[a] += x[b]; x[d] = Integer.rotateLeft(x[d] xor x[a], 8)
        x[c] += x[d]; x[b] = Integer.rotateLeft(x[b] xor x[c], 7)
    }

    private fun readLittleEndianInt(src: ByteArray, offset: Int): Int {
        return (src[offset].toInt() and 0xFF) or
            ((src[offset + 1].toInt() and 0xFF) shl 8) or
            ((src[offset + 2].toInt() and 0xFF) shl 16) or
            ((src[offset + 3].toInt() and 0xFF) shl 24)
    }

    private fun writeLittleEndianInt(dst: ByteArray, offset: Int, value: Int) {
        dst[offset] = (value and 0xFF).toByte()
        dst[offset + 1] = ((value ushr 8) and 0xFF).toByte()
        dst[offset + 2] = ((value ushr 16) and 0xFF).toByte()
        dst[offset + 3] = ((value ushr 24) and 0xFF).toByte()
    }
}
