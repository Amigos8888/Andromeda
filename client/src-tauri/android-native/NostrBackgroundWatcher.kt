package app.sparta.messenger

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URI
import java.security.KeyStore
import java.security.SecureRandom
import java.util.Collections
import java.util.LinkedHashSet
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Конфигурация фонового Nostr-наблюдателя (БЕЗ хранения приватного ключа nsec):
 * хранится в SharedPreferences; парные ключи NIP-44 друзей дополнительно шифруются
 * через аппаратный AndroidKeyStore (AES/GCM/NoPadding), чтобы фоновый сервис мог
 * расшифровывать входящие текстовые уведомления даже при выгруженном UI.
 */
data class BackgroundRelayConfig(
    val inboxTagHash: String,
    val selfPubkey: String,
    val userId: String,
    val relays: List<String>,
    val friendNamesByPubkey: Map<String, String>,
    val friendConvKeysByPubkey: Map<String, String>,
    val bootstrapKeyHex: String,
    val msgSoundsMuted: Boolean,
) {
    companion object {
        private const val PREFS_NAME = "andromeda_bg_prefs"
        private const val KEY_INBOX_HASH = "inbox_tag_hash"
        private const val KEY_SELF_PUBKEY = "self_pubkey"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_RELAYS_JSON = "relays_json"
        private const val KEY_FRIENDS_JSON = "friends_json"
        private const val KEY_CONV_KEYS_ENC = "conv_keys_enc_v1"
        private const val KEY_MSG_SOUNDS_MUTED = "msg_sounds_muted"
        private const val KEYSTORE_ALIAS = "andromeda_bg_conv_keys_v1"

        private fun getOrCreateKeystoreKey(): SecretKey? {
            return try {
                val ks = KeyStore.getInstance("AndroidKeyStore")
                ks.load(null)
                val existing = ks.getKey(KEYSTORE_ALIAS, null) as? SecretKey
                if (existing != null) return existing

                val keyGen = KeyGenerator.getInstance(
                    KeyProperties.KEY_ALGORITHM_AES,
                    "AndroidKeyStore"
                )
                val spec = KeyGenParameterSpec.Builder(
                    KEYSTORE_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build()
                keyGen.init(spec)
                keyGen.generateKey()
            } catch (err: Throwable) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_KEYSTORE_ERROR",
                    module = "BackgroundRelayConfig",
                    message = err.message ?: "Failed to access or create AndroidKeyStore key",
                    err = err,
                    fields = mapOf("op" to "get_or_create_key", "sdkInt" to Build.VERSION.SDK_INT)
                )
                null
            }
        }

        private fun encryptKeyBundle(plaintext: String): String? {
            val key = getOrCreateKeystoreKey() ?: return null
            return try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, key)
                val iv = cipher.iv
                val ct = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
                val combined = ByteArray(1 + iv.size + ct.size)
                combined[0] = iv.size.toByte()
                System.arraycopy(iv, 0, combined, 1, iv.size)
                System.arraycopy(ct, 0, combined, 1 + iv.size, ct.size)
                Base64.encodeToString(combined, Base64.NO_WRAP)
            } catch (err: Throwable) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_KEYSTORE_ERROR",
                    module = "BackgroundRelayConfig",
                    message = err.message ?: "Failed to encrypt key bundle with AndroidKeyStore",
                    err = err,
                    fields = mapOf("op" to "encrypt_key_bundle")
                )
                null
            }
        }

        private fun decryptKeyBundle(encoded: String): String? {
            val key = getOrCreateKeystoreKey() ?: return null
            return try {
                val combined = Base64.decode(encoded, Base64.DEFAULT)
                if (combined.size < 16) {
                    AndromedaNativeLogger.logError(
                        type = "ANDROID_KEYSTORE_ERROR",
                        module = "BackgroundRelayConfig",
                        message = "Encrypted key bundle is truncated",
                        fields = mapOf("op" to "decrypt_key_bundle", "reason" to "bundle_too_short", "bytes" to combined.size)
                    )
                    return null
                }
                val ivLen = combined[0].toInt() and 0xFF
                if (ivLen < 12 || 1 + ivLen >= combined.size) {
                    AndromedaNativeLogger.logError(
                        type = "ANDROID_KEYSTORE_ERROR",
                        module = "BackgroundRelayConfig",
                        message = "Encrypted key bundle has invalid IV length",
                        fields = mapOf("op" to "decrypt_key_bundle", "reason" to "invalid_iv_len", "ivLen" to ivLen)
                    )
                    return null
                }
                val iv = combined.copyOfRange(1, 1 + ivLen)
                val ct = combined.copyOfRange(1 + ivLen, combined.size)
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
                String(cipher.doFinal(ct), Charsets.UTF_8)
            } catch (err: Throwable) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_KEYSTORE_ERROR",
                    module = "BackgroundRelayConfig",
                    message = err.message ?: "Failed to decrypt key bundle from AndroidKeyStore",
                    err = err,
                    fields = mapOf("op" to "decrypt_key_bundle")
                )
                null
            }
        }

        fun save(
            context: Context,
            inboxTagHash: String,
            selfPubkey: String,
            userId: String,
            relaysJson: String,
            friendsJson: String,
            bootstrapKeyHex: String,
            convKeysJson: String,
            msgSoundsMuted: Boolean,
        ) {
            AndromedaNativeLogger.init(context)
            if (inboxTagHash.isBlank() || selfPubkey.isBlank()) return
            val bundleObj = JSONObject().apply {
                put("bootstrapKeyHex", bootstrapKeyHex.trim().lowercase())
                put("convKeysJson", convKeysJson)
            }.toString()
            val encryptedBundle = encryptKeyBundle(bundleObj)
            if (encryptedBundle == null) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_KEYSTORE_ERROR",
                    module = "BackgroundRelayConfig",
                    message = "Skipped saving encrypted conversation keys due to KeyStore failure",
                    fields = mapOf("op" to "save_config")
                )
            }

            val editor = context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_INBOX_HASH, inboxTagHash.trim())
                .putString(KEY_SELF_PUBKEY, selfPubkey.trim().lowercase())
                .putString(KEY_USER_ID, userId.trim())
                .putString(KEY_RELAYS_JSON, relaysJson)
                .putString(KEY_FRIENDS_JSON, friendsJson)
                .putBoolean(KEY_MSG_SOUNDS_MUTED, msgSoundsMuted)

            if (encryptedBundle != null) {
                editor.putString(KEY_CONV_KEYS_ENC, encryptedBundle)
            }
            editor.apply()
        }

        fun clear(context: Context) {
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .clear()
                .apply()
        }

        fun load(context: Context): BackgroundRelayConfig? {
            AndromedaNativeLogger.init(context)
            val prefs = context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val inboxHash = prefs.getString(KEY_INBOX_HASH, null)?.trim().orEmpty()
            val selfPubkey = prefs.getString(KEY_SELF_PUBKEY, null)?.trim()?.lowercase().orEmpty()
            val userId = prefs.getString(KEY_USER_ID, null)?.trim().orEmpty()
            if (inboxHash.length < 32 || selfPubkey.length != 64) {
                return null
            }

            val relays = mutableListOf<String>()
            val rawRelays = prefs.getString(KEY_RELAYS_JSON, null)
            if (!rawRelays.isNullOrBlank()) {
                try {
                    val arr = JSONArray(rawRelays)
                    for (i in 0 until arr.length()) {
                        val url = arr.optString(i).trim()
                        if (url.startsWith("wss://") || url.startsWith("ws://")) {
                            relays.add(url)
                        }
                    }
                } catch (_: Throwable) {
                    // Используем дефолтный список ниже
                }
            }
            if (relays.isEmpty()) {
                relays.addAll(
                    listOf(
                        "wss://nostr.mom",
                        "wss://nos.lol",
                        "wss://relay.angor.io",
                        "wss://relay.nostr.net",
                        "wss://nostr.bitcoiner.social",
                        "wss://offchain.pub",
                    )
                )
            }

            val friendNames = mutableMapOf<String, String>()
            val rawFriends = prefs.getString(KEY_FRIENDS_JSON, null)
            if (!rawFriends.isNullOrBlank()) {
                try {
                    val obj = JSONObject(rawFriends)
                    val keys = obj.keys()
                    while (keys.hasNext()) {
                        val pk = keys.next().trim().lowercase()
                        val name = obj.optString(pk).trim()
                        if (pk.length == 64 && name.isNotEmpty()) {
                            friendNames[pk] = name
                        }
                    }
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }

            val convKeys = mutableMapOf<String, String>()
            var bootstrapKeyHex = ""
            val encBundle = prefs.getString(KEY_CONV_KEYS_ENC, null)
            if (!encBundle.isNullOrBlank()) {
                val decrypted = decryptKeyBundle(encBundle)
                if (!decrypted.isNullOrBlank()) {
                    try {
                        val root = JSONObject(decrypted)
                        bootstrapKeyHex = root.optString("bootstrapKeyHex").trim().lowercase()
                        val ckStr = root.optString("convKeysJson")
                        if (ckStr.isNotBlank()) {
                            val ckObj = JSONObject(ckStr)
                            val keys = ckObj.keys()
                            while (keys.hasNext()) {
                                val pk = keys.next().trim().lowercase()
                                val keyHex = ckObj.optString(pk).trim().lowercase()
                                if (pk.length == 64 && keyHex.length == 64) {
                                    convKeys[pk] = keyHex
                                }
                            }
                        }
                    } catch (err: Throwable) {
                        AndromedaNativeLogger.logError(
                            type = "ANDROID_KEYSTORE_ERROR",
                            module = "BackgroundRelayConfig",
                            message = err.message ?: "Failed to parse decrypted conversation keys bundle",
                            err = err,
                            fields = mapOf("op" to "parse_key_bundle")
                        )
                    }
                }
            }

            return BackgroundRelayConfig(
                inboxTagHash = inboxHash,
                selfPubkey = selfPubkey,
                userId = userId,
                relays = relays.distinct().take(8),
                friendNamesByPubkey = friendNames,
                friendConvKeysByPubkey = convKeys,
                bootstrapKeyHex = bootstrapKeyHex,
                msgSoundsMuted = prefs.getBoolean(KEY_MSG_SOUNDS_MUTED, false),
            )
        }
    }
}

