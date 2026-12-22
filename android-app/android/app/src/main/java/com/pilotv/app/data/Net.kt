package com.pilotv.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.InetAddress
import java.util.concurrent.TimeUnit
import com.pilotv.app.data.FieldReader.bool
import com.pilotv.app.data.FieldReader.int
import com.pilotv.app.data.FieldReader.long
import com.pilotv.app.data.FieldReader.obj
import com.pilotv.app.data.FieldReader.str

class ApiException(message: String, val status: Int = 0, val code: String? = null) : Exception(message)

private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

/**
 * Tailnet 域名解析兜底。
 *
 * 现象：手机装了 Tailscale 也连着，但 Android 的 VPN uid 排除规则把本 App 挡在
 * 隧道外，系统 DNS（Wi-Fi 的 192.168.x.1）解析不了 MagicDNS 的 *.ts.net 域名，
 * 导致扫码后所有入口探测都失败。而到节点 IP 的路由本身是通的（实测 IP 入口能握手）。
 *
 * 做法：优先用系统 DNS；解析失败且域名命中白名单时，用内置的 Tailscale 节点 IP 兜底。
 * URL 仍保留原域名，所以公共 CA 证书的主机名校验照样匹配 SAN，不会出现「IP 不匹配
 * 证书域名」的问题。等以后 App 能正常走 VPN 时，系统 DNS 会先成功，这里自动失效。
 *
 * 维护：节点 IP 变了只需改下面 [tailnetIps]；域名后缀按需扩充。
 */
object TailnetDns : Dns {
    private val tailnetIps = mapOf(
        "marc-pc.tail2b98e5.ts.net" to "100.120.169.61",
        "leos-mac-studio.tail2b98e5.ts.net" to "100.117.103.34",
    )
    private val tailnetSuffixes = listOf(".ts.net")

    private val system = Dns.SYSTEM

    override fun lookup(hostname: String): List<InetAddress> {
        val host = hostname.trimEnd('.')
        val bySystem = try {
            system.lookup(host)
        } catch (e: Exception) {
            null
        }
        if (!bySystem.isNullOrEmpty()) return bySystem

        tailnetIps[host.lowercase()]?.let { ip ->
            return listOf(InetAddress.getByName(ip))
        }
        if (tailnetSuffixes.any { host.lowercase().endsWith(it) }) {
            // 同 tailnet 的其它节点：若没显式配置，交给系统抛出的原异常，避免假装成功。
            if (bySystem != null) return bySystem
        }
        return bySystem ?: throw java.net.UnknownHostException(host)
    }
}

/**
 * 每台宿主一份 OkHttpClient。
 *
 * 为什么不共用：TLS 信任是「按宿主钉指纹」的，共用客户端等于把信任范围扩大到所有宿主；
 * 而手机上的宿主数量是个位数，多几个连接池的代价远小于一次连错机器的代价。
 * 读超时故意偏短（历史消息、审批都是小 JSON），长连接走 WebSocket 单独管。
 */
