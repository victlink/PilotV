package com.pilotv.app.data

import android.content.Context
import android.media.MediaPlayer
import com.pilotv.app.BuildConfig
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/** 发到通知栏的东西。谁发通知不在这里决定（见 service/Notifier）。 */
sealed interface Alert {
    data class TaskDone(val host: String, val sessionId: String, val title: String) : Alert
    data class Approval(val host: String, val request: ApprovalRequest) : Alert
    data class Failure(val host: String, val message: String) : Alert
}

/**
 * 全 App 唯一的状态源。
 *
 * 三条设计取舍：
 *  1. 网络结果只写进 StateFlow，界面不做二次缓存 —— 手机上「切页回来数据变了」
 *     比「每次都转圈」更让人困惑。
 *  2. 所有写操作走同一个 Mutex 串行化；切宿主时必须先断开旧连接，否则会出现
 *     「界面已经是 B 机，消息还是 A 机的」。
 *  3. 通知与界面共用一个事件流：任务完成、待授权都只在一个地方判断一次。
 */
class PilotVRepository(context: Context) {
    private val appContext = context.applicationContext
    private val hostStore = HostStore(context)
    private val prefs = context.getSharedPreferences("pilotv-ui", Context.MODE_PRIVATE)
    private val voiceDir = File(context.cacheDir, "voice").apply { mkdirs() }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** 串行化所有「写 DataStore → 依赖 book.value 的后续动作」的路径。 */
    private val ioLock = Mutex()

    /**
     * DataStore 的 book Flow 是「先给当前值、再发新值」的异步流：落盘完成 ≠ StateFlow.value 已更新。
     * 所有写路径必须先把结果同步进 [bookState]（publish），再让依赖方读它 ——
     * 否则 pair() 刚落盘、connect() 立刻读到空初值，界面就会卡在「还没有配对任何宿主」。
     */
    private val bookState = MutableStateFlow(HostBook())

    /** UI 只读这个：初值是磁盘上真实存在的书，冷启动不会先闪一帧空态。 */
    val book: StateFlow<HostBook>

    init {
        val initial = runBlocking(Dispatchers.IO) { hostStore.current() }
        bookState.value = initial
        book = bookState
        scope.launch {
            hostStore.book.collect { fresh ->
                // 外部写入（本进程没有）时保持同步；本进程写入由 publish 负责，跳过避免回环。
                if (fresh != bookState.value) bookState.value = fresh
            }
        }
    }

    /** 把 HostStore 写操作的结果同步进对外可见的 book —— 写盘与发布必须成对出现。 */
    private suspend fun publish(next: HostBook) {
        bookState.value = next
    }

    private val _projects = MutableStateFlow<List<Project>>(emptyList())
    val projects = _projects.asStateFlow()

    /** 左栏与会话页共用的当前项目，切项目后两边同步高亮。 */
    private val _selectedProject = MutableStateFlow<Project?>(null)
    val selectedProject = _selectedProject.asStateFlow()

    private val _sessions = MutableStateFlow<List<SessionSummary>>(emptyList())
    val sessions = _sessions.asStateFlow()

    private val _current = MutableStateFlow<SessionSummary?>(null)
    val current = _current.asStateFlow()

    private val _messages = MutableStateFlow<List<ChatItem>>(emptyList())
    val messages = _messages.asStateFlow()

    private val _approvals = MutableStateFlow<List<ApprovalRequest>>(emptyList())
    val approvals = _approvals.asStateFlow()

    private val _artifacts = MutableStateFlow<List<ArtifactItem>>(emptyList())
    val artifacts = _artifacts.asStateFlow()

    private val _artifactPage = MutableStateFlow(ArtifactPage())
    val artifactPage = _artifactPage.asStateFlow()

    private val _artifactFilter = MutableStateFlow(ArtifactFilter())
    val artifactFilter = _artifactFilter.asStateFlow()

    /** 标注画布「发送到输入框」的草稿；ChatScreen 挂载时取走一次。 */
    private val _annotationDraft = MutableStateFlow<AnnotationDraft?>(null)
    val annotationDraft = _annotationDraft.asStateFlow()

    fun queueAnnotation(draft: AnnotationDraft) { _annotationDraft.value = draft }

    fun consumeAnnotation(): AnnotationDraft? {
        val draft = _annotationDraft.value
        _annotationDraft.value = null
        return draft
    }

    private val _models = MutableStateFlow<List<ModelOption>>(emptyList())
    val models = _models.asStateFlow()

    /** 本地记住的选择；与 Web 端 composer-model-last-sent 等价。 */
    private val _modelChoice = MutableStateFlow(loadModelChoice())
    val modelChoice = _modelChoice.asStateFlow()

    private val _rooms = MutableStateFlow<List<RoomSummary>>(emptyList())
    val rooms = _rooms.asStateFlow()

    private val _room = MutableStateFlow<RoomSummary?>(null)
    val room = _room.asStateFlow()

    private val _roomMessages = MutableStateFlow<List<RoomMessage>>(emptyList())
    val roomMessages = _roomMessages.asStateFlow()

