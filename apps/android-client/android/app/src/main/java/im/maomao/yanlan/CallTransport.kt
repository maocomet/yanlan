package im.maomao.yanlan

import android.os.Handler
import android.os.Looper
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

internal data class ParsedSseEvent(
    val id: String?,
    val event: String,
    val rawData: String,
) {
    fun json(): JSONObject? = runCatching { JSONObject(rawData) }.getOrNull()
}

/** Stateful incremental SSE frame parser (pure Kotlin for JVM unit tests). */
internal class SseFrameParser {
    private val buf = StringBuilder()

    fun feed(text: String): List<ParsedSseEvent> {
        if (text.isEmpty()) return emptyList()
        buf.append(text.replace("\r\n", "\n"))
        val out = mutableListOf<ParsedSseEvent>()
        while (true) {
            val idx = buf.indexOf("\n\n")
            if (idx < 0) break
            val frame = buf.substring(0, idx)
            buf.delete(0, idx + 2)
            if (frame.isBlank()) continue
            var evType = "message"
            var evId: String? = null
            val dataLines = mutableListOf<String>()
            for (line in frame.split('\n')) {
                if (line.startsWith(':')) continue
                when {
                    line.startsWith("event:") -> evType = line.substring(6).trim()
                    line.startsWith("id:") -> evId = line.substring(3).trim()
                    line.startsWith("data:") -> dataLines.add(line.substring(5).trimStart())
                }
            }
            if (dataLines.isNotEmpty() && evType != "ping") {
                out.add(ParsedSseEvent(evId, evType, dataLines.joinToString("\n")))
            }
        }
        return out
    }
}

/** In-memory authority restricted to one call; never unlocks the vault in the background. */
internal class CallTransport(
    val id: String,
    val conversation: String,
    private val cookie: String,
    val began: Long,
    private val http: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(85, TimeUnit.SECONDS)
        .readTimeout(80, TimeUnit.SECONDS)
        .build(),
) {
    private val base = "/api/v1/calls/$id"
    private val main = Handler(Looper.getMainLooper())
    private val streamHttp = http.newBuilder()
        .callTimeout(0, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .build()

    init {
        require(valid(id) && valid(conversation) && cookie.isNotBlank())
    }

    fun json(path: String, data: JSONObject? = null, done: (Int, JSONObject) -> Unit) {
        val body = data?.toString()?.toRequestBody("application/json".toMediaType())
        request(path, body, null) { code, bytes ->
            done(code, runCatching { JSONObject(bytes.decodeToString()) }.getOrElse { JSONObject() })
        }
    }

    fun upload(
        wav: ByteArray,
        key: String,
        interrupt: JSONObject?,
        vadMs: Int = ((wav.size - 44) / 32),
        vadTailMs: Int? = null,
        diagnostics: JSONObject? = null,
        done: (Int, ByteArray) -> Unit,
    ) {
        val form = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("candidate_id", key)
            .addFormDataPart("vad_ms", maxOf(0, vadMs).toString())
        if (vadTailMs != null && vadTailMs >= 0) {
            form.addFormDataPart("vad_tail_ms", vadTailMs.toString())
        }
        diagnostics?.let { form.addFormDataPart("candidate_stats", it.toString()) }
        interrupt?.let { form.addFormDataPart("interrupt", it.toString()) }
        form.addFormDataPart("file", "turn.wav", wav.toRequestBody("audio/wav".toMediaType()))
        request("/turns", form.build(), key, done)
    }

    fun audio(turn: String, segment: String, done: (Int, ByteArray) -> Unit) {
        require(valid(turn) && valid(segment))
        request("/turns/$turn/segments/$segment/audio", null, null, done)
    }

    fun openAudioStream(turn: String, segment: String): Pair<Call, Response> {
        require(valid(turn) && valid(segment))
        val req = Request.Builder()
            .url(NetworkPolicy.ORIGIN + base + "/turns/$turn/segments/$segment/stream")
            .header("Cookie", cookie)
            .build()
        val call = streamHttp.newCall(req)
        return call to call.execute()
    }

    fun openEvents(
        lastEventId: String?,
        onEvent: (ParsedSseEvent) -> Unit,
        onNonSseFallback: () -> Unit,
        onClosed: (Int) -> Unit,
    ): Call {
        val builder = Request.Builder()
            .url(NetworkPolicy.ORIGIN + base + "/events")
            .header("Cookie", cookie)
            .header("Accept", "text/event-stream")
        if (!lastEventId.isNullOrBlank()) {
            builder.header("Last-Event-ID", lastEventId)
        }
        val call = streamHttp.newCall(builder.build())
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                if (!call.isCanceled()) main.post { onClosed(0) }
            }

            override fun onResponse(call: Call, response: Response) {
                response.use { r ->
                    val ct = r.header("Content-Type") ?: ""
                    if (r.code == 404 || (r.isSuccessful && !ct.startsWith("text/event-stream"))) {
                        main.post { onNonSseFallback() }
                        return
                    }
                    if (!r.isSuccessful) {
                        main.post { onClosed(r.code) }
                        return
                    }
                    val source = r.body?.source()
                    if (source == null) {
                        main.post { onClosed(0) }
                        return
                    }
                    val parser = SseFrameParser()
                    val frameBuf = StringBuilder()
                    try {
                        while (!source.exhausted() && !call.isCanceled()) {
                            val line = source.readUtf8LineStrict(1024 * 1024)
                            frameBuf.append(line).append('\n')
                            if (line.isEmpty()) {
                                val raw = frameBuf.toString()
                                frameBuf.setLength(0)
                                val events = parser.feed(raw)
                                if (events.isNotEmpty()) {
                                    main.post {
                                        if (!call.isCanceled()) events.forEach(onEvent)
                                    }
                                }
                            }
                        }
                        if (!call.isCanceled()) main.post { onClosed(200) }
                    } catch (_: Exception) {
                        if (!call.isCanceled()) main.post { onClosed(0) }
                    }
                }
            }
        })
        return call
    }

    private fun request(path: String, body: RequestBody?, key: String?, done: (Int, ByteArray) -> Unit) {
        val builder = Request.Builder().url(NetworkPolicy.ORIGIN + base + path).header("Cookie", cookie)
        if (body != null) builder.post(body).header("Origin", NetworkPolicy.ORIGIN)
        if (key != null) builder.header("Idempotency-Key", key)
        http.newCall(builder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                main.post { done(0, byteArrayOf()) }
            }

            override fun onResponse(call: Call, response: Response) {
                response.use { r ->
                    val bytes = runCatching {
                        r.body?.byteStream()?.let { YanlanNativePlugin.readLimited(it, 24 * 1024 * 1024) } ?: byteArrayOf()
                    }
                    main.post { done(if (bytes.isSuccess) r.code else 0, bytes.getOrDefault(byteArrayOf())) }
                }
            }
        })
    }

    fun cancel() {
        http.dispatcher.cancelAll()
        streamHttp.dispatcher.cancelAll()
    }

    companion object {
        fun valid(id: String) = Regex("[A-Za-z0-9_-]{1,100}").matches(id)
    }
}
