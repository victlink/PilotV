package com.pilotv.app.data

import com.pilotv.app.data.FieldReader.bool
import com.pilotv.app.data.FieldReader.int
import com.pilotv.app.data.FieldReader.str
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.time.Instant

val PilotJson: Json = Json {
    ignoreUnknownKeys = true
    isLenient = true
    explicitNulls = false
    encodeDefaults = true
}

/**
 * 一台已被信任的 PilotV 宿主。
 *
 * token 是配对时换到的 JWT；pinnedSha256 是首次连接时确认过的证书指纹。
 * 两者都只存本机（不进云备份，见 res/xml/data_extraction_rules.xml）。
 */
/**
 * 一个可连的入口。必须和「该入口的证书策略」绑在一起存 ——
 * 局域网自签要看钉住的指纹，公网隧道是公共 CA 且证书会轮换，
 * 两者混用会在切换入口时把正常连接判成「证书被换掉」。
 */
@Serializable
data class HostEndpoint(
    val origin: String,
    /** 公共 CA 签发的入口留空：不钉叶子证书。 */
    val pinnedSha256: String? = null,
)

@Serializable
data class Host(
    val id: String,
    val name: String,
    val origin: String,
    val token: String,
    val pinnedSha256: String? = null,
    /** 网关当前指向的设备源（多设备部署时必须逐请求带上，否则会被路由到默认设备）。 */
    val deviceOrigin: String = "",
    val serverName: String = "",
    /** 扫码时二维码里的全部入口（含主入口）。老记录没有这一项，用 candidates 兜底。 */
    val endpoints: List<HostEndpoint> = emptyList(),
    val pairedAt: Long = 0L,
    val lastSeenAt: Long = 0L,
    val lastProjectPath: String? = null,
    val notifyTasks: Boolean = true,
    val notifyApprovals: Boolean = true,
    /** App 端升级模式："manual"=只在用户点「检查更新」时查；"auto"=连接后自动检查并提醒。 */
    val updateMode: String = "auto",
    /** auto 模式下已经提醒过的版本号，避免每次启动都重复弹窗。 */
    val updateNotifiedVersion: String = "",
) {
    /** 按优先级排列的候选入口；老记录退化成单入口。 */
    val candidates: List<HostEndpoint>
        get() = endpoints.ifEmpty { listOf(HostEndpoint(origin, pinnedSha256)) }
}

@Serializable
data class HostBook(
    val version: Int = 1,
    val hosts: List<Host> = emptyList(),
    val activeId: String? = null,
) {
    /** 当前活动宿主；activeId 失效（被移除 / 旧数据）时回落到第一台，避免直接卡在配对页。 */
    fun activeHost(): Host? = hosts.firstOrNull { it.id == activeId } ?: hosts.firstOrNull()
}

@Serializable
data class PairNewResponse(
    val code: String,
    val secret: String,
    val uri: String,
    val origin: String = "",
    val serverName: String = "",
    val expiresAt: String = "",
    val ttlSeconds: Int = 0,
)

@Serializable
data class RedeemRequest(
    val code: String,
    val secret: String,
    val deviceName: String,
    val platform: String = "android",
    val deviceId: String? = null,
)

@Serializable
data class PairedDevice(
    val id: String,
    val name: String = "",
    val platform: String = "",
    val origin: String = "",
    val serverName: String = "",
)

@Serializable
data class RedeemResponse(
    val ok: Boolean = false,
    val token: String = "",
    val origin: String = "",
    val deviceOrigin: String = "",
    val serverName: String = "",
    val device: PairedDevice? = null,
    val error: String? = null,
    val code: String? = null,
)

data class Project(
    val name: String,
    val path: String,
    val sessionCount: Int = 0,
)

/** 宿主文件系统里的一个目录项（来自 GET /api/browse-filesystem）。 */
data class DirectoryEntry(
    val name: String,
    val path: String,
    val type: String = "directory",
)