object HttpClients {
    fun build(origin: String, fingerprint: String?): OkHttpClient {
        val builder = OkHttpClient.Builder()
            .dns(TailnetDns)
            .connectTimeout(6, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .pingInterval(25, TimeUnit.SECONDS)

        if (origin.startsWith("https://", ignoreCase = true)) {
            val trust = if (fingerprint != null) PinnedTrust.pinned(fingerprint) else PinnedTrust.unverified()
            builder.sslSocketFactory(trust.sslContext.socketFactory, trust.trustManager)
            builder.hostnameVerifier(trust.hostnameVerifier)
        }
        return builder.build()
    }
}

class PilotVClient(
    val host: Host,
    /**
     * 实际使用的入口。一台宿主可能同时有局域网和公网隧道两个地址，
     * 每个入口的证书策略不同，所以必须成对传进来，不能只传 origin。
     */
    val endpoint: HostEndpoint = HostEndpoint(host.origin, host.pinnedSha256),
    private val http: OkHttpClient = HttpClients.build(endpoint.origin, endpoint.pinnedSha256),
) {
    val origin: String get() = endpoint.origin

    /** 服务端把续期后的 token 放在这个响应头里；丢掉它会让 7 天后突然掉线。 */
    var refreshedToken: String? = null
        private set

    private fun url(path: String): String = origin.trimEnd('/') + path

    private fun request(path: String, method: String = "GET", body: JsonObject? = null): Request {
        val builder = Request.Builder()
            .url(url(path))
            .header("Authorization", "Bearer ${host.token}")
            .header("Accept", "application/json")
        // 网关按这个头决定转发到哪台设备；不带就会落到默认设备（多设备时表现为 401）。
        if (host.deviceOrigin.isNotBlank()) builder.header("X-PilotV-Device", host.deviceOrigin)
        when (method) {
            "GET" -> builder.get()
            "DELETE" -> builder.delete()
            else -> builder.method(method, (body ?: buildJsonObject { }).toString().toRequestBody(JSON_MEDIA))
        }
        return builder.build()
    }

    /** 返回原始 JSON：有的端点给对象，有的（/api/projects）直接给数组。 */
    private fun executeRaw(request: Request): JsonElement {
        http.newCall(request).execute().use { response ->
            response.header("X-Refreshed-Token")?.takeIf { it.isNotBlank() }?.let { refreshedToken = it }
            val text = response.body?.string().orEmpty()
            if (!response.isSuccessful) throw errorOf(response, text)
            if (text.isBlank()) return buildJsonObject { }
            return runCatching { PilotJson.parseToJsonElement(text) }
                .getOrElse { throw ApiException("响应不是 JSON：${text.take(120)}", response.code) }
        }
    }

    private fun execute(request: Request): JsonObject = executeRaw(request).jsonObject

    private fun errorOf(response: Response, text: String): ApiException {
        val parsed = runCatching { PilotJson.parseToJsonElement(text).jsonObject }.getOrNull()
        val message = parsed?.str("error", "message") ?: text.take(160).ifBlank { response.message }
        val code = parsed?.str("code") ?: parsed?.obj("error")?.str("code")
        val friendly = when (response.code) {
            401, 403 -> "登录态已失效，请重新扫码配对"
            503 -> "宿主网关正在重启，稍后再试"
            else -> message
        }
        return ApiException(friendly, response.code, code)
    }

    suspend fun health(): Long = withContext(Dispatchers.IO) {
        val started = System.currentTimeMillis()
        http.newCall(Request.Builder().url(url("/health")).get().build()).execute().use { response ->
            if (!response.isSuccessful) throw ApiException("宿主不可达（HTTP ${response.code}）", response.code)
        }
        System.currentTimeMillis() - started
    }

    suspend fun projects(): List<Project> = withContext(Dispatchers.IO) {
        val raw = executeRaw(request("/api/projects"))
        val array = runCatching { raw.jsonArray }.getOrNull()
            ?: runCatching { raw.jsonObject["projects"]!!.jsonArray }.getOrNull()
            ?: return@withContext emptyList()
        array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val path = item.str("path", "fullPath", "full_path", "projectPath") ?: return@mapNotNull null
            Project(
                name = item.str("name", "displayName") ?: path.substringAfterLast('/'),
                path = path,
                sessionCount = item.int("sessionCount", "session_count", "sessions") ?: 0,
            )
        }
    }

    suspend fun sessions(project: Project, limit: Int = 30): List<SessionSummary> = withContext(Dispatchers.IO) {
        val encoded = android.net.Uri.encode(project.name)
        val payload = execute(request("/api/projects/$encoded/sessions?limit=$limit&offset=0"))
        val array = payload["sessions"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext emptyList()
        array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val id = item.str("id", "sessionId", "session_id") ?: return@mapNotNull null
            SessionSummary(
                id = id,
                projectPath = project.path,
                projectName = project.name,
                title = item.str("title", "customTitle", "aiTitle", "summary", "name", "firstPrompt")
                    ?.take(80) ?: "未命名会话",
                updatedAt = item.long("updated_at", "lastActivity", "updatedAt", "createdAt", "created_at") ?: 0L,
            )
        }
    }

