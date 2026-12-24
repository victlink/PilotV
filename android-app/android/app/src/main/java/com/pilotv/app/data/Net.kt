package com.pilotv.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.ResponseBody
import okhttp3.RequestBody.Companion.asRequestBody
import java.io.File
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
import com.pilotv.app.BuildConfig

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

    /** 已配置的 Tailscale 节点地址；WebView 用不上自定义 DNS，只能改写 URL 主机名。 */
    fun ipLiteralFor(hostname: String): String? = tailnetIps[hostname.trimEnd('.').lowercase()]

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

    suspend fun createProject(name: String, path: String): Project = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("name", name)
            put("path", path)
        }
        // 端点是 /api/projects/create：后端只认 body.path，项目名由路径推导。
        // 响应形如 { success:true, project:{...} } —— 字段嵌在 project 下，必须下钻再解析，
        // 否则读到的全是 null、只能回落成用户输入的名字和手填路径。
        val payload = execute(request("/api/projects/create", "POST", body))
        val project = payload["project"] as? JsonObject ?: payload
        Project(
            name = project.str("name") ?: name,
            path = project.str("path", "fullPath", "full_path") ?: path,
            sessionCount = project.int("sessionCount", "session_count") ?: 0,
        )
    }

    /**
     * 浏览宿主机器上的目录（GET /api/browse-filesystem）。
     * path 为空时后端默认从 WORKSPACES_ROOT 开始；path="/" 在 Windows 上返回盘符列表。
     * 与 Web 端项目创建向导共用同一个接口，所以手机上也能远程点选电脑里的目录。
     */
    suspend fun browseDirectories(path: String? = null, showHidden: Boolean = false): DirectoryListing = withContext(Dispatchers.IO) {
        val params = mutableListOf<String>()
        if (!path.isNullOrBlank()) params += "path=" + android.net.Uri.encode(path)
        if (showHidden) params += "showHidden=true"
        val endpoint = if (params.isEmpty()) "/api/browse-filesystem" else "/api/browse-filesystem?" + params.joinToString("&")
        val payload = execute(request(endpoint))
        val array = payload["suggestions"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: JsonArray(emptyList())
        DirectoryListing(
            path = payload.str("path") ?: path.orEmpty(),
            entries = array.mapNotNull { element ->
                val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
                val entryPath = item.str("path") ?: return@mapNotNull null
                DirectoryEntry(
                    name = item.str("name") ?: entryPath.substringAfterLast('/').substringAfterLast('\\'),
                    path = entryPath,
                    type = item.str("type") ?: "directory",
                )
            },
            rootsPath = payload.str("rootsPath"),
        )
    }

    /** 在宿主上新建目录（POST /api/create-folder），返回服务端规范化后的绝对路径。 */
    suspend fun createFolder(path: String): String = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/create-folder", "POST", buildJsonObject { put("path", path) }))
        payload.str("path") ?: path
    }

    /**
     * 注册/创建工作区（POST /api/projects/create-workspace）。
     * workspaceType="new" 时后端会先 mkdir -p（目录已存在则直接使用），再登记为项目；
     * 因此「选已有目录」「浏览器里新建目录」「手输新路径」都能走同一条路径。
     */
    suspend fun createWorkspace(workspaceType: String, path: String): Project = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("workspaceType", workspaceType)
            put("path", path)
        }
        val payload = execute(request("/api/projects/create-workspace", "POST", body))
        val project = payload["project"] as? JsonObject ?: payload
        Project(
            name = project.str("name") ?: path.substringAfterLast('/').substringAfterLast('\\'),
            path = project.str("path", "fullPath", "full_path") ?: path,
            sessionCount = project.int("sessionCount", "session_count") ?: 0,
        )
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
                annotationCount = item.int("open_notes") ?: 0,
            )
        }
    }

    suspend fun updateInfo(): JsonObject = withContext(Dispatchers.IO) { execute(request("/api/update/info")) }

    /** 安卓客户端更新清单：带上当前版本，让网关算出是否有新版。 */
    suspend fun androidUpdateInfo(): JsonObject = withContext(Dispatchers.IO) {
        execute(request("/api/android/update/info?v=${BuildConfig.VERSION_NAME}&c=${BuildConfig.VERSION_CODE}"))
    }

    /** 带鉴权与设备路由下载 APK；读超时放宽到 2 分钟，避免慢网半途失败。 */
    suspend fun downloadAndroidUpdate(
        toFile: File,
        path: String = "/api/android/update/download",
        onProgress: (Long, Long) -> Unit = { _, _ -> },
    ): File = withContext(Dispatchers.IO) {
        val full = if (path.startsWith("http://", true) || path.startsWith("https://", true)) path else url(path)
        val req = Request.Builder().url(full)
            .header("Authorization", "Bearer ${host.token}")
            .header("Accept", "*/*")
            .apply { if (host.deviceOrigin.isNotBlank()) header("X-PilotV-Device", host.deviceOrigin) }
            .get()
            .build()
        val slow = http.newBuilder().readTimeout(120, TimeUnit.SECONDS).build()
        slow.newCall(req).execute().use { response ->
            if (!response.isSuccessful) throw errorOf(response, response.body?.string().orEmpty())
            val body = response.body ?: throw ApiException("更新包内容为空")
            val total = body.contentLength()
            toFile.parentFile?.mkdirs()
            var written = 0L
            toFile.outputStream().use { out ->
                body.byteStream().use { input ->
                    val buffer = ByteArray(16 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        out.write(buffer, 0, read)
                        written += read
                        onProgress(written, total)
                    }
                }
            }
            toFile
        }
    }

    /** 模型目录：Web 端 Composer 的同一个来源；defaultSelection 是服务器默认项。 */
    suspend fun models(): Pair<List<ModelOption>, ModelChoice?> = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/models?includeAuto=true"))
        val items = payload["items"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element ->
                val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
                val id = item.str("id") ?: return@mapNotNull null
                ModelOption(
                    id = id,
                    provider = item.str("provider") ?: id.substringBefore('/', id),
                    model = item.str("model") ?: id.substringAfter('/', id),
                    displayName = item.str("displayName", "label", "name") ?: id,
                    available = item.bool("available") ?: true,
                )
            }.orEmpty()
        val default = ModelChoice.parse(runCatching { payload["defaultSelection"]!!.jsonObject }.getOrNull())
        items to default
    }

    suspend fun sessionModel(projectKey: String, sessionKey: String): ModelChoice? = withContext(Dispatchers.IO) {
        val q = "projectKey=${android.net.Uri.encode(projectKey)}&sessionKey=${android.net.Uri.encode(sessionKey)}"
        val payload = execute(request("/api/sessions/model?$q"))
        ModelChoice.parse(runCatching { payload["acceptedSelection"]!!.jsonObject }.getOrNull())
            ?: ModelChoice.parse(runCatching { payload["selection"]!!.jsonObject }.getOrNull())
    }

    suspend fun setSessionModel(projectKey: String, sessionKey: String, choice: ModelChoice?) = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("projectKey", projectKey)
            put("sessionKey", sessionKey)
            if (choice == null) put("selection", kotlinx.serialization.json.JsonNull)
            else put("selection", choice.asJson())
        }
        execute(request("/api/sessions/model", "PUT", body))
        Unit
    }

    /** 成果台筛选：kind/status/agent/session 都是服务端参数，不在手机上二次过滤。 */
    suspend fun artifactPage(filter: ArtifactFilter, limit: Int = 200): ArtifactPage = withContext(Dispatchers.IO) {
        val query = buildString {
            append("/api/artifacts?limit=$limit&offset=0")
            if (filter.kind.isNotBlank()) append("&kind=${android.net.Uri.encode(filter.kind)}")
            if (filter.status.isNotBlank()) append("&status=${android.net.Uri.encode(filter.status)}")
            if (filter.agent.isNotBlank()) append("&agent=${android.net.Uri.encode(filter.agent)}")
            if (filter.session.isNotBlank()) append("&session=${android.net.Uri.encode(filter.session)}")
        }
        val payload = execute(request(query))
        val array = payload["artifacts"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext ArtifactPage()
        val items = array.mapNotNull { element ->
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
                annotationCount = item.int("open_notes") ?: 0,
            )
        }
        val stats = runCatching { payload["stats"]!!.jsonObject }.getOrNull()
        fun countMap(key: String): Map<String, Int> =
            runCatching { stats!![key]!!.jsonObject }.getOrNull()
                ?.entries?.associate { (k, v) -> k to (runCatching { v.jsonPrimitive.content.toInt() }.getOrDefault(0)) }
                ?: emptyMap()
        val agents = payload["agents"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element ->
                val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
                val name = item.str("agent") ?: return@mapNotNull null
                name to (item.int("count") ?: 0)
            }.orEmpty()
        ArtifactPage(
            items = items,
            total = payload.int("total") ?: items.size,
            byKind = countMap("by_kind"),
            byStatus = countMap("by_status"),
            agents = agents,
        )
    }

    /** 成果详情（含 annotations 与视频 entry.meta 的 duration/fps）。 */
    suspend fun artifactDetail(aid: String): ArtifactDetail = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/artifacts/${android.net.Uri.encode(aid)}"))
        val id = payload.str("id", "aid") ?: aid
        val meta = runCatching { payload.obj("entry")?.obj("meta") }.getOrNull()
        val item = ArtifactItem(
            id = id,
            title = payload.str("title") ?: "未命名成果",
            kind = payload.str("kind") ?: "page",
            status = payload.str("status") ?: "open",
            updatedAt = FieldReader.parseIsoMillis(payload.str("updatedAt", "updated_at", "createdAt")) ?: 0L,
            previewUrl = origin.trimEnd('/') + "/api/artifacts/$id/thumb",
            agent = payload.str("agent"),
            annotationCount = payload.int("open_notes") ?: 0,
        )
        val notes = payload["annotations"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element ->
                val note = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
                AnnotationItem(
                    id = note.str("id") ?: return@mapNotNull null,
                    seq = note.int("seq") ?: 0,
                    surface = note.str("surface") ?: "image",
                    severity = note.str("severity") ?: "minor",
                    body = note.str("body") ?: "",
                    anchor = runCatching { note["anchor"]!!.jsonObject }.getOrDefault(buildJsonObject { }),
                    status = note.str("status") ?: "open",
                    createdAt = FieldReader.parseIsoMillis(note.str("created_at", "createdAt")) ?: 0L,
                    author = note.str("author") ?: "",
                )
            }.orEmpty()
        ArtifactDetail(
            item = item,
            annotations = notes,
            duration = meta?.let { runCatching { it["duration"]!!.jsonPrimitive.content.toDouble() }.getOrNull() } ?: 0.0,
            fps = meta?.let { runCatching { it["fps"]!!.jsonPrimitive.content.toDouble() }.getOrNull() } ?: 0.0,
        )
    }

    /** 新增手绘标注：anchor 里放归一化 rect/strokes，视频另带 t/fps/frame。 */
    suspend fun addAnnotation(aid: String, payload: JsonObject): JsonObject = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/${android.net.Uri.encode(aid)}/annotations", "POST", payload))
    }

    suspend fun deleteAnnotation(aid: String, nid: String): JsonObject = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/${android.net.Uri.encode(aid)}/annotations/${android.net.Uri.encode(nid)}", "DELETE"))
    }

    /** 带鉴权下载成果原文件；MediaMetadataRetriever 不能带 header，抽帧前先落本地。 */
    suspend fun downloadArtifactBytes(aid: String, dest: File): File = withContext(Dispatchers.IO) {
        val req = request("/api/artifacts/${android.net.Uri.encode(aid)}/raw")
            .newBuilder().header("Accept", "*/*").build()
        http.newCall(req).execute().use { response ->
            if (!response.isSuccessful) throw errorOf(response, response.body?.string().orEmpty())
            val bytes = response.body?.bytes() ?: throw ApiException("成果文件为空")
            dest.parentFile?.mkdirs()
            dest.writeBytes(bytes)
        }
        dest
    }

    suspend fun rooms(): List<RoomSummary> = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/artifacts/rooms"))
        val array = payload["rooms"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext emptyList()
        array.mapNotNull { element -> parseRoomSummary(runCatching { element.jsonObject }.getOrNull()) }
    }

    suspend fun room(id: String, messages: Int = 80): RoomDetail = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/artifacts/rooms/${android.net.Uri.encode(id)}?messages=$messages"))
        val summary = parseRoomSummary(runCatching { payload["room"]!!.jsonObject }.getOrNull())
            ?: RoomSummary(id, id)
        val members = payload["members"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element -> parseMember(runCatching { element.jsonObject }.getOrNull()) }.orEmpty()
        val msgs = payload["recent_messages"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element -> parseRoomMessage(runCatching { element.jsonObject }.getOrNull()) }.orEmpty()
        RoomDetail(summary, members, msgs)
    }

    suspend fun postRoomMessage(roomId: String, text: String, author: String, key: String) = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("text", text)
            put("author", author)
            put("role", "user")
            put("source", "human")
            put("idempotency_key", key)
        }
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/messages", "POST", body))
    }

    suspend fun roomSpeak(roomId: String, action: String, reason: String = "") = withContext(Dispatchers.IO) {
        val body = if (reason.isBlank()) buildJsonObject { } else buildJsonObject { put("reason", reason) }
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/speak/$action", "POST", body))
    }

    suspend fun addRoomMember(roomId: String, payload: JsonObject) = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/members", "POST", payload))
    }

    suspend fun updateRoomMember(roomId: String, memberId: String, payload: JsonObject) = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/members/${android.net.Uri.encode(memberId)}", "PATCH", payload))
    }

    suspend fun deleteRoomMember(roomId: String, memberId: String) = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/members/${android.net.Uri.encode(memberId)}", "DELETE"))
    }

    suspend fun clearRoomMessages(roomId: String) = withContext(Dispatchers.IO) {
        execute(request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/messages", "DELETE"))
        Unit
    }

    suspend fun roomModels(): List<ModelOption> = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/artifacts/models?includeAuto=true"))
        val array = payload["items"]?.let { runCatching { it.jsonArray }.getOrNull() } ?: return@withContext emptyList()
        array.mapNotNull { element ->
            val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
            val id = item.str("id") ?: return@mapNotNull null
            ModelOption(
                id,
                item.str("provider") ?: id.substringBefore('/', id),
                item.str("model") ?: id.substringAfter('/', id),
                item.str("displayName", "label", "name") ?: id,
                item.bool("available") ?: true,
            )
        }
    }

    suspend fun voiceEngines(): Pair<List<VoiceEngineOption>, JsonObject> = withContext(Dispatchers.IO) {
        val payload = execute(request("/api/artifacts/voice/engines"))
        val engines = payload["engines"]?.let { runCatching { it.jsonArray }.getOrNull() }
            ?.mapNotNull { element ->
                val item = runCatching { element.jsonObject }.getOrNull() ?: return@mapNotNull null
                val id = item.str("id", "engine", "name") ?: return@mapNotNull null
                VoiceEngineOption(id, item.str("label", "displayName", "name") ?: id, item.bool("available") ?: true)
            }.orEmpty()
        val asr = runCatching { payload["asr"]!!.jsonObject }.getOrNull() ?: buildJsonObject { }
        engines to asr
    }

    /** 合成返回站内 URL；手机端要带鉴权下载到本地才能交给 MediaPlayer。 */
    suspend fun voiceSynthesize(text: String, roomId: String? = null, memberId: String? = null): String = withContext(Dispatchers.IO) {
        val body = buildJsonObject {
            put("text", text)
            roomId?.let { put("room_id", it) }
            memberId?.let { put("member_id", it) }
        }
        val payload = execute(request("/api/artifacts/voice/synthesize", "POST", body))
        payload.str("url") ?: throw ApiException("合成成功但没有返回音频地址")
    }

    suspend fun voiceTranscribe(file: File, engine: String = ""): String = withContext(Dispatchers.IO) {
        val part = MultipartBody.Part.createFormData("audio", file.name, file.asRequestBody("audio/wav".toMediaType()))
        val body = MultipartBody.Builder().setType(MultipartBody.FORM)
            .addFormDataPart("engine", engine)
            .addPart(part)
            .build()
        val req = Request.Builder()
            .url(url("/api/artifacts/voice/transcribe"))
            .header("Authorization", "Bearer ${host.token}")
            .header("Accept", "application/json")
            .apply { if (host.deviceOrigin.isNotBlank()) header("X-PilotV-Device", host.deviceOrigin) }
            .post(body)
            .build()
        val payload = execute(req)
        payload.str("text", "transcript") ?: throw ApiException("识别成功但没有返回文字")
    }

    /**
     * 上传聊天附件（对齐 Web 端 POST /api/projects/:projectName/upload-attachments）。
     *
     * 后端 multer 以字段名 `attachments` 接收（≤10 个、单文件 20MB），落盘到项目根的
     * `.tmp/chat-attachments/<ts>-<rand>/`，再按 MIME 分流回传两份结构化结果：
     *   { images: [{ name, data:"data:<mime>;base64,...", path, size, mimeType }],
     *     files:  [{ name, path, size, mimeType }] }
     * 这个形状正好是 bridge uiImagesToAttachments / uiFilesToAttachments 期望的入参，
     * 因此把返回值原样塞进 sendChat 的 options.images / options.attachments 即可。
     * multipart 绕过只处理 JSON 的统一 request()，照抄 voiceTranscribe 的写法。
     */
    suspend fun uploadAttachments(projectPath: String, files: List<File>): JsonObject = withContext(Dispatchers.IO) {
        require(files.isNotEmpty()) { "没有可上传的文件" }
        val builder = MultipartBody.Builder().setType(MultipartBody.FORM)
        files.forEach { file ->
            // 不猜 MIME 会让后端无法分桶，这里统一给 octet-stream，后端仍以真实 mimetype 为准
            val part = MultipartBody.Part.createFormData("attachments", file.name, file.asRequestBody("application/octet-stream".toMediaType()))
            builder.addPart(part)
        }
        val req = Request.Builder()
            .url(url("/api/projects/" + android.net.Uri.encode(projectPath) + "/upload-attachments"))
            .header("Authorization", "Bearer ${host.token}")
            .header("Accept", "application/json")
            .apply { if (host.deviceOrigin.isNotBlank()) header("X-PilotV-Device", host.deviceOrigin) }
            .post(builder.build())
            .build()
        execute(req)
    }

    suspend fun downloadAudio(path: String, dest: File): File = withContext(Dispatchers.IO) {
        val full = if (path.startsWith("http")) path else origin.trimEnd('/') + path
        val req = Request.Builder()
            .url(full)
            .header("Authorization", "Bearer ${host.token}")
            .header("Accept", "audio/*")
            .apply { if (host.deviceOrigin.isNotBlank()) header("X-PilotV-Device", host.deviceOrigin) }
            .get()
            .build()
        http.newCall(req).execute().use { response ->
            if (!response.isSuccessful) throw ApiException("下载音频失败（HTTP ${response.code}）", response.code)
            val bytes = response.body?.bytes() ?: throw ApiException("音频内容为空")
            dest.writeBytes(bytes)
        }
        dest
    }

    /**
     * 房间 SSE。用独立守护线程读流：OkHttp 的同步 execute 不能跑在 UI 线程，
     * 而 CoroutineFlow 的 cancel 不会自动关 socket，所以显式返回 cancel 闭包。
     */
    fun openRoomEvents(roomId: String, onEvent: (RoomEvent) -> Unit, onFailure: (Throwable) -> Unit): () -> Unit {
        val req = request("/api/artifacts/rooms/${android.net.Uri.encode(roomId)}/events")
        var call: Call? = null
        var closed = false
        val worker = Thread {
            try {
                call = http.newCall(req)
                call!!.execute().use { response ->
                    if (!response.isSuccessful) throw ApiException("房间事件流 HTTP ${response.code}", response.code)
                    val source = response.body?.source() ?: throw ApiException("房间事件流为空")
                    var event = "message"
                    val data = StringBuilder()
                    while (!closed) {
                        val line = source.readUtf8Line() ?: break
                        when {
                            line.isEmpty() -> {
                                if (data.isNotBlank()) {
                                    val obj = runCatching { PilotJson.parseToJsonElement(data.toString()).jsonObject }.getOrNull()
                                    if (obj != null) onEvent(RoomEvent(event, obj))
                                }
                                event = "message"
                                data.setLength(0)
                            }
                            line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                            line.startsWith("data:") -> {
                                if (data.isNotEmpty()) data.append('\n')
                                data.append(line.removePrefix("data:").trimStart())
                            }
                        }
                    }
                }
            } catch (t: Throwable) {
                if (!closed) onFailure(t)
            }
        }
        worker.isDaemon = true
        worker.start()
        return {
            closed = true
            call?.cancel()
        }
    }

    suspend fun getJson(path: String): JsonObject = withContext(Dispatchers.IO) { execute(request(path)) }

    suspend fun putJson(path: String, body: JsonObject): JsonObject = withContext(Dispatchers.IO) {
        runCatching { execute(request(path, "PUT", body)) }.getOrDefault(buildJsonObject { })
    }

    suspend fun postJson(path: String, body: JsonObject = buildJsonObject { }): JsonObject = withContext(Dispatchers.IO) {
        runCatching { execute(request(path, "POST", body)) }.getOrDefault(buildJsonObject { })
    }

    suspend fun deleteJson(path: String) = withContext(Dispatchers.IO) {
        runCatching { execute(request(path, "DELETE")) }
        Unit
    }

    fun parseRoomSummary(item: JsonObject?): RoomSummary? {
            if (item == null) return null
            val id = item.str("id", "room_id", "roomId") ?: return null
            return RoomSummary(
                id = id,
                name = item.str("name", "title") ?: id,
                respondPolicy = item.str("respond_policy", "respondPolicy") ?: "mentions",
                voiceEnabled = item.bool("voice_enabled", "voiceEnabled") ?: true,
                hostMicOn = item.bool("host_mic_on", "hostMicOn") ?: true,
                speakState = item.str("speak_state", "speakState") ?: "",
                speakCursor = item.int("speak_cursor", "speakCursor") ?: 0,
            )
        }

        fun parseMember(item: JsonObject?): RoomMember? {
            if (item == null) return null
            val id = item.str("member_id", "memberId", "id") ?: return null
            return RoomMember(
                memberId = id,
                displayName = item.str("display_name", "displayName", "name") ?: id,
                inputMode = item.str("input_mode", "inputMode") ?: "model",
                isHost = item.bool("is_host", "isHost") ?: false,
                muted = item.bool("muted") ?: false,
                ttsEngine = item.str("tts_engine", "ttsEngine") ?: "",
                ttsVoice = item.str("tts_voice", "ttsVoice") ?: "",
                model = item.str("model") ?: "",
            )
        }

        fun parseRoomMessage(item: JsonObject?): RoomMessage? {
            if (item == null) return null
            val seq = item.long("seq") ?: return null
            return RoomMessage(
                seq = seq,
                author = item.str("author", "display_name") ?: "",
                role = item.str("role") ?: "user",
                source = item.str("source") ?: "human",
                text = item.str("text", "content") ?: "",
                audioPath = item.str("audio_path", "audioPath", "audio_url"),
                at = FieldReader.parseIsoMillis(item.str("created_at", "createdAt", "timestamp")) ?: 0L,
            )
        }

    /**
     * 聊天：与 Web 端同一条 WS 协议（`pilotdeck-command`）。
     * 会话级长连接由 [EventSocket] 持有，这里只借它发一帧。
     *
     * @param images uploadAttachments 返回的 `images` 数组原样传入（bridge 会转成 image 附件）
     * @param attachments uploadAttachments 返回的 `files` 数组原样传入
     */
    fun sendChat(
        socket: WebSocket,
        text: String,
        projectPath: String,
        sessionId: String?,
        model: String? = null,
        selection: JsonObject? = null,
        images: JsonArray = JsonArray(emptyList()),
        attachments: JsonArray = JsonArray(emptyList()),
    ): Boolean {
        val options = buildJsonObject {
            put("projectPath", projectPath)
            put("cwd", projectPath)
            if (!sessionId.isNullOrBlank()) {
                put("sessionId", sessionId)
                put("resume", true)
            }
            put("permissionMode", "default")
            put("runId", "android-${System.currentTimeMillis()}")
            // Web 端以 modelSelection 为准；model 只是给老执行器兜底。
            if (selection != null) put("modelSelection", selection)
            else if (!model.isNullOrBlank()) put("model", model)
            // WS 的 options.images / options.attachments 由 bridge submitTurn 直接消费
            // （uiImagesToAttachments + uiFilesToAttachments），与 HTTP 提交同一套字段，无需另发请求。
            if (images.isNotEmpty()) put("images", images)
            if (attachments.isNotEmpty()) put("attachments", attachments)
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
