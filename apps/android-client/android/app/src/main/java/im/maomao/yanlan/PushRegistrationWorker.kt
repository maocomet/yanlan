package im.maomao.yanlan

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** Only rotates FCM token using a revocable, device-scoped secret. Cannot send messages/generations. */
class PushRegistrationWorker(context:Context,params:WorkerParameters):Worker(context,params){
 override fun doWork():Result{
  if(runAttemptCount>=5)return Result.failure()
  return try{
   val store=PushStore(applicationContext);val state=store.get();val token=state.optString("pendingToken")
   if(!state.optBoolean("enabled")||token.isEmpty()||state.optString("refreshSecret").isEmpty())return Result.success()
   val body=JSONObject().put("device_id",state.getString("deviceId")).put("token",token).toString().toRequestBody("application/json".toMediaType())
   val client=OkHttpClient.Builder().followRedirects(false).followSslRedirects(false).callTimeout(20,TimeUnit.SECONDS).build()
   val request=Request.Builder().url(NetworkPolicy.ORIGIN+"/api/v1/android-push/refresh").header("Authorization","Bearer "+state.getString("refreshSecret")).post(body).build()
   client.newCall(request).execute().use{r->
    val current=store.get();if(current.optString("deviceId")!=state.optString("deviceId")||!current.optBoolean("enabled"))return Result.success()
    if(r.isSuccessful){store.update{v->if(v.optBoolean("enabled")&&v.optString("deviceId")==state.optString("deviceId")&&v.optString("pendingToken")==token)v.remove("pendingToken")};Result.success()}
    else if(r.code==401||r.code==403){store.update{v->if(v.optString("refreshSecret")==state.optString("refreshSecret")){v.put("registered",false);v.remove("refreshSecret")}};Result.failure()}
    else if(r.code in 400..499&&r.code!=429)Result.failure() else Result.retry()
   }
  }catch(_:Exception){Result.retry()}
 }
}
