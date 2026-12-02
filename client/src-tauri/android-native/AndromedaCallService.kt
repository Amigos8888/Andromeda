package app.sparta.messenger

import android.Manifest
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
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Нативная фоновая служба Android (Foreground Service) для бесшовной работы Andromeda в фоне:
 * - Режим "online" (DATA_SYNC): удерживает процессор, Wi-Fi и 6 Nostr-релеев в свёрнутом виде,
 *   показывает тихое постоянное уведомление «Andromeda • В сети».
 * - Режим "in_call" (MICROPHONE | MEDIA_PLAYBACK): удерживает микрофон, WebRTC и аудиодвижок
 *   при сворачивании и блокировке экрана, показывает уведомление «Andromeda • Идёт разговор»
 *   с таймером и кнопками «Микрофон (Вкл/Выкл)» и «Завершить звонок».
 */
class AndromedaCallService : Service() {

    companion object {
        const val CHANNEL_ID_ONLINE = "andromeda_background_online"
        const val CHANNEL_ID_CALL = "andromeda_voice_call"
        const val CHANNEL_ID_INCOMING_CALL = "andromeda_incoming_call_v1"
        const val NOTIFICATION_ID = 4242
        const val INCOMING_CALL_NOTIFICATION_ID = 4243

        const val MODE_ONLINE = "online"
        const val MODE_IN_CALL = "in_call"

        const val ACTION_START_OR_UPDATE = "app.sparta.messenger.action.FG_START_OR_UPDATE"
        const val ACTION_STOP = "app.sparta.messenger.action.FG_STOP"
        const val ACTION_TOGGLE_MUTE = "app.sparta.messenger.action.CALL_TOGGLE_MUTE"
        const val ACTION_LEAVE_CALL = "app.sparta.messenger.action.CALL_LEAVE_CALL"
        const val ACTION_ANSWER_INCOMING_CALL = "app.sparta.messenger.action.ANSWER_INCOMING_CALL"
        const val ACTION_REJECT_INCOMING_CALL = "app.sparta.messenger.action.REJECT_INCOMING_CALL"

        const val EXTRA_MODE = "extra_mode"
        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_SUBTITLE = "extra_subtitle"
        const val EXTRA_MUTED = "extra_muted"
        const val EXTRA_STARTED_AT = "extra_started_at"
        const val EXTRA_CONNECTED_RELAYS = "extra_connected_relays"
        const val EXTRA_TOTAL_RELAYS = "extra_total_relays"
        const val EXTRA_ROOM_ID = "extra_room_id"
        const val EXTRA_CALLER_NAME = "extra_caller_name"

        private const val WAKE_LOCK_TIMEOUT_MS = 6L * 60L * 60L * 1000L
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

        fun showIncomingCall(
            context: Context,
            roomId: String,
            callerName: String,
            subtitle: String,
            timeoutMs: Long,
        ): Boolean {
            ensureIncomingCallChannel(context)
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return false

            activeIncomingRoomId = roomId
            val safeCaller = callerName.ifBlank { "Входящий вызов" }
            val safeSubtitle = subtitle.ifBlank { "Входящий голосовой вызов Andromeda" }
            val safeTimeout = timeoutMs.coerceIn(5_000L, 60_000L)

            val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0

            val fullScreenIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
                putExtra(EXTRA_ROOM_ID, roomId)
                putExtra(EXTRA_CALLER_NAME, safeCaller)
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

            return try {
                manager.notify(INCOMING_CALL_NOTIFICATION_ID, notification)
                true
            } catch (err: Throwable) {
                stateListener?.invoke(
                    "error",
                    currentServiceMode,
                    err.message ?: "incoming call notify failed"
                )
                false
            }
        }

        fun dismissIncomingCall(context: Context) {
            activeIncomingRoomId = null
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            try {
                manager.cancel(INCOMING_CALL_NOTIFICATION_ID)
            } catch (_: Throwable) {
                // Игнорируем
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

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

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
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                dismissIncomingCall(this)
                stopSelfCleanly()
                return START_NOT_STICKY
            }

            ACTION_REJECT_INCOMING_CALL -> {
                val roomId = intent.getStringExtra(EXTRA_ROOM_ID) ?: activeIncomingRoomId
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
                currentSubtitle = formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays)
                val notification = buildNotification()
                startForegroundSafely(notification, currentMode)
                currentServiceMode = currentMode
                stateListener?.invoke("state_changed", currentMode, "notification_leave_call")
                return START_STICKY
            }

            ACTION_START_OR_UPDATE, null -> {
                val wasRunning = isRunning
                val prevMode = currentServiceMode

                val incomingMode = intent?.getStringExtra(EXTRA_MODE)
                if (incomingMode == MODE_IN_CALL || incomingMode == MODE_ONLINE) {
                    currentMode = incomingMode
                }

                val incomingConnected = intent?.getIntExtra(EXTRA_CONNECTED_RELAYS, -1) ?: -1
                if (incomingConnected >= 0) {
                    currentConnectedRelays = incomingConnected
                }
                val incomingTotal = intent?.getIntExtra(EXTRA_TOTAL_RELAYS, -1) ?: -1
                if (incomingTotal > 0) {
                    currentTotalRelays = incomingTotal
                }

                val incomingTitle = intent?.getStringExtra(EXTRA_TITLE)
                if (!incomingTitle.isNullOrBlank()) {
                    currentTitle = incomingTitle
                } else {
                    currentTitle = if (currentMode == MODE_IN_CALL) {
                        "Andromeda • Идёт разговор"
                    } else {
                        "Andromeda • В сети"
                    }
                }

                val incomingSubtitle = intent?.getStringExtra(EXTRA_SUBTITLE)
                if (!incomingSubtitle.isNullOrBlank()) {
                    currentSubtitle = incomingSubtitle
                } else if (currentMode == MODE_ONLINE) {
                    currentSubtitle = formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays)
                }

                currentMuted = intent?.getBooleanExtra(EXTRA_MUTED, currentMuted) ?: currentMuted

                if (currentMode == MODE_IN_CALL) {
                    val incomingStartedAt = intent?.getLongExtra(EXTRA_STARTED_AT, 0L) ?: 0L
                    if (incomingStartedAt > 0L) {
                        currentStartedAtMs = incomingStartedAt
                    } else if (currentStartedAtMs == 0L) {
                        currentStartedAtMs = System.currentTimeMillis()
                    }
                } else {
                    currentStartedAtMs = 0L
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
        stopSelfCleanly()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Если пользователь явно смахнул приложение вне звонка — чисто останавливаем фоновую службу
        if (currentMode != MODE_IN_CALL) {
            stopSelfCleanly()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        val wasRunning = isRunning
        isRunning = false
        currentServiceMode = "stopped"
        dismissIncomingCall(this)
        releaseLocks()
        if (wasRunning) {
            stateListener?.invoke("stopped", "stopped", null)
        }
        super.onDestroy()
    }

    private fun formatOnlineSubtitle(connected: Int, total: Int): String {
        val safeTotal = if (total > 0) total else 6
        val safeConnected = connected.coerceIn(0, safeTotal)
        return "Подключено релеев: $safeConnected/$safeTotal • Ожидание звонков и сообщений"
    }

    private fun stopSelfCleanly() {
        isRunning = false
        currentServiceMode = "stopped"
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
                formatOnlineSubtitle(currentConnectedRelays, currentTotalRelays)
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
