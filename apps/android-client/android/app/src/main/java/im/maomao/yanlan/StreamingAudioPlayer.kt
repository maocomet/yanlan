package im.maomao.yanlan

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaFormat
import android.os.SystemClock
import okhttp3.Call
import java.io.EOFException
import java.io.InputStream
import java.util.concurrent.atomic.AtomicBoolean

internal data class MpegFrame(
    val bytes: ByteArray,
    val sampleRate: Int,
    val channels: Int,
    val samplesPerFrame: Int,
    val durationMs: Double,
)

/**
 * Frame-aligned MPEG-1/2/2.5 Layer III stream reader (pure JVM, no Android deps).
 * Skips optional ID3v2 header and trailing ID3v1 TAG; emits only complete MPEG audio frames.
 */
internal class Mp3FrameReader(
    private val input: InputStream,
    private val maxBytes: Int = 8 * 1024 * 1024,
) {
    private var totalRead = 0
    private var id3Checked = false
    private var framesEmitted = 0

    companion object {
        private val V1_BITRATES = intArrayOf(0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
        private val V2_BITRATES = intArrayOf(0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)
        private val SAMPLE_RATES = intArrayOf(44100, 48000, 32000)
    }

    private fun readExact(buf: ByteArray, offset: Int, len: Int): Int {
        var got = 0
        while (got < len) {
            val n = input.read(buf, offset + got, len - got)
            if (n < 0) break
            totalRead += n
            require(totalRead <= maxBytes) { "MP3 stream exceeded maxBytes" }
            got += n
        }
        return got
    }

    private fun skipExact(count: Int) {
        var rem = count
        val scratch = ByteArray(4096)
        while (rem > 0) {
            val chunk = minOf(rem, scratch.size)
            val got = readExact(scratch, 0, chunk)
            if (got < chunk) throw EOFException("Unexpected EOF in ID3v2 header")
            rem -= got
        }
    }

    fun nextFrame(): MpegFrame? {
        val header = ByteArray(4)
        if (!id3Checked) {
            id3Checked = true
            val first3 = ByteArray(3)
            val n = readExact(first3, 0, 3)
            if (n == 0) return null
            if (n < 3) throw IllegalStateException("Truncated MP3 stream")
            if (first3[0] == 'I'.code.toByte() && first3[1] == 'D'.code.toByte() && first3[2] == '3'.code.toByte()) {
                val rest = ByteArray(7)
                if (readExact(rest, 0, 7) < 7) throw IllegalStateException("Truncated ID3v2 header")
                val size =
                    ((rest[3].toInt() and 127) shl 21) or
                        ((rest[4].toInt() and 127) shl 14) or
                        ((rest[5].toInt() and 127) shl 7) or
                        (rest[6].toInt() and 127)
                val footer = if ((rest[2].toInt() and 16) != 0) 10 else 0
                skipExact(size + footer)
                val got = readExact(header, 0, 4)
                if (got == 0) return null
                if (got < 4) throw IllegalStateException("Truncated MP3 frame header")
            } else {
                first3.copyInto(header, 0)
                val got = readExact(header, 3, 1)
                if (got < 1) throw IllegalStateException("Truncated MP3 frame header")
            }
        } else {
            val got = readExact(header, 0, 4)
            if (got == 0) {
                check(framesEmitted > 0) { "Empty MP3 stream" }
                return null
            }
            if (got < 4) throw IllegalStateException("Truncated MP3 frame header")
        }

        // Check trailing ID3v1 TAG (128 bytes)
        if (header[0] == 'T'.code.toByte() && header[1] == 'A'.code.toByte() && header[2] == 'G'.code.toByte()) {
            val tail = ByteArray(124)
            val got = readExact(tail, 0, 124)
            check(got == 124 && framesEmitted > 0) { "Invalid trailing TAG" }
            val extra = input.read()
            check(extra == -1) { "Unexpected trailing bytes after ID3v1 TAG" }
            return null
        }

        val a = header[0].toInt() and 0xff
        val b = header[1].toInt() and 0xff
        val c = header[2].toInt() and 0xff
        val d = header[3].toInt() and 0xff
        check(a == 0xff && (b and 0xe0) == 0xe0) { "Invalid MPEG sync" }
        val ver = (b shr 3) and 3
        val layer = (b shr 1) and 3
        val rateIdx = (c shr 2) and 3
        val bitIdx = c shr 4
        check(ver != 1 && layer == 1 && rateIdx != 3 && bitIdx != 0 && bitIdx != 15) { "Unsupported MPEG header" }

        val divisor = when (ver) {
            3 -> 1
            2 -> 2
            else -> 4
        }
        val sampleRate = SAMPLE_RATES[rateIdx] / divisor
        val bitrateKbps = (if (ver == 3) V1_BITRATES else V2_BITRATES)[bitIdx]
        val padding = (c shr 1) and 1
        val frameBytes = ((if (ver == 3) 144 else 72) * bitrateKbps * 1000) / sampleRate + padding
        check(frameBytes >= 4) { "Invalid frame size" }

        val full = ByteArray(frameBytes)
        header.copyInto(full, 0)
        val bodyGot = readExact(full, 4, frameBytes - 4)
        check(bodyGot == frameBytes - 4) { "Truncated MPEG frame body" }

        val channelMode = (d shr 6) and 3
        val channels = if (channelMode == 3) 1 else 2
        val samplesPerFrame = if (ver == 3) 1152 else 576
        val durationMs = samplesPerFrame * 1000.0 / sampleRate
        framesEmitted += 1
        return MpegFrame(full, sampleRate, channels, samplesPerFrame, durationMs)
    }
}

/**
 * Progressive HTTP MP3 -> MediaCodec -> AudioTrack streaming player.
 * Begins playback on the first decoded PCM frame without waiting for segment download completion,
 * and reports accurate AudioTrack playbackHeadPosition for barge-in progress.
 */
internal class StreamingAudioPlayer(private val attrs: AudioAttributes) {
    private val stopped = AtomicBoolean(false)
    private val paused = AtomicBoolean(false)
    private val trackLock = Any()
    private var track: AudioTrack? = null
    private var httpCall: Call? = null
    @Volatile private var activeSampleRate = 44100
    @Volatile private var activeChannels = 1
    private var wraps = 0L
    private var lastHead = 0L
    @Volatile private var realPcmFrames = 0L

    fun playedDurationMs(): Long {
        val frames = playedFrames()
        val rate = activeSampleRate
        return if (frames <= 0L || rate <= 0) 0L else (frames * 1000L) / rate
    }

    private fun playedFrames(): Long = synchronized(trackLock) {
        val t = track ?: return@synchronized wraps + lastHead
        val head = t.playbackHeadPosition.toLong() and 0xffff_ffffL
        if (head < lastHead) wraps += 0x1_0000_0000L
        lastHead = head
        minOf(wraps + head, if (realPcmFrames > 0L) realPcmFrames else Long.MAX_VALUE)
    }

    @Volatile private var gain = 1f
    private val holding = AtomicBoolean(false)
    private val rewind = AtomicBoolean(false)
    private val prefix = java.io.ByteArrayOutputStream()

    fun setGain(value: Float) {
        gain = value
        synchronized(trackLock) { track?.setVolume(value) }
    }
    fun holdCompletion(value: Boolean) { holding.set(value) }
    fun restoreSentence() {
        if (holding.getAndSet(false)) rewind.set(true)
        setGain(1f)
        setPaused(false)
    }

    fun setPaused(value: Boolean) {
        paused.set(value)
        synchronized(trackLock) {
            val t = track ?: return@synchronized
            if (!stopped.get()) {
                runCatching { if (value) t.pause() else t.play() }
            }
        }
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        runCatching { httpCall?.cancel() }
        synchronized(trackLock) {
            val t = track
            track = null
            if (t != null) {
                runCatching { t.pause(); t.flush() }
                runCatching { t.release() }
            }
        }
    }

    fun start(
        call: Call,
        streamBody: InputStream,
        requestStartNs: Long,
        onFirstAudio: (firstByteMs: Long, decodeMs: Long) -> Unit,
        onComplete: () -> Unit,
        onFallback: () -> Unit,
        onError: (Exception) -> Unit,
    ) {
        httpCall = call
        Thread({
            var codec: MediaCodec? = null
            var audioStarted = false
            var pcmWritten = false
            try {
                val reader = Mp3FrameReader(streamBody)
                val firstFrame = reader.nextFrame()
                if (stopped.get()) return@Thread
                if (firstFrame == null) {
                    onFallback()
                    return@Thread
                }

                val firstByteNs = SystemClock.elapsedRealtimeNanos()
                val firstByteMs = maxOf(0L, (firstByteNs - requestStartNs) / 1_000_000L)
                activeSampleRate = firstFrame.sampleRate
                activeChannels = firstFrame.channels

                val format = MediaFormat.createAudioFormat(
                    MediaFormat.MIMETYPE_AUDIO_MPEG,
                    firstFrame.sampleRate,
                    firstFrame.channels,
                )
                codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_AUDIO_MPEG).apply {
                    configure(format, null, null, 0)
                    start()
                }

                var pendingFrame: MpegFrame? = firstFrame
                var eosQueued = false
                var outputEos = false
                val bufferInfo = MediaCodec.BufferInfo()
                var totalPcmBytes = 0L

                while (!stopped.get() && !outputEos) {
                    if (!eosQueued) {
                        val inIdx = codec.dequeueInputBuffer(5_000)
                        if (inIdx >= 0) {
                            val frameToFeed = pendingFrame ?: reader.nextFrame()
                            pendingFrame = null
                            if (frameToFeed != null) {
                                val inBuf = codec.getInputBuffer(inIdx)!!
                                inBuf.clear()
                                inBuf.put(frameToFeed.bytes)
                                codec.queueInputBuffer(inIdx, 0, frameToFeed.bytes.size, 0L, 0)
                            } else {
                                codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                                eosQueued = true
                            }
                        }
                    }

                    val outIdx = codec.dequeueOutputBuffer(bufferInfo, 5_000)
                    when {
                        outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            val outFmt = codec.outputFormat
                            val nextRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                            val nextCh = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                            if (!pcmWritten && (nextRate != activeSampleRate || nextCh != activeChannels)) {
                                activeSampleRate = nextRate
                                activeChannels = nextCh
                            }
                        }
                        outIdx >= 0 -> {
                            val outBuf = codec.getOutputBuffer(outIdx)
                            if (outBuf != null && bufferInfo.size > 0 && (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
                                outBuf.position(bufferInfo.offset)
                                outBuf.limit(bufferInfo.offset + bufferInfo.size)
                                val pcm = ByteArray(bufferInfo.size)
                                outBuf.get(pcm)
                                val activeTrack = ensureTrack(activeSampleRate, activeChannels)
                                replayIfNeeded(activeTrack)
                                writeBlocking(activeTrack, pcm)
                                if (prefix.size() + pcm.size <= 32*1024*1024) prefix.write(pcm)
                                pcmWritten = true
                                totalPcmBytes += pcm.size
                                realPcmFrames = totalPcmBytes / (activeChannels * 2L)
                                if (!audioStarted) {
                                    audioStarted = true
                                    val decodeMs = maxOf(0L, (SystemClock.elapsedRealtimeNanos() - firstByteNs) / 1_000_000L)
                                    onFirstAudio(firstByteMs, decodeMs)
                                }
                            }
                            codec.releaseOutputBuffer(outIdx, false)
                            if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                                outputEos = true
                            }
                        }
                    }
                }

                if (!stopped.get() && pcmWritten) {
                    do {
                        replayIfNeeded(ensureTrack(activeSampleRate,activeChannels))
                        drainTrack(realPcmFrames, activeChannels)
                        while (holding.get() && !stopped.get()) Thread.sleep(10)
                    } while (rewind.get() && !stopped.get())
                    if (!stopped.get()) onComplete()
                } else if (!stopped.get() && !audioStarted) {
                    onFallback()
                }
            } catch (e: Exception) {
                if (!stopped.get()) {
                    if (!audioStarted) onFallback() else onError(e)
                }
            } finally {
                runCatching { streamBody.close() }
                runCatching { codec?.stop() }
                runCatching { codec?.release() }
                synchronized(trackLock) {
                    val t = track
                    track = null
                    if (t != null) {
                        runCatching { t.pause(); t.flush() }
                        runCatching { t.release() }
                    }
                }
            }
        }, "yanlan-tts-stream").start()
    }

    private fun ensureTrack(sampleRate: Int, channels: Int): AudioTrack = synchronized(trackLock) {
        track?.let { return@synchronized it }
        check(!stopped.get()) { "Player stopped" }
        val channelMask = if (channels >= 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
        val minBuf = AudioTrack.getMinBufferSize(sampleRate, channelMask, AudioFormat.ENCODING_PCM_16BIT)
        val bufSize = maxOf(minBuf, sampleRate * channels * 2 / 5)
        val created = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(sampleRate)
                    .setChannelMask(channelMask)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build(),
            )
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(bufSize)
            .build()
        check(created.state == AudioTrack.STATE_INITIALIZED) { "AudioTrack init failed" }
        created.setVolume(gain)
        if (!paused.get()) created.play()
        track = created
        wraps = 0L
        lastHead = 0L
        created
    }

    private fun writeBlocking(t: AudioTrack, pcm: ByteArray) {
        var offset = 0
        while (offset < pcm.size && !stopped.get()) {
            if (paused.get()) {
                Thread.sleep(10)
                continue
            }
            val written = t.write(pcm, offset, pcm.size - offset, AudioTrack.WRITE_NON_BLOCKING)
            if (written < 0) error("AudioTrack write failed: $written")
            if (written == 0) Thread.sleep(5) else offset += written
        }
    }

    private fun replayIfNeeded(t: AudioTrack) {
        if (!rewind.getAndSet(false) || stopped.get()) return
        synchronized(trackLock) {
            if (track !== t) return
            t.pause()
            t.flush()
            wraps = 0
            lastHead = 0
            if (!paused.get()) t.play()
        }
        writeBlocking(t,prefix.toByteArray())
    }

    private fun drainTrack(targetFrames: Long, channels: Int) {
        val activeTrack = synchronized(trackLock) { track } ?: return
        val paddingBytes = activeTrack.bufferSizeInFrames * channels * 2
        if (paddingBytes > 0) {
            writeBlocking(activeTrack, ByteArray(paddingBytes))
        }
        var lastPlayed = playedFrames()
        var lastProgressNs = SystemClock.elapsedRealtimeNanos()
        while (lastPlayed < targetFrames && !stopped.get()) {
            if (paused.get()) {
                lastProgressNs = SystemClock.elapsedRealtimeNanos()
                Thread.sleep(15)
                continue
            }
            Thread.sleep(10)
            val nowPlayed = playedFrames()
            if (nowPlayed > lastPlayed) {
                lastPlayed = nowPlayed
                lastProgressNs = SystemClock.elapsedRealtimeNanos()
            } else if (SystemClock.elapsedRealtimeNanos() - lastProgressNs > 4_000_000_000L) {
                break
            }
        }
    }
}
