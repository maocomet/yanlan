package im.maomao.yanlan

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import androidx.work.WorkManager
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.TimeUnit

class PushController(private val context:Context,private val network:NativeNetwork){
 val store=PushStore(context)
 private fun configured()=FirebaseApp.getApps(context).isNotEmpty()
 fun status():JSONObject {val s=store.get();val server=runCatching{request("GET","/status")}.getOrNull();return JSONObject().put("serverReady",server?.optBoolean("enabled")==true&&server.optBoolean("server_configured")).put("serverObserved",server!=null).put("firebaseConfigured",configured()).put("permission",NotificationManagerCompat.from(context).areNotificationsEnabled()).put("enabled",s.optBoolean("enabled")).put("registered",s.optBoolean("registered")).put("privacy",s.optString("privacy","hidden")).put("deviceId",s.optString("deviceId")).put("serverUnregisterPending",s.optString("pendingUnregister").isNotEmpty())}
 @Synchronized fun configure(enabled:Boolean,privacy:String):JSONObject{
  require(privacy in setOf("hidden","name","preview"));val old=store.get()
  if(!enabled){var pending="";try{if(old.optString("deviceId").isNotEmpty())request("DELETE","/devices/"+old.getString("deviceId"))}catch(_:Exception){pending=old.optString("deviceId")}finally{stop();store.update{it.put("privacy",privacy);if(pending.isNotEmpty())it.put("pendingUnregister",pending)}};return status()}
  check(configured()){"FIREBASE_NOT_CONFIGURED"};check(NotificationManagerCompat.from(context).areNotificationsEnabled()){"NOTIFICATION_PERMISSION_REQUIRED"}
  val control=UUID.randomUUID().toString();store.update{it.put("control",control).put("enabled",false).put("registered",false)}
  val token=Tasks.await(FirebaseMessaging.getInstance().token,20,TimeUnit.SECONDS)
  val installation=old.optString("installationId").ifEmpty{UUID.randomUUID().toString()}
  val answer=request("PUT","/devices",JSONObject().put("installation_id",installation).put("app_id",context.packageName).put("token",token).put("enabled",true).put("privacy",privacy))
  val device=answer.getJSONObject("device")
  store.update{current->
   check(current.optString("control")==control){"PUSH_CONFIGURATION_CANCELLED"}
   current.put("installationId",installation).put("deviceId",device.getString("id")).put("refreshSecret",answer.getString("refresh_secret")).put("enabled",true).put("registered",true).put("privacy",privacy);current.remove("pendingToken");current.remove("pendingUnregister")
  }
  FirebaseMessaging.getInstance().isAutoInitEnabled=true
  YanlanMessagingService.createChannel(context);return status()
 }
 private fun request(method:String,path:String,body:JSONObject?=null):JSONObject{
  val r=network.request("push-"+UUID.randomUUID(),"/api/v1/android-push"+path,method,JSONObject(),body?.toString())
  check(r.getInt("status")in 200..299){"PUSH_SERVER_NOT_READY"};return JSONObject(r.optString("body","{}"))
 }
 fun test():JSONObject {val s=store.get();check(s.optBoolean("enabled"));return request("POST","/devices/"+s.getString("deviceId")+"/test",JSONObject())}
 fun event(id:String,opened:Boolean):JSONObject{require(PushPolicy.validId(id));val s=store.get();val r=request("GET","/events/"+id);request("POST","/events/"+id+"/receipt",JSONObject().put("device_id",s.getString("deviceId")).put("state",if(opened)"opened" else "received"));return r}
 @Synchronized fun flushReceipts(){val pending=store.get().optString("pendingUnregister");if(pending.isNotEmpty()){request("DELETE","/devices/"+pending);store.update{if(it.optString("pendingUnregister")==pending)it.remove("pendingUnregister")}};val state=store.get();val receipts=state.optJSONObject("receipts")?:return;val done=mutableListOf<String>();receipts.keys().forEach{id->runCatching{request("POST","/events/"+id+"/receipt",JSONObject().put("device_id",state.getString("deviceId")).put("state",receipts.getString(id)));done.add(id)}};store.update{v->if(v.optString("deviceId")==state.optString("deviceId")){val remaining=v.optJSONObject("receipts")?:JSONObject();done.forEach{remaining.remove(it)};v.put("receipts",remaining)}}}

 fun stop(){val old=store.get();store.clear();store.update{it.put("installationId",old.optString("installationId")).put("privacy",old.optString("privacy","hidden"))};PushVisibility.onEvent=null;WorkManager.getInstance(context).cancelUniqueWork("yanlan-push-registration");NotificationManagerCompat.from(context).cancelAll();if(configured()){FirebaseMessaging.getInstance().isAutoInitEnabled=false;FirebaseMessaging.getInstance().deleteToken()}}
}
