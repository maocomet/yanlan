package im.maomao.yanlan

import android.app.*
import android.content.*
import android.content.pm.PackageManager
import android.media.*
import android.os.*
import androidx.core.app.NotificationCompat
import org.json.JSONObject
import java.util.UUID

class CallService : Service() {
    companion object {
        @Volatile internal var startingId: String? = null
        @Volatile internal var session: CallTransport? = null
        internal var instance: CallService? = null
        private const val CHANNEL = "yanlan-active-call"
        private const val NOTIFICATION = 703
        internal var returnRequested = false
    }
    private val main = Handler(Looper.getMainLooper())
    private lateinit var net: CallTransport
    private lateinit var audio: AudioManager
    private lateinit var focus: AudioFocusRequest
    private val attrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private var capture: CallCapture? = null
    private var player: MediaPlayer? = null
    private var focused = false
    private var ending = false
    private var polling = false
    private var micEpoch = 0
    private var playbackEpoch = 0
    @Volatile private var playing = false
    @Volatile private var speaker = true
    @Volatile private var probeUntil = 0L
    private var probeFrames = 0
    // With no usable hardware echo canceller, briefly mute suspected speaker echo.
    // Only voice persisting after the speaker tail has decayed can start a turn.
    private fun threshold(aec:Boolean, rms:Double):Double {
        if(!playing || !speaker) return 0.017
        if(aec) return 0.075
        val now=SystemClock.elapsedRealtime()
        val until=probeUntil
        if(now<until) return if(until-now<180) 0.025 else Double.POSITIVE_INFINITY
        probeFrames=if(rms>0.065) probeFrames+1 else 0
        if(probeFrames>=5) {
            probeFrames=0
            probeUntil=now+350
            main.post {
                val p=player
                if(playing && p?.isPlaying==true) {
                    p.pause()
                    main.postDelayed({ if(player===p && focused && !ending && !speaking && playing) p.start() },350)
                }
            }
        }
        return Double.POSITIVE_INFINITY
    }
    private var turn = ""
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
    private var oldMode = AudioManager.MODE_NORMAL
    private var oldSpeaker = false
    private var ownsAudio = false
    private var wake: PowerManager.WakeLock? = null
    private val devices = object: AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<AudioDeviceInfo>) = route()
        override fun onAudioDevicesRemoved(removedDevices: Array<AudioDeviceInfo>) = route()
    }
    override fun onBind(intent: Intent?) = null
    @android.annotation.SuppressLint("WakelockTimeout") // Released on every exit; call duration is controlled by the server and the user.
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val current = session
        if (current == null) { stopSelf(); return START_NOT_STICKY }
        if (intent?.action == "hangup") {
            if (instance === this && current.id == intent.getStringExtra("id")) finish("user_hangup")
            return START_NOT_STICKY
        }
        if (instance === this) return START_NOT_STICKY
        net = current
        instance = this
        try {
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(NotificationChannel(CHANNEL,"进行中的语音通话",NotificationManager.IMPORTANCE_LOW))
            startForeground(NOTIFICATION,notification())
            wake=getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"Yanlan:voice-call").also { it.acquire() }
            audio = getSystemService(AudioManager::class.java)
            oldMode = audio.mode
            oldSpeaker = audio.isSpeakerphoneOn
            focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener({ change ->
                    when(change) {
                        AudioManager.AUDIOFOCUS_GAIN -> if (!ending) { focused=true; route(); listen(); if(player?.isPlaying == false && playing) player?.start() }
                        AudioManager.AUDIOFOCUS_LOSS -> finish("error")
                        else -> { focused=false; stopMic(); if(player?.isPlaying == true) player?.pause(); phase="paused" }
                    }
                },main).build()
            check(audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
            focused=true; ownsAudio=true
            audio.mode=AudioManager.MODE_IN_COMMUNICATION
            audio.registerAudioDeviceCallback(devices,main)
            route(); listen(); poll()
        } catch (_: Exception) { finish("error") }
        return START_NOT_STICKY
    }
    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this,0,Intent(this,MainActivity::class.java).setAction("return-to-call")
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val end = PendingIntent.getService(this,0,Intent(this,CallService::class.java).setAction("hangup")
            .setData(android.net.Uri.fromParts("yanlan-call",net.id,null)).putExtra("id",net.id),PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this,CHANNEL).setSmallIcon(R.drawable.yanlan_icon)
            .setContentTitle("檐岚语音通话中").setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setWhen(net.began).setUsesChronometer(true).setOngoing(true).setOnlyAlertOnce(true)
            .setContentIntent(open).addAction(0,"返回通话",open).addAction(0,"挂断",end).build()
    }
    @Suppress("DEPRECATION")
    private fun route() {
        if (!focused || ending) return
        val outputs = if(Build.VERSION.SDK_INT >= 31) audio.availableCommunicationDevices else audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
        val types = listOf(AudioDeviceInfo.TYPE_WIRED_HEADSET,AudioDeviceInfo.TYPE_WIRED_HEADPHONES,AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_BLE_HEADSET,AudioDeviceInfo.TYPE_BLUETOOTH_SCO,AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
        val target = types.firstNotNullOfOrNull { type -> outputs.firstOrNull { it.type == type } } ?: return
        speaker = target.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        if(Build.VERSION.SDK_INT >= 31) {
            if(audio.communicationDevice?.id != target.id) audio.setCommunicationDevice(target)
        } else {
            if(target.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) audio.startBluetoothSco() else audio.stopBluetoothSco()
            audio.isSpeakerphoneOn=speaker
        }
    }
    private fun listen() {
        if(capture != null || !focused || ending) return
        if(checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { finish("error"); return }
        val epoch = ++micEpoch
        fun event(action: () -> Unit) { main.post { if(epoch == micEpoch && !ending) action() } }
        val input = CallCapture(::threshold,
            { event { speechStart() } }, { wav -> event { submit(wav) } }, { event { finish("error") } })
        capture=input
        Thread(input::run,"yanlan-call-mic").start()
    }
    private fun stopMic() { ++micEpoch; capture?.stop(); capture=null; speaking=false; barge=null }
    private fun speechStart() {
        speaking=true; phase="user_speaking"
        if(turn.isNotEmpty() && interrupted != turn && (loading || player != null || busyTurn)) {
            barge = progress().put("turn_id",turn); interrupted=turn; stopPlayback()
            net.json("/interrupt",barge) { _,_ -> }
        } else net.json("/speech-activity",JSONObject()) { _,_ -> }
    }
    private fun submit(wav: ByteArray) {
        val mark = barge; barge=null; speaking=false; uploads++; phase="transcribing"
        val key = UUID.randomUUID().toString()
        fun send(retry: Boolean) {
            net.upload(wav,key,mark) { code,_ ->
                if(ending) return@upload
                if(code==0 && retry) { send(false); return@upload }
                uploads--
                if(code==401 || code==403) finish("error") else if(code !in 200..299) phase="reconnecting"
            }
        }
        send(true)
    }
    private var busyTurn = false
    private fun poll() {
        if(ending || polling) return
        polling=true
        net.json("") { code,state ->
            polling=false
            if(ending) return@json
            val call=state.optJSONObject("call")
            if(code in listOf(401,403,404) || call?.optString("status")=="ended") { finish(null); return@json }
            if(code in 200..299) {
                val latest=state.optJSONObject("active_turn")
                if(latest != null) updateTurn(latest) else { busyTurn=false; if(!speaking && uploads==0 && focused) phase="listening" }
            } else phase="reconnecting"
            main.postDelayed(::poll,if(code in 200..299) 450L else 1800L)
        }
    }
    private var completionSent = false
    private fun updateTurn(t: JSONObject) {
        val id=t.optString("turn_id")
        if(!CallTransport.valid(id)) return
        if(id != turn) {
            stopPlayback(); turn=id; index=t.optInt("played_segment_index",-1)
            offset=t.optInt("played_char_offset"); heard=t.optString("heard_text"); completionSent=false
        }
        busyTurn=t.optString("status") in listOf("generating","speaking")
        if(t.optBoolean("interrupted") || interrupted==turn) { stopPlayback(); busyTurn=false; if(!speaking && uploads==0 && focused) phase="listening"; return }
        text=t.optString("speakable_text")
        if(!focused || speaking || uploads>0) return
        val segments=t.optJSONArray("tts_segments")
        val next=(0 until (segments?.length() ?: 0)).mapNotNull { segments?.optJSONObject(it) }
            .sortedBy { it.optInt("index") }.firstOrNull { it.optInt("index")>index && it.optString("status")!="failed" }
        if(next?.optString("status")=="ready" && !loading && player==null) play(next)
        if(next==null && !loading && player==null && !completionSent && (segments?.length() ?: 0)>0 &&
            (t.optString("status")=="speaking" || t.optBoolean("assistant_hangup_requested"))) {
            completionSent=true
            val sentTurn=turn
            net.json("/turns/$turn/progress",progress().put("completed",true)) { code,_ -> if(turn==sentTurn && code !in 200..299) completionSent=false }
        }
        phase=when { playing -> "assistant_speaking"; t.optBoolean("using_tool") -> "using_tool"; busyTurn -> "thinking"; else -> "listening" }
    }
    private fun play(s: JSONObject) {
        val id=s.optString("segment_id")
        if(!CallTransport.valid(id)) return
        loading=true
        val epoch=++playbackEpoch
        net.audio(turn,id) { code,bytes ->
            if(epoch != playbackEpoch || ending) return@audio
            loading=false
            if(code !in 200..299 || bytes.isEmpty() || !focused) return@audio
            val media=MediaPlayer()
            player=media; segment=s
            try {
                media.setAudioAttributes(attrs)
                media.setDataSource(object: MediaDataSource() {
                    override fun getSize()=bytes.size.toLong()
                    override fun close() {}
                    override fun readAt(position:Long,buffer:ByteArray,start:Int,size:Int):Int {
                        if(position<0 || position>=bytes.size) return -1
                        val n=minOf(size,bytes.size-position.toInt())
                        bytes.copyInto(buffer,start,position.toInt(),position.toInt()+n);return n
                    }
                })
                media.setOnPreparedListener { if(epoch==playbackEpoch) {playing=true; if(focused) it.start()} }
                media.setOnCompletionListener {
                    if(epoch==playbackEpoch) {
                        index=s.getInt("index"); offset=s.getInt("speakable_end"); heard=text.take(offset)
                        stopPlayback(); net.json("/turns/$turn/progress",progress()) { _,_ -> }
                    }
                }
                media.setOnErrorListener { _,_,_ -> if(epoch==playbackEpoch) finish("error"); true }
                media.prepareAsync()
            } catch (_: Exception) { finish("error") }
        }
    }
    private fun progress(): JSONObject {
        val current=segment
        val partial=runCatching {
            val p=player ?: return@runCatching offset
            if(!playing || current==null || p.duration<=0) offset else {
                val end=current.getInt("speakable_end")
                val begin=current.optInt("speakable_start",end-current.optString("text").length).coerceAtLeast(offset)
                (begin+(end-begin)*p.currentPosition.toDouble()/p.duration).toInt().coerceIn(offset,maxOf(end,offset))
            }
        }.getOrDefault(offset)
        return JSONObject().put("played_segment_index",index).put("played_char_offset",partial)
            .put("heard_text",if(partial>offset) text.take(partial) else heard)
    }
    private fun stopPlayback() { ++playbackEpoch; loading=false; playing=false; segment=null; player?.release(); player=null }
    internal fun snapshot() = JSONObject().put("callId",net.id).put("cid",net.conversation).put("startedAt",net.began)
        .put("phase",phase).put("level",capture?.level ?: 0.0)
    internal fun finish(reason: String?) {
        if(ending) return
        ending=true
        val report=progress()
        stopMic(); stopPlayback(); net.cancel()
        if(reason!=null) net.json("/hangup",report.put("reason",reason)) { _,_ -> }
        stopForeground(STOP_FOREGROUND_REMOVE); stopSelf()
    }
    override fun onDestroy() {
        if(::net.isInitialized && !ending) finish("error")
        if(ownsAudio) {
            audio.unregisterAudioDeviceCallback(devices)
            if(Build.VERSION.SDK_INT>=31) audio.clearCommunicationDevice() else { audio.stopBluetoothSco(); audio.isSpeakerphoneOn=oldSpeaker }
            audio.mode=oldMode; audio.abandonAudioFocusRequest(focus)
        }
        wake?.let { if(it.isHeld) it.release() }; wake=null
        main.removeCallbacksAndMessages(null)
        if(instance===this) { instance=null; session=null; returnRequested=false }
        super.onDestroy()
    }
}