/** 目录浏览结果：path 是服务端解析后的绝对路径，rootsPath 为盘符/根入口。 */
data class DirectoryListing(
    val path: String,
    val entries: List<DirectoryEntry> = emptyList(),
    val rootsPath: String? = null,
)

/**
 * 会话摘要。字段名在上游改过一轮（title/summary/name），所以这里用候选键读取，
 * 读不到就给默认值 —— 手机端不该因为多了一个字段就整页空白。
 */
data class SessionSummary(
    val id: String,
    val projectPath: String,
    val projectName: String,
    val title: String,
    val updatedAt: Long,
    val running: Boolean = false,
    val waitingApproval: Boolean = false,
)

enum class Risk { LOW, MEDIUM, HIGH, CRITICAL, UNKNOWN;

    companion object {
        fun of(raw: String?): Risk = when (raw?.lowercase()) {
            "low" -> LOW
            "medium" -> MEDIUM
            "high" -> HIGH
            "critical" -> CRITICAL
            else -> UNKNOWN
        }
    }

    /** 高风险的「同意」必须回到源会话，HTTP 审批接口会显式 409。 */
    val requiresSourceSession: Boolean get() = this == HIGH || this == CRITICAL || this == UNKNOWN
}

data class ApprovalRequest(
    val id: String,
    val sessionId: String,
    val kind: String,
    val toolName: String,
    val summary: String,
    val risk: Risk,
    val expiresAt: Long,
    val payloadPreview: String?,
    val projectName: String?,
)

data class ArtifactItem(
    val id: String,
    val title: String,
    val kind: String,
    val status: String,
    val updatedAt: Long,
    val previewUrl: String?,
    val agent: String?,
    /** 后端 open_notes：未解决的标注数，用来在成果卡上提示「已有手绘标注」。 */
    val annotationCount: Int = 0,
)

/** 成果上的一条标注（对齐后端 annotations 表；anchor 里可带手绘 strokes）。 */
data class AnnotationItem(
    val id: String,
    val seq: Int = 0,
    val surface: String = "image",
    val severity: String = "minor",
    val body: String = "",
    val anchor: JsonObject = kotlinx.serialization.json.buildJsonObject { },
    val status: String = "open",
    val createdAt: Long = 0L,
    val author: String = "",
)

/** GET /api/artifacts/{aid} 的详情：视频标注要拿 entry.meta 的 duration/fps。 */
data class ArtifactDetail(
    val item: ArtifactItem,
    val annotations: List<AnnotationItem> = emptyList(),
    val duration: Double = 0.0,
    val fps: Double = 0.0,
)

/**
 * 手绘标注导出后准备发到会话输入框的草稿。
 * 图片是渲染好的 PNG（底图 + 手绘），note 会预填到输入框，anchor 保留可回写成果的锚点。
 */
data class AnnotationDraft(
    val file: java.io.File,
    val name: String,
    val note: String,
    val artifactId: String? = null,
    val anchor: JsonObject = kotlinx.serialization.json.buildJsonObject { },
)

sealed interface ChatItem {
    val id: String
    val at: Long

    /** attachments 是本条消息随带的附件名（图片 + 文档），用于在气泡里回显"我传了什么"。 */
    data class User(
        override val id: String,
        override val at: Long,
        val text: String,
        val attachments: List<String> = emptyList(),
    ) : ChatItem
    data class Assistant(override val id: String, override val at: Long, val text: String, val streaming: Boolean = false) : ChatItem
    data class Tool(override val id: String, override val at: Long, val name: String, val detail: String, val ok: Boolean? = null) : ChatItem
    data class Notice(override val id: String, override val at: Long, val text: String, val error: Boolean = false) : ChatItem
}

enum class LinkState { IDLE, CONNECTING, ONLINE, DEGRADED, OFFLINE }

data class LinkStatus(
    val state: LinkState = LinkState.IDLE,
    val detail: String = "",
    val since: Long = 0L,
    val attempts: Int = 0,
    val latencyMs: Long? = null,
)

