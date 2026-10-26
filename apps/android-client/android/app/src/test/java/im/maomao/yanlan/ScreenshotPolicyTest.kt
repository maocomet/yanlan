package im.maomao.yanlan
import org.junit.Assert.*
import org.junit.Test
class ScreenshotPolicyTest {
 @Test fun defaultAllowsOnlyUnlockedForeground(){assertFalse(ScreenshotPolicy.blocked(true,false,false,false));assertTrue(ScreenshotPolicy.blocked(false,false,false,false));assertTrue(ScreenshotPolicy.blocked(true,true,false,false))}
 @Test fun sensitiveAndPreferenceCannotWeakenLock(){assertTrue(ScreenshotPolicy.blocked(true,false,true,false));assertTrue(ScreenshotPolicy.blocked(true,false,false,true));assertTrue(ScreenshotPolicy.blocked(false,false,false,false))}
}
