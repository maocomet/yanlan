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
        if(uri.scheme=="https" && uri.host=="localhost" && uri.path in setOf("/html-artifact-sandbox","/html-artifact-sandbox.html")){
            if(req.isForMainFrame || req.method!="GET" || view==null)return denied()
            val policy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'"
            return WebResourceResponse("text/html","utf-8",200,"OK",mapOf("Content-Security-Policy" to policy,"Cache-Control" to "no-store"),view.context.assets.open("public/html-artifact-sandbox.html"))
        }
        if(uri.scheme!="https" || uri.host!="localhost" || !uri.path.orEmpty().startsWith("/api/v1/"))return super.shouldInterceptRequest(view,req)
        val p=uri.path.orEmpty()
        if(req.isForMainFrame || req.method!="GET" || !Regex("/api/v1/(?:(?:avatar-assets|attachments)/[A-Za-z0-9_-]+/(?:content|thumbnail)|stickers/[A-Za-z0-9_-]+/content|voice-media/[A-Za-z0-9_-]{1,100}|calls/[A-Za-z0-9_-]+/turns/[A-Za-z0-9_-]+/segments/[A-Za-z0-9_-]+/audio)").matches(p))return denied()
        return try {
            plugin.vault.requireUnlocked();require(plugin.vault.get("auth.loggedout")!="true")
            val key=MessageDigest.getInstance("SHA-256").digest(p.toByteArray()).joinToString(""){"%02x".format(it)}
            val dir=File(view!!.context.cacheDir,"media").apply{mkdirs()};val cached=File(dir,key)
            val mime=plugin.vault.getCached("media.mime:$key")
            val cachedBytes=if(cached.isFile && mime!=null)plugin.vault.decryptMediaCache(p,cached.readBytes()) else null
            val bytes=cachedBytes ?: {
                plugin.network.client.newCall(Request.Builder().url(NetworkPolicy.ORIGIN+p).build()).execute().use{r->
                    require(r.isSuccessful)
                    val type=r.header("Content-Type")?.substringBefore(';')?:"application/octet-stream"
                    require((type=="image/svg+xml" && p.startsWith("/api/v1/stickers/")) || type in setOf("image/png","image/jpeg","image/webp","image/gif","audio/webm","audio/ogg","audio/mp4","audio/wav","audio/mpeg"))
                    val b=r.body!!.byteStream().use{YanlanNativePlugin.readLimited(it,20*1024*1024)}
                    val quota=128L*1024*1024
                    val files=dir.listFiles().orEmpty().sortedBy{it.lastModified()};var size=files.sumOf{it.length()}
                    for(f in files){if(size+b.size<quota)break;size-=f.length();f.delete()}
                    cached.writeBytes(plugin.vault.encrypt(p,b));plugin.vault.put("media.mime:$key",type);b
                }
            }()
            val mediaHeaders=mapOf("Cache-Control" to "no-store","X-Content-Type-Options" to "nosniff","Content-Security-Policy" to "sandbox; default-src 'none'; style-src 'unsafe-inline'")
            val range=MediaByteRange.parse(req.requestHeaders["Range"]?:req.requestHeaders["range"],bytes.size)
            if(range==null)return WebResourceResponse("text/plain","utf-8",416,"Range Not Satisfiable",mapOf("Content-Range" to "bytes */${bytes.size}","Cache-Control" to "no-store"),ByteArrayInputStream(ByteArray(0)))
            if(range.partial)return WebResourceResponse(plugin.vault.getCached("media.mime:$key")?:"application/octet-stream",null,206,"Partial Content",mediaHeaders + mapOf("Content-Range" to "bytes ${range.start}-${range.end}/${bytes.size}","Accept-Ranges" to "bytes","Cache-Control" to "no-store","Content-Length" to (range.end-range.start+1).toString()),ByteArrayInputStream(bytes,range.start,range.end-range.start+1))
            WebResourceResponse(plugin.vault.getCached("media.mime:$key")?:"application/octet-stream",null,200,"OK",mediaHeaders,ByteArrayInputStream(bytes))
        }catch(_:Exception){denied()}
    }
    private fun denied()=WebResourceResponse("text/plain","utf-8",403,"Forbidden",mapOf("Cache-Control" to "no-store"),ByteArrayInputStream(ByteArray(0)))
}