    private val _roomMembers = MutableStateFlow<List<RoomMember>>(emptyList())
    val roomMembers = _roomMembers.asStateFlow()

    private val _voiceEngines = MutableStateFlow<List<VoiceEngineOption>>(emptyList())
    val voiceEngines = _voiceEngines.asStateFlow()

    @Volatile private var roomCancel: (() -> Unit)? = null
    @Volatile private var voiceBaseline = 0L
    @Volatile private var roomId: String? = null
    private val voicePlayer = VoicePlayer()
    private val playedSeq = HashSet<Long>()

    private val _ttsEnabled = MutableStateFlow(prefs.getBoolean("room-tts", true))
    val ttsEnabled = _ttsEnabled.asStateFlow()

    private val _asrEngine = MutableStateFlow(prefs.getString("room-asr", "") ?: "")
    val asrEngine = _asrEngine.asStateFlow()

    private val _link = MutableStateFlow(LinkStatus())
    val link = _link.asStateFlow()

    private val _busy = MutableStateFlow(false)
    val busy = _busy.asStateFlow()

    private val _notice = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val notice = _notice.asSharedFlow()

    private val _alerts = MutableSharedFlow<Alert>(extraBufferCapacity = 16)
    val alerts = _alerts.asSharedFlow()

    private var client: PilotVClient? = null
    private var socket: EventSocket? = null
    private var streamingSessionId: String? = null

    /** 当前在用第几个候选入口（局域网 / 公网隧道）。切宿主时归零。 */
    @Volatile private var endpointIndex: Int = 0
    @Volatile private var switchingEndpoint: Boolean = false

    val activeHost: Host?
        get() = book.value.activeHost()

    fun currentSocket(): EventSocket? = socket

    fun start() {
        scope.launch {
            ioLock.withLock {
                if (book.value.activeId == null) {
                    book.value.hosts.firstOrNull()?.let { publish(hostStore.setActive(it.id)) }
                }
            }
            connect()
        }
    }

    /**
     * 连接是同步的：调用它的地方（pair / setActiveHost / start）往往刚改完 book，
     * 所以这里不做任何异步跳转，直接读 bookState —— 前提是写方已经 publish。
     */
    fun connect() {
        val host = activeHost ?: run {
            _link.value = LinkStatus(LinkState.IDLE, "还没有配对任何宿主")
            return
        }
        socket?.close()
        socket = null
        val endpoint = endpointFor(host)
        client = PilotVClient(host, endpoint)

        val newSocket = EventSocket(client!!, scope) { event -> handle(event) }
        socket = newSocket
        newSocket.connect()
        refreshAll()
    }

    private fun endpointFor(host: Host): HostEndpoint {
        val list = host.candidates
        return list[endpointIndex.coerceIn(0, list.lastIndex)]
    }

    /**
     * WebView 用：按「IP 字面量优先（不依赖系统 DNS）」的顺序探测候选入口，
     * 返回第一个确认可达的入口。探测在 IO 线程跑（OkHttp 同步调用不能在主线程）。
     */
    suspend fun pickWebEndpoint(host: Host, exclude: Set<String> = emptySet()): HostEndpoint? =
        withContext(Dispatchers.IO) {
            for (cand in webEndpointOrder(host.candidates)) {
                if (cand.origin in exclude) continue
                val probe = CertificateProbe.probe(cand.origin, 4).getOrNull() ?: continue
                val observedPin = if (probe.plaintext || probe.trustedBySystem) null else probe.fingerprint
                // 已钉指纹的入口必须核对：证书换过（自签换证 / 续期）不能默默继续信任。
                if (cand.pinnedSha256 != null && observedPin != null && observedPin != cand.pinnedSha256) continue
                return@withContext HostEndpoint(cand.origin, cand.pinnedSha256 ?: observedPin)
            }
            null
        }

    /**
     * WebView 实际加载成功的入口：写回宿主候选列表（派生 IP 入口需要持久化指纹），
     * 并让原生 API / WebSocket 也切到同一入口，避免界面走 A 入口、数据走 B 入口。
     */
    suspend fun adoptEndpoint(hostId: String, endpoint: HostEndpoint): Unit = ioLock.withLock {
        val host = bookState.value.hosts.firstOrNull { it.id == hostId } ?: return@withLock
        val existing = host.candidates.toMutableList()
        val index = existing.indexOfFirst { it.origin == endpoint.origin }
        val merged = existing.toMutableList()
        if (index < 0) {
            merged += endpoint
        } else if (endpoint.pinnedSha256 != null && existing[index].pinnedSha256 != endpoint.pinnedSha256) {
            merged[index] = endpoint
        }
        val updated = host.copy(endpoints = merged)
        if (merged != existing) {
            publish(hostStore.patch(hostId) { current -> current.copy(endpoints = merged) })
        }
        val chosenIndex = updated.candidates.indexOfFirst { it.origin == endpoint.origin }
        if (chosenIndex < 0) return@withLock
        val changed = endpointIndex != chosenIndex
        endpointIndex = chosenIndex
        if (changed || socket == null) connect()
    }

