package com.pilotv.app.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.RoomMember
import com.pilotv.app.data.RoomMessage
import com.pilotv.app.data.WavRecorder
import kotlinx.coroutines.launch
import kotlinx.serialization.json.put
import kotlinx.serialization.json.buildJsonObject
import java.io.File

/**
 * 语音房间。桌面端负责导播与舞台，手机端只做「听得到、说得上」：
 * 成员/发言顺序/文字转录/TTS 播放/话筒 ASR 都直连 8799 的房间接口。
 */
@Composable
fun RoomsScreen(repo: PilotVRepository, wide: Boolean) {
    val rooms by repo.rooms.collectAsStateWithLifecycle()
    val room by repo.room.collectAsStateWithLifecycle()
    val messages by repo.roomMessages.collectAsStateWithLifecycle()
    val engines by repo.voiceEngines.collectAsStateWithLifecycle()
    val tts by repo.ttsEnabled.collectAsStateWithLifecycle()
    val asr by repo.asrEngine.collectAsStateWithLifecycle()
    var selected by remember { mutableStateOf<String?>(null) }
    var draft by remember { mutableStateOf("") }
    var hint by remember { mutableStateOf("") }
    var addMemberOpen by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val recorder = remember { WavRecorder() }

    LaunchedEffect(Unit) { repo.loadRooms() }
    DisposableEffect(Unit) { onDispose { repo.closeRoom() } }

    val micLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        hint = if (granted) "话筒已授权，再点一次开始录音" else "没有话筒权限，无法语音输入"
    }

    fun toggleMic() {
        if (recorder.recording) {
            scope.launch {
                hint = "识别中…"
                val file = recorder.stop()
                if (file != null) {
                    repo.transcribeVoice(file) { text ->
                        draft = listOf(draft, text).filter { it.isNotBlank() }.joinToString(" ")
                        hint = "已识别，确认后发送"
                    }
                }
            }
            return
        }
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) {
            micLauncher.launch(Manifest.permission.RECORD_AUDIO)
            return
        }
        runCatching {
            val dir = File(context.cacheDir, "voice").apply { mkdirs() }
            recorder.start(dir)
            hint = "录音中…再点一次结束并转文字"
        }.onFailure { hint = "无法开始录音：${it.message}" }
    }

    fun open(id: String) {
        selected = id
        hint = ""
        repo.openRoom(id)
    }

    val list: @Composable (Modifier) -> Unit = { modifier ->
        Column(modifier.fillMaxSize()) {
            Text("语音房间", style = MaterialTheme.typography.headlineSmall, modifier = Modifier.padding(16.dp))
            if (rooms.isEmpty()) {
                EmptyState("还没有房间", "在桌面端「成果 → 语音房间」里建一个，这里会同步出现")
            } else {
                LazyColumn(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(rooms, key = { it.id }) { item ->
                        Card(onClick = { open(item.id) }, modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
                            Column(Modifier.padding(14.dp)) {
                                Text(item.name, style = MaterialTheme.typography.titleMedium)
                                Text(
                                    "${item.respondPolicy} · ${if (item.voiceEnabled) "语音开" else "纯文字"} · ${item.speakState}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    if (wide) {
        Row(Modifier.fillMaxSize()) {
            Box(Modifier.width(300.dp)) { list(Modifier) }
            androidx.compose.material3.VerticalDivider(color = MaterialTheme.colorScheme.outline)
            Box(Modifier.weight(1f)) {
                if (room == null) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("从左边选一个房间", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else {
                    RoomDetailPane(
                        repo, room!!, messages, engines, tts, asr, draft, hint,
                        onDraft = { draft = it }, onHint = { hint = it },
                        onBack = null, onMic = ::toggleMic, onAddMember = { addMemberOpen = true },
                    )
                }
            }
        }
    } else if (room == null) {
        list(Modifier)
    } else {
        RoomDetailPane(
            repo, room!!, messages, engines, tts, asr, draft, hint,
            onDraft = { draft = it }, onHint = { hint = it },
            onBack = { repo.closeRoom(); selected = null }, onMic = ::toggleMic,
            onAddMember = { addMemberOpen = true },
        )
    }

    if (addMemberOpen && room != null) {
        AddMemberDialog(
            onClose = { addMemberOpen = false },
            onAdd = { name, mode, model, engine, voice ->
                repo.addRoomMember(name, mode, model, engine, voice)
                addMemberOpen = false
            },
        )
    }
}

@Composable
private fun RoomDetailPane(
    repo: PilotVRepository,
    room: com.pilotv.app.data.RoomSummary,
    messages: List<RoomMessage>,
    engines: List<com.pilotv.app.data.VoiceEngineOption>,
    tts: Boolean,
    asr: String,
    draft: String,
    hint: String,
    onDraft: (String) -> Unit,
    onHint: (String) -> Unit,
    onBack: (() -> Unit)?,
    onMic: () -> Unit,
    onAddMember: () -> Unit,
) {
    val detailMembers by repo.roomMembers.collectAsStateWithLifecycle()
    var showClearConfirm by remember { mutableStateOf(false) }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.padding(start = 8.dp, end = 12.dp, top = 10.dp, bottom = 4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (onBack != null) {
                        IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
                    }
                    Column(Modifier.weight(1f)) {
                        Text(room.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${room.speakState} · ${messages.size} 条", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    IconButton(onClick = onAddMember) { Icon(Icons.Filled.Add, "加成员") }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    Button(onClick = { repo.roomSpeak(if (room.speakState == "round_done") "restart" else "next") }) {
                        Text(if (room.speakState == "round_done") "再来一轮" else "下一位")
                    }
                    OutlinedButton(onClick = { repo.roomSpeak("skip") }) { Text("跳过") }
                    OutlinedButton(onClick = { repo.roomSpeak("interrupt") }) { Text("打断") }
                    OutlinedButton(onClick = { showClearConfirm = true }) { Text("清屏") }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("自动播报", style = MaterialTheme.typography.labelSmall)
                    Switch(checked = tts, onCheckedChange = { repo.setTtsEnabled(it) })
                    Spacer(Modifier.width(8.dp))
                    Text("识别：${asr.ifBlank { "自动" }}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    listOf("", "local-input", "edge-tts", "qwen4-asr").forEach { option ->
                        FilterChip(
                            selected = asr == option,
                            onClick = { repo.setAsrEngine(option) },
                            label = { Text(if (option.isBlank()) "自动识别" else option) },
                        )
                    }
                }
            }
        },
        bottomBar = {
            Surface(color = MaterialTheme.colorScheme.background) {
                Column(Modifier.imePadding().padding(horizontal = 10.dp, vertical = 8.dp)) {
                    if (hint.isNotBlank()) {
                        Text(hint, style = MaterialTheme.typography.labelSmall, color = PilotOrange)
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(
                            value = draft,
                            onValueChange = onDraft,
                            modifier = Modifier.weight(1f),
                            placeholder = { Text("说点什么…", style = MaterialTheme.typography.bodySmall) },
                            maxLines = 4,
                        )
                        IconButton(onClick = onMic, modifier = Modifier.size(46.dp)) {
                            Icon(Icons.Filled.Mic, "语音输入", tint = PilotOrange)
                        }
                        IconButton(
                            onClick = {
                                if (draft.isNotBlank()) {
                                    repo.postRoomText(draft, "主持人")
                                    onDraft("")
                                }
                            },
                            enabled = draft.isNotBlank(),
                            modifier = Modifier.size(46.dp).background(PilotOrange, RoundedCornerShape(14.dp)),
                        ) { Icon(Icons.AutoMirrored.Filled.Send, "发送", tint = Color.White) }
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                detailMembers.forEach { member ->
                    MemberChip(
                        member,
                        onMute = { repo.updateRoomMember(member.memberId, buildJsonObject { put("muted", !member.muted) }) },
                        onPreview = { repo.previewMemberVoice(member) },
                        onRemove = { repo.deleteRoomMember(member.memberId) },
                    )
                }
            }
            LazyColumn(Modifier.weight(1f).padding(horizontal = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(messages, key = { it.seq }) { msg -> MessageRow(msg, repo) }
            }
        }
    }

    if (showClearConfirm) {
        AlertDialog(
            onDismissRequest = { showClearConfirm = false },
            title = { Text("清除房间发言历史？") },
            text = { Text("字幕、排队语音和点名队列都会清空；成员与设置保留。") },
            confirmButton = {
                TextButton(onClick = { repo.clearRoom(); showClearConfirm = false }) { Text("清除") }
            },
            dismissButton = { TextButton(onClick = { showClearConfirm = false }) { Text("取消") } },
        )
    }
}

@Composable
private fun MemberChip(member: RoomMember, onMute: () -> Unit, onPreview: () -> Unit, onRemove: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surface,
        border = androidx.compose.foundation.BorderStroke(
            2.dp,
            if (member.muted) RiskCritical else if (member.isHost) PilotOrange else RiskLow,
        ),
        modifier = Modifier.padding(end = 6.dp),
    ) {
        Column(Modifier.padding(8.dp)) {
            Text(member.displayName, style = MaterialTheme.typography.labelSmall, maxLines = 1)
            Row {
                TextButton(onClick = onMute) { Text(if (member.muted) "解除" else "禁言", style = MaterialTheme.typography.labelSmall) }
                TextButton(onClick = onPreview) { Text("试听", style = MaterialTheme.typography.labelSmall) }
                TextButton(onClick = onRemove) { Text("移除", style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}

@Composable
private fun MessageRow(msg: RoomMessage, repo: PilotVRepository) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (msg.source == "human") PilotOrange.copy(alpha = 0.10f) else MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(10.dp)) {
            Text("${msg.author} · ${relativeTime(msg.at)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Spacer(Modifier.height(3.dp))
            Text(msg.text, style = MaterialTheme.typography.bodyMedium)
            if (msg.audioPath != null) {
                TextButton(onClick = { repo.playRoomAudio(msg.audioPath!!) }) {
                    Icon(Icons.Filled.PlayArrow, "播放", modifier = Modifier.size(16.dp))
                    Text("播放语音", style = MaterialTheme.typography.labelSmall)
                }
            }
        }
    }
}

@Composable
private fun AddMemberDialog(onClose: () -> Unit, onAdd: (String, String, String, String, String) -> Unit) {
    var name by remember { mutableStateOf("") }
    var mode by remember { mutableStateOf("model") }
    var model by remember { mutableStateOf("") }
    var engine by remember { mutableStateOf("") }
    var voice by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text("添加房间成员") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("显示名") }, singleLine = true)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.horizontalScroll(rememberScrollState())) {
                    listOf("model", "android_app", "microphone", "external_audio").forEach { item ->
                        FilterChip(selected = mode == item, onClick = { mode = item }, label = { Text(item) })
                    }
                }
                OutlinedTextField(value = model, onValueChange = { model = it }, label = { Text("模型（可留空）") }, singleLine = true)
                OutlinedTextField(value = engine, onValueChange = { engine = it }, label = { Text("TTS 引擎（可留空）") }, singleLine = true)
                OutlinedTextField(value = voice, onValueChange = { voice = it }, label = { Text("音色（可留空）") }, singleLine = true)
            }
        },
        confirmButton = {
            TextButton(onClick = { if (name.isNotBlank()) onAdd(name.trim(), mode, model.trim(), engine.trim(), voice.trim()) }) {
                Text("添加")
            }
        },
        dismissButton = { TextButton(onClick = onClose) { Text("取消") } },
    )
}
