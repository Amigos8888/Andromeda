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
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Нативная фоновая служба Android (Foreground Service) для удержания
 * голосового P2P-звонка, микрофона и всех 6 Nostr-релеев при сворачивании приложения.
 * Показывает постоянное уведомление в шторке (как в Discord) с кнопками «Микрофон» и «Отключиться».
 */
class AndromedaCallService : Service() {

    companion object {
        const val CHANNEL_ID = "andromeda_voice_call"
        const val NOTIFICATION_ID = 4242

        const val ACTION_START_OR_UPDATE = "app.sparta.messenger.action.CALL_START_OR_UPDATE"
        const val ACTION_STOP = "app.sparta.messenger.action.CALL_STOP"
        const val ACTION_TOGGLE_MUTE = "app.sparta.messenger.action.CALL_TOGGLE_MUTE"
        const val ACTION_LEAVE_CALL = "app.sparta.messenger.action.CALL_LEAVE_CALL"

        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_SUBTITLE = "extra_subtitle"
        const val EXTRA_MUTED = "extra_muted"
        const val EXTRA_STARTED_AT = "extra_started_at"

        @Volatile
        var actionListener: ((String) -> Unit)? = null

        @Volatile
        var isRunning: Boolean = false
            private set

        fun startOrUpdate(
            context: Context,
            title: String,
            subtitle: String,
            muted: Boolean,
            startedAtMs: Long,
        ) {
            val intent = Intent(context, AndromedaCallService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_SUBTITLE, subtitle)
                putExtra(EXTRA_MUTED, muted)
                putExtra(EXTRA_STARTED_AT, startedAtMs)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (_: Throwable) {
                // Игнорируем ограничения OEM при немедленном закрытии приложения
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
    private var currentTitle: String = "Andromeda • В голосовом канале"
    private var currentSubtitle: String = "Голосовой P2P-звонок активен"
    private var currentMuted: Boolean = false
    private var currentStartedAtMs: Long = 0L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelfCleanly()
                return START_NOT_STICKY
            }
            ACTION_TOGGLE_MUTE -> {
                currentMuted = !currentMuted
                actionListener?.invoke("toggle_mute")
                updateNotification()
                return START_STICKY
            }
            ACTION_LEAVE_CALL -> {
                actionListener?.invoke("leave_call")
                stopSelfCleanly()
                return START_NOT_STICKY
            }
            ACTION_START_OR_UPDATE, null -> {
                val incomingTitle = intent?.getStringExtra(EXTRA_TITLE)
                if (!incomingTitle.isNullOrBlank()) {
                    currentTitle = incomingTitle
                }
                val incomingSubtitle = intent?.getStringExtra(EXTRA_SUBTITLE)
                if (!incomingSubtitle.isNullOrBlank()) {
                    currentSubtitle = incomingSubtitle
                }
                currentMuted = intent?.getBooleanExtra(EXTRA_MUTED, currentMuted) ?: currentMuted
                val incomingStartedAt = intent?.getLongExtra(EXTRA_STARTED_AT, 0L) ?: 0L
                if (incomingStartedAt > 0L) {
                    currentStartedAtMs = incomingStartedAt
                } else if (currentStartedAtMs == 0L) {
                    currentStartedAtMs = System.currentTimeMillis()
                }

                acquireLocks()
                val notification = buildNotification()
                startForegroundSafely(notification)
                isRunning = true
                return START_STICKY
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        releaseLocks()
        super.onDestroy()
    }

    private fun stopSelfCleanly() {
        isRunning = false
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

    private fun startForegroundSafely(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val hasMic = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
            val fgsType = if (hasMic) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            } else {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK or
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
            }
            try {
                startForeground(NOTIFICATION_ID, notification, fgsType)
                return
            } catch (_: Throwable) {
                try {
                    startForeground(
                        NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                    )
                    return
                } catch (_: Throwable) {
                    // Fallback ниже
                }
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
                return
            } catch (_: Throwable) {
                // Fallback ниже
            }
        }

        try {
            startForeground(NOTIFICATION_ID, notification)
        } catch (_: Throwable) {
            // Игнорируем
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java) ?: return
            if (manager.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Голосовые звонки Andromeda",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Постоянный статус активного звонка и быстрые кнопки управления"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(channel)
        }
    }

    private fun updateNotification() {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        manager.notify(NOTIFICATION_ID, buildNotification())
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

        val muteIntent = Intent(this, AndromedaCallService::class.java).apply {
            action = ACTION_TOGGLE_MUTE
        }
        val mutePendingIntent = PendingIntent.getService(this, 101, muteIntent, piFlags)

        val leaveIntent = Intent(this, AndromedaCallService::class.java).apply {
            action = ACTION_LEAVE_CALL
        }
        val leavePendingIntent = PendingIntent.getService(this, 102, leaveIntent, piFlags)

        val muteLabel = if (currentMuted) "Вкл. микрофон" else "Выкл. микрофон"
        val subtitleText = if (currentMuted) {
            "$currentSubtitle • Микрофон выкл."
        } else {
            currentSubtitle
        }

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(currentTitle)
            .setContentText(subtitleText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(subtitleText))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(contentPendingIntent)
            .addAction(0, muteLabel, mutePendingIntent)
            .addAction(0, "Отключиться", leavePendingIntent)

        if (currentStartedAtMs > 0L) {
            builder.setWhen(currentStartedAtMs).setUsesChronometer(true)
        }

        return builder.build()
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "Andromeda::VoiceCallWakeLock"
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wakeLock?.isHeld == false) {
                wakeLock?.acquire(4L * 60L * 60L * 1000L) // до 4 часов на сессию
            }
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
                wifiLock = wm?.createWifiLock(mode, "Andromeda::VoiceCallWifiLock")?.apply {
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