    suspend fun messages(sessionId: String, projectPath: String, limit: Int = 200): List<ChatItem> = withContext(Dispatchers.IO) {
        val payload = execute(
            request(
                "/api/sessions/${android.net.Uri.encode(sessionId)}/messages" +
                    "?projectPath=${android.net.Uri.encode(projectPath)}&limit=$limit&offset=0"
            )
        )
        val array = payload["messages"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext emptyList()
        array.mapNotNull { element -> toChatItem(runCatching { element.jsonObject }.getOrNull()) }
    }

    suspend fun approvals(): List<ApprovalRequest> = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/approval-session"))
        val array = payload["requests"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext emptyList()
        array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val id = item.str("id", "requestId") ?: return@mapNotNull null
            ApprovalRequest(
                id = id,
                sessionId = item.str("sessionId") ?: "",
                kind = item.str("kind") ?: "permission",
                toolName = item.str("toolName") ?: "unknown",
                summary = item.str("summary") ?: "工具授权：${item.str("toolName") ?: "unknown"}",
                risk = Risk.of(item.str("risk")),
                expiresAt = FieldReader.parseIsoMillis(item.str("expiresAt")) ?: 0L,
                payloadPreview = item.str("payloadPreview"),
                projectName = item.str("projectName"),
            )
        }
    }

    suspend fun decide(requestId: String, sessionId: String, allow: Boolean, remember: Boolean = false): Unit =
        withContext(Dispatchers.IO) {
            val body = buildJsonObject {
                put("sessionId", sessionId)
                put("decision", if (allow) "allow" else "deny")
                put("remember", remember)
            }
            execute(request("/api/approval-session/requests/${android.net.Uri.encode(requestId)}/decision", "POST", body))
            Unit
        }

