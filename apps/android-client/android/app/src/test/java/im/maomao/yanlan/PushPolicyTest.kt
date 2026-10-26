package im.maomao.yanlan
import org.junit.Assert.*
import org.junit.Test
class PushPolicyTest{
 @Test fun opaqueIdsOnly(){assertTrue(PushPolicy.validId("01K00000000000000000000001"));for(v in listOf("https://bad/","../id","","cookie=private"))assertFalse(PushPolicy.validId(v))}
 @Test fun logoutAndForeignDeviceNeverNotify(){assertEquals("ignore",PushPolicy.action(false,"a","a",false,null,null));assertEquals("ignore",PushPolicy.action(true,"a","b",false,null,null))}
 @Test fun foregroundSameChatSuppressesAndOtherPageIsLightweight(){assertEquals("in_app",PushPolicy.action(true,"a","a",true,"c","c"));assertEquals("suppress",PushPolicy.action(true,"a","a",true,"c","c",true));assertEquals("suppress",PushPolicy.action(true,"a","a",false,null,"c",true));assertEquals("in_app",PushPolicy.action(true,"a","a",true,null,"c"));assertEquals("system",PushPolicy.action(true,"a","a",false,null,"c"))}
}
