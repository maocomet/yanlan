package im.maomao.yanlan

import android.content.Context
import android.os.Build
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Coordinates native screen usage permission state, coalesced foreground sync,
 * 30-minute WorkManager background sync, and offline-safe server data revocation.
 */
class ScreenUsageController(
    private val context: Context,
    private val network: NativeNetwork,
) {
    val store = ScreenUsageStore(context)
    private val syncInFlight = AtomicBoolean(false)
    private val lastTriggerMs = AtomicLong(0L)

    companion object {
        private const val PERIODIC_WORK_NAME = "yanlan-screen-usage-sync"
        private const val REVOKE_WORK_NAME = "yanlan-screen-usage-revoke"
        private const val ONETIME_SYNC_WORK_NAME = "yanlan-screen-usage-sync-now"

        fun defaultDeviceLabel(): String {
            val manufacturer = Build.MANUFACTURER?.trim().orEmpty()
            val model = Build.MODEL?.trim().orEmpty()
            val combined = listOf(manufacturer, model).filter { it.isNotEmpty() }.joinToString(" ")
            return combined.ifBlank { "Android 设备" }.take(80)
        }

        fun schedulePeriodicSync(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val work = PeriodicWorkRequestBuilder<ScreenUsageSyncWorker>(30, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                work,
            )
        }

        fun cancelPeriodicSync(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork(PERIODIC_WORK_NAME)
            WorkManager.getInstance(context).cancelUniqueWork(ONETIME_SYNC_WORK_NAME)
        }

        fun enqueueRevoke(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val work = OneTimeWorkRequestBuilder<ScreenUsageRevokeWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                REVOKE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                work,
            )
        }

        fun handleExternalPermissionRevoked(
            context: Context,
            store: ScreenUsageStore,
            deviceId: String,
            secret: String,
        ) {
            cancelPeriodicSync(context)
            store.update { s ->
                s.put("enabled", false)
                s.put("pendingRevoke", true)
                s.put("pendingRevokeDeviceId", deviceId)
                s.put("pendingRevokeSecret", secret)
                s.remove("syncSecret")
            }
            enqueueRevoke(context)
        }
    }

    fun state(): JSONObject {
        val granted = ScreenUsageCollector.hasUsagePermission(context)
        val s = store.get()
        var enabled = s.optBoolean("enabled")
        if (enabled && !granted) {
            val deviceId = s.optString("deviceId")
            val secret = s.optString("syncSecret")
            if (deviceId.isNotEmpty() && secret.isNotEmpty()) {
                handleExternalPermissionRevoked(context, store, deviceId, secret)
            } else {
                cancelPeriodicSync(context)
                store.update { it.put("enabled", false) }
            }
            enabled = false
        }
        return JSONObject()
            .put("enabled", enabled && granted)
            .put("systemGranted", granted)
            .put("pendingRevoke", store.get().optBoolean("pendingRevoke"))
            .put("lastSyncedAtMs", store.get().optLong("lastSyncedAtMs", 0L))
    }

    /**
     * Enables collection + registers device sync secret with server if system Usage Access is granted.
     * Caller checks `needsSystemPermission` when system Usage Access is not yet granted.
     */
    @Synchronized
    fun enable(): JSONObject {
        val granted = ScreenUsageCollector.hasUsagePermission(context)
        if (!granted) {
            return JSONObject()
                .put("enabled", false)
                .put("systemGranted", false)
                .put("needsSystemPermission", true)
        }

        val current = store.get()
        val installationId = current.optString("installationId").ifEmpty { UUID.randomUUID().toString() }
        val deviceLabel = defaultDeviceLabel()
        val body = JSONObject()
            .put("installation_id", installationId)
            .put("device_label", deviceLabel)
        val res = network.request(
            "usage-reg-" + UUID.randomUUID(),
            "/api/v1/android-screen-usage/device",
            "PUT",
            JSONObject(),
            body.toString(),
        )
        check(res.getInt("status") in 200..299) { "SCREEN_USAGE_REGISTER_FAILED" }
        val answer = JSONObject(res.optString("body", "{}"))
        val deviceId = answer.getString("device_id")
        val secret = answer.getString("sync_secret")

        store.update { s ->
            s.put("installationId", installationId)
            s.put("deviceId", deviceId)
            s.put("deviceLabel", deviceLabel)
            s.put("syncSecret", secret)
            s.put("enabled", true)
            s.put("pendingRevoke", false)
            s.remove("pendingRevokeDeviceId")
            s.remove("pendingRevokeSecret")
        }
        schedulePeriodicSync(context)
        triggerSync("enable", force = true)
        return state().put("needsSystemPermission", false)
    }

    /**
     * Immediately halts local collection/periodic sync and clears remote snapshots when online.
     * When offline, reliably queues background revocation without faking remote deletion.
     */
    @Synchronized
    fun disable(): JSONObject {
        cancelPeriodicSync(context)
        val old = store.get()
        val deviceId = old.optString("deviceId")
        val secret = old.optString("syncSecret")
        val installationId = old.optString("installationId")

        var remoteCleared = false
        if (deviceId.isNotEmpty() || installationId.isNotEmpty()) {
            val targetId = deviceId.ifEmpty { installationId }
            remoteCleared = runCatching {
                val res = network.request(
                    "usage-del-" + UUID.randomUUID(),
                    "/api/v1/android-screen-usage/device?device_id=" + java.net.URLEncoder.encode(targetId, "UTF-8"),
                    "DELETE",
                    JSONObject(),
                    null,
                )
                res.getInt("status") in 200..299
            }.getOrDefault(false)
        }

        store.update { s ->
            s.put("enabled", false)
            s.remove("syncSecret")
            if (remoteCleared) {
                s.put("pendingRevoke", false)
                s.remove("pendingRevokeDeviceId")
                s.remove("pendingRevokeSecret")
            } else if (deviceId.isNotEmpty() && secret.isNotEmpty()) {
                s.put("pendingRevoke", true)
                s.put("pendingRevokeDeviceId", deviceId)
                s.put("pendingRevokeSecret", secret)
            }
        }
        if (!remoteCleared && store.get().optBoolean("pendingRevoke")) {
            enqueueRevoke(context)
        }
        return state().put("remoteCleared", remoteCleared)
    }

    /** Coalesced async sync trigger; safe to call on foreground resume or message send. */
    fun triggerSync(reason: String, force: Boolean = false) {
        val s = store.get()
        if (!s.optBoolean("enabled") || s.optString("syncSecret").isEmpty()) return
        if (!ScreenUsageCollector.hasUsagePermission(context)) {
            handleExternalPermissionRevoked(context, store, s.optString("deviceId"), s.optString("syncSecret"))
            return
        }
        val now = System.currentTimeMillis()
        val cooldownMs = if (reason == "message_send") 90_000L else 45_000L
        val prev = lastTriggerMs.get()
        if (!force && now - prev < cooldownMs) return
        if (!syncInFlight.compareAndSet(false, true)) return
        lastTriggerMs.set(now)

        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val work = OneTimeWorkRequestBuilder<ScreenUsageSyncWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(
            ONETIME_SYNC_WORK_NAME,
            ExistingWorkPolicy.KEEP,
            work,
        )
        syncInFlight.set(false)
    }

    fun stopOnLogout() {
        cancelPeriodicSync(context)
        val old = store.get()
        val installationId = old.optString("installationId")
        val deviceId = old.optString("deviceId")
        val secret = old.optString("syncSecret")
        if (deviceId.isNotEmpty() && secret.isNotEmpty()) {
            store.clear()
            store.update { s ->
                if (installationId.isNotEmpty()) s.put("installationId", installationId)
                s.put("pendingRevoke", true)
                s.put("pendingRevokeDeviceId", deviceId)
                s.put("pendingRevokeSecret", secret)
            }
            enqueueRevoke(context)
        } else {
            store.clear()
            if (installationId.isNotEmpty()) store.update { it.put("installationId", installationId) }
        }
    }
}
