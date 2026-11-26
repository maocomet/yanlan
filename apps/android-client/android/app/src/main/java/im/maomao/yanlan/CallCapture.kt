package im.maomao.yanlan

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import com.konovalov.vad.silero.VadSilero
import com.konovalov.vad.silero.config.FrameSize
import com.konovalov.vad.silero.config.Mode
import com.konovalov.vad.silero.config.SampleRate
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

internal interface VoiceDetector : AutoCloseable {
    val name: String
    fun isSpeech(frame512: ShortArray): Boolean
    override fun close() {}
}

internal class SileroVoiceDetector(context: Context) : VoiceDetector {
    override val name: String = "silero"
    private val vad = VadSilero(
        context.applicationContext,
        SampleRate.SAMPLE_RATE_16K,
        FrameSize.FRAME_SIZE_512,
        Mode.NORMAL,
        0,
        0,
    )

    override fun isSpeech(frame512: ShortArray): Boolean = vad.isSpeech(frame512)

    override fun close() {
        runCatching { vad.close() }
    }
}

internal class AdaptiveRmsVoiceDetector(private val minFloor: Double = 0.0055) : VoiceDetector {
    override val name: String = "adaptive_rms"
    private var noiseFloor = 0.003

    override fun isSpeech(frame512: ShortArray): Boolean {
        val rms = computeRms(frame512)
        val speech = rms > maxOf(minFloor, noiseFloor * 2.4)
        if (!speech && rms < 0.03) {
            noiseFloor = noiseFloor * 0.96 + rms * 0.04
        }
        return speech
    }
}

internal fun computeRms(samples: ShortArray): Double {
    if (samples.isEmpty()) return 0.0
    var sum = 0.0
    for (s in samples) {
        val d = s.toDouble()
        sum += d * d
    }
    return sqrt(sum / samples.size) / 32768.0
}

internal data class CaptureGate(
    val allowStart: Boolean = true,
    val requireEnergyFloor: Double = 0.0020,
    val onsetFrames: Int = 2,
)

internal data class UtteranceResult(
    val wav: ByteArray,
    val speechMs: Int,
    val tailSilenceMs: Int,
    val peakRms: Double,
    val noiseFloorRms: Double,
    val endReason: String,
)

internal class AudioDiagnostics {
    @Volatile var vadEngine: String = "unknown"
    @Volatile var audioSource: Int = MediaRecorder.AudioSource.VOICE_COMMUNICATION
    @Volatile var routedDeviceType: Int = 0
    @Volatile var aecAvailable: Boolean = false
    @Volatile var aecEnabled: Boolean = false
    @Volatile var aecControl: Boolean = false
    @Volatile var nsAvailable: Boolean = false
    @Volatile var nsEnabled: Boolean = false
    @Volatile var nsControl: Boolean = false
    @Volatile var agcAvailable: Boolean = false
    @Volatile var agcEnabled: Boolean = false
    @Volatile var agcControl: Boolean = false
    @Volatile var noiseFloorRms: Double = 0.003
    @Volatile var lastSpeechPeakRms: Double = 0.0
    @Volatile var lastSpeechMs: Int = 0
    @Volatile var lastTailSilenceMs: Int = 0
    @Volatile var lastEndReason: String = ""

    fun toJson(): JSONObject = JSONObject()
        .put("vad_engine", vadEngine)
        .put("audio_source", audioSource)
        .put("routed_device_type", routedDeviceType)
        .put("aec_available", aecAvailable)
        .put("aec_enabled", aecEnabled)
        .put("aec_control", aecControl)
        .put("ns_available", nsAvailable)
        .put("ns_enabled", nsEnabled)
        .put("ns_control", nsControl)
        .put("agc_available", agcAvailable)
        .put("agc_enabled", agcEnabled)
        .put("agc_control", agcControl)
        .put("noise_floor_rms", Math.round(noiseFloorRms * 100000.0) / 100000.0)
        .put("last_speech_peak_rms", Math.round(lastSpeechPeakRms * 100000.0) / 100000.0)
        .put("last_speech_ms", lastSpeechMs)
        .put("last_tail_silence_ms", lastTailSilenceMs)
        .put("last_end_reason", lastEndReason)
}

/**
 * 32 ms PCM frames (512 samples @ 16 kHz) matching Silero VAD frame size.
 * Retains only a short pre-roll (320 ms) and the active utterance in RAM.
 */
