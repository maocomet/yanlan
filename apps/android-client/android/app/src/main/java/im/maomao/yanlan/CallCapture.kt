package im.maomao.yanlan

import android.annotation.SuppressLint
import android.media.*
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sqrt

/** 20 ms PCM frames. Retain only a short pre-roll and the current utterance in RAM. */
internal class SpeechFrames {
    private val lead = ArrayDeque<ByteArray>()
    private var speech: ByteArrayOutputStream? = null
    private var consecutive = 0
    private var quiet = 0
    fun reset() { lead.clear(); speech = null; consecutive = 0; quiet = 0 }
    fun accept(samples: ShortArray, threshold: Double, onStart: () -> Unit, onEnd: (ByteArray) -> Unit): Double {
        val rms = sqrt(samples.sumOf { it.toDouble() * it } / samples.size) / 32768
        val bytes = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        samples.forEach { bytes.putShort(it) }
        val frame = bytes.array()
        val voiced = rms > threshold
        consecutive = if (voiced) consecutive + 1 else 0
        if (speech == null) {
            lead.addLast(frame)
            if (lead.size > 12) lead.removeFirst()
            if (consecutive < 4) return rms
            speech = ByteArrayOutputStream().also { out -> lead.forEach(out::write); lead.clear() }
            onStart()
        } else speech?.write(frame)
        quiet = if (voiced) 0 else quiet + 1
        val out = speech ?: return rms
        if (quiet >= 34 || out.size() >= 8 * 1024 * 1024 - 1024) {
            if (out.size() >= 16000) onEnd(wav(out.toByteArray()))
            reset()
        }
        return rms
    }
    private fun wav(pcm: ByteArray): ByteArray {
        val b = ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVEfmt ".toByteArray())
        b.putInt(16).putShort(1).putShort(1).putInt(16000).putInt(32000).putShort(2).putShort(16)
        return b.put("data".toByteArray()).putInt(pcm.size).put(pcm).array()
    }
}

internal class CallCapture(private val threshold: (Boolean, Double) -> Double, private val start: () -> Unit,
                           private val end: (ByteArray) -> Unit, private val failed: () -> Unit) {
    @Volatile private var running = true
    @Volatile var level = 0.0
    @SuppressLint("MissingPermission") // Permission checked before the visible activity starts the service.
    fun run() {
        var mic: AudioRecord? = null
        var echo: AcousticEchoCanceler? = null
        var noise: NoiseSuppressor? = null
        try {
            val size = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val input = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION,16000,AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,maxOf(size,3200))
            mic = input
            if (AcousticEchoCanceler.isAvailable()) echo = AcousticEchoCanceler.create(input.audioSessionId)
            if (NoiseSuppressor.isAvailable()) noise = NoiseSuppressor.create(input.audioSessionId)
            echo?.enabled = true
            noise?.enabled = true
            val vad = SpeechFrames()
            val frame = ShortArray(320)
            input.startRecording()
            while (running) {
                val n = input.read(frame,0,frame.size)
                check(n > 0)
                if (running) {
                    val samples=if(n==frame.size) frame else frame.copyOf(n)
                    val peak=sqrt(samples.sumOf { it.toDouble()*it } / n)/32768
                    level=vad.accept(samples,threshold(echo?.enabled == true,peak),start,end)
                }
            }
        } catch (_: Exception) { if (running) failed() }
        finally { runCatching { mic?.stop() }; mic?.release(); echo?.release(); noise?.release() }
    }
    fun stop() { running = false }
}
