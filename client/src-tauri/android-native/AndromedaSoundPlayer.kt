package app.sparta.messenger

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.tanh

/**
 * Нативный полномасштабный (0 dBFS с мягким лимитером без клиппинга) синтезатор звуков
 * Andromeda поверх Android AudioTrack с жёсткой привязкой к аппаратным аудиопотокам:
 * - UI-эффекты (мут, вход/выход, стрим, друг онлайн) -> USAGE_MEDIA (STREAM_MUSIC)
 *   или USAGE_VOICE_COMMUNICATION во время активного разговора;
 * - Уведомления о сообщениях -> USAGE_NOTIFICATION (STREAM_NOTIFICATION);
 * - Входящий звонок -> USAGE_NOTIFICATION_RINGTONE (STREAM_RING);
 * - Исходящие гудки -> USAGE_VOICE_COMMUNICATION (STREAM_VOICE_CALL).
 */
object AndromedaSoundPlayer {

    private const val SAMPLE_RATE = 48_000

    private data class ToneSpec(
        val startFreq: Double,
        val endFreq: Double,
        val delaySec: Double,
        val durationSec: Double,
        val amplitude: Double,
        val triangle: Boolean = false,
    )

    private val playExecutor = Executors.newCachedThreadPool()
    private val loopScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

    @Volatile
    private var ringtoneFuture: ScheduledFuture<*>? = null

    @Volatile
    private var dialtoneFuture: ScheduledFuture<*>? = null

    @Volatile
    private var activeRingtoneTrack: AudioTrack? = null

    @Volatile
    private var activeDialtoneTrack: AudioTrack? = null