internal class SpeechFrames(
    private val detector: VoiceDetector = AdaptiveRmsVoiceDetector(),
) {
    companion object {
        const val FRAME_SAMPLES = 512 // 32 ms @ 16 kHz
        const val FRAME_MS = 32
        const val PRE_ROLL_FRAMES = 10 // 320 ms
        const val MIN_VALID_VOICED_FRAMES = 3 // 96 ms (covers short "嗯/好")
        const val MIN_SERVER_PCM_BYTES = 15_360 // 480 ms @ 16 kHz mono 16-bit (>= 0.35s ffprobe/WAV guard)
        const val MAX_UTterance_BYTES = 8 * 1024 * 1024 - 1024
    }

    private val lead = ArrayDeque<ByteArray>()
    private var speech: ByteArrayOutputStream? = null
    private var consecutive = 0
    private var quiet = 0
    private var voicedFrames = 0
    private var totalFrames = 0
    private var peakRms = 0.0
    var noiseFloorRms = 0.003
        private set

    fun reset() {
        lead.clear()
        speech = null
        consecutive = 0
        quiet = 0
        voicedFrames = 0
        totalFrames = 0
        peakRms = 0.0
    }

    fun accept(
        samples: ShortArray,
        gate: CaptureGate,
        onStart: () -> Unit,
        onEnd: (UtteranceResult) -> Unit,
        onCancel: () -> Unit = {},
    ): Double {
        require(samples.size == FRAME_SAMPLES) { "Expected $FRAME_SAMPLES samples, got ${samples.size}" }
        val rms = computeRms(samples)
        val bytes = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (s in samples) bytes.putShort(s)
        val frame = bytes.array()

        val speechProbPositive = runCatching { detector.isSpeech(samples) }.getOrDefault(false)
        val energyFloor = if (speech == null) {
            maxOf(gate.requireEnergyFloor, noiseFloorRms * 1.35)
        } else {
            maxOf(0.0014, noiseFloorRms * 1.15)
        }
        val voiced = speechProbPositive && rms >= energyFloor

        if (speech == null) {
            if (!voiced && rms < 0.03) {
                noiseFloorRms = noiseFloorRms * 0.96 + rms * 0.04
            }
            if (!gate.allowStart) {
                lead.clear()
                consecutive = 0
                return rms
            }
            lead.addLast(frame)
            if (lead.size > PRE_ROLL_FRAMES) lead.removeFirst()
            consecutive = if (voiced) consecutive + 1 else 0
            if (consecutive < gate.onsetFrames) return rms

            speech = ByteArrayOutputStream().also { out ->
                lead.forEach(out::write)
                lead.clear()
            }
            voicedFrames = consecutive
            totalFrames = consecutive
            peakRms = rms
            quiet = 0
            onStart()
            return rms
        }

        speech?.write(frame)
        totalFrames += 1
        if (rms > peakRms) peakRms = rms
        if (voiced) {
            voicedFrames += 1
            quiet = 0
        } else {
            quiet += 1
        }

        val out = speech ?: return rms
        val activeMs = totalFrames * FRAME_MS
        val tailHoldFrames = if (activeMs >= 800) 14 else 16 // 448 ms or 512 ms trailing silence
        val reachedMax = out.size() >= MAX_UTterance_BYTES
        val reachedSilenceEnd = quiet >= tailHoldFrames

        if (reachedSilenceEnd || reachedMax) {
            val tailMs = quiet * FRAME_MS
            val endReason = if (reachedMax) "max_duration" else "silence_end"
            if (voicedFrames >= MIN_VALID_VOICED_FRAMES && out.size() > 0) {
                val pcm = padPcm(out.toByteArray())
                onEnd(
                    UtteranceResult(
                        wav = wav(pcm),
                        speechMs = voicedFrames * FRAME_MS,
                        tailSilenceMs = tailMs,
                        peakRms = peakRms,
                        noiseFloorRms = noiseFloorRms,
                        endReason = endReason,
                    ),
                )
            } else {
                onCancel()
            }
            reset()
        }
        return rms
    }

    private fun padPcm(pcm: ByteArray): ByteArray {
        if (pcm.size >= MIN_SERVER_PCM_BYTES) return pcm
        val padded = ByteArray(MIN_SERVER_PCM_BYTES)
        pcm.copyInto(padded)
        return padded
    }

    private fun wav(pcm: ByteArray): ByteArray {
        val b = ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVEfmt ".toByteArray())
        b.putInt(16).putShort(1).putShort(1).putInt(16000).putInt(32000).putShort(2).putShort(16)
        return b.put("data".toByteArray()).putInt(pcm.size).put(pcm).array()
    }
}

