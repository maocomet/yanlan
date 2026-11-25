package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.SequenceInputStream
import java.util.Collections

class Mp3FrameReaderTest {
    private fun makeMpegFrames(count: Int): ByteArray {
        val frame = ByteArray(417)
        frame[0] = 0xff.toByte()
        frame[1] = 0xfb.toByte()
        frame[2] = 0x90.toByte()
        frame[3] = 0x00
        val out = ByteArray(count * 417)
        for (i in 0 until count) frame.copyInto(out, i * 417)
        return out
    }

    @Test
    fun skipsId3v2AndTrailingTagAndYieldsExactMpegFrames() {
        val id3 = ByteArray(20)
        id3[0] = 'I'.code.toByte()
        id3[1] = 'D'.code.toByte()
        id3[2] = '3'.code.toByte()
        id3[9] = 10 // 10-byte body + 10-byte header
        val frames = makeMpegFrames(4)
        val tag = ByteArray(128)
        tag[0] = 'T'.code.toByte()
        tag[1] = 'A'.code.toByte()
        tag[2] = 'G'.code.toByte()

        // Split across multiple input streams to simulate chunked network reads
        val stream = SequenceInputStream(
            Collections.enumeration(
                listOf(
                    ByteArrayInputStream(id3.copyOfRange(0, 5)),
                    ByteArrayInputStream(id3.copyOfRange(5, 20) + frames.copyOfRange(0, 100)),
                    ByteArrayInputStream(frames.copyOfRange(100, frames.size) + tag),
                ),
            ),
        )

        val reader = Mp3FrameReader(stream)
        val extracted = mutableListOf<MpegFrame>()
        while (true) {
            val next = reader.nextFrame() ?: break
            extracted.add(next)
        }
        assertEquals(4, extracted.size)
        assertEquals(44100, extracted[0].sampleRate)
        assertEquals(2, extracted[0].channels)
        assertEquals(417, extracted[0].bytes.size)
    }

    @Test
    fun rejectsCorruptOrTruncatedFrames() {
        val corrupt = ByteArray(100) { 0x11 }
        val reader = Mp3FrameReader(ByteArrayInputStream(corrupt))
        assertThrows(IllegalStateException::class.java) {
            reader.nextFrame()
        }
    }
}
