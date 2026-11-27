package im.maomao.yanlan

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Periodic & coalesced WorkManager task that collects Android daily summaries and uploads them
 * using the scoped, revocable screen-usage secret. Cannot read chats or unlock LocalVault.
 */
class ScreenUsageSyncWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        if (runAttemptCount >= 5) return Result.failure()
        val store = ScreenUsageStore(applicationContext)
        val state = store.get()
        val deviceId = state.optString("deviceId")
        val syncSecret = state.optString("syncSecret")
        if (!state.optBoolean("enabled") || deviceId.isEmpty() || syncSecret.isEmpty()) {
            return Result.success()
        }

        // If the user externally revoked Usage Access in Android settings, stop & enqueue revoke.
        if (!ScreenUsageCollector.hasUsagePermission(applicationContext)) {
            ScreenUsageController.handleExternalPermissionRevoked(applicationContext, store, deviceId, syncSecret)
            return Result.success()
        }

        if (!ScreenUsageCollector.isUserUnlocked(applicationContext)) {
            return Result.retry()
        }

        return try {
            val nowMs = System.currentTimeMillis()
            val days = ScreenUsageCollector.collectDailySummaries(applicationContext, nowMs, 30)
            val label = state.optString("deviceLabel", ScreenUsageController.defaultDeviceLabel())
            val payload = ScreenUsageCollector.toSyncPayload(deviceId, label, days)
            val body = payload.toString().toRequestBody("application/json".toMediaType())

            val client = OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .callTimeout(25, TimeUnit.SECONDS)
                .build()

            val request = Request.Builder()
                .url(NetworkPolicy.ORIGIN + "/api/v1/android-screen-usage/sync")
                .header("Authorization", "Bearer $syncSecret")
                .post(body)
                .build()

            client.newCall(request).execute().use { r ->
                val latest = store.get()
                if (!latest.optBoolean("enabled") || latest.optString("deviceId") != deviceId) {
                    return Result.success()
                }
                when {
                    r.isSuccessful -> {
                        store.update { s ->
                            if (s.optString("deviceId") == deviceId && s.optBoolean("enabled")) {
                                s.put("lastSyncedAtMs", System.currentTimeMillis())
                                s.put("lastCollectedAtMs", nowMs)
                            }
                        }
                        Result.success()
                    }
                    r.code == 401 || r.code == 403 -> {
                        store.update { s ->
                            if (s.optString("syncSecret") == syncSecret) {
                                s.put("enabled", false)
                                s.remove("syncSecret")
                            }
                        }
                        ScreenUsageController.cancelPeriodicSync(applicationContext)
                        Result.failure()
                    }
                    r.code in 400..499 && r.code != 429 -> Result.failure()
                    else -> Result.retry()
                }
            }
        } catch (_: Exception) {
            Result.retry()
        }
    }
}

class ScreenUsageRevokeWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        if (runAttemptCount >= 8) return Result.failure()
        val store = ScreenUsageStore(applicationContext)
        val state = store.get()
        if (!state.optBoolean("pendingRevoke")) return Result.success()
        val deviceId = state.optString("pendingRevokeDeviceId").ifEmpty { state.optString("deviceId") }
        val secret = state.optString("pendingRevokeSecret").ifEmpty { state.optString("syncSecret") }
        if (deviceId.isEmpty() || secret.isEmpty()) {
            store.update { s ->
                s.put("pendingRevoke", false)
                s.remove("pendingRevokeDeviceId")
                s.remove("pendingRevokeSecret")
            }
            return Result.success()
        }

        return try {
            val client = OkHttpClient.Builder()
                .followRedirects(false)
                .followSslRedirects(false)
                .callTimeout(20, TimeUnit.SECONDS)
                .build()
            val body = JSONObject().put("device_id", deviceId).toString()
                .toRequestBody("application/json".toMediaType())
            val request = Request.Builder()
                .url(NetworkPolicy.ORIGIN + "/api/v1/android-screen-usage/revoke")
                .header("Authorization", "Bearer $secret")
                .post(body)
                .build()
            client.newCall(request).execute().use { r ->
                if (r.isSuccessful || r.code == 401 || r.code == 403 || r.code == 404) {
                    store.update { s ->
                        s.put("pendingRevoke", false)
                        s.remove("pendingRevokeDeviceId")
                        s.remove("pendingRevokeSecret")
                        if (s.optString("syncSecret") == secret) s.remove("syncSecret")
                    }
                    Result.success()
                } else {
                    Result.retry()
                }
            }
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
