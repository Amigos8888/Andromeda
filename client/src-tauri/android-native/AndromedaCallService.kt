package app.sparta.messenger

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.util.LinkedHashSet

/**
 * Нативная фоновая служба Android (Foreground Service) для бесшовной работы Andromeda в фоне
 * и при полном закрытии UI (смахивании из списка недавних):
 * - Режим "online" (DATA_SYNC): удерживает процессор, Wi-Fi и Nostr-релеи; при закрытии UI
 *   автоматически запускает нативный NostrBackgroundWatcher для приёма входящих звонков.
 * - Режим "in_call" (MICROPHONE | MEDIA_PLAYBACK): удерживает микрофон, WebRTC и аудиодвижок
 *   при сворачивании и блокировке экрана, показывает уведомление «Andromeda • Идёт разговор»
 *   с таймером и кнопками «Микрофон (Вкл/Выкл)» и «Завершить звонок».
 */
class AndromedaCallService : Service() {

    companion object {
        const val CHANNEL_ID_ONLINE = "andromeda_background_online"
        const val CHANNEL_ID_CALL = "andromeda_voice_call"
        const val CHANNEL_ID_INCOMING_CALL = "andromeda_incoming_call_v1"
        const val CHANNEL_ID_MESSAGES = "andromeda_messages_v1"
        const val CHANNEL_ID_MESSAGES_SILENT = "andromeda_messages_silent_v1"
        const val NOTIFICATION_ID = 4242
        const val INCOMING_CALL_NOTIFICATION_ID = 4243
        const val MESSAGE_NOTIFICATION_BASE_ID = 5000

        const val MODE_ONLINE = "online"
        const val MODE_IN_CALL = "in_call"

        const val ACTION_START_OR_UPDATE = "app.sparta.messenger.action.FG_START_OR_UPDATE"
        const val ACTION_STOP = "app.sparta.messenger.action.FG_STOP"
        const val ACTION_TOGGLE_MUTE = "app.sparta.messenger.action.CALL_TOGGLE_MUTE"
        const val ACTION_LEAVE_CALL = "app.sparta.messenger.action.CALL_LEAVE_CALL"
        const val ACTION_ANSWER_INCOMING_CALL = "app.sparta.messenger.action.ANSWER_INCOMING_CALL"
        const val ACTION_REJECT_INCOMING_CALL = "app.sparta.messenger.action.REJECT_INCOMING_CALL"
        const val ACTION_OPEN_DM_CHAT = "app.sparta.messenger.action.OPEN_DM_CHAT"
        const val ACTION_UI_ATTACHED = "app.sparta.messenger.action.UI_ATTACHED"
        const val ACTION_UI_DETACHED = "app.sparta.messenger.action.UI_DETACHED"

        const val EXTRA_MODE = "extra_mode"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_SUBTITLE = "extra_subtitle"
        const val EXTRA_MUTED = "extra_muted"
        const val EXTRA_STARTED_AT = "extra_started_at"
        const val EXTRA_CONNECTED_RELAYS = "extra_connected_relays"
        const val EXTRA_TOTAL_RELAYS = "extra_total_relays"
        const val EXTRA_ROOM_ID = "extra_room_id"
        const val EXTRA_CALLER_NAME = "extra_caller_name"
        const val EXTRA_CALLER_PUBKEY = "extra_caller_pubkey"
        const val EXTRA_CHAT_PEER_ID = "extra_chat_peer_id"

        private const val WAKE_LOCK_TIMEOUT_MS = 6L * 60L * 60L * 1000L
        private const val SCREEN_WAKE_LOCK_TIMEOUT_MS = 10_000L
        private const val MAX_DISMISSED_ROOMS = 60
        private val INCOMING_VIBRATION_PATTERN = longArrayOf(0L, 700L, 450L, 700L, 900L)

        @Volatile
        var actionListener: ((action: String, roomId: String?) -> Unit)? = null

        @Volatile
        var stateListener: ((eventType: String, mode: String, detail: String?) -> Unit)? = null

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var currentServiceMode: String = "stopped"
            private set

        @Volatile
        var activeIncomingRoomId: String? = null
            private set

        @Volatile
        var isUiAttached: Boolean = false
            private set

        private val dismissedRoomIds = LinkedHashSet<String>()
        private val screenLockGuard = Any()
        private var screenWakeLock: PowerManager.WakeLock? = null

        fun markRoomDismissed(roomId: String?) {
            val clean = roomId?.trim().orEmpty()
            if (clean.isEmpty()) return
            synchronized(dismissedRoomIds) {
                dismissedRoomIds.add(clean)
                while (dismissedRoomIds.size > MAX_DISMISSED_ROOMS) {
                    val first = dismissedRoomIds.iterator().next()
                    dismissedRoomIds.remove(first)
                }
            }
        }

        fun isRoomDismissed(roomId: String?): Boolean {
            val clean = roomId?.trim().orEmpty()
            if (clean.isEmpty()) return false
            synchronized(dismissedRoomIds) {
                return dismissedRoomIds.contains(clean)
            }
        }

        fun setUiAttached(context: Context, attached: Boolean) {
            isUiAttached = attached
            if (!attached && BackgroundRelayConfig.load(context) == null) {
                return
            }
            if (attached && !isRunning) {
                return
            }
            val intent = Intent(context, AndromedaCallService::class.java).apply {
                action = if (attached) ACTION_UI_ATTACHED else ACTION_UI_DETACHED
            }
            try {
                if (!attached && !isRunning && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (_: Throwable) {
                // Игнорируем OEM-ограничение старта в фоне
            }
        }

        fun ensureIncomingCallChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID_INCOMING_CALL) != null) return

            val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val audioAttrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val channel = NotificationChannel(
                CHANNEL_ID_INCOMING_CALL,
                "Входящие звонки Andromeda",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Высокоприоритетные уведомления входящих голосовых вызовов с рингтоном и вибрацией"
                setSound(ringtoneUri, audioAttrs)
                enableVibration(true)
                vibrationPattern = INCOMING_VIBRATION_PATTERN
                enableLights(true)
                setShowBadge(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            try {
                manager.createNotificationChannel(channel)
            } catch (_: Throwable) {
                // Игнорируем сбой создания канала
            }
        }

        private fun acquireScreenWakeLock(context: Context) {
            synchronized(screenLockGuard) {
                try {
                    val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE)
                        as? PowerManager ?: return
                    if (pm.isInteractive) return
                    if (screenWakeLock?.isHeld == true) {
                        screenWakeLock?.release()
                    }
                    @Suppress("DEPRECATION")
                    val flags = PowerManager.SCREEN_BRIGHT_WAKE_LOCK or
                        PowerManager.ACQUIRE_CAUSES_WAKEUP or
                        PowerManager.ON_AFTER_RELEASE
                    screenWakeLock = pm.newWakeLock(flags, "Andromeda::IncomingCallWakeLock").apply {
                        setReferenceCounted(false)
                        acquire(SCREEN_WAKE_LOCK_TIMEOUT_MS)
                    }
                } catch (_: Throwable) {
                    // На некоторых устройствах пробуждение экрана выполняется напрямую через Full-Screen Intent
                }
            }
        }

        private fun releaseScreenWakeLock() {
            synchronized(screenLockGuard) {
                try {
                    if (screenWakeLock?.isHeld == true) {
                        screenWakeLock?.release()
                    }
                } catch (_: Throwable) {
                    // Игнорируем
                }
                screenWakeLock = null
            }
        }

        fun showIncomingCall(
            context: Context,
            roomId: String,
            callerName: String,
            subtitle: String,
            timeoutMs: Long,
            callerPubkey: String = "",
        ): Boolean {
            if (isRoomDismissed(roomId)) {
                return false
            }
            // Дедупликация повторных 4-секундных call_invite импульсов той же комнаты
            if (activeIncomingRoomId != null && activeIncomingRoomId == roomId) {
                return true
            }

            ensureIncomingCallChannel(context)
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return false

            activeIncomingRoomId = roomId
            val safeCaller = callerName.ifBlank { "Входящий вызов" }
            val safeSubtitle = subtitle.ifBlank { "Входящий голосовой вызов Andromeda" }
            val safeTimeout = timeoutMs.coerceIn(5_000L, 60_000L)

            // Будим выключенный экран перед показом Full-Screen Intent
            acquireScreenWakeLock(context)

            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

            // Full-Screen Intent открывает нативный lock-screen экран входящего вызова (IncomingCallActivity)
            val fullScreenIntent = Intent(context, IncomingCallActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_NO_USER_ACTION
                putExtra(EXTRA_ROOM_ID, roomId)
                putExtra(EXTRA_CALLER_NAME, safeCaller)
                putExtra(EXTRA_CALLER_PUBKEY, callerPubkey)
                putExtra(EXTRA_SUBTITLE, safeSubtitle)
                putExtra(IncomingCallActivity.EXTRA_TIMEOUT_MS, safeTimeout)
                putExtra(IncomingCallActivity.EXTRA_PLAY_FALLBACK_RINGTONE, false)
            }
            val fullScreenPendingIntent = PendingIntent.getActivity(
                context,
                200,
                fullScreenIntent,
                piFlags
            )

            // Кнопка «Ответить» запускает MainActivity напрямую (совместимо с запретом trampoline в Android 12–16)
            val answerIntent = Intent(context, MainActivity::class.java).apply {
                action = ACTION_ANSWER_INCOMING_CALL
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                putExtra(EXTRA_ROOM_ID, roomId)
                putExtra(EXTRA_CALLER_NAME, safeCaller)
                putExtra(EXTRA_CALLER_PUBKEY, callerPubkey)
            }
            val answerPendingIntent = PendingIntent.getActivity(
                context,
                201,
                answerIntent,
                piFlags
            )

            // Кнопка «Сбросить» обрабатывается прямо в сервисе без открытия UI
            val rejectIntent = Intent(context, AndromedaCallService::class.java).apply {
                action = ACTION_REJECT_INCOMING_CALL
                putExtra(EXTRA_ROOM_ID, roomId)
            }
            val rejectPendingIntent = PendingIntent.getService(
                context,
                202,
                rejectIntent,
                piFlags
            )

            val ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val notification = NotificationCompat.Builder(context, CHANNEL_ID_INCOMING_CALL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(safeCaller)
                .setContentText(safeSubtitle)
                .setStyle(NotificationCompat.BigTextStyle().bigText(safeSubtitle))
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setSound(ringtoneUri)
                .setVibrate(INCOMING_VIBRATION_PATTERN)
                .setTimeoutAfter(safeTimeout)
                .setContentIntent(fullScreenPendingIntent)
                .setFullScreenIntent(fullScreenPendingIntent, true)
                .addAction(0, "Ответить", answerPendingIntent)
                .addAction(0, "Сбросить", rejectPendingIntent)
                .build()

            // Непрерывный рингтон и вибрация до ответа, сброса или таймаута
            notification.flags = notification.flags or Notification.FLAG_INSISTENT

            var notificationPosted = false
            try {
                manager.notify(INCOMING_CALL_NOTIFICATION_ID, notification)
                notificationPosted = true
            } catch (err: Throwable) {
                stateListener?.invoke(
                    "error",
                    currentServiceMode,
                    err.message ?: "incoming call notify failed"
                )
            }

            // Если экран заблокирован/выключен или уведомление не удалось показать — дополнительно запускаем IncomingCallActivity
            val pm = context.applicationContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
            val km = context.applicationContext.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            val screenLockedOrOff = (pm != null && !pm.isInteractive) || (km != null && km.isKeyguardLocked)
            if (screenLockedOrOff || !notificationPosted) {
                try {
                    val directIntent = Intent(fullScreenIntent).apply {
                        putExtra(IncomingCallActivity.EXTRA_PLAY_FALLBACK_RINGTONE, !notificationPosted)
                    }
                    context.applicationContext.startActivity(directIntent)
                } catch (_: Throwable) {
                    // На Android 10+ при разблокированном экране Android показывает heads-up уведомление с Full-Screen Intent
                }
            }

            return notificationPosted
        }

        fun dismissIncomingCall(context: Context) {
            activeIncomingRoomId = null
            releaseScreenWakeLock()
            IncomingCallActivity.dismissActive()
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            try {
                manager.cancel(INCOMING_CALL_NOTIFICATION_ID)
            } catch (_: Throwable) {
                // Игнорируем
            }
        }

        fun ensureMessageChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val manager = context.getSystemService(NotificationManager::class.java) ?: return

            if (manager.getNotificationChannel(CHANNEL_ID_MESSAGES) == null) {
                val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                val audioAttrs = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()

                val msgChannel = NotificationChannel(
                    CHANNEL_ID_MESSAGES,
                    "Сообщения Andromeda",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Входящие сообщения и файлы с текстом, звуком и вибрацией"
                    setSound(soundUri, audioAttrs)
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0L, 180L, 90L, 180L)
                    enableLights(true)
                    setShowBadge(true)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                }
                try {
                    manager.createNotificationChannel(msgChannel)
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }

            if (manager.getNotificationChannel(CHANNEL_ID_MESSAGES_SILENT) == null) {
                val silentChannel = NotificationChannel(
                    CHANNEL_ID_MESSAGES_SILENT,
                    "Сообщения Andromeda (без звука)",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Входящие сообщения без звукового сигнала"
                    setSound(null, null)
                    enableVibration(false)
                    setShowBadge(true)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                }
                try {
                    manager.createNotificationChannel(silentChannel)
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }
        }

        fun showMessageNotification(
            context: Context,
            peerId: String,
            senderName: String,
            bodyText: String,
            playSound: Boolean,
        ): Boolean {
            ensureMessageChannels(context)
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return false

            val safeSender = senderName.trim().ifEmpty { "Новое сообщение" }
            val safeBody = bodyText.trim().ifEmpty { "Новое сообщение" }
            val safePeer = peerId.trim()
            val notifId = MESSAGE_NOTIFICATION_BASE_ID +
                ((safePeer.lowercase().hashCode() and 0x7FFFFFFF) % 4000)

            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

            val openIntent = Intent(context, MainActivity::class.java).apply {
                action = ACTION_OPEN_DM_CHAT
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                putExtra(EXTRA_CHAT_PEER_ID, safePeer)
            }
            val openPendingIntent = PendingIntent.getActivity(
                context,
                notifId,
                openIntent,
                piFlags
            )

            val channelId = if (playSound) CHANNEL_ID_MESSAGES else CHANNEL_ID_MESSAGES_SILENT
            val builder = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(safeSender)
                .setContentText(safeBody)
                .setStyle(NotificationCompat.BigTextStyle().bigText(safeBody))
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setContentIntent(openPendingIntent)

            if (playSound) {
                val soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                builder
                    .setSound(soundUri)
                    .setVibrate(longArrayOf(0L, 180L, 90L, 180L))
            } else {
                builder.setSilent(true)
            }

            return try {
                manager.notify(notifId, builder.build())
                true
            } catch (_: Throwable) {
                false
            }
        }

        fun startOrUpdate(
            context: Context,
            mode: String,
            title: String,
            subtitle: String,
            muted: Boolean,
            startedAtMs: Long,
            connectedRelays: Int,
            totalRelays: Int,
        ): Boolean {
            val normalizedMode = if (mode == MODE_IN_CALL) MODE_IN_CALL else MODE_ONLINE
            val intent = Intent(context, AndromedaCallService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_MODE, normalizedMode)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_SUBTITLE, subtitle)
                putExtra(EXTRA_MUTED, muted)
                putExtra(EXTRA_STARTED_AT, startedAtMs)
                putExtra(EXTRA_CONNECTED_RELAYS, connectedRelays)
                putExtra(EXTRA_TOTAL_RELAYS, totalRelays)
            }
            return try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
                true
            } catch (err: Throwable) {
                stateListener?.invoke(
                    "error",
                    normalizedMode,
                    err.message ?: "startForegroundService rejected"
                )
                false
            }
        }

        fun stop(context: Context) {
            if (!isRunning) return
            try {
                val intent = Intent(context, AndromedaCallService::class.java).apply {
                    action = ACTION_STOP
                }
                context.startService(intent)
            } catch (_: Throwable) {
                try {
                    context.stopService(Intent(context, AndromedaCallService::class.java))
                } catch (_: Throwable) {
                    // Игнорируем
                }
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var backgroundWatcher: NostrBackgroundWatcher? = null

    private var currentMode: String = MODE_ONLINE
    private var currentTitle: String = "Andromeda • В сети"
    private var currentSubtitle: String = "Подключено релеев: 0/6 • Ожидание звонков и сообщений"
    private var currentMuted: Boolean = false
    private var currentStartedAtMs: Long = 0L
    private var currentConnectedRelays: Int = 0
    private var currentTotalRelays: Int = 6

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannels()
        ensureIncomingCallChannel(this)
        ensureMessageChannels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopBackgroundWatcher()
                dismissIncomingCall(this)
                stopSelfCleanly()
                return START_NOT_STICKY
            }

            ACTION_UI_ATTACHED -> {
                isUiAttached = true
                stopBackgroundWatcher()
                return if (isRunning) START_STICKY else START_NOT_STICKY
            }

            ACTION_UI_DETACHED -> {
                isUiAttached = false
                if (currentMode != MODE_IN_CALL) {
                    val cfg = BackgroundRelayConfig.load(this)
                    if (cfg != null) {
                        currentMode = MODE_ONLINE
                        currentTitle = "Andromeda • В сети"
                        currentTotalRelays = cfg.relays.size
                        currentSubtitle = formatOnlineSubtitle(0, currentTotalRelays, true)
                        acquireLocks()
                        val promoted = startForegroundSafely(buildNotification(), currentMode)
                        if (promoted) {
                            isRunning = true
                            currentServiceMode = currentMode
                        }
                        startBackgroundWatcherIfNeeded()
                    }
                }
                return if (isRunning) START_STICKY else START_NOT_STICKY
            }

            ACTION_REJECT_INCOMING_CALL -> {
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID) ?: activeIncomingRoomId
                markRoomDismissed(roomId)
                dismissIncomingCall(this)
                actionListener?.invoke("reject_incoming_call", roomId)
                return if (isRunning) START_STICKY else START_NOT_STICKY
            }

            ACTION_TOGGLE_MUTE -> {
                if (currentMode == MODE_IN_CALL) {
                    currentMuted = !currentMuted
                    actionListener?.invoke("toggle_mute", null)
                    updateNotification()
                }
                return START_STICKY
            }

            ACTION_LEAVE_CALL -> {
                actionListener?.invoke("leave_call", null)
                // Возвращаем фоновый сервис в режим «В сети», не обрывая Nostr-релеи
                currentMode = MODE_ONLINE
                currentMuted = false
                currentStartedAtMs = 0L
                currentTitle = "Andromeda • В сети"
                currentSubtitle = formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays, !isUiAttached)
                val notification = buildNotification()
                startForegroundSafely(notification, currentMode)
                currentServiceMode = currentMode
                if (!isUiAttached) {
                    startBackgroundWatcherIfNeeded()
                }
                stateListener?.invoke("state_changed", currentMode, "notification_leave_call")
                return START_STICKY
            }

            null -> {
                // Перезапуск START_STICKY системой после выгрузки процесса: восстанавливаем фоновый Nostr-наблюдатель
                val cfg = BackgroundRelayConfig.load(this)
                if (cfg == null) {
                    stopSelfCleanly()
                    return START_NOT_STICKY
                }
                currentMode = MODE_ONLINE
                currentTitle = "Andromeda • В сети"
                currentConnectedRelays = 0
                currentTotalRelays = cfg.relays.size
                currentSubtitle = formatOnlineSubtitle(0, currentTotalRelays, true)
                acquireLocks()
                val promoted = startForegroundSafely(buildNotification(), currentMode)
                if (promoted) {
                    isRunning = true
                    currentServiceMode = currentMode
                    if (!isUiAttached) {
                        startBackgroundWatcherIfNeeded()
                    }
                }
                return START_STICKY
            }

            ACTION_START_OR_UPDATE -> {
                val wasRunning = isRunning
                val prevMode = currentServiceMode

                val incomingMode = intent.getStringExtra(EXTRA_MODE)
                if (incomingMode == MODE_IN_CALL || incomingMode == MODE_ONLINE) {
                    currentMode = incomingMode
                }

                val incomingConnected = intent.getIntExtra(EXTRA_CONNECTED_RELAYS, -1)
                if (incomingConnected >= 0) {
                    currentConnectedRelays = incomingConnected
                }
                val incomingTotal = intent.getIntExtra(EXTRA_TOTAL_RELAYS, -1)
                if (incomingTotal > 0) {
                    currentTotalRelays = incomingTotal
                }

                val incomingTitle = intent.getStringExtra(EXTRA_TITLE)
                if (!incomingTitle.isNullOrBlank()) {
                    currentTitle = incomingTitle
                } else {
                    currentTitle = if (currentMode == MODE_IN_CALL) {
                        "Andromeda • Идёт разговор"
                    } else {
                        "Andromeda • В сети"
                    }
                }

                val incomingSubtitle = intent.getStringExtra(EXTRA_SUBTITLE)
                if (!incomingSubtitle.isNullOrBlank()) {
                    currentSubtitle = incomingSubtitle
                } else if (currentMode == MODE_ONLINE) {
                    currentSubtitle = formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays, false)
                }

                currentMuted = intent.getBooleanExtra(EXTRA_MUTED, currentMuted)

                if (currentMode == MODE_IN_CALL) {
                    stopBackgroundWatcher()
                    val incomingStartedAt = intent.getLongExtra(EXTRA_STARTED_AT, 0L)
                    if (incomingStartedAt > 0L) {
                        currentStartedAtMs = incomingStartedAt
                    } else if (currentStartedAtMs == 0L) {
                        currentStartedAtMs = System.currentTimeMillis()
                    }
                } else {
                    currentStartedAtMs = 0L
                    if (isUiAttached) {
                        stopBackgroundWatcher()
                    }
                }

                acquireLocks()
                val notification = buildNotification()
                val promoted = startForegroundSafely(notification, currentMode)
                if (promoted) {
                    isRunning = true
                    currentServiceMode = currentMode
                    if (!wasRunning) {
                        stateListener?.invoke(
                            "started",
                            currentMode,
                            "relays=$currentConnectedRelays/$currentTotalRelays"
                        )
                    } else if (prevMode != currentMode) {
                        stateListener?.invoke(
                            "state_changed",
                            currentMode,
                            "from=$prevMode"
                        )
                    }
                }
                return START_STICKY
            }
        }
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ (API 35+): корректно освобождаем квоту dataSync FGS без системного краша
        stateListener?.invoke("timeout", currentMode, "fgsType=$fgsType")
        stopBackgroundWatcher()
        stopSelfCleanly()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // При смахивании приложения из недавних НЕ убиваем службу:
        // если пользователь авторизован, переводим сервис в автономный нативный Nostr-наблюдатель
        // для мгновенного приёма входящих звонков и пробуждения экрана.
        isUiAttached = false
        if (currentMode != MODE_IN_CALL) {
            val cfg = BackgroundRelayConfig.load(this)
            if (cfg != null) {
                currentMode = MODE_ONLINE
                currentTitle = "Andromeda • В сети"
                currentTotalRelays = cfg.relays.size
                currentSubtitle = formatOnlineSubtitle(0, currentTotalRelays, true)
                acquireLocks()
                startForegroundSafely(buildNotification(), currentMode)
                startBackgroundWatcherIfNeeded()
            } else {
                stopSelfCleanly()
            }
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        val wasRunning = isRunning
        isRunning = false
        currentServiceMode = "stopped"
        stopBackgroundWatcher()
        dismissIncomingCall(this)
        releaseLocks()
        if (wasRunning) {
            stateListener?.invoke("stopped", "stopped", null)
        }
        super.onDestroy()
    }

    private fun startBackgroundWatcherIfNeeded() {
        if (isUiAttached || currentMode == MODE_IN_CALL) return
        val cfg = BackgroundRelayConfig.load(this) ?: return

        val watcher = backgroundWatcher ?: NostrBackgroundWatcher(
            context = applicationContext,
            onIncomingCall = { roomId, callerPubkey, callerName ->
                mainHandler.post {
                    if (isUiAttached) return@post
                    showIncomingCall(
                        context = this@AndromedaCallService,
                        roomId = roomId,
                        callerName = callerName,
                        subtitle = "Входящий голосовой вызов Andromeda",
                        timeoutMs = 30_000L,
                        callerPubkey = callerPubkey,
                    )
                }
            },
            onCallEnded = { roomId ->
                mainHandler.post {
                    if (roomId == null || activeIncomingRoomId == roomId) {
                        dismissIncomingCall(this@AndromedaCallService)
                    }
                }
            },
            onIncomingMessage = { peerId, senderName, bodyText, playSound ->
                mainHandler.post {
                    if (isUiAttached) return@post
                    showMessageNotification(
                        context = this@AndromedaCallService,
                        peerId = peerId,
                        senderName = senderName,
                        bodyText = bodyText,
                        playSound = playSound,
                    )
                }
            },
            onRelayCountChanged = { connected, total ->
                mainHandler.post {
                    if (!isUiAttached && currentMode == MODE_ONLINE && isRunning) {
                        currentConnectedRelays = connected
                        currentTotalRelays = total
                        currentSubtitle = formatOnlineSubtitle(connected, total, true)
                        updateNotification()
                    }
                }
            },
        ).also { backgroundWatcher = it }

        watcher.start(cfg)
    }

    private fun stopBackgroundWatcher() {
        backgroundWatcher?.stop()
    }

    private fun formatOnlineSubtitle(
        connected: Int,
        total: Int,
        backgroundOnly: Boolean = false,
    ): String {
        val safeTotal = if (total > 0) total else 6
        val safeConnected = connected.coerceIn(0, safeTotal)
        return if (backgroundOnly) {
            "Подключено релеев: $safeConnected/$safeTotal • Фоновый приём звонков"
        } else {
            "Подключено релеев: $safeConnected/$safeTotal • Ожидание звонков и сообщений"
        }
    }

    private fun stopSelfCleanly() {
        isRunning = false
        currentServiceMode = "stopped"
        stopBackgroundWatcher()
        releaseLocks()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
        stopSelf()
    }

    private fun startForegroundSafely(notification: Notification, mode: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val candidates = buildApi34TypeCandidates(mode)
            var lastError: String? = null
            for (fgsType in candidates) {
                try {
                    startForeground(NOTIFICATION_ID, notification, fgsType)
                    return true
                } catch (err: Throwable) {
                    lastError = err.message
                }
            }
            stateListener?.invoke(
                "error",
                mode,
                lastError ?: "startForeground(API 34+) failed for all types"
            )
            return false
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val primaryType = if (mode == MODE_IN_CALL) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            try {
                startForeground(NOTIFICATION_ID, notification, primaryType)
                return true
            } catch (_: Throwable) {
                // Fallback ниже
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val primaryType = if (mode == MODE_IN_CALL) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            try {
                startForeground(NOTIFICATION_ID, notification, primaryType)
                return true
            } catch (_: Throwable) {
                // Fallback ниже
            }
        }

        return try {
            startForeground(NOTIFICATION_ID, notification)
            true
        } catch (err: Throwable) {
            stateListener?.invoke(
                "error",
                mode,
                err.message ?: "startForeground failed"
            )
            false
        }
    }

    private fun buildApi34TypeCandidates(mode: String): List<Int> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            return emptyList()
        }
        return if (mode == MODE_IN_CALL) {
            val hasMic = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
            if (hasMic) {
                listOf(
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                stateListener?.invoke("permission_missing", mode, "RECORD_AUDIO")
                listOf(
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            }
        } else {
            listOf(
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
            )
        }
    }

    private fun ensureNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return

        if (manager.getNotificationChannel(CHANNEL_ID_ONLINE) == null) {
            val onlineChannel = NotificationChannel(
                CHANNEL_ID_ONLINE,
                "Фоновая связь Andromeda",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Удерживает подключение к релеям Nostr в свёрнутом режиме без звука"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(onlineChannel)
        }

        if (manager.getNotificationChannel(CHANNEL_ID_CALL) == null) {
            val callChannel = NotificationChannel(
                CHANNEL_ID_CALL,
                "Голосовые звонки Andromeda",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Постоянный статус активного звонка и быстрые кнопки управления"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(callChannel)
        }
    }

    private fun updateNotification() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        try {
            manager.notify(NOTIFICATION_ID, buildNotification())
        } catch (_: Throwable) {
            // Игнорируем отсутствие разрешения POST_NOTIFICATIONS
        }
    }

    private fun buildNotification(): Notification {
        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

        val contentPendingIntent = PendingIntent.getActivity(this, 100, openAppIntent, piFlags)

        if (currentMode != MODE_IN_CALL) {
            val subtitleText = currentSubtitle.ifBlank {
                formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays, !isUiAttached)
            }
            return NotificationCompat.Builder(this, CHANNEL_ID_ONLINE)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(currentTitle.ifBlank { "Andromeda • В сети" })
                .setContentText(subtitleText)
                .setStyle(NotificationCompat.BigTextStyle().bigText(subtitleText))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setContentIntent(contentPendingIntent)
                .build()
        }

        val muteIntent = Intent(this, AndromedaCallService::class.java).apply {
            action = ACTION_TOGGLE_MUTE
        }
        val mutePendingIntent = PendingIntent.getService(this, 101, muteIntent, piFlags)

        val leaveIntent = Intent(this, AndromedaCallService::class.java).apply {
            action = ACTION_LEAVE_CALL
        }
        val leavePendingIntent = PendingIntent.getService(this, 102, leaveIntent, piFlags)

        val muteLabel = if (currentMuted) "Микрофон (Вкл)" else "Микрофон (Выкл)"
        val bodyText = if (currentMuted) {
            "Микрофон выключен"
        } else {
            currentSubtitle.ifBlank { "Микрофон активен • Свёрнутый режим" }
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID_CALL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(currentTitle.ifBlank { "Andromeda • Идёт разговор" })
            .setContentText(bodyText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bodyText))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(contentPendingIntent)
            .addAction(0, muteLabel, mutePendingIntent)
            .addAction(0, "Завершить звонок", leavePendingIntent)

        if (currentStartedAtMs > 0L) {
            builder.setWhen(currentStartedAtMs).setUsesChronometer(true).setShowWhen(true)
        }

        return builder.build()
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "Andromeda::BackgroundWakeLock"
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            wakeLock?.acquire(WAKE_LOCK_TIMEOUT_MS)
        } catch (_: Throwable) {
            // Игнорируем
        }

        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm?.createWifiLock(mode, "Andromeda::BackgroundWifiLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
        wakeLock = null

        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Throwable) {
            // Игнорируем
        }
        wifiLock = null
    }
}
