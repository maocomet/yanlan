package im.maomao.yanlan

import okhttp3.*
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

class NativeNetwork(private val vault: LocalVault) {
    val calls=ConcurrentHashMap<String,Call>()
    val cancellations=CancellationRegistry()
    private var cookies: List<Cookie> = emptyList()
    private val jar=object: CookieJar {
        override fun loadForRequest(url: HttpUrl): List<Cookie> {
            vault.requireUnlocked()
            val raw=vault.get("auth.cookies")?:"[]"
            return JSONArray(raw).let { a -> (0 until a.length()).mapNotNull { Cookie.parse(url,a.getString(it)) } }.filter { it.expiresAt>System.currentTimeMillis() && it.matches(url) }
        }
        override fun saveFromResponse(url: HttpUrl, values: List<Cookie>) { cookies=values.filter { it.name=="yanlan_session" };if(cookies.isNotEmpty())vault.put("auth.cookies",JSONArray(cookies.map{it.toString()}).toString()) }
    }
    val client=OkHttpClient.Builder().cookieJar(jar).followRedirects(false).followSslRedirects(false)
        .connectTimeout(15,TimeUnit.SECONDS).readTimeout(35,TimeUnit.SECONDS).callTimeout(40,TimeUnit.SECONDS).build()
    private val generationClient=client.newBuilder()
        .readTimeout(90,TimeUnit.SECONDS).callTimeout(90,TimeUnit.SECONDS).build()
    private val generationPath=Regex("/api/v1/conversations/[A-Za-z0-9_-]+/(generations|last-turn/generate)")
    fun request(id: String,path: String,method: String,headers: JSONObject,body: String?): JSONObject {
        vault.requireUnlocked();require(method in NetworkPolicy.methods)
        val p=NetworkPolicy.path(path)
        val builder=Request.Builder().url(NetworkPolicy.ORIGIN+p)
        headers.keys().forEach { k -> require(k.lowercase() in NetworkPolicy.headers);builder.header(k,headers.getString(k)) }
        val entity=if(method in setOf("GET","HEAD"))null else (body?:"").toRequestBody("application/json".toMediaTypeOrNull())
        builder.method(method,entity)
        val operationKey=if(method !in setOf("GET","HEAD") && Regex("/api/v1/(conversations|generations)/").containsMatchIn(p)) headers.keys().asSequence().firstOrNull{it.lowercase()=="idempotency-key"}?.let{headers.getString(it)} else null
        val operation=JSONObject().put("path",p).put("method",method).put("body",body).put("key",operationKey).put("status","outcome_unknown")
        if(operationKey!=null)vault.operation(operationKey,operation.toString())
        val requestClient=if(method=="POST" && generationPath.matches(p))generationClient else client
        val call=requestClient.newCall(builder.build()); calls[id]=call;cancellations.track(id){call.cancel()}
        try {
            call.execute().use { r ->
                require(r.code !in 300..399) { "REDIRECT_REJECTED" }
                val text=r.body?.byteStream()?.use { String(YanlanNativePlugin.readLimited(it,24*1024*1024)) }?:""
                if(p=="/api/v1/auth/login" && r.isSuccessful){
                    val user=JSONObject(text).getJSONObject("user").getString("id")
                    val previous=vault.get("auth.owner")
                    if(previous!=null && previous!=user){vault.clearRecallCache();vault.put("auth.cookies","[]");error("ACCOUNT_MISMATCH_LOCAL_DATA_RETAINED")}
                    vault.put("auth.owner",user);vault.put("auth.loggedout","false")
                }
                if(method=="GET" && r.isSuccessful && NetworkPolicy.cacheable(p) && !NetworkPolicy.isNoStore(r.header("Cache-Control"))){
                    if((p.contains("/memories") || p.contains("/memory/")) && !p.contains("/memory-compare") && !p.contains("/memory-snapshot")){
                        vault.getCached("http:$p")?.let{vault.rememberVersion(p,it)};vault.rememberVersion(p,text)
                    }
                    vault.put("http:$p",text)
                }
                if(operationKey!=null)vault.operation(operationKey,operation.put("status",if(r.isSuccessful)"confirmed" else "rejected").put("http_status",r.code).toString())
                if(p=="/api/v1/auth/logout" && r.isSuccessful){vault.clearRecallCache();vault.put("auth.cookies","[]");vault.put("auth.loggedout","true");vault.lock()}
                if(r.code==401 && !p.startsWith("/api/v1/auth/")){vault.clearRecallCache();vault.put("auth.cookies","[]")}
                return JSONObject().put("status",r.code).put("body",text)
            }
        } catch(e: java.io.IOException) {
            // GET fallback is explicitly marked; never replay writes or models.
            if(method=="GET" && NetworkPolicy.cacheable(p) && !call.isCanceled()) {
                val cached=vault.getCached("http:$p")
                if(cached!=null)return JSONObject().put("status",200).put("body",cached).put("cached",true)
            }
            throw e
        } finally { calls.remove(id);cancellations.finish(id) }
    }
    fun getRecall(id: String, path: String): JSONObject {
        vault.requireUnlocked()
        val p=NetworkPolicy.path(path)
        val req=Request.Builder().url(NetworkPolicy.ORIGIN+p).header("Accept","application/json").get().build()
        val call=client.newCall(req); calls[id]=call; cancellations.track(id){call.cancel()}
        try {
            call.execute().use { r ->
                require(r.code !in 300..399) { "REDIRECT_REJECTED" }
                val text=r.body?.byteStream()?.use { String(YanlanNativePlugin.readLimited(it,4*1024*1024)) }?:""
                if(r.code==401){vault.clearRecallCache();vault.put("auth.cookies","[]")}
                return JSONObject().put("status",r.code).put("body",text)
            }
        } finally { calls.remove(id); cancellations.finish(id) }
    }
    fun cancelAll(){cancellations.clear();calls.values.forEach{it.cancel()};calls.clear()}
}