internal class CallCapture(
    private val context: Context,
    private val gateProvider: (aecActive: Boolean, agcActive: Boolean, rms: Double) -> CaptureGate,
    private val start: () -> Unit,
    private val end: (UtteranceResult) -> Unit,
    private val cancel: () -> Unit,
    private val failed: () -> Unit,
) {
    @Volatile private var running = true
    @Volatile var level = 0.0
    val diagnostics = AudioDiagnostics()

    @SuppressLint("MissingPermission") // Permission checked before the visible activity starts the service.
    fun run() {
        var mic: AudioRecord? = null
        var echo: AcousticEchoCanceler? = null
        var noise: NoiseSuppressor? = null
        var agc: AutomaticGainControl? = null
        var detector: VoiceDetector? = null
        try {
            detector = runCatching { SileroVoiceDetector(context) }.getOrElse { AdaptiveRmsVoiceDetector() }
            diagnostics.vadEngine = detector.name

            val minBuf = AudioRecord.getMinBufferSize(
                16000,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            )
            val input = AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                16000,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf, 4096),
            )
            mic = input
            check(input.state == AudioRecord.STATE_INITIALIZED) { "AudioRecord init failed" }
            diagnostics.audioSource = input.audioSource

            if (AcousticEchoCanceler.isAvailable()) {
                diagnostics.aecAvailable = true
                echo = configureEffect { AcousticEchoCanceler.create(input.audioSessionId) }
                diagnostics.aecEnabled = echo?.enabled == true
                diagnostics.aecControl = runCatching { echo?.hasControl() == true }.getOrDefault(false)
            }
            if (NoiseSuppressor.isAvailable()) {
                diagnostics.nsAvailable = true
                noise = configureEffect { NoiseSuppressor.create(input.audioSessionId) }
                diagnostics.nsEnabled = noise?.enabled == true
                diagnostics.nsControl = runCatching { noise?.hasControl() == true }.getOrDefault(false)
            }
            if (AutomaticGainControl.isAvailable()) {
                diagnostics.agcAvailable = true
                agc = configureEffect { AutomaticGainControl.create(input.audioSessionId) }
                diagnostics.agcEnabled = agc?.enabled == true
                diagnostics.agcControl = runCatching { agc?.hasControl() == true }.getOrDefault(false)
            }

            val vad = SpeechFrames(detector)
            val frame = ShortArray(SpeechFrames.FRAME_SAMPLES)
            var filled = 0
            input.startRecording()
            check(input.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "AudioRecord start failed" }
            diagnostics.routedDeviceType = input.routedDevice?.type ?: 0

            while (running) {
                val n = input.read(frame, filled, frame.size - filled)
                check(n >= 0)
                if (n == 0) {
                    Thread.sleep(5)
                    continue
                }
                filled += n
                if (filled == frame.size && running) {
                    diagnostics.routedDeviceType = input.routedDevice?.type ?: diagnostics.routedDeviceType
                    val rms = computeRms(frame)
                    val gate = gateProvider(diagnostics.aecEnabled, diagnostics.agcEnabled, rms)
                    level = vad.accept(
                        frame,
                        gate,
                        start,
                        { res ->
                            diagnostics.noiseFloorRms = res.noiseFloorRms
                            diagnostics.lastSpeechPeakRms = res.peakRms
                            diagnostics.lastSpeechMs = res.speechMs
                            diagnostics.lastTailSilenceMs = res.tailSilenceMs
                            diagnostics.lastEndReason = res.endReason
                            end(res)
                        },
                        cancel,
                    )
                    diagnostics.noiseFloorRms = vad.noiseFloorRms
                    filled = 0
                }
            }
        } catch (_: Exception) {
            if (running) failed()
        } finally {
            runCatching { mic?.stop() }
            mic?.release()
            runCatching { echo?.release() }
            runCatching { noise?.release() }
            runCatching { agc?.release() }
            runCatching { detector?.close() }
        }
    }

    private fun <T : AudioEffect> configureEffect(create: () -> T?): T? {
        val effect = runCatching { create() }.getOrNull() ?: return null
        runCatching { effect.enabled = true }
        return effect
    }

    fun stop() {
        running = false
    }
}
