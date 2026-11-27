package im.maomao.yanlan

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Process
import android.os.UserManager
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/**
 * Collects transient Android UsageEvents in memory and outputs compact per-day Asia/Shanghai
 * summaries via ScreenUsageCalculator. Raw event timelines are never persisted or uploaded.
 */
object ScreenUsageCollector {
    private const val DAY_MS = 86_400_000L

    fun hasUsagePermission(context: Context): Boolean {
        val appOps = context.getSystemService(AppOpsManager::class.java) ?: return false
        val mode = if (Build.VERSION.SDK_INT >= 29) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName,
            )
        } else {
            @Suppress("DEPRECATION")
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName,
            )
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun isUserUnlocked(context: Context): Boolean {
        val userManager = context.getSystemService(UserManager::class.java) ?: return true
        return userManager.isUserUnlocked
    }

    fun collectDailySummaries(
        context: Context,
        nowMs: Long = System.currentTimeMillis(),
        maxDays: Int = 30,
    ): List<ScreenUsageCalculator.DaySummary> {
        if (!hasUsagePermission(context) || !isUserUnlocked(context)) {
            return emptyList()
        }
        val usageStats = context.getSystemService(UsageStatsManager::class.java) ?: return emptyList()
        val today = ScreenUsageCalculator.shanghaiDayOf(nowMs)
        val minDay = today.minusDays((maxDays - 1).coerceAtLeast(0).toLong())
        val queryStartMs = ScreenUsageCalculator.shanghaiDayStartMs(minDay) - DAY_MS

        val events = mutableListOf<ScreenUsageCalculator.RawUsageEvent>()
        val usageEvents = usageStats.queryEvents(queryStartMs, nowMs)
        val event = UsageEvents.Event()
        while (usageEvents != null && usageEvents.hasNextEvent()) {
            if (!usageEvents.getNextEvent(event)) break
            val type = event.eventType
            if (
                type == ScreenUsageCalculator.EVENT_SCREEN_INTERACTIVE ||
                type == ScreenUsageCalculator.EVENT_SCREEN_NON_INTERACTIVE ||
                type == ScreenUsageCalculator.EVENT_KEYGUARD_HIDDEN ||
                type == ScreenUsageCalculator.EVENT_ACTIVITY_RESUMED ||
                type == ScreenUsageCalculator.EVENT_ACTIVITY_PAUSED ||
                type == ScreenUsageCalculator.EVENT_ACTIVITY_STOPPED ||
                type == ScreenUsageCalculator.EVENT_DEVICE_SHUTDOWN ||
                type == ScreenUsageCalculator.EVENT_DEVICE_STARTUP
            ) {
                events.add(
                    ScreenUsageCalculator.RawUsageEvent(
                        eventType = type,
                        timestampMs = event.timeStamp,
                        packageName = event.packageName ?: "",
                        className = event.className ?: "",
                    ),
                )
            }
        }

        val pm = context.packageManager
        val labelCache = HashMap<String, String>()
        return ScreenUsageCalculator.calculate(events, nowMs, maxDays) { pkg ->
            labelCache.getOrPut(pkg) {
                resolvePackageLabel(pm, pkg)
            }
        }
    }

    private fun resolvePackageLabel(pm: PackageManager, packageName: String): String {
        if (packageName.isBlank()) return packageName
        return runCatching {
            val info = if (Build.VERSION.SDK_INT >= 33) {
                pm.getApplicationInfo(packageName, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(packageName, 0)
            }
            pm.getApplicationLabel(info)?.toString()?.trim()?.takeIf { it.isNotEmpty() } ?: packageName
        }.getOrDefault(packageName)
    }

    fun toSyncPayload(
        deviceId: String,
        deviceLabel: String,
        days: List<ScreenUsageCalculator.DaySummary>,
    ): JSONObject {
        val arr = JSONArray()
        for (d in days) {
            val appsArr = JSONArray()
            for (a in d.apps.take(100)) {
                appsArr.put(
                    JSONObject()
                        .put("package_name", a.packageName)
                        .put("display_name", a.displayName)
                        .put("foreground_ms", a.foregroundMs),
                )
            }
            val notesArr = JSONArray()
            for (n in d.notes.take(10)) notesArr.put(n)

            val dayJson = JSONObject()
                .put("day_date", d.dayDate)
                .put("timezone", d.timezone)
                .put("collected_at", Instant.ofEpochMilli(d.collectedAtMs).toString())
                .put("coverage_start_at", d.coverageStartMs?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
                .put("coverage_end_at", d.coverageEndMs?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
                .put("completeness", d.completeness)
                .put("screen_interactive_ms", d.screenInteractiveMs ?: JSONObject.NULL)
                .put("unlock_count", d.unlockCount ?: JSONObject.NULL)
                .put("last_screen_activity_at", d.lastScreenActivityAtMs?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
                .put("last_screen_activity_type", d.lastScreenActivityType ?: JSONObject.NULL)
                .put("apps", appsArr)
                .put("notes", notesArr)
            arr.put(dayJson)
        }
        return JSONObject()
            .put("device_id", deviceId)
            .put("device_label", deviceLabel)
            .put("days", arr)
    }
}