    fun playOneShot(kind: String, volumePercent: Int, inCall: Boolean) {
        val scale = volumePercent.coerceIn(0, 100) / 100.0
        if (scale <= 0.001) return

        val (usage, tones) = when (kind) {
            "msg_received" -> Pair(
                AudioAttributes.USAGE_NOTIFICATION,
                listOf(
                    ToneSpec(740.0, 740.0, 0.0, 0.09, 0.85),
                    ToneSpec(987.77, 987.77, 0.065, 0.12, 0.80),
                )
            )
            "peer_joined" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(
                    ToneSpec(523.25, 523.25, 0.0, 0.11, 0.82),
                    ToneSpec(659.25, 659.25, 0.08, 0.11, 0.84),
                    ToneSpec(783.99, 783.99, 0.16, 0.17, 0.88),
                )
            )
            "peer_left" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(
                    ToneSpec(659.25, 659.25, 0.0, 0.11, 0.82),
                    ToneSpec(440.0, 440.0, 0.09, 0.17, 0.84),
                )
            )
            "mute_on" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(ToneSpec(360.0, 250.0, 0.0, 0.08, 0.82, triangle = true))
            )
            "mute_off" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(ToneSpec(310.0, 480.0, 0.0, 0.08, 0.82, triangle = true))
            )
            "ptt_on" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(ToneSpec(620.0, 620.0, 0.0, 0.04, 0.68))
            )
            "ptt_off" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(ToneSpec(410.0, 410.0, 0.0, 0.04, 0.68))
            )
            "friend_online" -> Pair(
                AudioAttributes.USAGE_MEDIA,
                listOf(
                    ToneSpec(587.33, 587.33, 0.0, 0.12, 0.72, triangle = true),
                    ToneSpec(880.0, 880.0, 0.09, 0.16, 0.74, triangle = true),
                )
            )
            "stream_started", "test" -> Pair(
                if (inCall) AudioAttributes.USAGE_VOICE_COMMUNICATION else AudioAttributes.USAGE_MEDIA,
                listOf(
                    ToneSpec(523.25, 554.37, 0.0, 0.13, 0.82),
                    ToneSpec(1046.5, 1046.5, 0.0, 0.11, 0.25, triangle = true),
                    ToneSpec(783.99, 783.99, 0.105, 0.22, 0.86),
                    ToneSpec(1567.98, 1567.98, 0.11, 0.16, 0.24, triangle = true),
                )
            )
            else -> return
        }

        playExecutor.execute {
            val pcm = renderTonesPcm16(tones, scale)
            playPcmBuffer(pcm, usage, trackSlot = null, kind = kind)
        }
    }

    @Synchronized
    fun startLoop(kind: String, volumePercent: Int) {
        stopLoop(kind)
        val scale = volumePercent.coerceIn(0, 100) / 100.0
        if (scale <= 0.001) return

        when (kind) {
            "ringtone" -> {
                val tones = listOf(
                    ToneSpec(523.25, 523.25, 0.0, 0.18, 0.90),
                    ToneSpec(659.25, 659.25, 0.16, 0.18, 0.90),
                    ToneSpec(783.99, 783.99, 0.32, 0.24, 0.94),
                    ToneSpec(1046.5, 1046.5, 0.50, 0.32, 0.80, triangle = true),
                )
                val pcm = renderTonesPcm16(tones, scale)
                ringtoneFuture = loopScheduler.scheduleAtFixedRate(
                    {
                        playPcmBuffer(
                            pcm,
                            AudioAttributes.USAGE_NOTIFICATION_RINGTONE,
                            trackSlot = "ringtone",
                            kind = "ringtone"
                        )
                    },
                    0L,
                    2_200L,
                    TimeUnit.MILLISECONDS
                )
            }
            "dialtone" -> {
                val tones = listOf(
                    ToneSpec(440.0, 440.0, 0.0, 0.34, 0.55),
                    ToneSpec(480.0, 480.0, 0.0, 0.34, 0.45),
                )
                val pcm = renderTonesPcm16(tones, scale)
                dialtoneFuture = loopScheduler.scheduleAtFixedRate(
                    {
                        playPcmBuffer(
                            pcm,
                            AudioAttributes.USAGE_VOICE_COMMUNICATION,
                            trackSlot = "dialtone",
                            kind = "dialtone"
                        )
                    },
                    0L,
                    2_600L,
                    TimeUnit.MILLISECONDS
                )
            }
        }
    }

    @Synchronized
    fun stopLoop(kind: String) {
        if (kind == "ringtone" || kind == "all") {
            ringtoneFuture?.cancel(true)
            ringtoneFuture = null
            stopAndReleaseTrack(activeRingtoneTrack)
            activeRingtoneTrack = null
        }
        if (kind == "dialtone" || kind == "all") {
            dialtoneFuture?.cancel(true)
            dialtoneFuture = null
            stopAndReleaseTrack(activeDialtoneTrack)
            activeDialtoneTrack = null
        }
    }

    private fun renderTonesPcm16(tones: List<ToneSpec>, masterScale: Double): ShortArray {
        val totalSec = (tones.maxOfOrNull { it.delaySec + it.durationSec } ?: 0.1) + 0.03
        val totalSamples = (totalSec * SAMPLE_RATE).toInt().coerceAtLeast(1)
        val mix = DoubleArray(totalSamples)

        for (tone in tones) {
            val startIdx = (tone.delaySec * SAMPLE_RATE).toInt().coerceAtLeast(0)
            val len = (tone.durationSec * SAMPLE_RATE).toInt().coerceAtLeast(1)
            val endIdx = (startIdx + len).coerceAtMost(totalSamples)
            val attackSamples = (0.012 * SAMPLE_RATE).toInt().coerceAtLeast(1)
            var phase = 0.0

            for (i in startIdx until endIdx) {
                val localIdx = i - startIdx
                val progress = localIdx.toDouble() / len.toDouble()
                val freq = if (abs(tone.endFreq - tone.startFreq) > 0.1) {
                    tone.startFreq * (tone.endFreq / tone.startFreq).pow(progress)
                } else {
                    tone.startFreq
                }

                phase += (2.0 * PI * freq) / SAMPLE_RATE
                val wave = if (tone.triangle) {
                    val normPhase = ((phase / (2.0 * PI)) % 1.0 + 1.0) % 1.0
                    4.0 * abs(normPhase - 0.5) - 1.0
                } else {
                    sin(phase)
                }

                val env = if (localIdx < attackSamples) {
                    localIdx.toDouble() / attackSamples.toDouble()
                } else {
                    val decayProg = (localIdx - attackSamples).toDouble() /
                        (len - attackSamples).coerceAtLeast(1).toDouble()
                    exp(-4.2 * decayProg)
                }

                mix[i] += wave * tone.amplitude * env * masterScale
            }
        }

        val pcm = ShortArray(totalSamples)
        for (i in 0 until totalSamples) {
            // Мягкий защитный лимитер tanh около 0 dBFS: максимальная громкость без хрипов и клиппинга
            val limited = tanh(mix[i] * 1.15) * 0.96
            pcm[i] = (limited * Short.MAX_VALUE).toInt()
                .coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
                .toShort()
        }
        return pcm
    }

    private fun playPcmBuffer(pcm: ShortArray, usage: Int, trackSlot: String?, kind: String) {
        var track: AudioTrack? = null
        try {
            val byteLen = pcm.size * 2
            val rawMinBuf = AudioTrack.getMinBufferSize(
                SAMPLE_RATE,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            if (rawMinBuf < 0) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_SOUND_ERROR",
                    module = "AndromedaSoundPlayer",
                    message = "AudioTrack.getMinBufferSize returned error",
                    fields = mapOf(
                        "reason" to "min_buffer_error",
                        "kind" to kind,
                        "usage" to usage,
                        "rawMinBuf" to rawMinBuf,
                        "sampleRate" to SAMPLE_RATE,
                    )
                )
            }
            val minBuf = rawMinBuf.coerceAtLeast(2048)

            val attrs = AudioAttributes.Builder()
                .setUsage(usage)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()

            val format = AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()

            track = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(format)
                .setBufferSizeInBytes(maxOf(minBuf, byteLen))
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()

            if (track.state != AudioTrack.STATE_INITIALIZED) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_SOUND_ERROR",
                    module = "AndromedaSoundPlayer",
                    message = "AudioTrack failed to initialize",
                    fields = mapOf(
                        "reason" to "audio_track_not_initialized",
                        "kind" to kind,
                        "usage" to usage,
                        "trackState" to track.state,
                    )
                )
                return
            }

            if (trackSlot == "ringtone") {
                stopAndReleaseTrack(activeRingtoneTrack)
                activeRingtoneTrack = track
            } else if (trackSlot == "dialtone") {
                stopAndReleaseTrack(activeDialtoneTrack)
                activeDialtoneTrack = track
            }

            val written = track.write(pcm, 0, pcm.size)
            if (written < 0) {
                AndromedaNativeLogger.logError(
                    type = "ANDROID_SOUND_ERROR",
                    module = "AndromedaSoundPlayer",
                    message = "AudioTrack write failed",
                    fields = mapOf(
                        "reason" to "audio_track_write_error",
                        "kind" to kind,
                        "usage" to usage,
                        "writeCode" to written,
                    )
                )
                return
            }
            track.play()

            val waitMs = ((pcm.size.toLong() * 1000L) / SAMPLE_RATE) + 45L
            Thread.sleep(waitMs)
        } catch (_: InterruptedException) {
            // Прервано остановкой цикла
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_SOUND_ERROR",
                module = "AndromedaSoundPlayer",
                message = err.message ?: "AudioTrack playback failed",
                err = err,
                fields = mapOf(
                    "reason" to "playback_exception",
                    "kind" to kind,
                    "usage" to usage,
                    "trackSlot" to (trackSlot ?: "oneshot"),
                )
            )
        } finally {
            if (trackSlot == "ringtone" && activeRingtoneTrack === track) {
                activeRingtoneTrack = null
            } else if (trackSlot == "dialtone" && activeDialtoneTrack === track) {
                activeDialtoneTrack = null
            }
            stopAndReleaseTrack(track)
        }
    }

    private fun stopAndReleaseTrack(track: AudioTrack?) {
        if (track == null) return
        try {
            if (track.playState == AudioTrack.PLAYSTATE_PLAYING) {
                track.stop()
            }
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_SOUND_ERROR",
                module = "AndromedaSoundPlayer",
                message = err.message ?: "AudioTrack stop failed",
                err = err,
                fields = mapOf("reason" to "track_stop_exception")
            )
        }
        try {
            track.release()
        } catch (err: Throwable) {
            AndromedaNativeLogger.logError(
                type = "ANDROID_SOUND_ERROR",
                module = "AndromedaSoundPlayer",
                message = err.message ?: "AudioTrack release failed",
                err = err,
                fields = mapOf("reason" to "track_release_exception")
            )
        }
    }
}