    /**
     * Web UI 内部切换设备（/?d=<设备源>）成功后，把新的设备源写回宿主记录。
     * 否则下次冷启动仍按旧 deviceOrigin 打开，又回到已断联的那台。
     */
    suspend fun adoptDeviceOrigin(hostId: String, deviceOrigin: String): Unit = ioLock.withLock {
        val host = bookState.value.hosts.firstOrNull { it.id == hostId } ?: return@withLock
        if (host.deviceOrigin == deviceOrigin) return@withLock
        publish(hostStore.patch(hostId) { it.copy(deviceOrigin = deviceOrigin) })
    }

    /**
     * 当前入口连着不上了就换下一个（局域网 ↔ 公网隧道），然后重建连接。
     *
     * 典型场景：扫码时在家（局域网快），出门切到 4G 后局域网地址不可达 ——
     * 没有这一步的话，手机就会一直卡在「正在连接」，用户只能手动去设置里改地址。
     */
    private fun switchEndpoint() {
        val host = activeHost ?: return
        val list = host.candidates
        if (list.size < 2 || switchingEndpoint) return
        switchingEndpoint = true
        scope.launch {
            // 先让当前的回调返回：这里是从 EventSocket 的失败回调里被调到的，
            // 立刻重建 socket 会在旧连接收尾前抢跑。
            kotlinx.coroutines.delay(800)
            try {
                endpointIndex = (endpointIndex + 1) % list.size
                _notice.tryEmit("换用备用入口：${list[endpointIndex].origin.substringAfter("://")}")
                connect()
            } finally {
                switchingEndpoint = false
            }
        }
    }

    suspend fun pair(payload: PairPayload, deviceName: String): Host = ioLock.withLock {
        val host = performPair(payload, deviceName)
        // 关键：upsert 的返回值必须立刻 publish。DataStore 落盘是异步的，
        // connect() 紧接着读 activeHost —— 不 publish 的话这里读到的是空书，
        // 表现就是「扫码成功，界面却说还没有配对任何宿主」。
        publish(hostStore.upsert(host, makeActive = true))
        connect()
        host
    }

    /**
     * 必须在 IO 线程跑：CertificateProbe.probe 内部是 OkHttp 的同步 execute()，
     * 在主线程调用会抛 NetworkOnMainThreadException，被上层的 runCatching 吞掉后
     * 表现就是「二维码里的入口全部连不上」——即使手机网络其实完全正常。
     */
    suspend fun probe(origin: String): CertificateProbeResult? = withContext(Dispatchers.IO) {
        CertificateProbe.probe(origin).getOrNull()
    }

    private suspend fun performPair(payload: PairPayload, deviceName: String): Host {
        // 二维码里可能同时带局域网和公网隧道两个入口。逐个试，用第一个握得上手的 ——
        // 这也是「扫码就能连、不用开着 Tailscale」的实现：在外面时局域网必然不通，
        // 探测失败一次之后自动落到公网入口。
        val reachable = mutableListOf<HostEndpoint>()
        var failure = ""
        for (candidate in payload.candidates) {
            // 同 probe()：同步 OkHttp.execute() 必须离开主线程，否则
            // NetworkOnMainThreadException 会被吞掉，误判成「入口连不上」。
            val probe = withContext(Dispatchers.IO) { CertificateProbe.probe(candidate).getOrNull() }
            if (probe == null) {
                failure = candidate
                continue
            }
            // 公共 CA 的证书会轮换，钉死叶子指纹等于给未来埋一个「几天后突然连不上」；
            // 明文 HTTP 根本没有证书，也不能钉。只有自签才钉指纹。
            reachable += HostEndpoint(
                origin = candidate,
                pinnedSha256 = if (probe.plaintext || probe.trustedBySystem) null else probe.fingerprint,
            )
        }
        val primary = reachable.firstOrNull()
            ?: throw ApiException("二维码里的入口都连不上（最后尝试：${failure.ifBlank { payload.origin }}）")

        val response = PairingApi.redeem(
            origin = primary.origin,
            code = payload.code,
            secret = payload.secret,
            deviceName = deviceName,
            fingerprint = primary.pinnedSha256,
            deviceId = null,
        )
        val token = response.token.ifBlank { throw ApiException("服务端没有返回登录令牌") }
        val name = response.serverName.ifBlank { payload.serverName.ifBlank { primary.origin.substringAfter("://") } }
        return Host(
            id = response.device?.id ?: "dev_${System.currentTimeMillis()}",
            name = name,
            origin = primary.origin,
            token = token,
            pinnedSha256 = primary.pinnedSha256,
            deviceOrigin = response.deviceOrigin,
            serverName = response.serverName,
            endpoints = reachable,
            pairedAt = System.currentTimeMillis(),
            lastSeenAt = System.currentTimeMillis(),
        )
    }

    fun refreshAll() {
        scope.launch { runCatching { loadAll() }.onFailure(::report) }
    }

    private suspend fun loadAll() {
        val api = client ?: return
        val ping = runCatching { api.health() }.getOrNull()
        _link.value = if (ping != null) {
            LinkStatus(LinkState.ONLINE, "已连接", System.currentTimeMillis(), latencyMs = ping)
        } else {
            LinkStatus(LinkState.DEGRADED, "宿主可达性未知", System.currentTimeMillis())
        }

        val projects = api.projects()
        _projects.value = projects
        val project = projects.firstOrNull { it.path == activeHost?.lastProjectPath } ?: projects.firstOrNull()
        if (project != null) {
            _selectedProject.value = project
            _sessions.value = api.sessions(project)
            activeHost?.let { publish(hostStore.patch(it.id) { h -> h.copy(lastProjectPath = project.path) }) }
        }
        _approvals.value = api.approvals()
        _artifacts.value = runCatching { api.artifacts() }.getOrDefault(emptyList())
        loadModels()
        api.refreshedToken?.let(::persistToken)
    }

    fun openProject(project: Project) {
        _selectedProject.value = project
        scope.launch {
            runCatching { _sessions.value = client?.sessions(project) ?: emptyList() }.onFailure(::report)
            activeHost?.let { publish(hostStore.patch(it.id) { h -> h.copy(lastProjectPath = project.path) }) }
        }
    }

    fun createProject(name: String, path: String, onResult: (Result<Project>) -> Unit) {
        scope.launch {
            val result = runCatching {
                val project = client?.createProject(name, path) ?: throw ApiException("未连接宿主")
                _projects.value = _projects.value + project
                openProject(project)
                project
            }
            onResult(result)
        }
    }

    /** 浏览宿主目录；目录选择器在 IO 线程直接挂起调用，避免回调嵌套。 */
    suspend fun browseDirectories(path: String? = null, showHidden: Boolean = false): DirectoryListing =
        client?.browseDirectories(path, showHidden) ?: throw ApiException("未连接宿主")

    /** 在宿主上新建目录，返回规范化后的路径。 */
    suspend fun createFolder(path: String): String =
        client?.createFolder(path) ?: throw ApiException("未连接宿主")

    /** 创建/注册工作区，成功后同步项目列表并切到新项目。 */
    fun createWorkspace(workspaceType: String, path: String, onResult: (Result<Project>) -> Unit) {
        scope.launch {
            val result = runCatching {
                val project = client?.createWorkspace(workspaceType, path) ?: throw ApiException("未连接宿主")
                val existing = _projects.value.firstOrNull { it.path == project.path }
                if (existing == null) {
                    _projects.value = _projects.value + project
                    openProject(project)
                } else {
                    openProject(existing)
                }
                project
            }
            onResult(result)
        }
    }

    fun openSession(session: SessionSummary) {
        _current.value = session
        _messages.value = emptyList()
        scope.launch {
            runCatching {
                val history = client?.messages(session.id, session.projectPath) ?: emptyList()
                _messages.value = history
            }.onFailure(::report)
        }
    }

    fun send(text: String, files: List<File> = emptyList()) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() && files.isEmpty()) return
        val session = _current.value ?: run {
            // 新会话还没有 session.id，但项目路径是已知的，直接按项目起一轮
            projectPathOf()?.let { startNewSession(it, trimmed, files); return } ?: return
        }
        val sock = socket?.webSocket ?: run {
            _notice.tryEmit("实时通道未连接，消息没有发出去")
            return
        }
        val api = client ?: run {
            _notice.tryEmit("未连接宿主，无法发送")
            return
        }