object FieldReader {
    fun JsonObject.str(vararg keys: String): String? =
        keys.firstNotNullOfOrNull { key -> this[key]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } }

    fun JsonObject.int(vararg keys: String): Int? =
        keys.firstNotNullOfOrNull { key -> this[key]?.jsonPrimitive?.intOrNull }

    fun JsonObject.bool(vararg keys: String): Boolean? =
        keys.firstNotNullOfOrNull { key -> this[key]?.jsonPrimitive?.booleanOrNull }

    fun JsonObject.long(vararg keys: String): Long? =
        keys.firstNotNullOfOrNull { key ->
            val primitive = this[key]?.jsonPrimitive ?: return@firstNotNullOfOrNull null
            primitive.longOrNull ?: primitive.contentOrNull?.let(::parseIsoMillis)
        }

    fun parseIsoMillis(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        raw.toLongOrNull()?.let { return if (it < 10_000_000_000L) it * 1000 else it }
        return runCatching { Instant.parse(raw).toEpochMilli() }.getOrNull()
    }

    fun JsonObject.obj(key: String): JsonObject? = runCatching { this[key]!!.jsonObject }.getOrNull()
}

/** 聊天模型目录（/api/models?includeAuto=true 的一条）。 */
data class ModelOption(
    val id: String,
    val provider: String,
    val model: String,
    val displayName: String,
    val available: Boolean = true,
)

/** 与 Web 端 ChatModelSelection 对齐：auto 或 model+provider+model。 */
data class ModelChoice(
    val mode: String = "auto",
    val provider: String = "",
    val model: String = "",
    val reasoning: Double? = null,
    val speed: Double? = null,
) {
    val id: String get() = if (mode == "auto") "router/auto" else "$provider/$model"

    fun asJson(): JsonObject = buildJsonObject {
        put("mode", mode)
        if (mode == "model") {
            put("provider", provider)
            put("model", model)
            reasoning?.let { put("reasoning", it) }
            speed?.let { put("speed", it) }
        }
    }

    companion object {
        fun parse(raw: JsonObject?): ModelChoice? {
            if (raw == null) return null
            val mode = raw.str("mode") ?: return null
            return if (mode == "auto") ModelChoice("auto") else ModelChoice(
                mode = mode,
                provider = raw.str("provider").orEmpty(),
                model = raw.str("model").orEmpty(),
                reasoning = raw["reasoning"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull(),
                speed = raw["speed"]?.jsonPrimitive?.contentOrNull?.toDoubleOrNull(),
            )
        }
    }
}

data class ArtifactFilter(
    val kind: String = "",
    val status: String = "",
    val agent: String = "",
    val session: String = "",
)

data class ArtifactPage(
    val items: List<ArtifactItem> = emptyList(),
    val total: Int = 0,
    val byKind: Map<String, Int> = emptyMap(),
    val byStatus: Map<String, Int> = emptyMap(),
    val agents: List<Pair<String, Int>> = emptyList(),
)

data class RoomSummary(
    val id: String,
    val name: String,
    val respondPolicy: String = "mentions",
    val voiceEnabled: Boolean = true,
    val hostMicOn: Boolean = true,
    val speakState: String = "",
    val speakCursor: Int = 0,
)

data class RoomMember(
    val memberId: String,
    val displayName: String,
    val inputMode: String = "model",
    val isHost: Boolean = false,
    val muted: Boolean = false,
    val ttsEngine: String = "",
    val ttsVoice: String = "",
    val model: String = "",
)

data class RoomMessage(
    val seq: Long,
    val author: String,
    val role: String,
    val source: String,
    val text: String,
    val audioPath: String?,
    val at: Long,
)

data class RoomDetail(
    val room: RoomSummary,
    val members: List<RoomMember>,
    val messages: List<RoomMessage>,
)

data class RoomEvent(val name: String, val data: JsonObject)

data class VoiceEngineOption(
    val id: String,
    val name: String,
    val available: Boolean = true,
)

data class SettingsSection(
    val key: String,
    val title: String,
    val path: String,
    val description: String = "",
    val writable: Boolean = false,
    val method: String = "PUT",
)
