package im.maomao.yanlan

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteFullException
import android.provider.Settings
import android.security.keystore.UserNotAuthenticatedException
import androidx.activity.result.ActivityResult
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.ActivityCallback
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.util.UUID
import okio.buffer
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

@CapacitorPlugin(name="YanlanNative",permissions=[com.getcapacitor.annotation.Permission(alias="callMic",strings=[android.Manifest.permission.RECORD_AUDIO]),com.getcapacitor.annotation.Permission(alias="notifications",strings=[android.Manifest.permission.POST_NOTIFICATIONS])])
class YanlanNativePlugin: Plugin() {
    @Volatile private var unlockPromptActive = false
    @Volatile private var unlocking = false
    @Volatile private var awaitingUsagePermission = false
    private val pool=Executors.newFixedThreadPool(4)
    private val streams=Executors.newFixedThreadPool(4)
    private val lockScheduler=Executors.newSingleThreadScheduledExecutor()
    @Volatile private var pendingLockTask: ScheduledFuture<*>? = null
    lateinit var vault: LocalVault
    lateinit var push:PushController
    lateinit var usage: ScreenUsageController
    lateinit var files: NativeFiles
    lateinit var network: NativeNetwork
    override fun load() { vault=LocalVault(context);network=NativeNetwork(vault);files=NativeFiles(context,vault,network);push=PushController(context,network);usage=ScreenUsageController(context,network);PushVisibility.onEvent={id->notifyListeners("push",JSObject().put("eventId",id))};CallService.onStateChanged={state->notifyListeners("callState",JSObject(state.toString()))} }
    private fun performLock() {
        pendingLockTask?.cancel(false)
        pendingLockTask = null
        if (::vault.isInitialized) vault.lock()
        (activity as? MainActivity)?.setContentUnlocked(false)
        if (::network.isInitialized) network.cancelAll()
        notifyListeners("locked", JSObject())
    }
    private fun task(call: PluginCall, executor: java.util.concurrent.ExecutorService = pool, fn: ()->Unit) {
        executor.execute {
            try { fn() }
            catch (e: Exception) {
                if (e.message == "LOCAL_LOCKED" || e is UserNotAuthenticatedException || e.cause is UserNotAuthenticatedException) {
                    performLock()
                    call.reject("本地资料已锁定", "LOCAL_LOCKED")
                } else {
                    if (e.message == "ACCOUNT_MISMATCH_LOCAL_DATA_RETAINED" && ::usage.isInitialized) {
                        runCatching { usage.stopOnLogout() }
                    }
                    call.reject("原生操作未完成；资料保留，请检查解锁、网络或文件限制", "NATIVE_OPERATION_FAILED")
                }
            }
        }
    }
    @PluginMethod fun unlock(call: PluginCall) {
        val manager=context.getSystemService(KeyguardManager::class.java)
        if(!manager.isDeviceSecure){call.reject("请先设置 Android 系统锁屏，以保护私人资料","SYSTEM_LOCK_REQUIRED");return}
        val intent=manager.createConfirmDeviceCredentialIntent("解锁檐岚","读取本机加密聊天与草稿")
        unlockPromptActive=true;startActivityForResult(call,intent,"unlockResult")
    }
    @ActivityCallback private fun unlockResult(call: PluginCall?, result: ActivityResult){
        unlockPromptActive=false
        if(call==null)return
        if(result.resultCode!=Activity.RESULT_OK){call.reject("解锁已取消","LOCAL_LOCKED");return}
        unlocking=true
        task(call){
            try{
                vault.unlock()
                (activity as MainActivity).setContentUnlocked(true)
                call.resolve()
            }finally{
                unlocking=false
            }
        }
    }
    @PluginMethod fun callPermission(call: PluginCall) {
        if(getPermissionState("callMic") == PermissionState.GRANTED) call.resolve()
        else requestPermissionForAlias("callMic",call,"callMicResult")
    }
    @com.getcapacitor.annotation.PermissionCallback private fun callMicResult(call: PluginCall) {
        if(getPermissionState("callMic") == PermissionState.GRANTED) call.resolve() else call.reject("麦克风未授权")
    }
    // Reconcile an interrupted process only after the owner unlocks. Never resume the microphone.
    private val callMarkerLock=Any()
    @PluginMethod fun reconcileAudioCall(call:PluginCall)=task(call) {
        synchronized(callMarkerLock) {
            val id=vault.get("call.pendingEnd").orEmpty()
            if(CallTransport.valid(id) && CallService.session?.id!=id && CallService.startingId!=id) {
                val path="/api/v1/calls/"+id
                val res=network.request(UUID.randomUUID().toString(),path,"GET",JSONObject(),null)
                val status=res.optInt("status")
                if(!res.optBoolean("cached") && (status==404 || status==200)) {
                    val active=status==200 && JSONObject(res.getString("body")).getJSONObject("call").optString("status")=="active"
                    if(!active || network.request(UUID.randomUUID().toString(),path+"/hangup","POST",JSONObject(),JSONObject().put("reason","error").toString()).optInt("status") in 200..299)
                        vault.put("call.pendingEnd","")
                }
            }
        }
        call.resolve()
    }
    @PluginMethod fun startAudioCall(call: PluginCall) = task(call) {
        vault.requireUnlocked()
        val id=call.getString("callId") ?: error("missing call")
        val cid=call.getString("cid") ?: error("missing conversation")
        val url=okhttp3.HttpUrl.Builder().scheme("https").host(java.net.URI(NetworkPolicy.ORIGIN).host)
            .addPathSegments("api/v1/calls").addPathSegment(id).build()
        val cookie=network.client.cookieJar.loadForRequest(url).single { it.name=="yanlan_session" }
        val session=CallTransport(id,cid,cookie.name+"="+cookie.value,call.getLong("startedAt") ?: System.currentTimeMillis())
        synchronized(callMarkerLock) { vault.put("call.pendingEnd",id); CallService.startingId=id }
        activity.runOnUiThread {
            try {
                check(PushVisibility.foreground && getPermissionState("callMic")==PermissionState.GRANTED)
                val current=CallService.session
                check(current==null || current.id==id)
                if(current==null) {
                    CallService.session=session
                    try { context.startForegroundService(Intent(context,CallService::class.java)) }
                    catch(e:Exception) { CallService.session=null; throw e }
                }
                call.resolve()
            } catch(_:Exception) { call.reject("请在解锁后的前台打开通话并允许麦克风") } finally { CallService.startingId=null }
        }
    }
    @PluginMethod fun audioCallState(call:PluginCall) {
        activity.runOnUiThread {
            if(!vault.unlocked) { call.resolve(JSObject().put("locked",true)); return@runOnUiThread }
            val session=CallService.session
            val state=CallService.instance?.snapshot() ?: JSONObject()
            if(session!=null && !state.has("callId")) state.put("callId",session.id).put("cid",session.conversation).put("startedAt",session.began)
            state.put("restore",CallService.returnRequested)
            CallService.returnRequested=false
            call.resolve(JSObject(state.toString()))
        }
    }
    @PluginMethod fun endAudioCall(call:PluginCall) {
        activity.runOnUiThread {
            if(CallService.session?.id==call.getString("callId")) {
                val instance=CallService.instance
                if(instance!=null) instance.finish("user_hangup")
                else CallService.session=null
            }
            call.resolve()
        }
    }
    @PluginMethod fun capturePolicy(call:PluginCall)=task(call){
        vault.requireUnlocked();val a=activity as MainActivity
        call.getBoolean("blocked")?.let{a.setCaptureBlocked(it)}
        call.resolve(JSObject().put("blocked",a.captureBlocked()))
    }
    @PluginMethod fun captureSensitive(call:PluginCall){(activity as MainActivity).setSensitive(call.getBoolean("sensitive")?:false);call.resolve()}
    @PluginMethod fun read(call: PluginCall)=task(call){val k=call.getString("key")?:error("key");require(k in setOf("ui.snapshot","send.pending","sync.cursor","sync.latest","storage.policy","diagnostics.events") || Regex("chat:[A-Za-z0-9_-]{1,100}").matches(k));call.resolve(JSObject().put("value",if(vault.get("auth.loggedout")=="true")null else if(k=="ui.snapshot")vault.snapshotWithDrafts() else vault.get(k)))}
    @PluginMethod fun write(call: PluginCall)=task(call){val k=call.getString("key")?:error("key");require(k in setOf("ui.snapshot","send.pending","sync.cursor","sync.latest","storage.policy","diagnostics.events") || Regex("draft:[A-Za-z0-9_-]{1,100}").matches(k));val value=call.getString("value")?:error("value");if(k=="ui.snapshot")vault.snapshot(value)else vault.put(k,value);call.resolve()}
    @PluginMethod fun commitSync(call: PluginCall)=task(call){
        val snapshot = call.getString("snapshot") ?: error("snapshot")
        val cursor = call.getString("cursor")?.let { JSONObject.quote(it) } ?: "null"
        try {
            vault.commitSnapshot(snapshot, cursor)
            call.resolve()
        } catch (_: SQLiteFullException) {
            call.reject("手机存储空间不足，同步进度尚未保存。", "NATIVE_SYNC_STORAGE_FULL")
        } catch (_: SQLiteBlobTooBigException) {
            call.reject("手机无法读取一条较大的本机记录，同步进度尚未保存。", "NATIVE_SYNC_RECORD_TOO_LARGE")
        }
    }
    @PluginMethod fun cached(call: PluginCall)=task(call){
        require(vault.get("auth.loggedout")!="true");val path=NetworkPolicy.path(call.getString("path")?:error("path"));require(NetworkPolicy.cacheable(path))
        val value=vault.get("http:$path");call.resolve(JSObject().put("found",value!=null).put("body",value))
    }
    @PluginMethod fun request(call: PluginCall)=task(call){
        val r=network.request(call.getString("id")?:UUID.randomUUID().toString(),call.getString("path")?:error("path"),call.getString("method")?:"GET",call.getObject("headers")?:JSObject(),call.getString("body"))
        if((r.optInt("status")==401)||(call.getString("path")=="/api/v1/auth/logout"&&r.optInt("status")in 200..299)){
            push.stop()
            usage.stopOnLogout()
            vault.clearRecallCache()
        }
        call.resolve(JSObject(r.toString()))
    }
    @PluginMethod fun recallCompare(call: PluginCall)=task(call){
        vault.requireUnlocked()
        if(vault.getCached("auth.loggedout")=="true"){call.resolve(JSObject().put("ok",false).put("status",401));return@task}
        val cid=call.getString("conversationId")?:error("conversationId")
        val gid=call.getString("generationId")?:error("generationId")
        require(NetworkPolicy.validUlid(cid) && NetworkPolicy.validUlid(gid))
        val id=call.getString("id")?:UUID.randomUUID().toString()
        val owner=vault.getCached("auth.owner").orEmpty()
        val path="/api/v1/conversations/$cid/generations/$gid/memory-compare"
        try {
            val r=network.getRecall(id,path)
            val status=r.optInt("status")
            val body=r.optString("body","")
            if(status==200){
                val obj=JSONObject(body)
                require(obj.optString("conversation_id")==cid && obj.optString("generation_id")==gid){"RECALL_OWNER_MISMATCH"}
                val memStatus=obj.optJSONObject("memory")?.optString("status")
                val shadowStatus=obj.optJSONObject("shadow")?.optString("status")
                if(owner.isNotBlank() && memStatus!="loading" && shadowStatus !in setOf("not_ready","queued","running")){
                    vault.putRecallCache("cmp",owner,"$cid:$gid",body)
                }
                call.resolve(JSObject().put("ok",true).put("status",200).put("data",JSObject(body)).put("offlineCached",false))
            } else {
                call.resolve(JSObject().put("ok",false).put("status",status))
            }
        } catch(e: java.io.IOException) {
            if(e.message=="Canceled" || !NetworkPolicy.validUlid(cid)) throw e
            val cached=if(owner.isNotBlank())vault.getRecallCache("cmp",owner,"$cid:$gid") else null
            if(cached!=null){
                call.resolve(JSObject().put("ok",true).put("status",200).put("data",JSObject(cached)).put("offlineCached",true))
            } else {
                call.resolve(JSObject().put("ok",false).put("offline",true).put("found",false))
            }
        }
    }
    @PluginMethod fun recallDetail(call: PluginCall)=task(call){
        vault.requireUnlocked()
        if(vault.getCached("auth.loggedout")=="true"){call.resolve(JSObject().put("ok",false).put("status",401));return@task}
        val cid=call.getString("conversationId")?:error("conversationId")
        val gid=call.getString("generationId")?:error("generationId")
        val mid=call.getString("memoryId")?:error("memoryId")
        val side=call.getString("side")?:error("side")
        require(NetworkPolicy.validUlid(cid) && NetworkPolicy.validUlid(gid) && NetworkPolicy.validUlid(mid) && NetworkPolicy.validRecallSide(side))
        val id=call.getString("id")?:UUID.randomUUID().toString()
        val owner=vault.getCached("auth.owner").orEmpty()
        val path="/api/v1/conversations/$cid/generations/$gid/memory-compare/$side/$mid"
        try {
            val r=network.getRecall(id,path)
            val status=r.optInt("status")
            val body=r.optString("body","")
            if(status==200){
                val obj=JSONObject(body)
                require(obj.optJSONObject("memory")?.optString("id")==mid){"RECALL_DETAIL_MISMATCH"}
                if(owner.isNotBlank()){
                    vault.putRecallCache("dtl",owner,"$cid:$gid:$side:$mid",body)
                }
                call.resolve(JSObject().put("ok",true).put("status",200).put("data",JSObject(body)).put("offlineCached",false))
            } else {
                call.resolve(JSObject().put("ok",false).put("status",status))
            }
        } catch(e: java.io.IOException) {
            if(e.message=="Canceled") throw e
            val cached=if(owner.isNotBlank())vault.getRecallCache("dtl",owner,"$cid:$gid:$side:$mid") else null
            if(cached!=null){
                call.resolve(JSObject().put("ok",true).put("status",200).put("data",JSObject(cached)).put("offlineCached",true))
            } else {
                call.resolve(JSObject().put("ok",false).put("offline",true).put("found",false))
            }
        }
    }
    @PluginMethod fun cancel(call: PluginCall){call.getString("id")?.let{network.cancellations.cancel(it)};call.resolve()}
    @PluginMethod fun stream(call: PluginCall)=task(call,streams){
        vault.requireUnlocked();val id=call.getString("id")?:error("id");val path=NetworkPolicy.path(call.getString("path")?:error("path"))
        require(Regex("/api/v1/generations/[A-Za-z0-9_-]+/stream").matches(path))
        val b=Request.Builder().url(NetworkPolicy.ORIGIN+path).header("Accept","text/event-stream")
        val h=call.getObject("headers")?:JSObject();h.keys().forEach{k->require(k.lowercase()=="last-event-id");b.header(k,h.getString(k)?:error("header"))}
        val streamClient=network.client.newBuilder().callTimeout(0,TimeUnit.SECONDS).readTimeout(40,TimeUnit.SECONDS).build()
        val native=streamClient.newCall(b.build());network.calls[id]=native;network.cancellations.track(id){native.cancel()}
        try{native.execute().use{r->
            if(!r.isSuccessful){call.reject("回复流请求未通过（HTTP ${r.code}）","HTTP_${r.code}");return@use}
            require(r.header("Content-Type")?.startsWith("text/event-stream")==true)
            call.resolve()
            val source=r.body?.source()?:error("body")
            val frame=StringBuilder()
            while(!source.exhausted()){
                val line=source.readUtf8LineStrict(1024*1024)
                frame.append(line).append('\n')
                // Dispatch a completed event immediately, including ping. Bound partial multiline frames.
                if(line.isEmpty() || frame.length>=1024*1024){
                    notifyListeners("stream",JSObject().put("id",id).put("text",frame.toString()))
                    frame.setLength(0)
                }
            }
            notifyListeners("stream",JSObject().put("id",id).put("done",true))
        }}catch(_:Exception){notifyListeners("stream",JSObject().put("id",id).put("error",true));call.reject("回复流中断","STREAM_INTERRUPTED")}
        finally{network.calls.remove(id);network.cancellations.finish(id)}
    }
    @PluginMethod fun pickFile(call: PluginCall){
        val intent=Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
        startActivityForResult(call,intent,"fileResult")
    }
    @PluginMethod fun pickImage(call:PluginCall){
        val intent=if(android.os.Build.VERSION.SDK_INT>=33)Intent(android.provider.MediaStore.ACTION_PICK_IMAGES).setType("image/*") else Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*")
        startActivityForResult(call,intent,"fileResult")
    }
    @PluginMethod fun capturePhoto(call:PluginCall)=task(call){
        files.recoverCamera();val name="capture-"+UUID.randomUUID().toString()+".jpg";val dir=File(context.cacheDir,"explicit-share").apply{mkdirs()};val target=File(dir,name);target.createNewFile()
        vault.put("camera.pending",JSONObject().put("name",name).toString());call.data.put("captureName",name)
        val uri=androidx.core.content.FileProvider.getUriForFile(context,context.packageName+".fileprovider",target)
        val intent=Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE).putExtra(android.provider.MediaStore.EXTRA_OUTPUT,uri).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        intent.clipData=android.content.ClipData.newRawUri("capture",uri)
        activity.runOnUiThread{startActivityForResult(call,intent,"photoResult")}
    }
    @ActivityCallback private fun photoResult(call:PluginCall?,result:ActivityResult){
        if(call==null)return
        task(call){val name=call.getString("captureName")?:error("capture");require(Regex("capture-[a-zA-Z0-9-]+\\.jpg").matches(name));val file=File(context.cacheDir,"explicit-share/$name")
        if(result.resultCode!=Activity.RESULT_OK){file.delete();vault.put("camera.pending","null");call.reject("拍照已取消","CANCELLED");return@task}
        val saved=files.stage(file.inputStream().use{readLimited(it,NativeFiles.MAX_BYTES)},"照片.jpg","image/jpeg","pending-files");vault.put("camera.pending","null");file.delete();call.resolve(JSObject(saved.toString()))}
    }
    @ActivityCallback private fun fileResult(call: PluginCall?, result: ActivityResult){
        if(call==null)return
        val uri=result.data?.data
        if(result.resultCode!=Activity.RESULT_OK||uri==null){call.reject("文件选择已取消","CANCELLED");return}
        task(call){
            call.resolve(JSObject(files.stage(uri).toString()))
        }
    }
    @PluginMethod fun importFile(call: PluginCall)=task(call){
        val b64=call.getString("base64")?:error("data");require(b64.length<=28*1024*1024)
        val bytes=android.util.Base64.decode(b64,android.util.Base64.DEFAULT);require(bytes.size<=20*1024*1024)
        val uploadKey=call.getString("uploadKey")?:UUID.randomUUID().toString();require(UUID.fromString(uploadKey).toString()==uploadKey)
        val id=UUID.randomUUID().toString();val dir=File(context.filesDir,"pending-files").apply{mkdirs()}
        File(dir,id).writeBytes(vault.encrypt("file:$id",bytes));vault.put("file:$id",JSONObject().put("name",(call.getString("name")?:"附件").take(255)).put("mime",call.getString("mime")?:"application/octet-stream").put("size",bytes.size).put("uploadKey",uploadKey).toString())
        call.resolve(JSObject().put("nativeFileId",id))
    }
    @PluginMethod fun upload(call: PluginCall)=task(call){
        vault.requireUnlocked()
        val id = call.getString("id") ?: error("id")
        val path = call.getString("path") ?: error("path")
        if (!NetworkPolicy.allowsFileUpload(path)) {
            call.reject("当前应用版本不支持此上传入口", "NATIVE_UPLOAD_LOCAL")
            return@task
        }
        val turn = NetworkPolicy.isCallTurnUpload(path)
        val fileId=call.getString("fileId")?:error("fileId");require(UUID.fromString(fileId).toString()==fileId)
        val metadata=JSONObject(vault.get("file:$fileId")?:error("file metadata"))
        val bytes=vault.decrypt("file:$fileId",File(context.filesDir,"pending-files/$fileId").readBytes())
        val builder=MultipartBody.Builder().setType(MultipartBody.FORM)
        val fields=call.getObject("fields")
        fields?.keys()?.forEach { field ->
            require(turn && field in setOf("vad_ms","vad_tail_ms","interrupt"))
            val value=fields.getString(field)?:error("field")
            require(value.length<=8192)
            builder.addFormDataPart(field,value)
        }
        val body=builder.addFormDataPart("file",metadata.getString("name"),bytes.toRequestBody(metadata.getString("mime").toMediaTypeOrNull())).build()
        val key=metadata.getString("uploadKey")
        vault.put("transfer:$fileId",JSONObject().put("fileId",fileId).put("path",path).put("key",key).put("status","outcome_unknown").toString())
        val progressBody=object: RequestBody(){
            override fun contentType()=body.contentType()
            override fun contentLength()=body.contentLength()
            override fun writeTo(sink: okio.BufferedSink){
                var sent=0L;var last=0L
                val forwarding=object:okio.ForwardingSink(sink){override fun write(source:okio.Buffer,byteCount:Long){super.write(source,byteCount);sent+=byteCount;val now=System.currentTimeMillis();if(now-last>200||sent==contentLength()){last=now;notifyListeners("transfer",JSObject().put("fileId",fileId).put("sent",sent).put("total",contentLength()))}}}
                val buffered=forwarding.buffer();body.writeTo(buffered);buffered.flush()
            }
        }
        val req=Request.Builder().url(NetworkPolicy.ORIGIN+path).header("Idempotency-Key",key).post(progressBody).build()
        val native=network.client.newBuilder().callTimeout(5,TimeUnit.MINUTES).readTimeout(2,TimeUnit.MINUTES).build().newCall(req);network.calls[id]=native;network.cancellations.track(id){native.cancel()}
        try{native.execute().use{r->val text=r.body?.byteStream()?.use{String(readLimited(it,1024*1024))}?:"";vault.put("transfer:$fileId",JSONObject().put("fileId",fileId).put("path",path).put("key",key).put("status",if(r.isSuccessful)"confirmed" else "rejected").toString());call.resolve(JSObject().put("status",r.code).put("body",text))}}
        finally{network.calls.remove(id);network.cancellations.finish(id)}
    }
    @PluginMethod fun localFiles(call: PluginCall)=task(call){call.resolve(JSObject().put("files",files.list()))}
    @PluginMethod fun downloadFile(call: PluginCall)=task(call){call.resolve(JSObject(files.download(call.getString("path")?:error("path")).toString()))}
    @PluginMethod fun shareFile(call: PluginCall)=task(call){
        val id=call.getString("fileId")?:error("fileId");val file=files.shareFile(id)
        val uri=androidx.core.content.FileProvider.getUriForFile(context,context.packageName+".fileprovider",file)
        val intent=Intent(Intent.ACTION_SEND).setType(files.metadata(id).getString("mime")).putExtra(Intent.EXTRA_STREAM,uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.runOnUiThread{activity.startActivity(Intent.createChooser(intent,"分享文件"));call.resolve()}
    }
    @PluginMethod fun saveFile(call: PluginCall){
        val id=call.getString("fileId")?:run{call.reject("缺少文件");return}
        task(call){val meta=files.metadata(id);activity.runOnUiThread{startActivityForResult(call,Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(meta.getString("mime")).putExtra(Intent.EXTRA_TITLE,meta.getString("name")),"saveFileResult")}}
    }
    @ActivityCallback private fun saveFileResult(call:PluginCall?,result:ActivityResult){if(call==null)return;val uri=result.data?.data;if(result.resultCode!=Activity.RESULT_OK||uri==null){call.reject("保存已取消","CANCELLED");return};task(call){context.contentResolver.openOutputStream(uri,"wt")!!.use{it.write(files.bytes(call.getString("fileId")?:error("id")))};call.resolve()}}
    @PluginMethod fun consumeSharedFiles(call:PluginCall)=task(call){
        val intent=activity.intent;val receipt=(activity as MainActivity).shareReceiptId;val rows=JSONArray()
        if(intent.action==Intent.ACTION_SEND||intent.action==Intent.ACTION_SEND_MULTIPLE){
            val uris=mutableListOf<android.net.Uri>()
            @Suppress("DEPRECATION")
            if(intent.action==Intent.ACTION_SEND)intent.getParcelableExtra<android.net.Uri>(Intent.EXTRA_STREAM)?.let{uris.add(it)}else intent.getParcelableArrayListExtra<android.net.Uri>(Intent.EXTRA_STREAM)?.let{uris.addAll(it)}
            require(uris.size<=8)
            uris.forEachIndexed{i,uri->val key="share.import:$receipt:$i";val old=vault.get(key);val file=if(old!=null)JSONObject(old)else files.stage(uri).also{vault.put(key,it.toString())};rows.put(file)}
        };call.resolve(JSObject().put("files",rows))
    }
    @PluginMethod fun pushRead(call:PluginCall)=task(call){
        vault.requireUnlocked();val id=call.getString("conversationId")?:error("id");val seq=call.getInt("seq")?:error("seq");require(PushPolicy.validId(id)&&seq>=0)
        push.store.update{state->val read=state.optJSONObject("read")?:JSONObject();read.put(id,kotlin.math.max(seq,read.optInt(id)));while(read.length()>500)read.remove(read.keys().next());state.put("read",read)};call.resolve()
    }
    @PluginMethod fun pushContext(call:PluginCall){val id=call.getString("conversationId");PushVisibility.currentConversation=if(id!=null&&PushPolicy.validId(id))id else null;call.resolve()}
    @PluginMethod fun pushStatus(call:PluginCall)=task(call){call.resolve(JSObject(push.status().toString()))}
    @PluginMethod fun pushConfigure(call:PluginCall)=task(call){val result=push.configure(call.getBoolean("enabled")?:false,call.getString("privacy")?:"hidden");PushVisibility.onEvent={id->notifyListeners("push",JSObject().put("eventId",id))};call.resolve(JSObject(result.toString()))}
    @PluginMethod fun pushTest(call:PluginCall)=task(call){call.resolve(JSObject(push.test().toString()))}
    @PluginMethod fun pushEvent(call:PluginCall)=task(call){call.resolve(JSObject(push.event(call.getString("eventId")?:error("id"),call.getBoolean("opened")?:false).toString()))}
    @PluginMethod fun pushFlush(call:PluginCall)=task(call){push.flushReceipts();call.resolve()}
    @PluginMethod fun pushPending(call:PluginCall)=task(call){val id=activity.intent.getStringExtra("yanlan.notification.event");call.resolve(JSObject().put("eventId",if(push.store.get().optBoolean("enabled")&&id!=null&&PushPolicy.validId(id))id else null))}
    @PluginMethod fun pushConsume(call:PluginCall){if(activity.intent.getStringExtra("yanlan.notification.event")==call.getString("eventId"))activity.intent.removeExtra("yanlan.notification.event");call.resolve()}
    @PluginMethod fun pushPermission(call:PluginCall){
        YanlanMessagingService.createChannel(context)
        if(android.os.Build.VERSION.SDK_INT>=33&&getPermissionState("notifications")!=PermissionState.GRANTED)requestPermissionForAlias("notifications",call,"pushPermissionResult") else call.resolve(JSObject().put("granted",androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled()))
    }
    @com.getcapacitor.annotation.PermissionCallback private fun pushPermissionResult(call:PluginCall){call.resolve(JSObject().put("granted",androidx.core.app.NotificationManagerCompat.from(context).areNotificationsEnabled()))}
    @PluginMethod fun pendingOperations(call: PluginCall)=task(call){call.resolve(JSObject().put("operations",vault.journal("operations")))}
    @PluginMethod fun storageInfo(call: PluginCall)=task(call){vault.requireUnlocked();call.resolve(JSObject().put("databaseBytes",vault.privateBytes()).put("cacheBytes",File(context.cacheDir,"media").walkTopDown().filter{it.isFile}.sumOf{it.length()}).put("pendingFileBytes",File(context.filesDir,"pending-files").walkTopDown().filter{it.isFile}.sumOf{it.length()}))}
    @PluginMethod fun clearCache(call: PluginCall)=task(call){vault.requireUnlocked();File(context.cacheDir,"media").deleteRecursively();vault.clearRecallCache();call.resolve()}
    @PluginMethod fun exportData(call: PluginCall){startActivityForResult(call,Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE,"yanlan-local-export.json"),"exportResult")}
    @ActivityCallback private fun exportResult(call: PluginCall?,result: ActivityResult){if(call==null)return;val uri=result.data?.data;if(result.resultCode!=Activity.RESULT_OK||uri==null){call.reject("导出已取消");return};task(call){
        val data=JSONObject().put("format",1).put("snapshot",vault.snapshotWithDrafts()).put("pending",vault.get("send.pending")).put("operations",vault.journal("operations")).put("memory_versions",vault.journal("memory_versions"))
        context.contentResolver.openOutputStream(uri,"wt")!!.use{it.write(data.toString().toByteArray())};call.resolve()
    }}
    @PluginMethod fun diagnosticContext(call: PluginCall){call.resolve(JSObject().put("origin",NetworkPolicy.ORIGIN))}
    @PluginMethod fun exportDiagnostics(call: PluginCall){
        val report=call.getString("report")?:run{call.reject("无报告");return}
        if(report.length>512*1024 || runCatching{JSONObject(report).optString("format")}.getOrNull()!="yanlan.diagnostics.v1"){call.reject("报告格式无效");return}
        startActivityForResult(call,Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("application/json").putExtra(Intent.EXTRA_TITLE,"yanlan-diagnostics.json"),"diagnosticsResult")
    }
    @ActivityCallback private fun diagnosticsResult(call: PluginCall?,result: ActivityResult){if(call==null)return;val uri=result.data?.data;if(result.resultCode!=Activity.RESULT_OK||uri==null){call.reject("导出已取消");return};task(call){
        val report=call.getString("report")?:error("report");require(report.length<=512*1024)
        context.contentResolver.openOutputStream(uri,"wt")!!.use{it.write(report.toByteArray())};call.resolve()
    }}
    @PluginMethod fun usagePermission(call: PluginCall){
        awaitingUsagePermission = true
        activity.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
        call.resolve()
    }
    @PluginMethod fun usageSummary(call: PluginCall)=task(call){
        require(ScreenUsageCollector.hasUsagePermission(context)){"USAGE_PERMISSION_REQUIRED"}
        val nowMs=System.currentTimeMillis()
        val days=ScreenUsageCollector.collectDailySummaries(context,nowMs,2)
        val today=days.lastOrNull()
        val rows=JSONArray()
        today?.apps?.forEach{rows.put(JSONObject().put("package",it.packageName).put("name",it.displayName).put("foregroundMs",it.foregroundMs))}
        call.resolve(JSObject().put("dayDate",today?.dayDate).put("screenInteractiveMs",today?.screenInteractiveMs).put("unlockCount",today?.unlockCount).put("apps",rows).put("metric","screen_interactive_usage_events"))
    }
    @PluginMethod fun screenUsageState(call: PluginCall)=task(call){
        call.resolve(JSObject(usage.state().toString()))
    }
    @PluginMethod fun setScreenUsageEnabled(call: PluginCall)=task(call){
        val enabled=call.getBoolean("enabled")?:false
        if(enabled){
            if(!ScreenUsageCollector.hasUsagePermission(context)){
                awaitingUsagePermission=true
                activity.runOnUiThread{activity.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))}
                call.resolve(JSObject().put("enabled",false).put("systemGranted",false).put("needsSystemPermission",true))
                return@task
            }
            call.resolve(JSObject(usage.enable().toString()))
        }else{
            awaitingUsagePermission=false
            call.resolve(JSObject(usage.disable().toString()))
        }
    }
    @PluginMethod fun triggerScreenUsageSync(call: PluginCall){
        if(::usage.isInitialized){
            val reason=call.getString("reason")?:"manual"
            pool.execute{runCatching{usage.triggerSync(reason)}}
        }
        call.resolve()
    }
    @PluginMethod fun openExternalUrl(call: PluginCall){
        val raw=call.getString("url")?.trim()?:""
        val uri=runCatching{android.net.Uri.parse(raw)}.getOrNull()
        val scheme=uri?.scheme?.lowercase()
        val host=uri?.host
        if(uri==null || scheme!="https" || host.isNullOrBlank() || !uri.userInfo.isNullOrEmpty()){
            call.reject("仅支持安全 HTTPS 外部授权链接","INVALID_EXTERNAL_URL")
            return
        }
        val intent=Intent(Intent.ACTION_VIEW,uri).addCategory(Intent.CATEGORY_BROWSABLE).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        activity.runOnUiThread{
            runCatching{activity.startActivity(intent);call.resolve()}
                .onFailure{call.reject("无法打开外部浏览器完成授权","OPEN_EXTERNAL_FAILED")}
        }
    }
    override fun handleOnStart(){
        pendingLockTask?.cancel(false)
        pendingLockTask=null
        if(::vault.isInitialized && vault.onForegrounded()){
            performLock()
        }
    }
    override fun handleOnResume(){
        pendingLockTask?.cancel(false)
        pendingLockTask=null
        if(::vault.isInitialized && !unlocking){
            val expired=vault.onForegrounded()
            if(expired || !vault.unlocked){
                (activity as MainActivity).setContentUnlocked(false)
                if(expired)network.cancelAll()
                notifyListeners("locked",JSObject())
            }
        }
        if(::usage.isInitialized){
            val wasAwaiting=awaitingUsagePermission
            awaitingUsagePermission=false
            pool.execute{
                if(wasAwaiting && ScreenUsageCollector.hasUsagePermission(context) && ::vault.isInitialized && vault.unlocked){
                    runCatching{usage.enable()}
                }
                val s=usage.state()
                notifyListeners("usageState",JSObject(s.toString()))
                if(s.optBoolean("enabled"))usage.triggerSync("foreground")
            }
        }
        notifyListeners("resumed",JSObject())
    }
    override fun handleOnStop(){
        PushVisibility.currentConversation=null
        if(unlockPromptActive)return
        if(::vault.isInitialized && vault.unlocked){
            vault.onBackgrounded()
            pendingLockTask?.cancel(false)
            pendingLockTask=lockScheduler.schedule({
                if(::vault.isInitialized && vault.shouldLockOnTimer()){
                    performLock()
                }
            },VaultLockPolicy.BACKGROUND_LOCK_TIMEOUT_MS,TimeUnit.MILLISECONDS)
        }
    }
    override fun handleOnDestroy(){pendingLockTask?.cancel(false);lockScheduler.shutdownNow();network.cancelAll();pool.shutdownNow();streams.shutdownNow();vault.close()}
    companion object{
        fun readLimited(input:java.io.InputStream,limit:Int):ByteArray{val out=java.io.ByteArrayOutputStream();val b=ByteArray(8192);while(true){val n=input.read(b);if(n<0)break;require(out.size()+n<=limit){"FILE_TOO_LARGE"};out.write(b,0,n)};return out.toByteArray()}
    }
}
