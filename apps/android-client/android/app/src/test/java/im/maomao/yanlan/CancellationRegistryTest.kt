package im.maomao.yanlan
import org.junit.Test
import org.junit.Assert.*
class CancellationRegistryTest {
 @Test fun abortBeforeExecutorStartsIsPreserved(){val r=CancellationRegistry();var cancelled=false;r.cancel("a");r.track("a"){cancelled=true};assertTrue(cancelled)}
 @Test fun abortAfterCallStartsCancelsIt(){val r=CancellationRegistry();var cancelled=false;r.track("a"){cancelled=true};r.cancel("a");assertTrue(cancelled)}
 @Test fun unrelatedRequestsAreNotCancelled(){val r=CancellationRegistry();var a=false;var b=false;r.track("a"){a=true};r.track("b"){b=true};r.cancel("a");assertTrue(a);assertFalse(b)}
}
