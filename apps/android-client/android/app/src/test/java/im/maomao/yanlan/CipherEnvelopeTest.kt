package im.maomao.yanlan
import org.junit.Test
import org.junit.Assert.*
import javax.crypto.KeyGenerator
class CipherEnvelopeTest {
 private fun key()=KeyGenerator.getInstance("AES").apply{init(256)}.generateKey()
 @Test fun privateRecordRoundTrip(){val k=key();val value="虚构聊天和草稿".toByteArray();assertArrayEquals(value,CipherEnvelope.decrypt(k,"ui.snapshot",CipherEnvelope.encrypt(k,"ui.snapshot",value)))}
 @Test fun cannotMoveCiphertextToAnotherRecord(){val k=key();val data=CipherEnvelope.encrypt(k,"chat:fiction-A",byteArrayOf(1));try{CipherEnvelope.decrypt(k,"chat:fiction-B",data);fail()}catch(_:javax.crypto.AEADBadTagException){}}
 @Test fun tamperingIsRejected(){val k=key();val data=CipherEnvelope.encrypt(k,"id",byteArrayOf(1));data[data.lastIndex]=(data.last().toInt() xor 1).toByte();try{CipherEnvelope.decrypt(k,"id",data);fail()}catch(_:javax.crypto.AEADBadTagException){}}
 @Test fun repeatedWritesUseFreshNonces(){val k=key();val a=CipherEnvelope.encrypt(k,"id",byteArrayOf(1));val b=CipherEnvelope.encrypt(k,"id",byteArrayOf(1));assertFalse(a.copyOfRange(0,12).contentEquals(b.copyOfRange(0,12)))}
 @Test fun journalCanBeDecryptedUsingItsOpaqueRowIdentifier(){val k=key();val rowId="opaque-row-id";val data=CipherEnvelope.encrypt(k,rowId,"fiction operation".toByteArray());assertEquals("fiction operation",String(CipherEnvelope.decrypt(k,rowId,data)))}
 @Test fun v2EnvelopeDistinguishesMagicEnforcesAadAndRejectsTampering(){val k=key();val plain="v2 secret".toByteArray();val v2=CipherEnvelope.encryptV2(k,"chat:1",plain);assertTrue(CipherEnvelope.isV2(v2));assertArrayEquals(plain,CipherEnvelope.decryptV2(k,"chat:1",v2));assertFalse(CipherEnvelope.isV2(CipherEnvelope.encrypt(k,"chat:1",plain)));try{CipherEnvelope.decryptV2(k,"chat:2",v2);fail()}catch(_:javax.crypto.AEADBadTagException){};v2[v2.lastIndex]=(v2.last().toInt() xor 1).toByte();try{CipherEnvelope.decryptV2(k,"chat:1",v2);fail()}catch(_:javax.crypto.AEADBadTagException){}}
}