    suspend fun artifacts(kind: String? = null, limit: Int = 40): List<ArtifactItem> = withContext(Dispatchers.IO) {
        val query = buildString {
            append("/api/artifacts?limit=$limit")
            if (kind != null) append("&kind=$kind")
        }
        val payload = execute(request(query))
        val array = payload["artifacts"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?: payload["items"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?: return@withContext emptyList()
        array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val id = item.str("id", "aid") ?: return@mapNotNull null
            ArtifactItem(
                id = id,
                title = item.str("title") ?: "未命名成果",
                kind = item.str("kind") ?: "page",
                status = item.str("status") ?: "open",
                updatedAt = FieldReader.parseIsoMillis(item.str("updatedAt", "updated_at", "createdAt")) ?: 0L,
                previewUrl = origin.trimEnd('/') + "/api/artifacts/$id/thumb",
                agent = item.str("agent"),
            )
        }
    }

    suspend fun updateInfo(): JsonObject = withContext(Dispatchers.IO) { execute(request("/api/update/info")) }

    /**
     * 聊天：与 Web 端同一条 WS 协议（`pilotdeck-command`）。
     * 会话级长连接由 [EventSocket] 持有，这里只借它发一帧。
     */
    fun sendChat(socket: WebSocket, text: String, projectPath: String, sessionId: String?, model: String? = null): Boolean {
        val options = buildJsonObject {
            put("projectPath", projectPath)
            put("cwd", projectPath)
            if (!sessionId.isNullOrBlank()) {
                put("sessionId", sessionId)
                put("resume", true)
            }
            put("permissionMode", "default")
            put("runId", "android-${System.currentTimeMillis()}")
            if (!model.isNullOrBlank()) put("model", model)
        }
        val frame = buildJsonObject {
            put("type", "pilotdeck-command")
            put("command", text)
            put("options", options)
        }
        return socket.send(frame.toString())
    }

    fun permissionResponse(socket: WebSocket, requestId: String, sessionId: String, allow: Boolean, remember: Boolean = false): Boolean {
        val frame = buildJsonObject {
            put("type", "permission-response")
            put("requestId", requestId)
            put("sessionId", sessionId)
            put("allow", allow)
            put("rememberEntry", remember)
        }
        return socket.send(frame.toString())
    }

    fun abort(socket: WebSocket, sessionId: String): Boolean {
        val frame = buildJsonObject {
            put("type", "abort-session")
            put("sessionId", sessionId)
            put("provider", "pilotdeck")
        }
        return socket.send(frame.toString())
    }

    fun openSocket(listener: WebSocketListener): WebSocket {
        val wsOrigin = origin.trimEnd('/')
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        val deviceParam = if (host.deviceOrigin.isNotBlank()) {
            "&d=${android.net.Uri.encode(host.deviceOrigin)}"
        } else ""
        val request = Request.Builder()
            .url("$wsOrigin/ws?token=${android.net.Uri.encode(host.token)}$deviceParam")
            .build()
        return http.newWebSocket(request, listener)
    }

    companion object {
        fun toChatItem(item: JsonObject?): ChatItem? {
            if (item == null) return null
            val id = item.str("id", "uuid") ?: "m-${System.nanoTime()}"
            val at = FieldReader.parseIsoMillis(item.str("timestamp", "createdAt")) ?: System.currentTimeMillis()
            val kind = item.str("kind", "type") ?: "text"
            val role = item.str("role") ?: "assistant"
            val content = item.str("content", "text") ?: item.obj("content")?.str("text") ?: ""
            return when (kind) {
                "tool_use" -> ChatItem.Tool(id, at, item.str("toolName", "name") ?: "工具", content.ifBlank { "调用中" })
                "tool_result" -> ChatItem.Tool(
                    id, at,
                    item.str("toolName", "name") ?: "工具",
                    content.take(400),
                    ok = item.bool("ok", "success"),
                )
                "error" -> ChatItem.Notice(id, at, content.ifBlank { "执行失败" }, error = true)
                "complete", "turn_completed", "stream_end" -> null
                else -> if (role == "user") ChatItem.User(id, at, content) else ChatItem.Assistant(id, at, content)
            }
        }
    }
}

/** 配对兑换：还没拿到宿主记录，所以单独一个入口。 */
object PairingApi {
    suspend fun redeem(
        origin: String,
        code: String,
        secret: String,
        deviceName: String,
        fingerprint: String?,
        deviceId: String?,
    ): RedeemResponse = withContext(Dispatchers.IO) {
        val http = HttpClients.build(origin, fingerprint)
        val body = PilotJson.encodeToString(
            RedeemRequest.serializer(),
            RedeemRequest(code = code.uppercase(), secret = secret, deviceName = deviceName, deviceId = deviceId),
        )
        val request = Request.Builder()
            .url(origin.trimEnd('/') + "/api/pilotv/pair/redeem")
            .post(body.toRequestBody(JSON_MEDIA))
            .build()
        http.newCall(request).execute().use { response ->
            val text = response.body?.string().orEmpty()
            val parsed = runCatching { PilotJson.decodeFromString(RedeemResponse.serializer(), text) }.getOrNull()
            if (!response.isSuccessful) {
                throw ApiException(
                    when (parsed?.code) {
                        "expired" -> "二维码已过期，请在电脑上刷新后重扫"
                        "already_used" -> "这个码已经被用过了，请在电脑上刷新"
                        "bad_secret" -> "连接串里的密钥不对（可能复制少了几位）"
                        "too_many_attempts" -> "试错次数过多，请在电脑上重新生成"
                        "unknown_code" -> "服务端不认识这个码，可能不是同一台机器"
                        else -> parsed?.error ?: "配对失败（HTTP ${response.code}）"
                    },
                    response.code,
                    parsed?.code,
                )
            }
            parsed ?: throw ApiException("配对响应格式不对", response.code)
        }
    }
}
