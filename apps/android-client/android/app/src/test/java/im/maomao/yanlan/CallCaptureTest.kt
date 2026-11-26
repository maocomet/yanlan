package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.sin

class CallCaptureTest {
    private class StubVoiceDetector(private val decide: (ShortArray) -> Boolean) : VoiceDetector {
        override val name: String = "stub_silero"
        override fun isSpeech(frame512: ShortArray): Boolean = decide(frame512)
    }

    private fun toneFrame(amplitude: Int, freqHz: Double = 280.0): ShortArray =
        ShortArray(SpeechFrames.FRAME_SAMPLES) { i ->
            (sin(2.0 * Math.PI * freqHz * i / 16000.0) * amplitude).toInt().toShort()
        }

    private fun silentFrame(): ShortArray = ShortArray(SpeechFrames.FRAME_SAMPLES)

    @Test
    fun silenceAndBlockedEchoDoNotStartOrUpload() {
        val vad = SpeechFrames(StubVoiceDetector { true })
        repeat(40) {
            vad.accept(
                toneFrame(12000),
                CaptureGate(allowStart = false, requireEnergyFloor = Double.POSITIVE_INFINITY, onsetFrames = 4),
                { fail("echo should not start") },
                { fail("echo should not upload") },
            )
        }
        val quietVad = SpeechFrames(StubVoiceDetector { false })
        repeat(40) {
            quietVad.accept(
                silentFrame(),
                CaptureGate(),
                { fail("silence should not start") },
                { fail("silence should not upload") },
            )
        }
    }

    @Test
    fun softWhisperSpeechTriggersAndPadsShortReplyForServerValidation() {
        // Amplitude 220 -> RMS ~ 0.0047 (much softer than old 0.017 threshold!)
        val softFrame = toneFrame(220)
        val vad = SpeechFrames(StubVoiceDetector { computeRms(it) > 0.003 })
        var starts = 0
        var cancels = 0
        val outputs = mutableListOf<UtteranceResult>()

        // Warm noise floor with quiet background (amp 30 -> RMS ~0.0006)
        repeat(10) { vad.accept(toneFrame(30), CaptureGate(), { starts++ }, { outputs.add(it) }, { cancels++ }) }
        // Short soft reply "嗯" (~4 frames = 128ms) followed by trailing silence
        repeat(4) { vad.accept(softFrame, CaptureGate(), { starts++ }, { outputs.add(it) }, { cancels++ }) }
        repeat(20) { vad.accept(silentFrame(), CaptureGate(), { starts++ }, { outputs.add(it) }, { cancels++ }) }

        assertEquals(1, starts)
        assertEquals(0, cancels)
        val res = outputs.single()
        assertEquals(128, res.speechMs) // excludes pre-roll, trailing silence and PCM padding
        assertEquals("RIFF", String(res.wav, 0, 4))
        val pcmBytes = ByteBuffer.wrap(res.wav).order(ByteOrder.LITTLE_ENDIAN).getInt(40)
        // Must be padded to >= 15360 bytes (0.48s) so ffprobe/WAV >= 0.35s always accepts short "嗯/好"
        assertTrue("Expected padded PCM >= 15360, got $pcmBytes", pcmBytes >= SpeechFrames.MIN_SERVER_PCM_BYTES)
    }

    @Test
    fun mergesNaturalMidSentencePauseAndSeparatesTwoUtterances() {
        val vad = SpeechFrames(StubVoiceDetector { computeRms(it) > 0.01 })
        var starts = 0
        val outputs = mutableListOf<UtteranceResult>()
        val voice = toneFrame(2000)
        val silence = silentFrame()

        // Sentence 1 with brief 256ms pause (8 frames < 14/16 tail hold) -> single utterance
        repeat(15) { vad.accept(voice, CaptureGate(), { starts++ }, { outputs.add(it) }) }
        repeat(8) { vad.accept(silence, CaptureGate(), { starts++ }, { outputs.add(it) }) }
        repeat(15) { vad.accept(voice, CaptureGate(), { starts++ }, { outputs.add(it) }) }
        repeat(20) { vad.accept(silence, CaptureGate(), { starts++ }, { outputs.add(it) }) }

        // Sentence 2 right after
        repeat(10) { vad.accept(voice, CaptureGate(), { starts++ }, { outputs.add(it) }) }
        repeat(20) { vad.accept(silence, CaptureGate(), { starts++ }, { outputs.add(it) }) }

        assertEquals(2, starts)
        assertEquals(2, outputs.size)
    }

    @Test
    fun falseTransientOnsetCallsCancelSoStateNeverSticks() {
        val vad = SpeechFrames(StubVoiceDetector { computeRms(it) > 0.01 })
        var starts = 0
        var cancels = 0
        val outputs = mutableListOf<UtteranceResult>()

        // Only 2 voiced frames (below MIN_VALID_VOICED_FRAMES = 3) -> starts at frame 2, then silence cancels cleanly
        repeat(2) { vad.accept(toneFrame(2000), CaptureGate(onsetFrames = 2), { starts++ }, { outputs.add(it) }, { cancels++ }) }
        repeat(20) { vad.accept(silentFrame(), CaptureGate(), { starts++ }, { outputs.add(it) }, { cancels++ }) }

        assertEquals(1, starts)
        assertEquals(0, outputs.size)
        assertEquals(1, cancels)
    }
}
