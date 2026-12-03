package app.sparta.messenger

import android.app.Activity
import android.app.KeyguardManager
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import java.lang.ref.WeakReference

/**
 * Полноэкранный нативный экран входящего вызова Andromeda поверх экрана блокировки Android.
 * Запускается через Full-Screen Intent (когда приложение свёрнуто, закрыто из недавних или экран заблокирован).
 */
class IncomingCallActivity : Activity() {

    companion object {
        const val EXTRA_PLAY_FALLBACK_RINGTONE = "extra_play_fallback_ringtone"
        const val EXTRA_TIMEOUT_MS = "extra_timeout_ms"

        @Volatile
        private var currentRef: WeakReference<IncomingCallActivity>? = null

        fun dismissActive() {
            val activity = currentRef?.get() ?: return
            activity.runOnUiThread {
                if (!activity.isFinishing && !activity.isDestroyed) {
                    activity.stopFallbackAlert()
                    activity.finish()
                }
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var roomId: String = ""
    private var callerName: String = "Входящий вызов"
    private var callerPubkey: String = ""
    private var subtitle: String = "Входящий голосовой вызов Andromeda"
    private var expiresAtMs: Long = 0L

    private var timerTextView: TextView? = null
    private var fallbackRingtone: Ringtone? = null
    private var fallbackVibrator: Vibrator? = null
    private var handledAction = false

    private val countdownRunnable = object : Runnable {
        override fun run() {
            val remainingMs = expiresAtMs - System.currentTimeMillis()
            if (remainingMs <= 0L) {
                AndromedaNativeLogger.logWarn(
                    type = "ANDROID_INCOMING_CALL_TIMEOUT",
                    module = "IncomingCallActivity",
                    anomaly = true,
                    fields = mapOf(
                        "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                        "handledAction" to handledAction,
                    )
                )
                stopFallbackAlert()
                AndromedaCallService.dismissIncomingCall(this@IncomingCallActivity)
                finish()
                return
            }
            val sec = ((remainingMs + 999L) / 1000L).toInt()
            timerTextView?.text = String.format("Ожидание ответа • 00:%02d", sec)
            mainHandler.postDelayed(this, 500L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AndromedaNativeLogger.init(this)
        currentRef = WeakReference(this)

        configureLockScreenFlags()
        extractIntentExtras(intent)
        setContentView(buildCallScreenView())

        val playFallback = intent.getBooleanExtra(EXTRA_PLAY_FALLBACK_RINGTONE, false)
        if (playFallback) {
            startFallbackAlert()
        }

        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        val fullScreenAllowed = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            try {
                nm?.canUseFullScreenIntent() ?: false
            } catch (_: Throwable) {
                false
            }
        } else {
            true
        }
        AndromedaNativeLogger.logInfo(
            type = "ANDROID_INCOMING_CALL_SHOWN",
            module = "IncomingCallActivity",
            fields = mapOf(
                "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                "keyguardLocked" to (km?.isKeyguardLocked ?: false),
                "screenInteractive" to (pm?.isInteractive ?: true),
                "fallbackRingtone" to playFallback,
                "fullScreenIntentAllowed" to fullScreenAllowed,
                "uiAttached" to AndromedaCallService.isUiAttached,
                "sdkInt" to Build.VERSION.SDK_INT,
            )
        )
        if (!fullScreenAllowed) {
            AndromedaNativeLogger.logWarn(
                type = "ANDROID_INCOMING_CALL_OVERLAY_DENIED",
                module = "IncomingCallActivity",
                anomaly = true,
                fields = mapOf(
                    "reason" to "full_screen_intent_not_granted",
                    "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                    "sdkInt" to Build.VERSION.SDK_INT,
                )
            )
        }

        mainHandler.post(countdownRunnable)
    }

    override fun onNewIntent(intent: Intent?) {
        super.onNewIntent(intent)
        if (intent != null) {
            setIntent(intent)
            extractIntentExtras(intent)
            setContentView(buildCallScreenView())
            AndromedaNativeLogger.logInfo(
                type = "ANDROID_INCOMING_CALL_UPDATED",
                module = "IncomingCallActivity",
                fields = mapOf("roomIdPrefix" to AndromedaNativeLogger.maskId(roomId))
            )
        }
    }

    override fun onDestroy() {
        mainHandler.removeCallbacks(countdownRunnable)
        stopFallbackAlert()
        if (currentRef?.get() === this) {
            currentRef = null
        }
        super.onDestroy()
    }

    private fun configureLockScreenFlags() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true)
                setTurnScreenOn(true)
            } else {
                @Suppress("DEPRECATION")
                window.addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                        WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                )
            }
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            window.statusBarColor = Color.parseColor("#0D0F12")
            window.navigationBarColor = Color.parseColor("#0D0F12")
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_INCOMING_CALL_OVERLAY_DENIED",
                module = "IncomingCallActivity",
                message = err.message ?: "Failed to apply lock-screen window flags",
                err = err,
                fields = mapOf("reason" to "lock_screen_flags_failed", "sdkInt" to Build.VERSION.SDK_INT)
            )
        }
    }

    private fun extractIntentExtras(src: Intent) {
        roomId = src.getStringExtra(AndromedaCallService.EXTRA_ROOM_ID).orEmpty()
        callerName = src.getStringExtra(AndromedaCallService.EXTRA_CALLER_NAME)
            ?.takeIf { it.isNotBlank() }
            ?: "Входящий вызов"
        callerPubkey = src.getStringExtra(AndromedaCallService.EXTRA_CALLER_PUBKEY).orEmpty()
        subtitle = src.getStringExtra(AndromedaCallService.EXTRA_SUBTITLE)
            ?.takeIf { it.isNotBlank() }
            ?: "Входящий голосовой вызов Andromeda"
        val timeoutMs = src.getLongExtra(EXTRA_TIMEOUT_MS, 30_000L).coerceIn(5_000L, 60_000L)
        expiresAtMs = System.currentTimeMillis() + timeoutMs
    }

    private fun buildCallScreenView(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#0D0F12"))
            setPadding(dp(28), dp(64), dp(28), dp(48))
        }

        // Верхняя плашка бренда
        val badge = TextView(this).apply {
            text = "ANDROMEDA • P2P ЗВОНОК"
            setTextColor(Color.parseColor("#10B981"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            letterSpacing = 0.14f
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(20).toFloat()
                setColor(Color.parseColor("#1410B981"))
                setStroke(dp(1), Color.parseColor("#4010B981"))
            }
            setPadding(dp(16), dp(8), dp(16), dp(8))
        }
        root.addView(
            badge,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        )

        // Верхний спейсер
        root.addView(
            View(this),
            LinearLayout.LayoutParams(1, 0, 1f)
        )

        // Кольцо аватара с инициалами звонящего
        val avatarRing = FrameLayout(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#181C24"))
                setStroke(dp(3), Color.parseColor("#10B981"))
            }
        }
        val initialsText = TextView(this).apply {
            text = extractInitials(callerName)
            setTextColor(Color.parseColor("#F4F4F5"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 38f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
        }
        avatarRing.addView(
            initialsText,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        root.addView(
            avatarRing,
            LinearLayout.LayoutParams(dp(120), dp(120)).apply {
                bottomMargin = dp(24)
            }
        )

        // Имя звонящего
        val nameView = TextView(this).apply {
            text = callerName
            setTextColor(Color.parseColor("#FAFAFA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
            maxLines = 2
        }
        root.addView(
            nameView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(8)
            }
        )

        // Подзаголовок
        val subView = TextView(this).apply {
            text = subtitle
            setTextColor(Color.parseColor("#A1A1AA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            gravity = Gravity.CENTER
        }
        root.addView(
            subView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dp(10)
            }
        )

        // Обратный отсчёт
        val timerView = TextView(this).apply {
            text = "Ожидание ответа • 00:30"
            setTextColor(Color.parseColor("#71717A"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
        }
        timerTextView = timerView
        root.addView(
            timerView,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        )

        // Нижний спейсер
        root.addView(
            View(this),
            LinearLayout.LayoutParams(1, 0, 1.3f)
        )

        // Кнопки «Сбросить» и «Ответить»
        val actionsRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }

        val rejectBlock = buildActionButton(
            symbol = "✕",
            label = "Сбросить",
            bgColor = "#EF4444",
            onClick = { handleRejectClick() }
        )
        val answerBlock = buildActionButton(
            symbol = "✓",
            label = "Ответить",
            bgColor = "#10B981",
            onClick = { handleAnswerClick() }
        )

        actionsRow.addView(
            rejectBlock,
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        )
        actionsRow.addView(
            answerBlock,
            LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        )

        root.addView(
            actionsRow,
            LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        )

        return root
    }

    private fun buildActionButton(
        symbol: String,
        label: String,
        bgColor: String,
        onClick: () -> Unit,
    ): LinearLayout {
        val wrapper = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }

        val circle = TextView(this).apply {
            text = symbol
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor(bgColor))
            }
            elevation = dp(6).toFloat()
        }
        wrapper.addView(
            circle,
            LinearLayout.LayoutParams(dp(74), dp(74)).apply {
                bottomMargin = dp(10)
            }
        )

        val caption = TextView(this).apply {
            text = label
            setTextColor(Color.parseColor("#E4E4E7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            gravity = Gravity.CENTER
        }
        wrapper.addView(caption)

        return wrapper
    }

    private fun handleAnswerClick() {
        if (handledAction) return
        handledAction = true
        stopFallbackAlert()
        AndromedaCallService.dismissIncomingCall(this)

        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val wasLocked = km?.isKeyguardLocked ?: false
        val coldStart = !AndromedaCallService.isUiAttached
        AndromedaNativeLogger.logInfo(
            type = "ANDROID_INCOMING_CALL_ANSWER",
            module = "IncomingCallActivity",
            fields = mapOf(
                "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                "keyguardLocked" to wasLocked,
                "coldAutoAnswer" to coldStart,
            )
        )

        val openMainIntent = Intent(this, MainActivity::class.java).apply {
            action = AndromedaCallService.ACTION_ANSWER_INCOMING_CALL
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
            putExtra(AndromedaCallService.EXTRA_ROOM_ID, roomId)
            putExtra(AndromedaCallService.EXTRA_CALLER_NAME, callerName)
            putExtra(AndromedaCallService.EXTRA_CALLER_PUBKEY, callerPubkey)
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && km != null && wasLocked) {
            try {
                km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
                    override fun onDismissSucceeded() {
                        AndromedaNativeLogger.logInfo(
                            type = "ANDROID_INCOMING_CALL_KEYGUARD",
                            module = "IncomingCallActivity",
                            fields = mapOf("result" to "succeeded", "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId))
                        )
                        launchMainActivitySafely(openMainIntent, "keyguard_succeeded")
                    }

                    override fun onDismissCancelled() {
                        AndromedaNativeLogger.logWarn(
                            type = "ANDROID_INCOMING_CALL_KEYGUARD",
                            module = "IncomingCallActivity",
                            anomaly = true,
                            fields = mapOf("result" to "cancelled", "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId))
                        )
                        launchMainActivitySafely(openMainIntent, "keyguard_cancelled")
                    }

                    override fun onDismissError() {
                        AndromedaNativeLogger.logWarn(
                            type = "ANDROID_INCOMING_CALL_KEYGUARD",
                            module = "IncomingCallActivity",
                            anomaly = true,
                            fields = mapOf("result" to "error", "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId))
                        )
                        launchMainActivitySafely(openMainIntent, "keyguard_error")
                    }
                })
                return
            } catch (err: Throwable) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_INCOMING_CALL_KEYGUARD",
                    module = "IncomingCallActivity",
                    message = err.message ?: "requestDismissKeyguard threw exception",
                    err = err,
                    fields = mapOf("roomIdPrefix" to AndromedaNativeLogger.maskId(roomId))
                )
            }
        }

        launchMainActivitySafely(openMainIntent, "direct")
    }

    private fun launchMainActivitySafely(openMainIntent: Intent, path: String) {
        try {
            startActivity(openMainIntent)
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_INCOMING_CALL_OVERLAY_DENIED",
                module = "IncomingCallActivity",
                message = err.message ?: "Failed to launch MainActivity for cold auto-answer",
                err = err,
                fields = mapOf(
                    "reason" to "launch_main_activity_failed",
                    "path" to path,
                    "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                )
            )
        }
        finish()
    }

    private fun handleRejectClick() {
        if (handledAction) return
        handledAction = true
        stopFallbackAlert()

        var serviceFallback = false
        val rejectIntent = Intent(this, AndromedaCallService::class.java).apply {
            action = AndromedaCallService.ACTION_REJECT_INCOMING_CALL
            putExtra(AndromedaCallService.EXTRA_ROOM_ID, roomId)
        }
        try {
            startService(rejectIntent)
        } catch (err: Throwable) {
            serviceFallback = true
            AndromedaNativeLogger.logWarn(
                type = "ANDROID_INCOMING_CALL_REJECT_FALLBACK",
                module = "IncomingCallActivity",
                anomaly = true,
                fields = mapOf(
                    "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                    "error" to (err.message ?: err.javaClass.simpleName),
                )
            )
            AndromedaCallService.markRoomDismissed(roomId)
            AndromedaCallService.dismissIncomingCall(this)
        }
        AndromedaNativeLogger.logInfo(
            type = "ANDROID_INCOMING_CALL_REJECTED",
            module = "IncomingCallActivity",
            fields = mapOf(
                "roomIdPrefix" to AndromedaNativeLogger.maskId(roomId),
                "serviceFallback" to serviceFallback,
            )
        )
        finish()
    }

    private fun startFallbackAlert() {
        try {
            val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)
            val rt = RingtoneManager.getRingtone(this, uri)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                rt?.isLooping = true
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                rt?.audioAttributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            }
            rt?.play()
            fallbackRingtone = rt
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_INCOMING_CALL_ALERT_ERROR",
                module = "IncomingCallActivity",
                message = err.message ?: "Fallback ringtone failed",
                err = err,
                fields = mapOf("component" to "ringtone")
            )
        }

        try {
            val vib = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }
            val pattern = longArrayOf(0L, 700L, 450L, 700L, 900L)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib?.vibrate(VibrationEffect.createWaveform(pattern, 0))
            } else {
                @Suppress("DEPRECATION")
                vib?.vibrate(pattern, 0)
            }
            fallbackVibrator = vib
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_INCOMING_CALL_ALERT_ERROR",
                module = "IncomingCallActivity",
                message = err.message ?: "Fallback vibrator failed",
                err = err,
                fields = mapOf("component" to "vibrator")
            )
        }
    }

    private fun stopFallbackAlert() {
        try {
            fallbackRingtone?.stop()
        } catch (_: Throwable) {
            // Игнорируем
        }
        fallbackRingtone = null

        try {
            fallbackVibrator?.cancel()
        } catch (_: Throwable) {
            // Игнорируем
        }
        fallbackVibrator = null
    }

    private fun extractInitials(name: String): String {
        val parts = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        if (parts.isEmpty()) return "Λ"
        if (parts.size == 1) return parts[0].take(2).uppercase()
        return (parts[0].take(1) + parts[1].take(1)).uppercase()
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()
    }
}
