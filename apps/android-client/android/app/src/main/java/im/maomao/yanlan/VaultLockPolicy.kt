package im.maomao.yanlan

/**
 * Pure Kotlin monotonic lock policy for LocalVault:
 * - Unlimited while unlocked in the foreground.
 * - Starts a continuous 5-minute monotonic countdown when entering background.
 * - Returning before 5 minutes cancels the countdown; re-entering background restarts it.
 * - Reaching/exceeding 5 minutes locks synchronously on resume or any access check.
 */
class VaultLockPolicy(
    private val clock: () -> Long,
    private val timeoutMs: Long = BACKGROUND_LOCK_TIMEOUT_MS,
) {
    companion object {
        const val BACKGROUND_LOCK_TIMEOUT_MS: Long = 300_000L
    }

    private val lockObj = Any()
    private var unlocked = false
    private var inBackground = false
    private var backgroundDeadlineMs: Long? = null

    fun isUnlocked(): Boolean = synchronized(lockObj) {
        if (unlocked && isDeadlinePassedLocked()) {
            resetLocked()
            return false
        }
        unlocked
    }

    fun onUnlocked() = synchronized(lockObj) {
        unlocked = true
        inBackground = false
        backgroundDeadlineMs = null
    }

    /** Returns the monotonic deadline when transitioning into background, or null if unchanged/locked. */
    fun onBackgrounded(): Long? = synchronized(lockObj) {
        if (!unlocked) return null
        if (isDeadlinePassedLocked()) {
            resetLocked()
            return null
        }
        if (!inBackground) {
            inBackground = true
            val deadline = clock() + timeoutMs
            backgroundDeadlineMs = deadline
            return deadline
        }
        // Do not extend deadline on duplicate background callbacks.
        return backgroundDeadlineMs
    }

    /** Returns true if the vault expired while in background and was locked on resume. */
    fun onForegrounded(): Boolean = synchronized(lockObj) {
        if (!unlocked) {
            resetLocked()
            return false
        }
        if (isDeadlinePassedLocked()) {
            resetLocked()
            return true
        }
        inBackground = false
        backgroundDeadlineMs = null
        return false
    }

    /** Returns true if currently unlocked and not expired; transitions to locked if expired. */
    fun checkAccess(): Boolean = synchronized(lockObj) {
        if (!unlocked) return false
        if (isDeadlinePassedLocked()) {
            resetLocked()
            return false
        }
        return true
    }

    /** Returns true if currently in background and the monotonic deadline has elapsed. */
    fun shouldLockOnTimer(): Boolean = synchronized(lockObj) {
        unlocked && inBackground && isDeadlinePassedLocked()
    }

    fun lock() = synchronized(lockObj) {
        resetLocked()
    }

    private fun isDeadlinePassedLocked(): Boolean {
        val deadline = backgroundDeadlineMs ?: return false
        return clock() >= deadline
    }

    private fun resetLocked() {
        unlocked = false
        inBackground = false
        backgroundDeadlineMs = null
    }
}
