package im.maomao.yanlan

import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.media.*
import android.os.*
import androidx.core.app.NotificationCompat
import okhttp3.Call
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

class CallService : Service() {
    companion object {
        @Volatile internal var startingId: String? = null
        @Volatile internal var session: CallTransport? = null
        internal var instance: CallService? = null
        internal var onStateChanged: ((JSONObject) -> Unit)? = null
        private const val CHANNEL = "yanlan-active-call"
        private const val NOTIFICATION = 703
        internal var returnRequested = false
    }

    private val main = Handler(Looper.getMainLooper())
    private lateinit var net: CallTransport
    private lateinit var audio: AudioManager
    private lateinit var focus: AudioFocusRequest
    private val attrs = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()
    private var capture: CallCapture? = null
    private var player: MediaPlayer? = null
    private var streamPlayer: StreamingAudioPlayer? = null
    private var focused = false
    private var ending = false
    private var polling = false
    private var sseMode = false
    private var sseCall: Call? = null
    private var sseBackoffMs = 500L
    private var lastEventId: String? = null
    private var micEpoch = 0
    private var playbackEpoch = 0
    @Volatile private var playing = false
    @Volatile private var speaker = true
    @Volatile private var probeUntil = 0L
    private var probeFrames = 0

    private fun captureGate(aecActive: Boolean, @Suppress("UNUSED_PARAMETER") agcActive: Boolean, rms: Double): CaptureGate {
        if (!playing || !speaker) {
            return CaptureGate(allowStart = true, requireEnergyFloor = 0.0020, onsetFrames = 2)
        }
        if (aecActive) {
            return CaptureGate(allowStart = true, requireEnergyFloor = 0.024, onsetFrames = 4)
        }
        val now = SystemClock.elapsedRealtime()
        val until = probeUntil
        if (now < until) {
            return if (until - now < 180) {
                CaptureGate(allowStart = true, requireEnergyFloor = 0.012, onsetFrames = 2)
            } else {
                CaptureGate(allowStart = false, requireEnergyFloor = Double.POSITIVE_INFINITY, onsetFrames = 4)
            }
        }
        probeFrames = if (rms > 0.045) probeFrames + 1 else 0
        if (probeFrames >= 4) {
            probeFrames = 0
            probeUntil = now + 320
            main.post {
                val p = player
                val sp = streamPlayer
                if (playing && p?.isPlaying == true) {
                    p.pause()
                    main.postDelayed({ if (player === p && focused && !ending && !speaking && uploads == 0 && playing) p.start() }, 320)
                } else if (playing && sp != null) {
                    sp.setPaused(true)
                    main.postDelayed({ if (streamPlayer === sp && focused && !ending && !speaking && uploads == 0 && playing) sp.setPaused(false) }, 320)
                }
            }
        }
        return CaptureGate(allowStart = false, requireEnergyFloor = Double.POSITIVE_INFINITY, onsetFrames = 4)
    }

