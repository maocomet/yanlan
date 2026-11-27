package im.maomao.yanlan

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/**
 * Pure Kotlin screen-usage & foreground calculator using fixed Asia/Shanghai (+08:00)
 * natural days and UTC millisecond instants. Zero Android framework dependencies for JVM testing.
 */
object ScreenUsageCalculator {
    const val EVENT_ACTIVITY_RESUMED = 1
    const val EVENT_ACTIVITY_PAUSED = 2
    const val EVENT_SCREEN_INTERACTIVE = 15
    const val EVENT_SCREEN_NON_INTERACTIVE = 16
    const val EVENT_KEYGUARD_HIDDEN = 18
    const val EVENT_ACTIVITY_STOPPED = 23
    const val EVENT_DEVICE_SHUTDOWN = 26
    const val EVENT_DEVICE_STARTUP = 27

    private val SHANGHAI_OFFSET: ZoneOffset = ZoneOffset.ofHours(8)
    private val DAY_FORMAT: DateTimeFormatter = DateTimeFormatter.ISO_LOCAL_DATE

    data class RawUsageEvent(
        val eventType: Int,
        val timestampMs: Long,
        val packageName: String = "",
        val className: String = "",
    )

    data class AppUsageEntry(
        val packageName: String,
        val displayName: String,
        val foregroundMs: Long,
    )

    data class DaySummary(
        val dayDate: String,
        val timezone: String = "Asia/Shanghai",
        val collectedAtMs: Long,
        val coverageStartMs: Long?,
        val coverageEndMs: Long?,
        val completeness: String,
        val screenInteractiveMs: Long?,
        val unlockCount: Int?,
        val lastScreenActivityAtMs: Long?,
        val lastScreenActivityType: String?,
        val apps: List<AppUsageEntry>,
        val notes: List<String>,
    )

    private data class ActiveActivity(
        val key: String,
        val packageName: String,
        val startMs: Long,
    )

    fun shanghaiDayOf(epochMs: Long): LocalDate {
        return Instant.ofEpochMilli(epochMs).atOffset(SHANGHAI_OFFSET).toLocalDate()
    }

    fun shanghaiDayStartMs(day: LocalDate): Long {
        return day.atStartOfDay().toInstant(SHANGHAI_OFFSET).toEpochMilli()
    }

