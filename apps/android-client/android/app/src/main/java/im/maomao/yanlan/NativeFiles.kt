package im.maomao.yanlan

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** User initiated files only. Originals remain encrypted in filesDir, never in WebView cache. */
class NativeFiles(private val context:Context,private val vault:LocalVault,private val network:NativeNetwork){
    companion object { const val MAX_BYTES=20*1024*1024 }
    fun stage(uri:Uri):JSONObject {
        require(uri.scheme=="content")
        val name=context.contentResolver.query(uri,arrayOf(OpenableColumns.DISPLAY_NAME),null,null,null)?.use{if(it.moveToFirst())it.getString(0)else null}?:"附件"
        return stage(context.contentResolver.openInputStream(uri)!!.use{YanlanNativePlugin.readLimited(it,MAX_BYTES)},name,context.contentResolver.getType(uri)?:"application/octet-stream","pending-files")
    }
    fun stage(bytes:ByteArray,name:String,mime:String,kind:String):JSONObject{
        vault.requireUnlocked();require(bytes.isNotEmpty()&&bytes.size<=MAX_BYTES);require(kind in setOf("pending-files","downloads"))
        val id=UUID.randomUUID().toString();val meta=JSONObject().put("id",id).put("name",name.replace(Regex("[\\p{Cntrl}/\\\\]"),"_").take(180)).put("mime",mime.take(150)).put("size",bytes.size).put("kind",kind).put("uploadKey",UUID.randomUUID().toString())
        val folder=File(context.filesDir,kind).apply{mkdirs()};File(folder,id).writeBytes(vault.encrypt("file:$id",bytes));vault.put("file:$id",meta.toString())
        return summary(meta)
    }
    private fun summary(meta:JSONObject)=JSONObject().put("nativeFileId",meta.getString("id")).put("name",meta.getString("name")).put("mime",meta.getString("mime")).put("size",meta.getInt("size")).put("kind",meta.getString("kind"))
    fun list():JSONArray{
        vault.requireUnlocked();recoverCamera();val out=JSONArray()
        for(kind in listOf("pending-files","downloads"))File(context.filesDir,kind).listFiles().orEmpty().filter{runCatching{UUID.fromString(it.name)}.isSuccess}.forEach{f->
            val m=vault.get("file:${f.name}")?.let{JSONObject(it)}?:return@forEach
            // Phase-1 files had no id/kind in metadata; enrich only the local index.
            m.put("id",f.name).put("kind",kind);out.put(summary(m))
        };return out
    }
    fun download(path:String):JSONObject{
        require(Regex("/api/v1/attachments/[A-Za-z0-9_-]{1,100}/content").matches(path));vault.requireUnlocked()
        val key="download.ref:$path";val old=vault.getCached(key)
        if(old!=null){val meta=vault.get("file:$old")?.let{JSONObject(it)};if(meta!=null&&File(context.filesDir,"downloads/$old").isFile)return summary(meta)}
        val body=network.client.newCall(Request.Builder().url(NetworkPolicy.ORIGIN+path).build()).execute().use{r->
            require(r.isSuccessful){"DOWNLOAD_HTTP_${r.code}"}
            val type=r.header("Content-Type")?.substringBefore(';')?:"application/octet-stream"
            val content=r.body?:error("No file");val bytes=content.byteStream().use{YanlanNativePlugin.readLimited(it,MAX_BYTES)}
            val disposition=r.header("Content-Disposition").orEmpty().take(2000)
            val encoded=Regex("filename\\*=UTF-8''([^;]+)",RegexOption.IGNORE_CASE).find(disposition)?.groupValues?.get(1)
            val name=if(encoded!=null)runCatching{java.net.URLDecoder.decode(encoded,"UTF-8")}.getOrNull() else Regex("filename=\"?([^;\"]+)",RegexOption.IGNORE_CASE).find(disposition)?.groupValues?.get(1)
            stage(bytes,name?:"附件-"+path.split('/')[4],type,"downloads")
        };vault.put(key,body.getString("nativeFileId"));return body
    }
    fun recoverCamera(){
        val raw=vault.get("camera.pending");if(raw==null||raw=="null")return
        val name=JSONObject(raw).getString("name");require(Regex("capture-[a-zA-Z0-9-]+\\.jpg").matches(name))
        val temp=File(context.cacheDir,"explicit-share/$name");if(!temp.isFile||temp.length()==0L)return
        stage(temp.inputStream().use{YanlanNativePlugin.readLimited(it,MAX_BYTES)},"照片.jpg","image/jpeg","pending-files")
        vault.put("camera.pending","null");temp.delete()
    }
    fun metadata(id:String):JSONObject{require(UUID.fromString(id).toString()==id);val m=JSONObject(vault.get("file:$id")?:error("Unknown file"));if(!m.has("kind"))m.put("kind","pending-files");return m}
    fun bytes(id:String):ByteArray{val m=metadata(id);return vault.decrypt("file:$id",File(context.filesDir,m.getString("kind")+"/"+id).readBytes())}
    fun shareFile(id:String):File{
        val m=metadata(id);val dir=File(context.cacheDir,"explicit-share").apply{mkdirs()};val file=File(dir,UUID.randomUUID().toString()+"-"+m.getString("name").replace(Regex("[\\p{Cntrl}/\\\\]"),"_").take(150));file.writeBytes(bytes(id));return file
    }
}
