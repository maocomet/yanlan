package im.maomao.yanlan

import android.os.Handler
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/** In-memory authority restricted to one call; never unlocks the vault in the background. */
internal class CallTransport(val id: String, val conversation: String, private val cookie: String, val began: Long,
                             private val http: OkHttpClient = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false).callTimeout(85,TimeUnit.SECONDS).readTimeout(80,TimeUnit.SECONDS).build()) {
    private val base = "/api/v1/calls/$id"
    private val main = Handler(android.os.Looper.getMainLooper())
    init { require(valid(id) && valid(conversation) && cookie.isNotBlank()) }
    fun json(path: String, data: JSONObject? = null, done: (Int, JSONObject) -> Unit) {
        val body = data?.toString()?.toRequestBody("application/json".toMediaType())
        request(path,body,null) { code,bytes -> done(code,runCatching { JSONObject(bytes.decodeToString()) }.getOrElse { JSONObject() }) }
    }
    fun upload(wav: ByteArray, key: String, interrupt: JSONObject?, done: (Int, ByteArray) -> Unit) {
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("vad_ms",((wav.size-44)/32).toString())
        interrupt?.let { form.addFormDataPart("interrupt",it.toString()) }
        form.addFormDataPart("file","turn.wav",wav.toRequestBody("audio/wav".toMediaType()))
        request("/turns",form.build(),key,done)
    }
    fun audio(turn: String, segment: String, done: (Int, ByteArray) -> Unit) {
        require(valid(turn) && valid(segment))
        request("/turns/$turn/segments/$segment/audio",null,null,done)
    }
    private fun request(path: String, body: RequestBody?, key: String?, done: (Int,ByteArray)->Unit) {
        val builder = Request.Builder().url(NetworkPolicy.ORIGIN+base+path).header("Cookie",cookie)
        if (body != null) builder.post(body).header("Origin",NetworkPolicy.ORIGIN)
        if (key != null) builder.header("Idempotency-Key",key)
        http.newCall(builder.build()).enqueue(object: Callback {
            override fun onFailure(call: Call,e: IOException) { main.post { done(0,byteArrayOf()) } }
            override fun onResponse(call: Call,response: Response) {
                response.use { r ->
                    val bytes = runCatching { r.body?.byteStream()?.let { YanlanNativePlugin.readLimited(it,24*1024*1024) } ?: byteArrayOf() }
                    main.post { done(if(bytes.isSuccess) r.code else 0,bytes.getOrDefault(byteArrayOf())) }
                }
            }
        })
    }
    fun cancel() = http.dispatcher.cancelAll()
    companion object { fun valid(id: String) = Regex("[A-Za-z0-9_-]{1,100}").matches(id) }
}
