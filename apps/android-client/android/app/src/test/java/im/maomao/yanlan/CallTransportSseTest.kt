package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test

class CallTransportSseTest {
    @Test
    fun parsesChunkedMultilineSseFramesAndSkipsPing() {
        val parser = SseFrameParser()
        val part1 = "id: 1\nevent: ping\ndata: {\"t\":123}\n\nid: 2\nevent: segment.audio_started\n"
        val part2 = "data: {\"turn_id\":\"t1\",\"segment\":{\"segment_id\":\"abc\"}}\n\n"

        val first = parser.feed(part1)
        assertEquals(0, first.size)

        val second = parser.feed(part2)
        assertEquals(1, second.size)
        assertEquals("2", second[0].id)
        assertEquals("segment.audio_started", second[0].event)
        assertEquals("{\"turn_id\":\"t1\",\"segment\":{\"segment_id\":\"abc\"}}", second[0].rawData)
    }

    @Test
    fun joinsMultilineDataFieldsCleanly() {
        val parser = SseFrameParser()
        val parsed = parser.feed("event: turn.updated\ndata: {\"a\":1,\ndata: \"b\":2}\n\n")
        assertEquals(1, parsed.size)
        assertEquals("turn.updated", parsed[0].event)
        assertEquals("{\"a\":1,\n\"b\":2}", parsed[0].rawData)
    }
}