        scope.launch {
            // 先传附件拿到 images/files 结构化结果，再带着它发 WS 帧 —— bridge 会原样消费这两段
            val (images, attachments) = runCatching { uploadAttachmentsFor(session.projectPath, files) }
                .getOrElse {
                    _messages.value = _messages.value + ChatItem.Notice(
                        "local-err-${System.currentTimeMillis()}", System.currentTimeMillis(),
                        "附件上传失败：${it.message}", error = true,
                    )
                    Pair(JsonArray(emptyList()), JsonArray(emptyList()))
                }
            val optimistic = ChatItem.User(
                id = "local-${System.currentTimeMillis()}", at = System.currentTimeMillis(), text = trimmed,
                attachments = attachmentNames(images, attachments),
            )
            _messages.value = _messages.value + optimistic
            val delivered = api.sendChat(
                sock, trimmed, session.projectPath, session.id,
                selection = _modelChoice.value.asJson(),
                images = images, attachments = attachments,
            )
            if (!delivered) {
                _messages.value = _messages.value + ChatItem.Notice(
                    "local-err-${System.currentTimeMillis()}", System.currentTimeMillis(), "发送失败：实时通道已断开", error = true,
                )
            }
        }
    }

    /** 当前会话的项目路径；没有会话时退回最近打开的项目。 */
    private fun projectPathOf(): String? = _current.value?.projectPath ?: _projects.value.firstOrNull()?.path

    private suspend fun uploadAttachmentsFor(projectPath: String, files: List<File>): Pair<JsonArray, JsonArray> {
        if (files.isEmpty()) return Pair(JsonArray(emptyList()), JsonArray(emptyList()))
        val payload = client?.uploadAttachments(projectPath, files) ?: throw ApiException("未连接宿主")
        return Pair(payload["images"] as? JsonArray ?: JsonArray(emptyList()), payload["files"] as? JsonArray ?: JsonArray(emptyList()))
    }

    /** 把上传结果里的名字拼成一行，用于气泡回显。 */
    private fun attachmentNames(images: JsonArray, attachments: JsonArray): List<String> =
        (images + attachments).mapNotNull { entry ->
            (entry as? JsonObject)?.get("name")?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
        }

    fun startNewSession(projectPath: String, text: String, files: List<File> = emptyList()) {
        val sock = socket?.webSocket ?: return
        val api = client ?: return
        val at = System.currentTimeMillis()
        _messages.value = listOf(ChatItem.User("local-$at", at, text))
        scope.launch {
            val (images, attachments) = runCatching { uploadAttachmentsFor(projectPath, files) }.getOrElse {
                _messages.value = _messages.value + ChatItem.Notice(
                    "local-err-${System.currentTimeMillis()}", System.currentTimeMillis(),
                    "附件上传失败：${it.message}", error = true,
                )
                Pair(JsonArray(emptyList()), JsonArray(emptyList()))
            }
            // 用真实文件名回填乐观消息（占位时还拿不到名字）
            _messages.value = _messages.value.map { item ->
                if (item is ChatItem.User && item.id == "local-$at") item.copy(attachments = attachmentNames(images, attachments)) else item
            }
            api.sendChat(sock, text, projectPath, null, selection = _modelChoice.value.asJson(), images = images, attachments = attachments)
        }
    }

    fun stopTurn() {
        val session = _current.value ?: return
        val sock = socket?.webSocket ?: return
        client?.abort(sock, session.id)
    }

    /** 审批：低/中风险走 HTTP；高/危只能回到源会话，用 WS 原生授权。 */
    fun decide(request: ApprovalRequest, allow: Boolean, remember: Boolean = false) {
        if (allow && request.risk.requiresSourceSession) {
            val sock = socket?.webSocket
            if (sock != null) {
                client?.permissionResponse(sock, request.id, request.sessionId, allow = true, remember = remember)
                _approvals.value = _approvals.value.filterNot { it.id == request.id }
                _notice.tryEmit("高风险授权已在源会话内提交")
            } else {
                _notice.tryEmit("高风险授权必须在会话内确认，实时通道未连接")
            }
            return
        }
        scope.launch {
            _busy.value = true
            runCatching {
                client?.decide(request.id, request.sessionId, allow, remember)
                _approvals.value = _approvals.value.filterNot { it.id == request.id }
                _notice.tryEmit(if (allow) "已允许" else "已拒绝")
            }.onFailure { error ->
                _notice.tryEmit(error.message ?: "提交失败")
            }
            _busy.value = false
        }
    }

    fun refreshApprovals() {
        scope.launch {
            runCatching { _approvals.value = client?.approvals() ?: emptyList() }.onFailure(::report)
        }
    }

    fun refreshArtifacts() {
        scope.launch {
            runCatching {
                val page = client?.artifactPage(_artifactFilter.value) ?: ArtifactPage()
                _artifactPage.value = page
                _artifacts.value = page.items
            }.onFailure(::report)
        }
    }

    fun setArtifactFilter(filter: ArtifactFilter) {
        _artifactFilter.value = filter
        refreshArtifacts()
    }

    suspend fun fetchArtifactDetail(aid: String): ArtifactDetail =
        client?.artifactDetail(aid) ?: throw ApiException("未连接宿主")

    suspend fun postAnnotation(aid: String, payload: JsonObject): JsonObject {
        val out = client?.addAnnotation(aid, payload) ?: throw ApiException("未连接宿主")
        refreshArtifacts()
        return out
    }

    suspend fun removeAnnotation(aid: String, nid: String) {
        client?.deleteAnnotation(aid, nid) ?: throw ApiException("未连接宿主")
        refreshArtifacts()
    }

    suspend fun downloadArtifactBytes(aid: String, dest: File): File =
        client?.downloadArtifactBytes(aid, dest) ?: throw ApiException("未连接宿主")

    private fun loadModelChoice(): ModelChoice {
        val mode = prefs.getString("model-mode", "auto") ?: "auto"
        if (mode == "auto") return ModelChoice("auto")
        val provider = prefs.getString("model-provider", "") ?: ""
        val model = prefs.getString("model-name", "") ?: ""
        return if (provider.isBlank() || model.isBlank()) ModelChoice("auto") else ModelChoice("model", provider, model)
    }

    fun loadModels() {
        scope.launch {
            runCatching {
                val (items, default) = client?.models() ?: return@runCatching
                _models.value = items
                if (prefs.getString("model-mode", null) == null && default != null) selectModel(default, persist = true)
            }.onFailure(::report)
        }
    }

    fun selectModel(choice: ModelChoice, persist: Boolean = true) {
        _modelChoice.value = choice
        if (persist) {
            prefs.edit()
                .putString("model-mode", choice.mode)
                .putString("model-provider", choice.provider)
                .putString("model-name", choice.model)
                .apply()
        }
        val session = _current.value
        if (session != null) {
            scope.launch {
                runCatching { client?.setSessionModel(session.projectPath, session.id, choice) }
                    .onFailure { _notice.tryEmit("模型已切换，但保存到会话失败：${it.message}") }
            }
        }
    }

    fun setActiveHost(hostId: String, onDone: () -> Unit = {}) {
        scope.launch {
            try {
                endpointIndex = 0
                switchingEndpoint = false
                closeRoom()
                socket?.close()
                socket = null
                client = null
                _messages.value = emptyList()
                _current.value = null
                _approvals.value = emptyList()
                _artifacts.value = emptyList()
                _sessions.value = emptyList()
                ioLock.withLock {
                    // 切宿主同样要 publish：connect() 紧接着读 activeHost，
                    // 只落盘不发布的话会拿旧宿主（或空书）去建连接。
                    publish(hostStore.setActive(hostId))
                }
                connect()
            } finally {
                // 回调用于通知界面「activeHost 已切换完成」，Compose 状态只能在主线程改。
                withContext(Dispatchers.Main) { onDone() }
            }
        }
    }

    fun unpair(hostId: String) {
        scope.launch {
            if (book.value.activeId == hostId) {
                socket?.close()
                socket = null
                client = null
            }
            ioLock.withLock {
                // 解绑必须 publish：紧接着的 activeHost 判断依赖它 ——
                // 只落盘的话会拿旧书决定「重连」还是「显示空态」。
                publish(hostStore.remove(hostId))
            }
            if (activeHost != null) connect() else _link.value = LinkStatus()
        }
    }

    fun setNotify(hostId: String, tasks: Boolean? = null, approvals: Boolean? = null) {
        scope.launch {
            ioLock.withLock {
                // 开关落盘后立刻发布，否则界面上的通知开关会「点了没反应、重进才对」——
                // UI 读的是 book，而不是 DataStore。
                publish(
                    hostStore.patch(hostId) { host ->
                        host.copy(
                            notifyTasks = tasks ?: host.notifyTasks,
                            notifyApprovals = approvals ?: host.notifyApprovals,
                        )
                    },
                )
            }
        }
    }

    /** App 端升级模式：manual=手动检查，auto=连接后自动检查并提醒。落盘并立刻发布给 UI。 */
    fun setUpdateMode(hostId: String, mode: String) {
        val normalized = if (mode.equals("manual", ignoreCase = true)) "manual" else "auto"
        scope.launch {
            ioLock.withLock {
                publish(
                    hostStore.patch(hostId) { host -> host.copy(updateMode = normalized) },
                )
            }
        }
    }

    /** auto 模式弹过更新提醒后记下版本号，避免每次启动重复打扰。 */
    fun markUpdateNotified(hostId: String, version: String) {
        scope.launch {
            ioLock.withLock {
                publish(
                    hostStore.patch(hostId) { host -> host.copy(updateNotifiedVersion = version) },
                )
            }
        }
    }

    /** 更新检查走网关 /api/android/update/info，版本清单来自 downloads/android-version.json。 */
    fun checkUpdate(onInfo: (AndroidUpdateInfo) -> Unit, onError: (String) -> Unit) {
        val api = client ?: run { onError("还未连接宿主，请先扫码配对"); return }
        scope.launch {
            runCatching {
                AndroidUpdate.parse(
                    api.androidUpdateInfo(),
                    BuildConfig.VERSION_NAME,
                    BuildConfig.VERSION_CODE,
                )
            }.onSuccess { info ->
                if (info.latest.isBlank()) onError("宿主没有返回有效的版本信息")
                else onInfo(info)
            }.onFailure { onError("查询失败：${it.message}") }
        }
    }

    /** 下载新 APK 并校验 sha256，成功后交给系统安装器（同签名覆盖安装）。 */
    fun downloadUpdate(
        info: AndroidUpdateInfo,
        onProgress: (Long, Long) -> Unit,
        onReady: (File) -> Unit,
        onError: (String) -> Unit,
    ) {
        val api = client ?: run { onError("还未连接宿主，请先扫码配对"); return }
        scope.launch {
            runCatching {
                val dir = File(appContext.cacheDir, "updates").apply { mkdirs() }
                val apk = File(dir, "pilotv-${info.versionCode}.apk")
                api.downloadAndroidUpdate(
                    apk,
                    info.downloadUrl.ifBlank { "/api/android/update/download" },
                    onProgress,
                )
                if (!AndroidUpdate.verifySha256(apk, info.sha256)) {
                    throw ApiException("安装包校验失败，请重新下载")
                }
                apk
            }.onSuccess(onReady).onFailure { onError("下载失败：${it.message}") }
        }
    }

    // ---------------------------------------------------------------- 语音房间

    fun loadRooms() {
        scope.launch {
            runCatching { _rooms.value = client?.rooms().orEmpty() }.onFailure(::report)
        }
    }

    fun openRoom(id: String) {
        closeRoom()
        roomId = id
        scope.launch {
            runCatching {
                val api = client ?: return@runCatching
                val detail = api.room(id)
                _room.value = detail.room
                _roomMessages.value = detail.messages
                _roomMembers.value = detail.members
                voiceBaseline = detail.messages.maxOfOrNull { it.seq } ?: 0L
                playedSeq.clear()
                runCatching { _voiceEngines.value = api.voiceEngines().first }.onFailure(::report)
                startRoomStream(id)
            }.onFailure(::report)
        }
    }

    private fun startRoomStream(id: String) {
        roomCancel?.invoke()
        roomCancel = client?.openRoomEvents(
            id,
            { event ->
                when (event.name) {
                    "room.message" -> {
                        val msg = client?.parseRoomMessage(
                            runCatching { event.data["message"]!!.jsonObject }.getOrNull())
                        if (msg != null && _ttsEnabled.value && msg.seq > voiceBaseline
                            && msg.audioPath != null && playedSeq.add(msg.seq)) {
                            playVoice(msg.audioPath!!)
                        }
                        refreshRoom()
                    }
                    "room.speak", "room.delivery", "room.messages_cleared" -> refreshRoom()
                }
            },
            { error -> _notice.tryEmit("房间实时连接中断：${error.message ?: "未知错误"}") },
        )
    }

    private fun refreshRoom() {
        val id = roomId ?: return
        scope.launch {
            runCatching {
                val detail = client?.room(id) ?: return@runCatching
                _room.value = detail.room
                _roomMessages.value = detail.messages
                _roomMembers.value = detail.members
            }.onFailure(::report)
        }
    }

    fun closeRoom() {
        roomCancel?.invoke()
        roomCancel = null
        roomId = null
        _room.value = null
        _roomMessages.value = emptyList()
        _roomMembers.value = emptyList()
        voicePlayer.stop()
    }

    fun postRoomText(text: String, author: String) {
        val id = roomId ?: return
        scope.launch {
            runCatching {
                client?.postRoomMessage(id, text.trim(), author, java.util.UUID.randomUUID().toString())
                refreshRoom()
            }.onFailure(::report)
        }
    }

    fun addRoomMember(name: String, inputMode: String, model: String, ttsEngine: String, ttsVoice: String) {
        val id = roomId ?: return
        scope.launch {
            runCatching {
                val payload = buildJsonObject {
                    put("display_name", name)
                    put("input_mode", inputMode)
                    if (model.isNotBlank()) put("model", model)
                    if (ttsEngine.isNotBlank()) put("tts_engine", ttsEngine)
                    if (ttsVoice.isNotBlank()) put("tts_voice", ttsVoice)
                }
                client?.addRoomMember(id, payload)
                refreshRoom()
            }.onFailure(::report)
        }
    }

    fun updateRoomMember(memberId: String, payload: JsonObject) {
        val id = roomId ?: return
        scope.launch {
            runCatching { client?.updateRoomMember(id, memberId, payload) }.onFailure(::report)
            refreshRoom()
        }
    }

    fun deleteRoomMember(memberId: String) {
        val id = roomId ?: return
        scope.launch {
            runCatching { client?.deleteRoomMember(id, memberId) }.onFailure(::report)
            refreshRoom()
        }
    }

    fun playRoomAudio(path: String) = playVoice(path)

    fun roomSpeak(action: String) {
        val id = roomId ?: return
        scope.launch {
            runCatching { client?.roomSpeak(id, action) }.onFailure(::report)
            refreshRoom()
        }
    }

    fun clearRoom() {
        val id = roomId ?: return
        scope.launch {
            runCatching {
                client?.clearRoomMessages(id)
                _roomMessages.value = emptyList()
                voiceBaseline = 0L
                playedSeq.clear()
                voicePlayer.stop()
            }.onFailure(::report)
        }
    }

    fun setTtsEnabled(enabled: Boolean) {
        _ttsEnabled.value = enabled
        prefs.edit().putBoolean("room-tts", enabled).apply()
        if (!enabled) voicePlayer.stop()
    }

    fun setAsrEngine(engine: String) {
        _asrEngine.value = engine
        prefs.edit().putString("room-asr", engine).apply()
    }

    fun transcribeVoice(file: File, onResult: (String) -> Unit) {
        scope.launch {
            runCatching { client?.voiceTranscribe(file, _asrEngine.value).orEmpty() }
                .onSuccess { if (it.isNotBlank()) onResult(it) }
                .onFailure(::report)
        }
    }

    private fun playVoice(path: String) {
        val api = client ?: return
        scope.launch {
            runCatching {
                val file = File(voiceDir, "speak-${System.currentTimeMillis()}.wav")
                api.downloadAudio(path, file)
                voicePlayer.enqueue(file)
            }.onFailure(::report)
        }
    }

    /** 点成员头像「试听」：用该成员的音色把一句短问候合成出来。 */
    fun previewMemberVoice(member: RoomMember) {
        val id = roomId ?: return
        scope.launch {
            runCatching {
                val url = client?.voiceSynthesize("你好，我是${member.displayName}", id, member.memberId) ?: return@runCatching
                playVoice(url)
            }.onFailure(::report)
        }
    }

    // ---------------------------------------------------------------- 设置

    suspend fun loadSettingsJson(path: String): String =
        (client?.getJson(path) ?: throw ApiException("还未连接宿主")).toString()

    suspend fun saveSettingsJson(path: String, raw: String, method: String) {
        val api = client ?: throw ApiException("还未连接宿主")
        val parsed = PilotJson.parseToJsonElement(raw).jsonObject
        // GET 会给结果包一层 success/permissions；PUT 要的是裸设置对象。
        val body = when {
            path.endsWith("/permissions") -> runCatching { parsed["permissions"]!!.jsonObject }.getOrDefault(parsed)
            path.endsWith("/notification-preferences") -> runCatching { parsed["preferences"]!!.jsonObject }.getOrDefault(parsed)
            else -> parsed
        }
        if (method == "POST") api.postJson(path, body) else api.putJson(path, body)
    }

    suspend fun deleteSetting(path: String) = client?.deleteJson(path) ?: Unit

    private inner class VoicePlayer {
        private var player: MediaPlayer? = null
        private val queue = ArrayDeque<File>()
        @Volatile private var playing = false

        fun enqueue(file: File) {
            queue.addLast(file)
            if (!playing) next()
        }

        private fun next() {
            val file = queue.removeFirstOrNull()
            if (file == null) {
                playing = false
                return
            }
            playing = true
            runCatching {
                player?.release()
                player = MediaPlayer().apply {
                    setDataSource(file.path)
                    prepare()
                    setOnCompletionListener { next() }
                    setOnErrorListener { _, _, _ -> next(); true }
                    start()
                }
            }.onFailure {
                playing = false
                next()
            }
        }

        fun stop() {
            queue.clear()
            playing = false
            runCatching { player?.stop() }
            player?.release()
            player = null
        }
    }

    private fun handle(event: LiveEvent) {
        when (event) {
            is LiveEvent.Link -> {
                _link.value = event.status
                // 连续失败 3 次才换路：EventSocket 自己已经在退避重连，
                // 一次抖动就切会来回跳，反而更差。
                if (event.status.state == LinkState.OFFLINE && event.status.attempts >= 3) {
                    switchEndpoint()
                }
            }
            is LiveEvent.Streaming -> {
                streamingSessionId = event.sessionId
                val list = _messages.value
                val last = list.lastOrNull()
                if (last is ChatItem.Assistant && last.streaming) {
                    _messages.value = list.dropLast(1) + last.copy(text = event.text, at = System.currentTimeMillis())
                } else {
                    _messages.value = list + ChatItem.Assistant(
                        id = "stream-${event.runId ?: event.sessionId}",
                        at = System.currentTimeMillis(),
                        text = event.text,
                        streaming = true,
                    )
                }
            }
            is LiveEvent.TurnCompleted -> {
                streamingSessionId = null
                _messages.value = _messages.value.map {
                    if (it is ChatItem.Assistant && it.streaming) it.copy(streaming = false) else it
                }
                val session = _current.value
                val title = session?.title ?: "会话"
                val hostName = activeHost?.name ?: "PilotV"
                if (activeHost?.notifyTasks != false && session?.id == event.sessionId) {
                    _alerts.tryEmit(Alert.TaskDone(hostName, event.sessionId, title))
                }
                refreshApprovals()
            }
            is LiveEvent.ApprovalNeeded -> {
                refreshApprovals()
                val hostName = activeHost?.name ?: "PilotV"
                val stub = ApprovalRequest(
                    id = event.requestId,
                    sessionId = event.sessionId,
                    kind = "permission",
                    toolName = event.toolName,
                    summary = event.summary,
                    risk = Risk.UNKNOWN,
                    expiresAt = 0L,
                    payloadPreview = null,
                    projectName = _current.value?.projectName,
                )
                if (activeHost?.notifyApprovals != false) {
                    _alerts.tryEmit(Alert.Approval(hostName, stub))
                }
            }
            is LiveEvent.ApprovalResolved -> refreshApprovals()
            is LiveEvent.Frame -> {
                _messages.value = _messages.value + event.item
            }
        }
    }

    /** 服务端轮换令牌后回写宿主记录，同样要发布，避免 book 里留着过期 token。 */
    private fun persistToken(token: String) {
        val host = activeHost ?: return
        scope.launch { ioLock.withLock { publish(hostStore.patch(host.id) { it.copy(token = token) }) } }
    }

    private fun report(error: Throwable) {
        val message = error.message ?: "未知错误"
        _notice.tryEmit(message)
        if (error is ApiException && (error.status == 401 || error.status == 403)) {
            _link.value = LinkStatus(LinkState.OFFLINE, "登录态失效", System.currentTimeMillis())
        }
    }
}
