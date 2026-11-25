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
        assertEquals("t1", second[0].data.getString("turn_id"))
        assertEquals("abc", second[0].data.getJSONObject("segment").getString("segment_id"))
    }
}