    private var turn = ""
    private var turnData: JSONObject? = null
    private var turnSubmitNs = 0L
    private val firstPlayReportedTurns = HashSet<String>()
    private var interrupted = ""
    private var barge: JSONObject? = null
    private var index = -1
    private var offset = 0
    private var heard = ""
    private var text = ""
    private var segment: JSONObject? = null
    private var loading = false
    private var speaking = false
    private var uploads = 0
    private var phase = "connecting"
        set(value) {
            val changed = field != value
            field = value
            if (changed) emitState(force = true)
        }
    private var lastEmitMs = 0L
    private var oldMode = AudioManager.MODE_NORMAL
    private var oldSpeaker = false
    private var ownsAudio = false
    private var wake: PowerManager.WakeLock? = null
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) = route()
        override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) = route()
    }

    private fun emitState(force: Boolean = false) {
        val cb = onStateChanged ?: return
        val now = SystemClock.elapsedRealtime()
        if (!force && now - lastEmitMs < 100L) return
        lastEmitMs = now
        main.post {
            if (::net.isInitialized && !ending) cb(snapshot())
        }
    }

    override fun onBind(intent: Intent?) = null

    @android.annotation.SuppressLint("WakelockTimeout") // Released on every exit; call duration is controlled by the server and the user.
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val current = session
        if (current == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == "hangup") {
            if (instance === this && current.id == intent.getStringExtra("id")) finish("user_hangup")
            return START_NOT_STICKY
        }
        if (instance === this) return START_NOT_STICKY
        net = current
        instance = this
        try {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(CHANNEL, "进行中的语音通话", NotificationManager.IMPORTANCE_LOW))
            startForeground(NOTIFICATION, notification())
            wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Yanlan:voice-call").also { it.acquire() }
            audio = getSystemService(AudioManager::class.java)
            oldMode = audio.mode
            oldSpeaker = audio.isSpeakerphoneOn
            focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener({ change ->
                    when (change) {
                        AudioManager.AUDIOFOCUS_GAIN -> if (!ending) {
                            focused = true
                            route()
                            listen()
                            player?.let { if (!candidateHeld && !it.isPlaying && playing) it.start() }
                            if (candidateHeld) restoreCandidate() else streamPlayer?.setPaused(false)
                        }
                        AudioManager.AUDIOFOCUS_LOSS -> finish("error")
                        else -> {
                            focused = false
                            stopMic()
                            player?.let { if (it.isPlaying) it.pause() }
                            streamPlayer?.setPaused(true)
                            phase = "paused"
                        }
                    }
                }, main)
                .build()
            check(audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            focused = true
            ownsAudio = true
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            audio.registerAudioDeviceCallback(devices, main)
            route()
            listen()
            connectEvents()
        } catch (_: Exception) {
            finish("error")
        }
        return START_NOT_STICKY
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).setAction("return-to-call").addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val end = PendingIntent.getService(
            this,
            0,
            Intent(this, CallService::class.java).setAction("hangup")
                .setData(android.net.Uri.fromParts("yanlan-call", net.id, null))
                .putExtra("id", net.id),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.yanlan_icon)
            .setContentTitle("檐岚语音通话中")
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setWhen(net.began)
            .setUsesChronometer(true)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(0, "返回通话", open)
            .addAction(0, "挂断", end)
            .build()
    }

    @Suppress("DEPRECATION")
    private fun route() {
        if (!focused || ending) return
        val outputs = if (Build.VERSION.SDK_INT >= 31) {
            audio.availableCommunicationDevices
        } else {
            audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        }
        val types = listOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
        )
        val target = types.firstNotNullOfOrNull { type -> outputs.firstOrNull { it.type == type } } ?: return
        speaker = target.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        if (Build.VERSION.SDK_INT >= 31) {
            if (audio.communicationDevice?.id != target.id) audio.setCommunicationDevice(target)
        } else {
            if (target.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) audio.startBluetoothSco() else audio.stopBluetoothSco()
            audio.isSpeakerphoneOn = speaker
        }
    }

    private fun listen() {
        if (capture != null || !focused || ending) return
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            finish("error")
            return
        }
        val epoch = ++micEpoch
        fun event(action: () -> Unit) {
            main.post { if (epoch == micEpoch && !ending) action() }
        }
        val input = CallCapture(
            applicationContext,
            ::captureGate,
            { event { speechStart() } },
            { res -> event { submit(res) } },
            { event { speechCancel() } },
            { event { finish("error") } },
        )
        capture = input
        Thread(input::run, "yanlan-call-mic").start()
    }

    private fun stopMic() {
        ++micEpoch
        capture?.stop()
        capture = null
        speaking = false
        barge = null
    }

    private fun speechStart() {
        speaking = true
        phase = "user_speaking"
        candidateHeld = true
        barge = progress().put("turn_id",turn)
        val epoch = ++candidateEpoch
        val current = player
        val stream = streamPlayer
        for (step in 1..4) main.postDelayed({
            if (epoch == candidateEpoch && !ending && (speaking || uploads > 0)) {
                val gain = 1f - step * 0.1875f
                current?.takeIf { it === player }?.setVolume(gain,gain)
                stream?.takeIf { it === streamPlayer }?.setGain(gain)
            }
        },step * 12L)
        stream?.holdCompletion(true)
        main.postDelayed({
            if (epoch == candidateEpoch && (speaking || uploads > 0)) {
                current?.takeIf { it === player && it.isPlaying }?.pause()
                stream?.takeIf { it === streamPlayer }?.setPaused(true)
            }
        },1500)
    }

    private var candidateHeld = false
    private var candidateEpoch = 0L
    private fun restoreCandidate() {
        if (ending || speaking || uploads > 0 || !focused || !candidateHeld) return
        candidateHeld = false
        candidateEpoch++
        streamPlayer?.restoreSentence()
        player?.let { audio ->
            audio.setVolume(1f,1f)
            if (playing) { audio.seekTo(0); audio.start() }
        }
        turnData?.let { updateTurn(it) }
    }

    private fun speechCancel() {
        if (!speaking) return
        speaking = false
        barge = null
        restoreCandidate()
    }

    private fun submit(res: UtteranceResult) {
        val candidateTurn = turn
        val mark = barge
        barge = null
        speaking = false
        uploads++
        phase = "transcribing"
        turnSubmitNs = SystemClock.elapsedRealtimeNanos()
        val key = UUID.randomUUID().toString()
        fun send() {
            val stats = JSONObject().put("platform","android").put("engine",capture?.diagnostics?.vadEngine)
                .put("rms",res.peakRms).put("noise",res.noiseFloorRms).put("frames",res.speechMs/32)
                .put("duration_ms",(res.wav.size-44)/32)
            net.upload(res.wav, key, mark, res.speechMs, res.tailSilenceMs,stats) { code, body ->
                if (ending) return@upload
                uploads--
                if (code == 401 || code == 403) {
                    finish("error")
                } else if (code in 200..299) {
                    val parsed = runCatching { JSONObject(body.decodeToString()) }.getOrNull()
                    val t = parsed?.optJSONObject("turn")
                    if (t != null && (turn == candidateTurn || turn == t.optString("turn_id"))) {
                        updateTurn(t)
                    } else if (parsed?.optBoolean("ignored") == true && !speaking && uploads == 0 && focused) {
                        phase = "listening"
                    }
                } else {
                    phase = "reconnecting"
                }
                if (turn == candidateTurn) restoreCandidate()
            }
        }
        send()
    }

    private fun connectEvents() {
        if (ending || sseCall != null) return
        sseMode = true
        sseCall = net.openEvents(
            lastEventId,
            onEvent = { ev ->
                if (ending) return@openEvents
                sseBackoffMs = 500L
                if (!ev.id.isNullOrBlank()) lastEventId = ev.id
                ev.json()?.let { handleSseEvent(ev.event, it) }
            },
            onNonSseFallback = {
                sseCall = null
                sseMode = false
                poll()
            },
            onClosed = { code ->
                sseCall = null
                if (ending) return@openEvents
                if (code in listOf(401, 403, 404)) {
                    finish(null)
                    return@openEvents
                }
                if (phase != "user_speaking" && phase != "transcribing") {
                    phase = "reconnecting"
                }
                val delay = sseBackoffMs
                sseBackoffMs = minOf(4000L, sseBackoffMs * 2L)
                main.postDelayed({ if (!ending) connectEvents() }, delay)
            },
        )
    }

    private fun handleSseEvent(type: String, data: JSONObject) {
        when (type) {
            "call.snapshot" -> {
                val call = data.optJSONObject("call")
                if (call?.optString("status") == "ended") {
                    finish(null)
                    return
                }
                val active = data.optJSONObject("active_turn")
                if (active != null) updateTurn(active)
                else if (!speaking && uploads == 0 && focused && !playing) phase = "listening"
            }
            "call.ended" -> finish(null)
            "turn.started" -> data.optJSONObject("turn")?.let { updateTurn(it) }
            "turn.updated" -> {
                val id = data.optString("turn_id")
                val cur = turnData
                if (cur != null && id == turn) {
                    if (data.has("status")) cur.put("status", data.optString("status"))
                    if (data.has("speakable_text")) cur.put("speakable_text", data.optString("speakable_text"))
                    if (data.has("assistant_hangup_requested")) cur.put("assistant_hangup_requested", data.optBoolean("assistant_hangup_requested"))
                    if (data.has("using_tool")) cur.put("using_tool", data.opt("using_tool"))
                    updateTurn(cur)
                }
            }
            "segment.created", "segment.audio_started", "segment.ready" -> {
                val id = data.optString("turn_id")
                val seg = data.optJSONObject("segment")
                val cur = turnData
                if (cur != null && seg != null && id == turn) {
                    mergeSegmentIntoTurn(cur, seg)
                    updateTurn(cur)
                }
            }
            "segment.failed" -> {
                val id = data.optString("turn_id")
                val cur = turnData
                if (cur != null && id == turn) {
                    val seg = JSONObject()
                        .put("segment_id", data.optString("segment_id"))
                        .put("index", data.optInt("index"))
                        .put("status", "failed")
                        .put("error_code", data.optString("error_code"))
                    mergeSegmentIntoTurn(cur, seg)
                    updateTurn(cur)
                }
            }
            "turn.interrupted", "turn.completed", "turn.failed" -> {
                val t = data.optJSONObject("turn")
                if (t != null) {
                    updateTurn(t)
                } else {
                    val cur = turnData
                    if (cur != null && data.optString("turn_id") == turn) {
                        cur.put("status", if (type == "turn.interrupted") "interrupted" else if (type == "turn.failed") "failed" else "completed")
                        if (type == "turn.interrupted") cur.put("interrupted", true)
                        updateTurn(cur)
                    }
                }
            }
        }
    }

    private fun mergeSegmentIntoTurn(t: JSONObject, incoming: JSONObject) {
        val segId = incoming.optString("segment_id")
        if (segId.isEmpty()) return
        val arr = t.optJSONArray("tts_segments") ?: JSONArray().also { t.put("tts_segments", it) }
        for (i in 0 until arr.length()) {
            val existing = arr.optJSONObject(i) ?: continue
            if (existing.optString("segment_id") == segId) {
                val keys = incoming.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    existing.put(k, incoming.get(k))
                }
                return
            }
        }
        arr.put(incoming)
    }

    private var busyTurn = false
    private fun poll() {
        if (ending || polling || sseMode) return
        polling = true
        net.json("") { code, state ->
            polling = false
            if (ending || sseMode) return@json
            val call = state.optJSONObject("call")
            if (code in listOf(401, 403, 404) || call?.optString("status") == "ended") {
                finish(null)
                return@json
            }
            if (code in 200..299) {
                val latest = state.optJSONObject("active_turn")
                if (latest != null) {
                    updateTurn(latest)
                } else {
                    busyTurn = false
                    if (!speaking && uploads == 0 && focused) phase = "listening"
                }
            } else {
                phase = "reconnecting"
            }
            val nextDelay = if (code !in 200..299) 1800L else if (busyTurn || uploads > 0) 450L else 1500L
            main.postDelayed(::poll, nextDelay)
        }
    }

    private var completionSent = false
    private fun updateTurn(t: JSONObject) {
        val id = t.optString("turn_id")
        if (!CallTransport.valid(id)) return
        if (id != turn && t.optInt("turn_seq",Int.MAX_VALUE) < (turnData?.optInt("turn_seq",0) ?: 0)) return
        if (id != turn) {
            candidateHeld = false
            candidateEpoch++
            stopPlayback()
            turn = id
            turnData = JSONObject(t.toString())
            if (turnSubmitNs == 0L) turnSubmitNs = SystemClock.elapsedRealtimeNanos()
            index = t.optInt("played_segment_index", -1)
            offset = t.optInt("played_char_offset")
            heard = t.optString("heard_text")
            completionSent = false
        } else {
            turnData = JSONObject(t.toString())
        }
        busyTurn = t.optString("status") in listOf("generating", "speaking")
        if (t.optBoolean("interrupted") || interrupted == turn) {
            stopPlayback()
            busyTurn = false
            if (!speaking && uploads == 0 && focused) phase = "listening"
            return
        }
        text = t.optString("speakable_text")
        if (!focused || speaking || uploads > 0) return

        val segments = t.optJSONArray("tts_segments")
        val next = (0 until (segments?.length() ?: 0))
            .mapNotNull { segments?.optJSONObject(it) }
            .sortedBy { it.optInt("index") }
            .firstOrNull { it.optInt("index") > index && it.optString("status") != "failed" }

        val activePlayer = player != null || streamPlayer != null
        if (next != null && !loading && !activePlayer) {
            val canStream = next.optBoolean("stream_ready", false) && next.optString("stream_url").isNotEmpty()
            val canStatic = next.optString("status") == "ready"
            if (canStream) {
                playStreaming(next)
            } else if (canStatic) {
                play(next)
            }
        }
        if (
            next == null &&
            !loading &&
            !activePlayer &&
            !completionSent &&
            (segments?.length() ?: 0) > 0 &&
            (t.optString("status") == "speaking" || t.optBoolean("assistant_hangup_requested"))
        ) {
            completionSent = true
            val sentTurn = turn
            net.json("/turns/$turn/progress", progress().put("completed", true)) { code, _ ->
                if (turn == sentTurn && code !in 200..299) completionSent = false
            }
        }
        phase = when {
            playing -> "assistant_speaking"
            t.optString("using_tool").let { it.isNotEmpty() && it != "null" } -> "using_tool"
            next != null && next.optString("status") in listOf("pending", "processing") -> "synthesizing"
            busyTurn -> "thinking"
            else -> "listening"
        }
    }

    private fun playStreaming(s: JSONObject) {
        val segId = s.optString("segment_id")
        if (!CallTransport.valid(segId)) return
        loading = true
        val epoch = ++playbackEpoch
        val currentTurn = turn
        val reqStartNs = if (turnSubmitNs > 0L) turnSubmitNs else SystemClock.elapsedRealtimeNanos()
        val sp = StreamingAudioPlayer(attrs)
        streamPlayer = sp
        segment = s

        Thread({
            try {
                val (httpCall, resp) = net.openAudioStream(currentTurn, segId)
                if (epoch != playbackEpoch || ending || !resp.isSuccessful || resp.body == null) {
                    resp.close()
                    main.post {
                        if (epoch == playbackEpoch && !ending) {
                            stopPlayback()
                            if (s.optString("status") == "ready") play(s)
                            else turnData?.let { updateTurn(it) }
                        }
                    }
                    return@Thread
                }
                val stream = resp.body!!.byteStream()
                sp.start(
                    httpCall,
                    stream,
                    reqStartNs,
                    onFirstAudio = { firstByteMs, decodeMs ->
                        main.post {
                            if (epoch == playbackEpoch && !ending) {
                                loading = false
                                playing = true
                                phase = "assistant_speaking"
                                if (firstPlayReportedTurns.add(currentTurn)) {
                                    val firstPlayMs = maxOf(0L, (SystemClock.elapsedRealtimeNanos() - reqStartNs) / 1_000_000L)
                                    net.json(
                                        "/turns/$currentTurn/progress",
                                        progress()
                                            .put("first_play_ms", firstPlayMs)
                                            .put("client_first_audio_byte_ms", firstByteMs)
                                            .put("client_decode_ms", decodeMs),
                                    ) { _, _ -> }
                                }
                            }
                        }
                    },
                    onComplete = {
                        resp.close()
                        main.post {
                            if (epoch == playbackEpoch && !ending) {
                                index = s.optInt("index", index)
                                offset = s.optInt("speakable_end", offset)
                                heard = text.take(offset)
                                stopPlayback()
                                net.json("/turns/$currentTurn/progress", progress()) { _, _ -> }
                                turnData?.let { updateTurn(it) }
                            }
                        }
                    },
                    onFallback = {
                        resp.close()
                        main.post {
                            if (epoch == playbackEpoch && !ending) {
                                stopPlayback()
                                play(s)
                            }
                        }
                    },
                    onError = {
                        resp.close()
                        main.post {
                            if (epoch == playbackEpoch && !ending) {
                                stopPlayback()
                                turnData?.let { updateTurn(it) }
                            }
                        }
                    },
                )
            } catch (_: Exception) {
                main.post {
                    if (epoch == playbackEpoch && !ending) {
                        stopPlayback()
                        if (s.optString("status") == "ready") play(s)
                    }
                }
            }
        }, "yanlan-tts-open").start()
    }

    private fun play(s: JSONObject) {
        val id = s.optString("segment_id")
        if (!CallTransport.valid(id)) return
        loading = true
        val epoch = ++playbackEpoch
        val currentTurn = turn
        val reqStartNs = if (turnSubmitNs > 0L) turnSubmitNs else SystemClock.elapsedRealtimeNanos()
        net.audio(currentTurn, id) { code, bytes ->
            if (epoch != playbackEpoch || ending) return@audio
            loading = false
            if (code !in 200..299 || bytes.isEmpty() || !focused) return@audio
            val media = MediaPlayer()
            player = media
            segment = s
            try {
                media.setAudioAttributes(attrs)
                media.setDataSource(object : MediaDataSource() {
                    override fun getSize() = bytes.size.toLong()
                    override fun close() {}
                    override fun readAt(position: Long, buffer: ByteArray, start: Int, size: Int): Int {
                        if (position < 0 || position >= bytes.size) return -1
                        val n = minOf(size, bytes.size - position.toInt())
                        bytes.copyInto(buffer, start, position.toInt(), position.toInt() + n)
                        return n
                    }
                })
                media.setOnPreparedListener {
                    if (epoch == playbackEpoch) {
                        playing = true
                        phase = "assistant_speaking"
                        if (speaking || uploads > 0) it.setVolume(0.25f,0.25f)
                        if (focused) it.start()
                        if (firstPlayReportedTurns.add(currentTurn)) {
                            val firstPlayMs = maxOf(0L, (SystemClock.elapsedRealtimeNanos() - reqStartNs) / 1_000_000L)
                            net.json("/turns/$currentTurn/progress", progress().put("first_play_ms", firstPlayMs)) { _, _ -> }
                        }
                    }
                }
                media.setOnCompletionListener {
                    if (epoch == playbackEpoch) {
                        if (speaking || uploads > 0) return@setOnCompletionListener
                        index = s.getInt("index")
                        offset = s.getInt("speakable_end")
                        heard = text.take(offset)
                        stopPlayback()
                        net.json("/turns/$currentTurn/progress", progress()) { _, _ -> }
                        turnData?.let { updateTurn(it) }
                    }
                }
                media.setOnErrorListener { _, _, _ ->
                    if (epoch == playbackEpoch) finish("error")
                    true
                }
                media.prepareAsync()
            } catch (_: Exception) {
                finish("error")
            }
        }
    }

    private fun progress(): JSONObject {
        val current = segment
        val partial = runCatching {
            val sp = streamPlayer
            val p = player
            if (!playing || current == null) {
                offset
            } else if (sp != null) {
                val end = current.getInt("speakable_end")
                val begin = current.optInt("speakable_start", end - current.optString("text").length).coerceAtLeast(offset)
                val durMs = current.optInt("duration_ms", maxOf(400, current.optString("text").length * 160))
                val playedMs = sp.playedDurationMs()
                (begin + (end - begin) * playedMs.toDouble() / durMs.toDouble()).toInt().coerceIn(offset, maxOf(end, offset))
            } else if (p != null && p.duration > 0) {
                val end = current.getInt("speakable_end")
                val begin = current.optInt("speakable_start", end - current.optString("text").length).coerceAtLeast(offset)
                (begin + (end - begin) * p.currentPosition.toDouble() / p.duration).toInt().coerceIn(offset, maxOf(end, offset))
            } else {
                offset
            }
        }.getOrDefault(offset)
        return JSONObject()
            .put("played_segment_index", index)
            .put("played_char_offset", partial)
            .put("heard_text", if (partial > offset) text.take(partial) else heard)
    }

    private fun stopPlayback() {
        ++playbackEpoch
        loading = false
        playing = false
        segment = null
        runCatching { streamPlayer?.stop() }
        streamPlayer = null
        runCatching { player?.release() }
        player = null
    }

    internal fun snapshot(): JSONObject {
        val out = JSONObject()
            .put("callId", net.id)
            .put("cid", net.conversation)
            .put("startedAt", net.began)
            .put("phase", phase)
            .put("level", capture?.level ?: 0.0)
        capture?.diagnostics?.let { out.put("diagnostics", it.toJson()) }
        return out
    }

    internal fun finish(reason: String?) {
        if (ending) return
        ending = true
        val report = progress()
        stopMic()
        stopPlayback()
        runCatching { sseCall?.cancel() }
        sseCall = null
        net.cancel()
        if (reason != null) net.json("/hangup", report.put("reason", reason)) { _, _ -> }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        if (::net.isInitialized && !ending) finish("error")
        if (ownsAudio) {
            audio.unregisterAudioDeviceCallback(devices)
            if (Build.VERSION.SDK_INT >= 31) {
                audio.clearCommunicationDevice()
            } else {
                audio.stopBluetoothSco()
                audio.isSpeakerphoneOn = oldSpeaker
            }
            audio.mode = oldMode
            audio.abandonAudioFocusRequest(focus)
        }
        wake?.let { if (it.isHeld) it.release() }
        wake = null
        main.removeCallbacksAndMessages(null)
        if (instance === this) {
            instance = null
            session = null
            returnRequested = false
        }
        super.onDestroy()
    }
}
