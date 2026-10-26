package im.maomao.yanlan

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.*
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

class YanlanMessagingService:FirebaseMessagingService(){
 override fun onNewToken(token:String){
  // Rotation never exposes tokens to WebView and never reads chat credentials while locked.
  runCatching {val store=PushStore(this);var active=false;store.update{state->if(state.optBoolean("enabled")){state.put("pendingToken",token);active=true}};if(active){WorkManager.getInstance(this).enqueueUniqueWork("yanlan-push-registration",ExistingWorkPolicy.REPLACE,OneTimeWorkRequestBuilder<PushRegistrationWorker>().setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).setBackoffCriteria(BackoffPolicy.EXPONENTIAL,30,java.util.concurrent.TimeUnit.SECONDS).build())}}
 }
 override fun onMessageReceived(message:RemoteMessage){
  // No network or model work in this bounded callback. No payload logging.
  runCatching {
   val event=message.data["event_id"]?:return;val device=message.data["device_id"]?:return
   if(!PushPolicy.validId(event))return
   val store=PushStore(this);store.consume(event,device){state->
   val action=PushPolicy.action(true,device,device,PushVisibility.foreground,PushVisibility.currentConversation,message.data["conversation_id"],message.data["last_message_seq"]?.toIntOrNull()?.let{seq->(state.optJSONObject("read")?.optInt(message.data["conversation_id"]?:"",0)?:0)>=seq}?:false)
   if(action=="suppress")return@consume
   if(action=="in_app"){
    val receipts=state.optJSONObject("receipts")?:JSONObject();receipts.put(event,"received");state.put("receipts",receipts)
    PushVisibility.onEvent?.invoke(event);return@consume
   }
   if(Build.VERSION.SDK_INT>=33&&ContextCompat.checkSelfPermission(this,Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)return@consume
   if(!NotificationManagerCompat.from(this).areNotificationsEnabled())return@consume
   createChannel(this)
   val intent=Intent(this,MainActivity::class.java).putExtra("yanlan.notification.event",event).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
   val pending=PendingIntent.getActivity(this,event.hashCode(),intent,PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
   val privacy=state.optString("privacy","hidden")
   val title=if(privacy=="hidden")"檐岚" else message.data["title"]?.take(80)?:"檐岚"
   val body=if(privacy=="preview")message.data["body"]?.take(100)?:"有一条新的伙伴消息" else "有一条新的伙伴消息"
   val n=NotificationCompat.Builder(this,CHANNEL).setSmallIcon(im.maomao.yanlan.R.drawable.ic_notification).setContentTitle(title).setContentText(body).setContentIntent(pending).setAutoCancel(true).setVisibility(if(privacy=="hidden")NotificationCompat.VISIBILITY_SECRET else NotificationCompat.VISIBILITY_PRIVATE).build()
   NotificationManagerCompat.from(this).notify(event.hashCode(),n)
   val receipt=state.optJSONObject("receipts")?:JSONObject();receipt.put(event,"displayed");state.put("receipts",receipt)
   }
  }
 }
 override fun onDeletedMessages(){runCatching{PushStore(this).update{it.put("needsSync",true)}}}
 companion object{const val CHANNEL="yanlan_partner_messages";fun createChannel(context:Context){context.getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(CHANNEL,"伙伴新消息",NotificationManager.IMPORTANCE_DEFAULT).apply{description="已入库且尚未阅读的新消息提醒"})}}
}
object PushVisibility {@Volatile var foreground=false;@Volatile var currentConversation:String?=null;@Volatile var onEvent:((String)->Unit)?=null}
