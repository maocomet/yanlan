package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class CallCaptureTest {
    @Test fun silenceAndPlaybackEchoDoNotUpload() {
        val vad=SpeechFrames()
        repeat(100) { vad.accept(ShortArray(320){12000},Double.POSITIVE_INFINITY,{fail("echo")},{fail("upload")}) }
        repeat(100) { vad.accept(ShortArray(320),0.02,{fail("silence")},{fail("upload")}) }
    }
    @Test fun mergesBriefPausesAndEmitsOnePcmWav() {
        val vad=SpeechFrames()
        var starts=0
        val chunks=mutableListOf<ByteArray>()
        fun frames(n:Int, signal:Short) = repeat(n) {
            vad.accept(ShortArray(320){signal},0.02,{starts++},{chunks.add(it)})
        }
        frames(25,2000); frames(12,0); frames(25,2000); frames(45,0)
        assertEquals(1,starts)
        val wav=chunks.single()
        assertEquals("RIFF",String(wav,0,4))
        assertEquals(wav.size-44,ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN).getInt(40))
    }
}
