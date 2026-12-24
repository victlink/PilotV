package com.pilotv.app.ui

import androidx.compose.ui.platform.LocalContext
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Brush
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.ChatItem
import com.pilotv.app.data.ModelChoice
import com.pilotv.app.data.PilotVRepository

@Composable
fun ChatScreen(
    repo: PilotVRepository,
    projectPath: String?,
    isNewSession: Boolean,
    onBack: () -> Unit,
    onOpenApprovals: () -> Unit,
    onOpenAnnotation: () -> Unit = {},
) {
    val session by repo.current.collectAsStateWithLifecycle()
    val messages by repo.messages.collectAsStateWithLifecycle()
    val approvals by repo.approvals.collectAsStateWithLifecycle()
    val models by repo.models.collectAsStateWithLifecycle()
    val choice by repo.modelChoice.collectAsStateWithLifecycle()
    var modelPickerOpen by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }
    // 待发附件：对齐 Web 端输入框的「输入文件」。SAF 返回的是 content:// uri，
    // 而上传走的是 multipart（需要真实文件名 + 可读取的流），所以这里先落到本地缓存再传。
    var pendingFiles by remember { mutableStateOf<List<PendingAttachment>>(emptyList()) }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val attachPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch { pendingFiles = pendingFiles + uris.mapNotNull { PendingAttachment.resolve(context, it) } }
    }
    val listState = rememberLazyListState()
    val relevant = approvals.filter { session == null || it.sessionId == session?.id }
    val modelLabel = if (choice.mode == "auto") {
        "自动选择"
    } else {
        models.firstOrNull { it.id == choice.id }?.displayName ?: choice.id
    }

    LaunchedEffect(messages.size) {
        if (messages.isNotEmpty()) listState.animateScrollToItem(messages.lastIndex)
    }
    // 标注画布「发到输入框」：作为待发图片附件 + 预填说明落进输入框，用户确认后再发送。
    LaunchedEffect(Unit) {
        repo.consumeAnnotation()?.let { anno ->
            pendingFiles = pendingFiles + PendingAttachment(anno.file, anno.name)
            if (anno.note.isNotBlank()) draft = anno.note
        }
    }

    fun submit() {
        val text = draft.trim()
        val files = pendingFiles.map { it.file }
        if (text.isEmpty() && files.isEmpty()) return
        draft = ""
        pendingFiles = emptyList()
        if (isNewSession && projectPath != null) repo.startNewSession(projectPath, text, files) else repo.send(text, files)
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column {
                Row(
                    Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 8.dp, bottom = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
                    Column(Modifier.weight(1f)) {
                        Text(
                            session?.title ?: "新会话",
                            style = MaterialTheme.typography.titleMedium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        session?.let {
                            Text(it.projectName, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    TextButton(onClick = { modelPickerOpen = true }) {
                        Text(
                            modelLabel,
                            style = MaterialTheme.typography.labelSmall,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Icon(Icons.Filled.ArrowDropDown, "选择模型", modifier = Modifier.size(16.dp))
                    }
                    if (messages.any { it is ChatItem.Assistant && it.streaming }) {
                        IconButton(onClick = { repo.stopTurn() }) { Icon(Icons.Filled.Stop, "停止", tint = PilotOrange) }
                    }
                }
                if (relevant.isNotEmpty()) {
                    Surface(
                        color = PilotOrange.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
                        shape = RoundedCornerShape(10.dp),
                    ) {
                        Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("${relevant.size} 条授权等你处理", style = MaterialTheme.typography.labelSmall, color = PilotOrange)
                            Spacer(Modifier.weight(1f))
                            TextButton(onClick = onOpenApprovals) { Text("处理", style = MaterialTheme.typography.labelSmall) }
                        }
                    }
                }
            }
        },
        bottomBar = {
            Surface(color = MaterialTheme.colorScheme.background) {
                Column(Modifier.imePadding().navigationBarsPadding()) {
                    if (pendingFiles.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())
                                .padding(horizontal = 12.dp, vertical = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            pendingFiles.forEach { item ->
                                Surface(
                                    shape = RoundedCornerShape(8.dp),
                                    color = MaterialTheme.colorScheme.surfaceVariant,
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        modifier = Modifier.padding(start = 8.dp, end = 2.dp),
                                    ) {
                                        Text(item.name, style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        IconButton(
                                            onClick = { pendingFiles = pendingFiles.filterNot { it === item } },
                                            modifier = Modifier.size(24.dp),
                                        ) {
                                            Icon(Icons.Filled.Close, "移除附件", modifier = Modifier.size(14.dp))
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.Bottom,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        IconButton(onClick = onOpenAnnotation, modifier = Modifier.size(46.dp)) {
                            Icon(Icons.Filled.Brush, "手绘标注", tint = PilotOrange)
                        }
                        IconButton(onClick = { attachPicker.launch(arrayOf("*/*")) }, modifier = Modifier.size(46.dp)) {
                            Icon(Icons.Filled.AttachFile, "导入文件")
                        }
                        OutlinedTextField(
                            value = draft,
                            onValueChange = { draft = it },
                            modifier = Modifier.weight(1f),
                            placeholder = { Text("交代一句要它做什么…", style = MaterialTheme.typography.bodySmall) },
                            maxLines = 5,
                            shape = RoundedCornerShape(16.dp),
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Default),
                            keyboardActions = KeyboardActions(),
                        )
                        IconButton(
                            onClick = ::submit,
                            enabled = draft.isNotBlank() || pendingFiles.isNotEmpty(),
                            modifier = Modifier
                                .size(46.dp)
                                .background(PilotOrange, RoundedCornerShape(14.dp)),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, "发送", tint = androidx.compose.ui.graphics.Color.White)
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            if (messages.isEmpty()) {
                EmptyState("还没有消息", "发一句试试——手机和桌面看到的是同一个会话")
            } else {
                LazyColumn(
                    state = listState,
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(14.dp),
                    verticalArrangement = Arrangement.spacedBy(9.dp),
                ) {
                    items(messages, key = { it.id }) { item -> MessageBubble(item) }
                }
            }
        }
    }

    if (modelPickerOpen) {
        AlertDialog(
            onDismissRequest = { modelPickerOpen = false },
            title = { Text("选择模型") },
            text = {
                LazyColumn {
                    item {
                        TextButton(
                            onClick = {
                                repo.selectModel(ModelChoice("auto"))
                                modelPickerOpen = false
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("自动选择（由服务端路由）") }
                    }
                    items(models.filter { it.available }, key = { it.id }) { model ->
                        TextButton(
                            onClick = {
                                repo.selectModel(ModelChoice("model", model.provider, model.model))
                                modelPickerOpen = false
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(model.displayName) }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { modelPickerOpen = false }) { Text("关闭") } },
        )
    }
}

@Composable
private fun MessageBubble(item: ChatItem) {
    when (item) {
        is ChatItem.User -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Surface(
                color = PilotOrange.copy(alpha = 0.16f),
                shape = RoundedCornerShape(14.dp, 14.dp, 4.dp, 14.dp),
                modifier = Modifier.fillMaxWidth(0.86f),
            ) {
                Text(item.text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp))
            }
        }

        is ChatItem.Assistant -> {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Start) {
                Surface(
                    color = MaterialTheme.colorScheme.surface,
                    border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                    shape = RoundedCornerShape(14.dp, 14.dp, 14.dp, 4.dp),
                    modifier = Modifier.fillMaxWidth(0.92f),
                ) {
                    Column(Modifier.padding(12.dp)) {
                        Text(item.text.ifBlank { "…" }, style = MaterialTheme.typography.bodyMedium)
                        if (item.streaming) {
                            Spacer(Modifier.height(8.dp))
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                CircularProgressIndicator(Modifier.size(11.dp), strokeWidth = 1.5.dp, color = PilotOrange)
                                Text("生成中", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }

        is ChatItem.Tool -> Surface(
            color = MaterialTheme.colorScheme.surfaceVariant,
            shape = RoundedCornerShape(10.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "▸ ${item.name}",
                        style = MaterialTheme.typography.labelSmall,
                        color = when (item.ok) {
                            true -> RiskLow
                            false -> RiskCritical
                            null -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                    )
                    Spacer(Modifier.weight(1f))
                    Text(clockTime(item.at), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (item.detail.isNotBlank()) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        item.detail.take(600),
                        style = MaterialTheme.typography.bodySmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 8,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        is ChatItem.Notice -> Surface(
            color = if (item.error) RiskCritical.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceVariant,
            shape = RoundedCornerShape(10.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Text(
                item.text,
                style = MaterialTheme.typography.bodySmall,
                color = if (item.error) RiskCritical else MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(10.dp),
            )
        }
    }
}
