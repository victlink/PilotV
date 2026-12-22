package com.pilotv.app.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.atomic.AtomicInteger
import com.pilotv.app.data.FieldReader.str

sealed interface LiveEvent {
    data class Link(val status: LinkStatus) : LiveEvent
    data class Streaming(val sessionId: String, val runId: String?, val text: String) : LiveEvent
    data class TurnCompleted(val sessionId: String, val runId: String?) : LiveEvent
    data class ApprovalNeeded(
        val sessionId: String,
        val requestId: String,
        val toolName: String,
        val summary: String,
    ) : LiveEvent
    data class ApprovalResolved(val sessionId: String) : LiveEvent
    data class Frame(val sessionId: String, val item: ChatItem) : LiveEvent
}

/**
 * 一条会话长连接，带活体检测。
 *
 * 手机端的头号故障不是「连不上」，而是「看起来连着、实际已经死了」：链路被静默
 * 掐断后 socket 还停在 OPEN，send() 把数据写进内核缓冲并返回 true，界面一切正常
 * 但点任何按钮都没反应。Web 端为这件事踩过坑（PING_INTERVAL/HANDSHAKE/LIVENESS
 * 三组常量），这里沿用同一套判据：
 *   - 握手 12s 未成功 → 主动放弃，按失败重连；
 *   - 每 30s 发 ping，75s 内没有任何回包 → 判定半开，重建；
 *   - 建连成功但一直没 pong（服务端不回 ping）→ 退化为宽松阈值，避免误杀。
 */
class EventSocket(
    private val client: PilotVClient,
    private val scope: CoroutineScope,
    private val onEvent: (LiveEvent) -> Unit,
) {
    private companion object {
        const val PING_INTERVAL_MS = 30_000L
        const val HANDSHAKE_TIMEOUT_MS = 12_000L
        const val LIVENESS_TIMEOUT_MS = 75_000L
        const val MAX_BACKOFF_MS = 30_000L
    }

    @Volatile private var socket: WebSocket? = null
    @Volatile private var lastInbound = 0L
    @Volatile private var sawPong = false
    @Volatile private var opened = false
    private var pingJob: Job? = null
    private var handshakeJob: Job? = null
    private var retryJob: Job? = null
    private val attempts = AtomicInteger(0)
    private var manualClose = false

    val webSocket: WebSocket? get() = socket

    fun connect() {
        manualClose = false
        retryJob?.cancel()
        val previous = socket
        socket = null
        previous?.cancel()

        onEvent(LiveEvent.Link(LinkStatus(LinkState.CONNECTING, since = System.currentTimeMillis(), attempts = attempts.get())))
        lastInbound = System.currentTimeMillis()
        sawPong = false
        opened = false

        handshakeJob?.cancel()
        handshakeJob = scope.launch {
            delay(HANDSHAKE_TIMEOUT_MS)
            val live = socket
            if (live != null && !opened) {
                live.cancel()
                onEvent(LiveEvent.Link(LinkStatus(LinkState.OFFLINE, "握手超时", System.currentTimeMillis(), attempts.get())))
                scheduleRetry()
            }
        }

        socket = client.openSocket(object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                opened = true
                lastInbound = System.currentTimeMillis()
                attempts.set(0)
                handshakeJob?.cancel()
                onEvent(LiveEvent.Link(LinkStatus(LinkState.ONLINE, "实时通道已连接", System.currentTimeMillis(), 0)))
                startHeartbeat(webSocket)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                lastInbound = System.currentTimeMillis()
                val frame = runCatching { PilotJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
                when (frame.str("type")) {
                    "pong" -> { sawPong = true; return }
                    "ping" -> { webSocket.send("""{"type":"pong"}"""); return }
                }
                dispatch(frame)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handshakeJob?.cancel()
                pingJob?.cancel()
                onEvent(LiveEvent.Link(LinkStatus(LinkState.OFFLINE, t.message ?: "连接中断", System.currentTimeMillis(), attempts.get())))
                scheduleRetry()
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handshakeJob?.cancel()
                pingJob?.cancel()
                if (!manualClose) {
                    onEvent(LiveEvent.Link(LinkStatus(LinkState.OFFLINE, reason.ifBlank { "连接已关闭" }, System.currentTimeMillis(), attempts.get())))
                    scheduleRetry()
                }
            }
        })
    }

    private fun startHeartbeat(webSocket: WebSocket) {
        pingJob?.cancel()
        pingJob = scope.launch {
            while (true) {
                delay(PING_INTERVAL_MS)
                val stale = System.currentTimeMillis() - lastInbound
                // 没收到过 pong 说明服务端不回应探活，此时只按「长时间完全静默」判断。
                val threshold = if (sawPong) LIVENESS_TIMEOUT_MS else LIVENESS_TIMEOUT_MS * 1.6
                if (stale > threshold.toLong()) {
                    onEvent(LiveEvent.Link(LinkStatus(LinkState.DEGRADED, "链路无响应，正在重建", System.currentTimeMillis(), attempts.get())))
                    webSocket.cancel()
                    socket = null
                    scheduleRetry()
                    return@launch
                }
                webSocket.send(buildJsonObject { put("type", "ping"); put("ts", System.currentTimeMillis()) }.toString())
            }
        }
    }

    private fun scheduleRetry() {
        if (manualClose) return
        retryJob?.cancel()
        val attempt = attempts.incrementAndGet()
        val backoff = (1000L shl (attempt.coerceAtMost(5) - 1)).coerceAtMost(MAX_BACKOFF_MS)
        retryJob = scope.launch {
            delay(backoff)
            if (!manualClose) connect()
        }
    }

    private fun dispatch(frame: JsonObject) {
        val sessionId = frame.str("sessionId", "session_id") ?: return
        val runId = frame.str("runId")
        when (val kind = frame.str("kind", "type")) {
            "stream_delta" -> {
                val text = frame.str("content", "text", "delta").orEmpty()
                if (text.isNotEmpty()) onEvent(LiveEvent.Streaming(sessionId, runId, text))
            }
            "stream_end" -> Unit
            "turn_completed", "complete" -> onEvent(LiveEvent.TurnCompleted(sessionId, runId))
            "permission_request" -> {
                val requestId = frame.str("requestId") ?: return
                onEvent(
                    LiveEvent.ApprovalNeeded(
                        sessionId = sessionId,
                        requestId = requestId,
                        toolName = frame.str("toolName") ?: "工具",
                        summary = frame.str("summary", "message") ?: "需要你的授权",
                    )
                )
            }
            "permission_cancelled", "permission_resolved" -> onEvent(LiveEvent.ApprovalResolved(sessionId))
            "error" -> PilotVClient.toChatItem(frame)?.let { onEvent(LiveEvent.Frame(sessionId, it)) }
            else -> if (kind != null) {
                PilotVClient.toChatItem(frame)?.let { onEvent(LiveEvent.Frame(sessionId, it)) }
            }
        }
    }

    fun send(frame: JsonObject): Boolean = socket?.send(frame.toString()) ?: false

    fun close() {
        manualClose = true
        handshakeJob?.cancel()
        pingJob?.cancel()
        retryJob?.cancel()
        socket?.close(1000, "bye")
        socket = null
    }
}
