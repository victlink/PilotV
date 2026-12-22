package com.pilotv.app.data

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * 语音房间话筒：录 16kHz 单声道 PCM，落盘成 WAV。
 *
 * 浏览器 MediaRecorder 默认吐 webm/opus，服务端本地 ASR 读不了；Android 这边
 * 直接写 WAV，避免把格式兼容问题推给用户。录音只在用户按住时存在，文件放缓存目录。
 */
class WavRecorder {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var recorder: AudioRecord? = null
    private var job: Job? = null
    private var target: File? = null
    @Volatile var recording: Boolean = false
        private set

    fun start(dir: File): File {
        if (recording) return target ?: error("录音已在进行中")
        val rate = 16_000
        val config = AudioFormat.CHANNEL_IN_MONO
        val encoding = AudioFormat.ENCODING_PCM_16BIT
        val min = AudioRecord.getMinBufferSize(rate, config, encoding)
        val bufferSize = min.coerceAtLeast(rate * 2)
        val rec = AudioRecord(MediaRecorder.AudioSource.MIC, rate, config, encoding, bufferSize)
        require(rec.state == AudioRecord.STATE_INITIALIZED) { "麦克风不可用或被其他应用占用" }
        val file = File(dir, "mic-${System.currentTimeMillis()}.wav")
        target = file
        recorder = rec
        recording = true
        val samples = ShortArray(bufferSize / 2)
        job = scope.launch {
            val pcm = ByteArrayOutputStream()
            rec.startRecording()
            try {
                while (isActive && recording) {
                    val n = rec.read(samples, 0, samples.size)
                    if (n > 0) {
                        val bytes = ByteBuffer.allocate(n * 2).order(ByteOrder.LITTLE_ENDIAN)
                        for (i in 0 until n) bytes.putShort(samples[i])
                        pcm.write(bytes.array())
                    }
                }
            } finally {
                runCatching { rec.stop() }
                rec.release()
                writeWav(file, pcm.toByteArray(), rate)
            }
        }
        return file
    }

    suspend fun stop(): File? {
        recording = false
        job?.join()
        job = null
        recorder = null
        return target
    }

    private suspend fun writeWav(file: File, pcm: ByteArray, rate: Int) = withContext(Dispatchers.IO) {
        val header = 44
        RandomAccessFile(file, "rw").use { out ->
            out.setLength(0)
            out.write("RIFF".toByteArray(Charsets.US_ASCII))
            out.write(intLE(36 + pcm.size))
            out.write("WAVE".toByteArray(Charsets.US_ASCII))
            out.write("fmt ".toByteArray(Charsets.US_ASCII))
            out.write(intLE(16))
            out.write(shortLE(1))
            out.write(shortLE(1))
            out.write(intLE(rate))
            out.write(intLE(rate * 2))
            out.write(shortLE(2))
            out.write(shortLE(16))
            out.write("data".toByteArray(Charsets.US_ASCII))
            out.write(intLE(pcm.size))
            out.write(pcm)
        }
    }

    private fun intLE(value: Int): ByteArray =
        ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(value).array()

    private fun shortLE(value: Int): ByteArray =
        ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN).putShort(value.toShort()).array()
}
