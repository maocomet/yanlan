package im.maomao.yanlan

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** Separate background key: stores ONLY notification registration state, never chat cookies/content. */
class PushStore(context:Context){
 private val prefs=context.getSharedPreferences("yanlan.push.encrypted",Context.MODE_PRIVATE)
 private val alias="yanlan.push.v1"
 private fun key():SecretKey{val s=KeyStore.getInstance("AndroidKeyStore").apply{load(null)};if(!s.containsAlias(alias)){KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore").apply{init(KeyGenParameterSpec.Builder(alias,KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());generateKey()}};return s.getKey(alias,null)as SecretKey}
 companion object {private val LOCK=Any()}
 fun get():JSONObject=synchronized(LOCK){prefs.getString("state",null)?.let{JSONObject(String(CipherEnvelope.decrypt(key(),"push.state",android.util.Base64.decode(it,android.util.Base64.NO_WRAP))))}?:JSONObject()}
 fun set(value:JSONObject)=synchronized(LOCK){check(prefs.edit().putString("state",android.util.Base64.encodeToString(CipherEnvelope.encrypt(key(),"push.state",value.toString().toByteArray()),android.util.Base64.NO_WRAP)).commit())}
 fun clear()=synchronized(LOCK){set(JSONObject())}
 fun update(change:(JSONObject)->Unit)=synchronized(LOCK){val current=get();change(current);set(current)}
 fun consume(event:String,device:String,action:(JSONObject)->Unit)=synchronized(LOCK){
  val s=get();if(!s.optBoolean("enabled")||s.optString("deviceId")!=device)return@synchronized
  val old=s.optJSONObject("seen")?:JSONObject();if(old.has(event))return@synchronized
  val now=System.currentTimeMillis();val remove=mutableListOf<String>();old.keys().forEach{k->if(now-old.optLong(k)>7*86400000L)remove.add(k)};remove.forEach{old.remove(it)};while(old.length()>=200)old.remove(old.keys().next());old.put(event,now);s.put("seen",old)
  action(s);val receipts=s.optJSONObject("receipts");if(receipts!=null)while(receipts.length()>200)receipts.remove(receipts.keys().next());set(s)
 }
}