    fun calculate(
        events: List<RawUsageEvent>,
        collectedAtMs: Long,
        maxDays: Int = 30,
        resolveLabel: (String) -> String = { it },
    ): List<DaySummary> {
        if (events.isEmpty()) return emptyList()

        // Sort stably by timestamp; detect backwards clock jumps if raw order had significant regression.
        var clockJumpDetected = false
        for (i in 1 until events.size) {
            if (events[i].timestampMs + 60_000L < events[i - 1].timestampMs) {
                clockJumpDetected = true
                break
            }
        }
        val sorted = events
            .filter { it.timestampMs in 1L..collectedAtMs }
            .sortedBy { it.timestampMs }
        if (sorted.isEmpty()) return emptyList()

        val earliestEventMs = sorted.first().timestampMs
        val today = shanghaiDayOf(collectedAtMs)
        val minAllowedDay = today.minusDays((maxDays - 1).coerceAtLeast(0).toLong())
        val earliestEventDay = shanghaiDayOf(earliestEventMs)
        val firstDay = if (earliestEventDay.isBefore(minAllowedDay)) minAllowedDay else earliestEventDay
        val firstDayStartMs = shanghaiDayStartMs(firstDay)

        // Track continuous state from earliest retained event up to collectedAtMs.
        var screenOnStartMs: Long? = null
        val activeByKey = linkedMapOf<String, ActiveActivity>()

        // Advance through pre-window events (before firstDayStartMs) so boundary-crossing sessions carry into firstDay.
        var idx = 0
        while (idx < sorted.size && sorted[idx].timestampMs < firstDayStartMs) {
            val ev = sorted[idx]
            when (ev.eventType) {
                EVENT_SCREEN_INTERACTIVE -> if (screenOnStartMs == null) screenOnStartMs = ev.timestampMs
                EVENT_SCREEN_NON_INTERACTIVE -> screenOnStartMs = null
                EVENT_DEVICE_SHUTDOWN, EVENT_DEVICE_STARTUP -> {
                    screenOnStartMs = null
                    activeByKey.clear()
                }
                EVENT_ACTIVITY_RESUMED -> if (ev.packageName.isNotEmpty()) {
                    val key = "${ev.packageName}/${ev.className}"
                    activeByKey[key] = ActiveActivity(key, ev.packageName, ev.timestampMs)
                }
                EVENT_ACTIVITY_PAUSED, EVENT_ACTIVITY_STOPPED -> {
                    val key = "${ev.packageName}/${ev.className}"
                    activeByKey.remove(key)
                }
            }
            idx += 1
        }
        val hadPreWindowEvents = idx > 0

        val results = mutableListOf<DaySummary>()
        var cursorDay = firstDay
        while (!cursorDay.isAfter(today)) {
            val dayStartMs = shanghaiDayStartMs(cursorDay)
            val nextDayStartMs = shanghaiDayStartMs(cursorDay.plusDays(1))
            val dayWindowEndMs = minOf(nextDayStartMs, collectedAtMs)
            if (dayWindowEndMs <= dayStartMs && cursorDay == today) {
                cursorDay = cursorDay.plusDays(1)
                continue
            }

            // Clamp carried-over starts to dayStartMs.
            if (screenOnStartMs != null && screenOnStartMs < dayStartMs) {
                screenOnStartMs = dayStartMs
            }
            for ((k, act) in activeByKey.entries.toList()) {
                if (act.startMs < dayStartMs) {
                    activeByKey[k] = act.copy(startMs = dayStartMs)
                }
            }

            var dayScreenMs = 0L
            var dayUnlocks = 0
            var lastActivityMs: Long? = null
            var lastActivityType: String? = null
            var missingEndNote = false
            val packageIntervals = linkedMapOf<String, MutableList<Pair<Long, Long>>>()

            fun recordAppInterval(pkg: String, start: Long, end: Long) {
                if (pkg.isEmpty() || end <= start) return
                val list = packageIntervals.getOrPut(pkg) { mutableListOf() }
                list.add(start to end)
            }

            fun recordLastActivity(ts: Long, type: String) {
                if (lastActivityMs == null || ts >= lastActivityMs!!) {
                    lastActivityMs = ts
                    lastActivityType = type
                }
            }

            while (idx < sorted.size && sorted[idx].timestampMs < dayWindowEndMs) {
                val ev = sorted[idx]
                when (ev.eventType) {
                    EVENT_SCREEN_INTERACTIVE -> {
                        if (screenOnStartMs == null) {
                            screenOnStartMs = ev.timestampMs
                        } else {
                            // Duplicate start without end; treat as ongoing without double counting.
                            missingEndNote = true
                        }
                        recordLastActivity(ev.timestampMs, "screen_interactive")
                    }
                    EVENT_SCREEN_NON_INTERACTIVE -> {
                        val s = screenOnStartMs
                        if (s != null && ev.timestampMs > s) {
                            dayScreenMs += (ev.timestampMs - s)
                        }
                        screenOnStartMs = null
                        // Screen off closes dangling foreground activities cleanly.
                        for ((_, act) in activeByKey) {
                            recordAppInterval(act.packageName, act.startMs, ev.timestampMs)
                        }
                        activeByKey.clear()
                        recordLastActivity(ev.timestampMs, "screen_non_interactive")
                    }
                    EVENT_KEYGUARD_HIDDEN -> {
                        dayUnlocks += 1
                        recordLastActivity(ev.timestampMs, "keyguard_hidden")
                    }
                    EVENT_DEVICE_SHUTDOWN, EVENT_DEVICE_STARTUP -> {
                        val s = screenOnStartMs
                        if (s != null && ev.timestampMs > s) {
                            dayScreenMs += (ev.timestampMs - s)
                        }
                        screenOnStartMs = null
                        for ((_, act) in activeByKey) {
                            recordAppInterval(act.packageName, act.startMs, ev.timestampMs)
                        }
                        activeByKey.clear()
                    }
                    EVENT_ACTIVITY_RESUMED -> {
                        if (ev.packageName.isNotEmpty()) {
                            val key = "${ev.packageName}/${ev.className}"
                            if (!activeByKey.containsKey(key)) {
                                activeByKey[key] = ActiveActivity(key, ev.packageName, ev.timestampMs)
                            }
                            recordLastActivity(ev.timestampMs, "activity_resumed")
                        }
                    }
                    EVENT_ACTIVITY_PAUSED, EVENT_ACTIVITY_STOPPED -> {
                        val key = "${ev.packageName}/${ev.className}"
                        val act = activeByKey.remove(key)
                        if (act != null) {
                            recordAppInterval(act.packageName, act.startMs, ev.timestampMs)
                        }
                    }
                }
                idx += 1
            }

            // Close active intervals at dayWindowEndMs (carries over into next day via reassigned start).
            val openScreenStart = screenOnStartMs
            if (openScreenStart != null && dayWindowEndMs > openScreenStart) {
                dayScreenMs += (dayWindowEndMs - openScreenStart)
                screenOnStartMs = dayWindowEndMs
            }
            for ((k, act) in activeByKey.entries.toList()) {
                if (dayWindowEndMs > act.startMs) {
                    recordAppInterval(act.packageName, act.startMs, dayWindowEndMs)
                    activeByKey[k] = act.copy(startMs = dayWindowEndMs)
                }
            }

            // Merge overlapping intervals per package so multi-activity inside one app never double-counts.
            val apps = packageIntervals.mapNotNull { (pkg, rawIntervals) ->
                val mergedMs = mergeIntervalsTotalMs(rawIntervals).coerceIn(0L, dayWindowEndMs - dayStartMs)
                if (mergedMs <= 0L) null
                else AppUsageEntry(
                    packageName = pkg,
                    displayName = resolveLabel(pkg).ifBlank { pkg },
                    foregroundMs = mergedMs,
                )
            }.sortedByDescending { it.foregroundMs }

            val isEarliestDay = cursorDay == firstDay
            val truncatedStart = isEarliestDay && !hadPreWindowEvents && earliestEventMs > dayStartMs + 5 * 60_000L
            val coverageStartMs = if (truncatedStart) earliestEventMs else dayStartMs
            val notes = mutableListOf<String>()
            if (truncatedStart) notes.add("该日仅保留自系统最早可用事件起的部分统计")
            if (missingEndNote) notes.add("系统事件存在缺失结束标记，已按去重区间估算")
            if (clockJumpDetected) notes.add("检测到系统时间回退变化")

            val completeness = if (truncatedStart || missingEndNote || clockJumpDetected) "partial" else "complete"
            results.add(
                DaySummary(
                    dayDate = cursorDay.format(DAY_FORMAT),
                    collectedAtMs = collectedAtMs,
                    coverageStartMs = coverageStartMs,
                    coverageEndMs = dayWindowEndMs,
                    completeness = completeness,
                    screenInteractiveMs = dayScreenMs.coerceIn(0L, 86_400_000L),
                    unlockCount = dayUnlocks,
                    lastScreenActivityAtMs = lastActivityMs,
                    lastScreenActivityType = lastActivityType,
                    apps = apps,
                    notes = notes,
                ),
            )
            cursorDay = cursorDay.plusDays(1)
        }

        return results
    }

    private fun mergeIntervalsTotalMs(intervals: List<Pair<Long, Long>>): Long {
        if (intervals.isEmpty()) return 0L
        val sorted = intervals.sortedBy { it.first }
        var total = 0L
        var curStart = sorted[0].first
        var curEnd = sorted[0].second
        for (i in 1 until sorted.size) {
            val (s, e) = sorted[i]
            if (s <= curEnd) {
                if (e > curEnd) curEnd = e
            } else {
                total += (curEnd - curStart)
                curStart = s
                curEnd = e
            }
        }
        total += (curEnd - curStart)
        return total
    }
}
