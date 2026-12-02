package app.sparta.messenger

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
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
import java.security.SecureRandom
import java.util.Collections
import java.util.LinkedHashSet
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Конфигурация фонового Nostr-наблюдателя (без секретных ключей nsec):
 * хранится в SharedPreferences, чтобы после смахивания UI или перезапуска START_STICKY
 * нативный сервис мог продолжать слушать входящие звонки по публичному хэшу inboxTagHash.
 */
data class BackgroundRelayConfig(
    val inboxTagHash: String,
    val selfPubkey: String,
    val userId: String,
    val relays: List<String>,
    val friendNamesByPubkey: Map<String, String>,
) {
    companion object {
        private const val PREFS_NAME = "andromeda_bg_prefs"
        private const val KEY_INBOX_HASH = "inbox_tag_hash"
        private const val KEY_SELF_PUBKEY = "self_pubkey"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_RELAYS_JSON = "relays_json"
        private const val KEY_FRIENDS_JSON = "friends_json"

        fun save(
            context: Context,
            inboxTagHash: String,
            selfPubkey: String,
            userId: String,
            relaysJson: String,
            friendsJson: String,
        ) {
            if (inboxTagHash.isBlank() || selfPubkey.isBlank()) return
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_INBOX_HASH, inboxTagHash.trim())
                .putString(KEY_SELF_PUBKEY, selfPubkey.trim().lowercase())
                .putString(KEY_USER_ID, userId.trim())
                .putString(KEY_RELAYS_JSON, relaysJson)
                .putString(KEY_FRIENDS_JSON, friendsJson)
                .apply()
        }

        fun clear(context: Context) {
            context.applicationContext
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .clear()
                .apply()
        }

        fun load(context: Context): BackgroundRelayConfig? {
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
                    // Игнорируем повреждённую карту имён
                }
            }

            return BackgroundRelayConfig(
                inboxTagHash = inboxHash,
                selfPubkey = selfPubkey,
                userId = userId,
                relays = relays.distinct().take(8),
                friendNamesByPubkey = friendNames,
            )
        }
    }
}

/**
 * Автономный нативный Kotlin WebSocket-наблюдатель Nostr (RFC 6455 поверх TLS SSLSocketFactory)
 * без внешних Gradle-зависимостей. Активируется, когда Activity/WebView закрыт или смахнут
 * из списка недавних, чтобы мгновенно принимать входящие звонки Andromeda и будить экран.
 */
class NostrBackgroundWatcher(
    private val context: Context,
    private val onIncomingCall: (roomId: String, callerPubkey: String, callerName: String) -> Unit,
    private val onCallEnded: (roomId: String?) -> Unit,
    private val onRelayCountChanged: (connected: Int, total: Int) -> Unit,
) {
    companion object {
        private const val SUB_ID = "bg-call"
        private const val CALL_TAG = "andromeda-call"
        private const val CALL_END_TAG = "andromeda-call-end"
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
        if (running.get()) {
            // Если конфиг обновился (например, добавлен друг или изменились релеи) — перезапускаем
            if (config == cfg) return
            stop()
        }
        config = cfg
        running.set(true)
        connectedRelays.clear()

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
    }

    fun isRunning(): Boolean = running.get()

    fun getConnectedRelayCount(): Int = connectedRelays.size

    fun getTotalRelayCount(): Int = config?.relays?.size ?: 6

    private fun registerNetworkCallback() {
        try {
            val cm = context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
                as? ConnectivityManager ?: return
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    if (!running.get()) return
                    // Если часть сокетов зависла при смене Wi-Fi/LTE — пингуем, чтобы мгновенно оживить
                    sendKeepAlivePings()
                }
            }
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(request, callback)
            networkCallback = callback
        } catch (_: Throwable) {
            // Игнорируем отсутствие прав или OEM-ограничение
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
            try {
                socket = connectWebSocket(relayUrl)
                activeSockets[relayUrl] = socket
                if (connectedRelays.add(relayUrl)) {
                    onRelayCountChanged(connectedRelays.size, cfg.relays.size)
                }
                backoffMs = 2_000L

                val out = socket.getOutputStream()
                val input = BufferedInputStream(socket.getInputStream())

                // Подписываемся на эфемерные события kind:24242 в наш inboxTagHash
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
            } catch (_: Throwable) {
                // Обрыв сокета, таймаут или смена сети — переподключимся ниже
            } finally {
                activeSockets.remove(relayUrl)
                if (connectedRelays.remove(relayUrl)) {
                    onRelayCountChanged(connectedRelays.size, cfg.relays.size)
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
                    // Игнорируем, если хост — IP-адрес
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
            append("User-Agent: Andromeda-Android/1.3.4\r\n")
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
        // Дочитываем заголовки до пустой строки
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
                0x8 -> {
                    // Close frame
                    break
                }
                0x9 -> {
                    // Ping -> сразу отвечаем замаскированным Pong
                    synchronized(socket) {
                        writeClientFrame(out, 0xA, payload)
                    }
                }
                0xA -> {
                    // Pong — сокет жив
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
            } catch (_: Throwable) {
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
        if (kotlin.math.abs(nowSec - createdAt) > 55L) return

        val pubkey = event.optString("pubkey").trim().lowercase()
        val tags = event.optJSONArray("tags") ?: return

        var hasCallTag = false
        var hasCallEndTag = false
        var roomId: String? = null

        for (i in 0 until tags.length()) {
            val tag = tags.optJSONArray(i) ?: continue
            if (tag.length() < 2) continue
            val k = tag.optString(0)
            val v = tag.optString(1)
            when (k) {
                "t" -> {
                    if (v == CALL_TAG) hasCallTag = true
                    if (v == CALL_END_TAG) hasCallEndTag = true
                }
                "room" -> {
                    if (v.isNotBlank()) roomId = v.trim()
                }
            }
        }

        if (hasCallEndTag) {
            onCallEnded(roomId)
            return
        }

        if (hasCallTag && pubkey.length == 64 && pubkey != cfg.selfPubkey) {
            val effectiveRoomId = roomId ?: eventId
            val callerName = cfg.friendNamesByPubkey[pubkey] ?: "Входящий звонок"
            onIncomingCall(effectiveRoomId, pubkey, callerName)
        }
    }
}
