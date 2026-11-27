package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test
import java.time.Instant
import java.util.TimeZone

class ScreenUsageCalculatorTest {
    @Test
    fun calculatesShanghaiDaysCrossingMidnightIndependentOfHostTimezone() {
        val originalTz = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone("America/Los_Angeles"))
        try {
            // 2026-11-26 23:50 CST = 2026-11-26T15:50:00Z
            // 2026-11-27 00:15 CST = 2026-11-26T16:15:00Z
            // 2026-11-27 09:00 CST = 2026-11-27T01:00:00Z
            val tPreScreenOn = Instant.parse("2026-11-26T15:50:00Z").toEpochMilli()
            val tMidnightAppOn = Instant.parse("2026-11-26T15:55:00Z").toEpochMilli()
            val tUnlock = Instant.parse("2026-11-26T16:05:00Z").toEpochMilli()
            val tScreenOff = Instant.parse("2026-11-26T16:15:00Z").toEpochMilli()
            val collectedAt = Instant.parse("2026-11-27T01:00:00Z").toEpochMilli()

            val events = listOf(
                ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_INTERACTIVE, tPreScreenOn),
                ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_RESUMED, tMidnightAppOn, "com.chat.app", "MainActivity"),
                ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_KEYGUARD_HIDDEN, tUnlock),
                ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_PAUSED, tScreenOff, "com.chat.app", "MainActivity"),
                ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_NON_INTERACTIVE, tScreenOff),
            )

            val days = ScreenUsageCalculator.calculate(events, collectedAt, 30) { pkg ->
                if (pkg == "com.chat.app") "聊天" else pkg
            }
            assertEquals(2, days.size)

            val day1 = days[0] // 2026-11-26
            assertEquals("2026-11-26", day1.dayDate)
            assertEquals(10 * 60_000L, day1.screenInteractiveMs)
            assertEquals(0, day1.unlockCount)
            assertEquals("partial", day1.completeness) // truncated start after 00:00 CST
            assertEquals(5 * 60_000L, day1.apps.single().foregroundMs)

            val day2 = days[1] // 2026-11-27
            assertEquals("2026-11-27", day2.dayDate)
            assertEquals(15 * 60_000L, day2.screenInteractiveMs)
            assertEquals(1, day2.unlockCount)
            assertEquals("complete", day2.completeness)
            assertEquals(tScreenOff, day2.lastScreenActivityAtMs)
            assertEquals("screen_non_interactive", day2.lastScreenActivityType)
            assertEquals("聊天", day2.apps.single().displayName)
            assertEquals(15 * 60_000L, day2.apps.single().foregroundMs)
        } finally {
            TimeZone.setDefault(originalTz)
        }
    }

    @Test
    fun mergesSameAppActivitiesKeepsMultiWindowSeparateAndNeverSumsAppsAsScreenTime() {
        val base = Instant.parse("2026-11-27T00:00:00Z").toEpochMilli() // 08:00 CST
        val events = listOf(
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_INTERACTIVE, base),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_RESUMED, base, "com.app.a", "Act1"),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_RESUMED, base + 60_000L, "com.app.a", "Act2"),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_RESUMED, base + 60_000L, "com.app.b", "Split"),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_PAUSED, base + 300_000L, "com.app.a", "Act1"),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_ACTIVITY_STOPPED, base + 300_000L, "com.app.a", "Act2"),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_NON_INTERACTIVE, base + 300_000L),
        )
        val days = ScreenUsageCalculator.calculate(events, base + 600_000L, 30) { pkg ->
            if (pkg.startsWith("com.app.")) "同名应用" else pkg
        }
        val day = days.single()
        assertEquals(300_000L, day.screenInteractiveMs)
        assertEquals(2, day.apps.size)
        // App A overlapping Act1+Act2 merges to 300_000ms (not 540_000ms); App B closes on screen-off at 240_000ms
        assertEquals(300_000L, day.apps.first { it.packageName == "com.app.a" }.foregroundMs)
        assertEquals(240_000L, day.apps.first { it.packageName == "com.app.b" }.foregroundMs)
    }

    @Test
    fun handlesGenuineZeroDayEmptyEventsAndMissingEndWithClockJump() {
        assertTrue(ScreenUsageCalculator.calculate(emptyList(), 1_795_500_000_000L, 30).isEmpty())

        val day1Start = Instant.parse("2026-11-25T16:00:00Z").toEpochMilli() // 2026-11-26 00:00 CST
        val day2Collected = Instant.parse("2026-11-27T04:00:00Z").toEpochMilli() // 2026-11-27 12:00 CST
        val events = listOf(
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_INTERACTIVE, day1Start + 1000L),
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_INTERACTIVE, day1Start + 2000L), // duplicate start
            ScreenUsageCalculator.RawUsageEvent(ScreenUsageCalculator.EVENT_SCREEN_NON_INTERACTIVE, day1Start + 61_000L),
        )
        val days = ScreenUsageCalculator.calculate(events, day2Collected, 30)
        assertEquals(2, days.size)
        assertEquals("partial", days[0].completeness)
        assertEquals(60_000L, days[0].screenInteractiveMs)
        assertEquals("complete", days[1].completeness)
        assertEquals(0L, days[1].screenInteractiveMs)
    }
}