/**
 * Автономный нативный Kotlin WebSocket-наблюдатель Nostr (RFC 6455 поверх TLS SSLSocketFactory)
 * без внешних Gradle-зависимостей. Активируется, когда Activity/WebView закрыт или смахнут
 * из списка недавних, чтобы мгновенно принимать входящие звонки И расшифровывать
 * входящие сообщения NIP-44 для системных уведомлений Android.
 */
class NostrBackgroundWatcher(
    private val context: Context,
    private val onIncomingCall: (roomId: String, callerPubkey: String, callerName: String) -> Unit,
    private val onCallEnded: (roomId: String?) -> Unit,
    private val onIncomingMessage: (peerId: String, senderName: String, bodyText: String, playSound: Boolean) -> Unit,
    private val onRelayCountChanged: (connected: Int, total: Int) -> Unit,
) {
    companion object {
        private const val SUB_ID = "bg-inbox"
        private const val CALL_TAG = "andromeda-call"
        private const val CALL_END_TAG = "andromeda-call-end"
        private const val MSG_TAG = "andromeda-msg"
        private const val CONNECT_TIMEOUT_MS = 10_000
        private const val READ_TIMEOUT_MS = 45_000
        private const val PING_INTERVAL_SEC = 26L
        private const val MAX_SEEN_EVENTS = 500
    }

    private val running = AtomicBoolean(false)
    private val random = SecureRandom()
    private val activeSockets = ConcurrentHashMap<String, Socket>()
    private val connectedRelays = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
    private val seenEventIds = LinkedHashSet<String>()

    @Volatile
    private var config: BackgroundRelayConfig? = null

    private var workerPool: ExecutorService? = null
    private var pingScheduler: ScheduledExecutorService? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    @Synchronized
    fun start(cfg: BackgroundRelayConfig) {
        AndromedaNativeLogger.init(context)
        if (running.get()) {
            if (config == cfg) return
            stop()
        }
        config = cfg
        running.set(true)
        connectedRelays.clear()

        AndromedaNativeLogger.logInfo(
            type = "ANDROID_BG_WATCHER_STARTED",
            module = "NostrBackgroundWatcher",
            fields = mapOf(
                "relayCount" to cfg.relays.size,
                "friendCount" to cfg.friendNamesByPubkey.size,
                "convKeyCount" to cfg.friendConvKeysByPubkey.size,
                "hasBootstrapKey" to (cfg.bootstrapKeyHex.length == 64),
            )
        )

        val relayCount = cfg.relays.size.coerceAtLeast(1)
        workerPool = Executors.newFixedThreadPool(relayCount)
        pingScheduler = Executors.newSingleThreadScheduledExecutor()

        registerNetworkCallback()
        onRelayCountChanged(0, cfg.relays.size)

        for (relayUrl in cfg.relays) {
            workerPool?.execute {
                runRelayLoop(relayUrl, cfg)
            }
        }

        pingScheduler?.scheduleAtFixedRate(
            { sendKeepAlivePings() },
            PING_INTERVAL_SEC,
            PING_INTERVAL_SEC,
            TimeUnit.SECONDS
        )
    }

    @Synchronized
    fun stop() {
        if (!running.getAndSet(false)) return
        val prevConnected = connectedRelays.size
        unregisterNetworkCallback()

        for (socket in activeSockets.values) {
            try {
                socket.close()
            } catch (_: Throwable) {
                // Игнорируем
            }
        }
        activeSockets.clear()
        connectedRelays.clear()

        try {
            pingScheduler?.shutdownNow()
        } catch (_: Throwable) {
            // Игнорируем
        }
        pingScheduler = null

        try {
            workerPool?.shutdownNow()
        } catch (_: Throwable) {
            // Игнорируем
        }
        workerPool = null

        AndromedaNativeLogger.logInfo(
            type = "ANDROID_BG_WATCHER_STOPPED",
            module = "NostrBackgroundWatcher",
            fields = mapOf("wasConnectedRelays" to prevConnected)
        )
    }

    fun isRunning(): Boolean = running.get()

    private fun registerNetworkCallback() {
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
                as? ConnectivityManager ?: return
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (!running.get()) return
                    AndromedaNativeLogger.logInfo(
                        type = "ANDROID_BG_NETWORK_CHANGED",
                        module = "NostrBackgroundWatcher",
                        fields = mapOf("state" to "available", "connectedRelays" to connectedRelays.size)
                    )
                    sendKeepAlivePings()
                }

                override fun onLost(network: Network) {
                    if (!running.get()) return
                    AndromedaNativeLogger.logWarn(
                        type = "ANDROID_BG_NETWORK_CHANGED",
                        module = "NostrBackgroundWatcher",
                        anomaly = true,
                        fields = mapOf("state" to "lost", "connectedRelays" to connectedRelays.size)
                    )
                }
            }
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(request, callback)
            networkCallback = callback
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_BG_NETWORK_ERROR",
                module = "NostrBackgroundWatcher",
                message = err.message ?: "Failed to register NetworkCallback",
                err = err
            )
        }
    }

    private fun unregisterNetworkCallback() {
        val cb = networkCallback ?: return
        networkCallback = null
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
                as? ConnectivityManager ?: return
            cm.unregisterNetworkCallback(cb)
        } catch (_: Throwable) {
            // Игнорируем
        }
    }

    private fun runRelayLoop(relayUrl: String, cfg: BackgroundRelayConfig) {
        var backoffMs = 2_000L
        while (running.get() && !Thread.currentThread().isInterrupted) {
            var socket: Socket? = null
            var wasConnected = false
            var disconnectError: Throwable? = null
            try {
                socket = connectWebSocket(relayUrl)
                activeSockets[relayUrl] = socket
                wasConnected = true
                if (connectedRelays.add(relayUrl)) {
                    onRelayCountChanged(connectedRelays.size, cfg.relays.size)
                }
                AndromedaNativeLogger.logInfo(
                    type = "ANDROID_BG_WS_CONNECTED",
                    module = "NostrBackgroundWatcher",
                    fields = mapOf(
                        "relay" to relayUrl,
                        "connectedRelays" to connectedRelays.size,
                        "totalRelays" to cfg.relays.size,
                    )
                )
                backoffMs = 2_000L

                val out = socket.getOutputStream()
                val input = BufferedInputStream(socket.getInputStream())

                val sinceSec = (System.currentTimeMillis() / 1000L) - 10L
                val filter = JSONObject().apply {
                    put("kinds", JSONArray().put(24242))
                    put("#p", JSONArray().put(cfg.inboxTagHash))
                    put("since", sinceSec)
                }
                val req = JSONArray()
                    .put("REQ")
                    .put(SUB_ID)
                    .put(filter)
                    .toString()

                synchronized(socket) {
                    writeClientFrame(out, 0x1, req.toByteArray(Charsets.UTF_8))
                }

                readFramesLoop(socket, input, out, cfg)
            } catch (err: Throwable) {
                disconnectError = err
            } finally {
                activeSockets.remove(relayUrl)
                if (connectedRelays.remove(relayUrl)) {
                    onRelayCountChanged(connectedRelays.size, cfg.relays.size)
                }
                if (running.get()) {
                    val reason = when {
                        disconnectError != null -> disconnectError.message ?: disconnectError.javaClass.simpleName
                        wasConnected -> "remote_closed_or_eof"
                        else -> "connect_failed"
                    }
                    AndromedaNativeLogger.logEvent(
                        type = "ANDROID_BG_WS_DISCONNECTED",
                        module = "NostrBackgroundWatcher",
                        level = if (disconnectError != null) "error" else "warn",
                        anomaly = true,
                        fields = mapOf(
                            "relay" to relayUrl,
                            "wasConnected" to wasConnected,
                            "reason" to reason,
                            "exception" to disconnectError?.javaClass?.simpleName,
                            "backoffMs" to backoffMs,
                            "connectedRelays" to connectedRelays.size,
                            "totalRelays" to cfg.relays.size,
                        )
                    )
                }
                try {
                    socket?.close()
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }

            if (!running.get()) break
            try {
                Thread.sleep(backoffMs)
            } catch (_: InterruptedException) {
                break
            }
            backoffMs = (backoffMs * 2L).coerceAtMost(25_000L)
        }
    }

    private fun connectWebSocket(relayUrl: String): Socket {
        val uri = URI(relayUrl)
        val isTls = uri.scheme.equals("wss", ignoreCase = true)
        val host = uri.host ?: throw IllegalArgumentException("Missing host in $relayUrl")
        val port = if (uri.port > 0) uri.port else if (isTls) 443 else 80
        val path = buildString {
            append(if (uri.rawPath.isNullOrEmpty()) "/" else uri.rawPath)
            if (!uri.rawQuery.isNullOrEmpty()) {
                append("?").append(uri.rawQuery)
            }
        }

        val socket: Socket = if (isTls) {
            val sslSocket = SSLSocketFactory.getDefault().createSocket() as SSLSocket
            sslSocket.connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                try {
                    val params: SSLParameters = sslSocket.sslParameters
                    params.serverNames = listOf(SNIHostName(host))
                    sslSocket.sslParameters = params
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }
            sslSocket.soTimeout = READ_TIMEOUT_MS
            sslSocket.startHandshake()
            sslSocket
        } else {
            Socket().apply {
                connect(InetSocketAddress(host, port), CONNECT_TIMEOUT_MS)
                soTimeout = READ_TIMEOUT_MS
            }
        }

        val keyBytes = ByteArray(16)
        random.nextBytes(keyBytes)
        val secKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
        val hostHeader = if ((isTls && port == 443) || (!isTls && port == 80)) host else "$host:$port"

        val handshake = buildString {
            append("GET ").append(path).append(" HTTP/1.1\r\n")
            append("Host: ").append(hostHeader).append("\r\n")
            append("Upgrade: websocket\r\n")
            append("Connection: Upgrade\r\n")
            append("Sec-WebSocket-Key: ").append(secKey).append("\r\n")
            append("Sec-WebSocket-Version: 13\r\n")
            append("User-Agent: Andromeda-Android/").append(BuildConfig.VERSION_NAME).append("\r\n")
            append("\r\n")
        }

        val out = socket.getOutputStream()
        out.write(handshake.toByteArray(Charsets.US_ASCII))
        out.flush()

        val input = socket.getInputStream()
        val statusLine = readHttpHeaderLine(input)
        if (!statusLine.contains(" 101 ")) {
            socket.close()
            throw IllegalStateException("WebSocket upgrade rejected: $statusLine")
        }
        while (true) {
            val line = readHttpHeaderLine(input)
            if (line.isEmpty()) break
        }

        return socket
    }

    private fun readHttpHeaderLine(input: InputStream): String {
        val baos = ByteArrayOutputStream(128)
        while (true) {
            val b = input.read()
            if (b == -1) throw EOFException("Unexpected EOF during WS handshake")
            if (b == '\n'.code) {
                val bytes = baos.toByteArray()
                val len = if (bytes.isNotEmpty() && bytes[bytes.size - 1] == '\r'.code.toByte()) {
                    bytes.size - 1
                } else {
                    bytes.size
                }
                return String(bytes, 0, len, Charsets.US_ASCII)
            }
            if (baos.size() < 8_192) {
                baos.write(b)
            }
        }
    }

    private fun readFramesLoop(
        socket: Socket,
        input: InputStream,
        out: OutputStream,
        cfg: BackgroundRelayConfig,
    ) {
        val fragmentedText = ByteArrayOutputStream()
        var inFragmentedText = false

        while (running.get() && !socket.isClosed) {
            val b0 = input.read()
            if (b0 == -1) break
            val b1 = input.read()
            if (b1 == -1) break

            val fin = (b0 and 0x80) != 0
            val opcode = b0 and 0x0F
            val masked = (b1 and 0x80) != 0
            var payloadLen = (b1 and 0x7F).toLong()

            if (payloadLen == 126L) {
                val h = readUnsignedByte(input)
                val l = readUnsignedByte(input)
                payloadLen = ((h shl 8) or l).toLong()
            } else if (payloadLen == 127L) {
                payloadLen = 0L
                for (i in 0 until 8) {
                    payloadLen = (payloadLen shl 8) or readUnsignedByte(input).toLong()
                }
            }

            if (payloadLen < 0L || payloadLen > 512L * 1024L) {
                throw IllegalStateException("Oversized WS frame: $payloadLen")
            }

            val maskKey = if (masked) readFully(input, 4) else null
            val payload = readFully(input, payloadLen.toInt())
            if (maskKey != null) {
                for (i in payload.indices) {
                    payload[i] = (payload[i].toInt() xor maskKey[i % 4].toInt()).toByte()
                }
            }

            when (opcode) {
                0x8 -> break
                0x9 -> {
                    synchronized(socket) {
                        writeClientFrame(out, 0xA, payload)
                    }
                }
                0xA -> {
                    // Pong
                }
                0x1 -> {
                    if (fin) {
                        handleRelayTextMessage(String(payload, Charsets.UTF_8), cfg)
                    } else {
                        fragmentedText.reset()
                        fragmentedText.write(payload)
                        inFragmentedText = true
                    }
                }
                0x0 -> {
                    if (inFragmentedText) {
                        fragmentedText.write(payload)
                        if (fin) {
                            inFragmentedText = false
                            val msg = String(fragmentedText.toByteArray(), Charsets.UTF_8)
                            fragmentedText.reset()
                            handleRelayTextMessage(msg, cfg)
                        }
                    }
                }
            }
        }
    }

    private fun sendKeepAlivePings() {
        if (!running.get()) return
        for ((url, socket) in activeSockets.entries) {
            if (socket.isClosed) continue
            try {
                synchronized(socket) {
                    writeClientFrame(socket.getOutputStream(), 0x9, ByteArray(0))
                }
            } catch (err: Throwable) {
                AndromedaNativeLogger.logWarn(
                    type = "ANDROID_BG_WS_PING_FAILED",
                    module = "NostrBackgroundWatcher",
                    anomaly = true,
                    fields = mapOf(
                        "relay" to url,
                        "exception" to err.javaClass.simpleName,
                        "error" to (err.message ?: "ping failed"),
                    )
                )
                try {
                    socket.close()
                } catch (_: Throwable) {
                    // Игнорируем
                }
                activeSockets.remove(url)
            }
        }
    }

    private fun writeClientFrame(out: OutputStream, opcode: Int, payload: ByteArray) {
        val len = payload.size
        val header = ByteArrayOutputStream(14)
        header.write(0x80 or (opcode and 0x0F))
        when {
            len < 126 -> header.write(0x80 or len)
            len <= 0xFFFF -> {
                header.write(0x80 or 126)
                header.write((len ushr 8) and 0xFF)
                header.write(len and 0xFF)
            }
            else -> {
                header.write(0x80 or 127)
                val longLen = len.toLong()
                for (shift in 56 downTo 0 step 8) {
                    header.write(((longLen ushr shift) and 0xFFL).toInt())
                }
            }
        }

        val mask = ByteArray(4)
        random.nextBytes(mask)
        header.write(mask)

        val maskedPayload = ByteArray(len)
        for (i in 0 until len) {
            maskedPayload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
        }

        out.write(header.toByteArray())
        out.write(maskedPayload)
        out.flush()
    }

    private fun readUnsignedByte(input: InputStream): Int {
        val b = input.read()
        if (b == -1) throw EOFException("Unexpected EOF in WS frame")
        return b and 0xFF
    }

    private fun readFully(input: InputStream, length: Int): ByteArray {
        if (length == 0) return ByteArray(0)
        val buffer = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val read = input.read(buffer, offset, length - offset)
            if (read == -1) throw EOFException("Unexpected EOF reading WS payload")
            offset += read
        }
        return buffer
    }

    private fun handleRelayTextMessage(raw: String, cfg: BackgroundRelayConfig) {
        val arr = try {
            JSONArray(raw)
        } catch (_: Throwable) {
            return
        }
        if (arr.length() < 3 || arr.optString(0) != "EVENT") return

        val event = arr.optJSONObject(2) ?: return
        val eventId = event.optString("id").trim()
        if (eventId.isEmpty()) return

        synchronized(seenEventIds) {
            if (seenEventIds.contains(eventId)) return
            seenEventIds.add(eventId)
            while (seenEventIds.size > MAX_SEEN_EVENTS) {
                val first = seenEventIds.iterator().next()
                seenEventIds.remove(first)
            }
        }

        if (event.optInt("kind", -1) != 24242) return
        val createdAt = event.optLong("created_at", 0L)
        val nowSec = System.currentTimeMillis() / 1000L
        if (kotlin.math.abs(nowSec - createdAt) > 65L) return

        val pubkey = event.optString("pubkey").trim().lowercase()
        val tags = event.optJSONArray("tags") ?: return

        var hasCallTag = false
        var hasCallEndTag = false
        var hasMsgTag = false
        var roomId: String? = null
        var encTag = "nip44"

        for (i in 0 until tags.length()) {
            val tag = tags.optJSONArray(i) ?: continue
            if (tag.length() < 2) continue
            val k = tag.optString(0)
            val v = tag.optString(1)
            when (k) {
                "t" -> {
                    if (v == CALL_TAG) hasCallTag = true
                    if (v == CALL_END_TAG) hasCallEndTag = true
                    if (v == MSG_TAG) hasMsgTag = true
                }
                "room" -> {
                    if (v.isNotBlank()) roomId = v.trim()
                }
                "enc" -> {
                    if (v.isNotBlank()) encTag = v.trim()
                }
            }
        }

        if (hasCallEndTag) {
            AndromedaNativeLogger.logInfo(
                type = "ANDROID_BG_CALL_EVENT",
                module = "NostrBackgroundWatcher",
                fields = mapOf(
                    "event" to "call_end",
                    "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                )
            )
            onCallEnded(roomId)
            return
        }

        if (hasCallTag && pubkey.length == 64 && pubkey != cfg.selfPubkey) {
            val effectiveRoomId = roomId ?: eventId
            val knownFriend = cfg.friendNamesByPubkey.containsKey(pubkey)
            val callerName = cfg.friendNamesByPubkey[pubkey] ?: "Входящий звонок"
            AndromedaNativeLogger.logInfo(
                type = "ANDROID_BG_CALL_EVENT",
                module = "NostrBackgroundWatcher",
                fields = mapOf(
                    "event" to "call_invite",
                    "roomIdPrefix" to AndromedaNativeLogger.maskId(effectiveRoomId),
                    "callerPubkeyPrefix" to AndromedaNativeLogger.maskId(pubkey),
                    "knownFriend" to knownFriend,
                )
            )
            onIncomingCall(effectiveRoomId, pubkey, callerName)
            return
        }

        if (hasMsgTag && pubkey.length == 64 && pubkey != cfg.selfPubkey) {
            handleBackgroundChatMessage(event.optString("content"), encTag, pubkey, cfg)
        }
    }

    private fun handleBackgroundChatMessage(
        ciphertext: String,
        encTag: String,
        senderPubkey: String,
        cfg: BackgroundRelayConfig,
    ) {
        if (ciphertext.isBlank()) return
        val hasFriendKey = cfg.friendConvKeysByPubkey.containsKey(senderPubkey)
        val hasBootstrapKey = cfg.bootstrapKeyHex.length == 64
        val keyHex = if (encTag == "id") {
            cfg.bootstrapKeyHex
        } else {
            cfg.friendConvKeysByPubkey[senderPubkey] ?: cfg.bootstrapKeyHex
        }

        if (keyHex.isBlank()) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_BG_DECRYPT_ERROR",
                module = "NostrBackgroundWatcher",
                message = "No conversation/bootstrap key available for background message",
                fields = mapOf(
                    "reason" to "missing_key",
                    "encTag" to encTag,
                    "senderPubkeyPrefix" to AndromedaNativeLogger.maskId(senderPubkey),
                    "hasFriendKey" to hasFriendKey,
                    "hasBootstrapKey" to hasBootstrapKey,
                )
            )
            return
        }

        val keyBytes = Nip44Decryptor.hexToBytes(keyHex)
        if (keyBytes == null) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_BG_DECRYPT_ERROR",
                module = "NostrBackgroundWatcher",
                message = "Stored background key is not valid 32-byte hex",
                fields = mapOf(
                    "reason" to "invalid_key_hex",
                    "encTag" to encTag,
                    "senderPubkeyPrefix" to AndromedaNativeLogger.maskId(senderPubkey),
                )
            )
            return
        }
        val plaintext = Nip44Decryptor.decrypt(ciphertext, keyBytes)
        if (plaintext == null) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_BG_DECRYPT_ERROR",
                module = "NostrBackgroundWatcher",
                message = "Failed to decrypt background chat_notify payload",
                fields = mapOf(
                    "reason" to "nip44_decrypt_failed",
                    "encTag" to encTag,
                    "senderPubkeyPrefix" to AndromedaNativeLogger.maskId(senderPubkey),
                    "hasFriendKey" to hasFriendKey,
                )
            )
            return
        }

        val envelope = try {
            JSONObject(plaintext)
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_BG_DECRYPT_ERROR",
                module = "NostrBackgroundWatcher",
                message = "Decrypted background message is not valid JSON",
                err = err,
                fields = mapOf(
                    "reason" to "invalid_envelope_json",
                    "encTag" to encTag,
                    "senderPubkeyPrefix" to AndromedaNativeLogger.maskId(senderPubkey),
                )
            )
            return
        }
        val body = envelope.optJSONObject("body") ?: return
        if (body.optString("type") != "chat_notify") return

        val fromId = envelope.optString("fromId").trim()
        val senderName = body.optString("senderName")
            .trim()
            .ifEmpty { cfg.friendNamesByPubkey[senderPubkey] ?: fromId.substringBefore('#').ifEmpty { "Новое сообщение" } }
        val text = body.optString("text").trim()
        val attachmentName = body.optString("attachmentName").trim()
        val isImage = body.optBoolean("isImage", false)

        val displayBody = when {
            text.isNotEmpty() -> text
            isImage -> "Отправил(а) изображение"
            attachmentName.isNotEmpty() -> "Отправил(а) файл: $attachmentName"
            else -> "Новое сообщение"
        }

        AndromedaNativeLogger.logInfo(
            type = "ANDROID_BG_PUSH_MESSAGE",
            module = "NostrBackgroundWatcher",
            fields = mapOf(
                "encTag" to encTag,
                "senderPubkeyPrefix" to AndromedaNativeLogger.maskId(senderPubkey),
                "hasText" to text.isNotEmpty(),
                "hasAttachment" to attachmentName.isNotEmpty(),
                "isImage" to isImage,
                "playSound" to !cfg.msgSoundsMuted,
            )
        )

        onIncomingMessage(
            fromId.ifEmpty { senderPubkey },
            senderName,
            displayBody,
            !cfg.msgSoundsMuted
        )
    }
}
