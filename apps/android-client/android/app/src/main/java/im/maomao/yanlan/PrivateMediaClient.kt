package im.maomao.yanlan

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.getcapacitor.Bridge
import com.getcapacitor.BridgeWebViewClient
import okhttp3.Request
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest

/** Only authenticated image display paths; never expose a general URL proxy. */
class PrivateMediaClient(bridge: Bridge, private val plugin: YanlanNativePlugin): BridgeWebViewClient(bridge) {
    override fun shouldInterceptRequest(view: WebView?, req: WebResourceRequest): WebResourceResponse? {
        val uri=req.url
        if(uri.scheme!="https" || uri.host!="localhost" || !uri.path.orEmpty().startsWith("/api/v1/"))return super.shouldInterceptRequest(view,req)
        val p=uri.path.orEmpty()
        if(req.method!="GET" || !Regex("/api/v1/(avatar-assets|attachments)/[A-Za-z0-9_-]+/(content|thumbnail)").matches(p))return denied()
        return try {
            plugin.vault.requireUnlocked();require(plugin.vault.get("auth.loggedout")!="true")
            val key=MessageDigest.getInstance("SHA-256").digest(p.toByteArray()).joinToString(""){"%02x".format(it)}
            val dir=File(view!!.context.cacheDir,"media").apply{mkdirs()};val cached=File(dir,key)
            val mime=plugin.vault.get("media.mime:$key")
            val bytes=if(cached.isFile && mime!=null)plugin.vault.decrypt(p,cached.readBytes()) else {
                plugin.network.client.newCall(Request.Builder().url(NetworkPolicy.ORIGIN+p).build()).execute().use{r->
                    require(r.isSuccessful)
                    val type=r.header("Content-Type")?.substringBefore(';')?:"application/octet-stream"
                    require(type in setOf("image/png","image/jpeg","image/webp","image/gif"))
                    val b=r.body!!.byteStream().use{YanlanNativePlugin.readLimited(it,20*1024*1024)}
                    val quota=128L*1024*1024
                    val files=dir.listFiles().orEmpty().sortedBy{it.lastModified()};var size=files.sumOf{it.length()}
                    for(f in files){if(size+b.size<quota)break;size-=f.length();f.delete()}
                    cached.writeBytes(plugin.vault.encrypt(p,b));plugin.vault.put("media.mime:$key",type);b
                }
            }
            WebResourceResponse(plugin.vault.get("media.mime:$key")?:"application/octet-stream",null,200,"OK",mapOf("Cache-Control" to "no-store","X-Content-Type-Options" to "nosniff"),ByteArrayInputStream(bytes))
        }catch(_:Exception){denied()}
    }
    private fun denied()=WebResourceResponse("text/plain","utf-8",403,"Forbidden",mapOf("Cache-Control" to "no-store"),ByteArrayInputStream(ByteArray(0)))
}
