package im.maomao.yanlan

import org.junit.Assert.*
import org.junit.Test

class VaultLockPolicyTest {
    @Test
    fun unlimitedForegroundNeverExpiresAndBackgroundUnder5MinCancelsTimer() {
        var now = 10_000L
        val policy = VaultLockPolicy({ now })
        assertFalse(policy.isUnlocked())

        policy.onUnlocked()
        assertTrue(policy.checkAccess())

        // Foreground for 2 hours (> 5 min) stays unlocked
        now += 2 * 3_600_000L
        assertTrue(policy.checkAccess())
        assertFalse(policy.onForegrounded())

        // Enter background for 4m59s -> returns unlocked & cancels countdown
        assertNotNull(policy.onBackgrounded())
        now += 299_000L
        assertFalse(policy.shouldLockOnTimer())
        assertFalse(policy.onForegrounded())
        assertTrue(policy.checkAccess())

        // Foreground for another 10 min stays unlocked
        now += 600_000L
        assertTrue(policy.checkAccess())
    }

    @Test
    fun backgroundAtOrOver5MinLocksSynchronouslyOnResumeAndAccessCheckEvenWithoutTimerCallback() {
        var now = 1_000L
        val policy = VaultLockPolicy({ now })
        policy.onUnlocked()

        val firstDeadline = policy.onBackgrounded()
        assertEquals(301_000L, firstDeadline)
        // Duplicate background callback must NOT extend the deadline
        now += 100_000L
        assertEquals(firstDeadline, policy.onBackgrounded())

        // Simulate Doze / missed handler: jump to 5 minutes past first background
        now = 301_000L
        assertTrue(policy.shouldLockOnTimer())
        assertTrue(policy.onForegrounded())
        assertFalse(policy.checkAccess())
        assertFalse(policy.isUnlocked())

        // Re-unlock and verify second background starts a fresh 5-minute window
        policy.onUnlocked()
        val secondDeadline = policy.onBackgrounded()
        assertEquals(601_000L, secondDeadline)
        now = 601_000L
        assertFalse(policy.checkAccess())
    }
}
