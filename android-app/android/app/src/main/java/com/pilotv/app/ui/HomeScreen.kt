package com.pilotv.app.ui

import android.app.DownloadManager
import android.content.Context
import android.net.Uri
import android.os.Environment
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExtendedFloatingActionButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.LinkState
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.Project
import com.pilotv.app.data.SessionSummary

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HomeScreen(
    repo: PilotVRepository,
    onOpenSession: (SessionSummary) -> Unit,
    onNewSession: (Project) -> Unit,
    onOpenApprovals: () -> Unit,
) {
    val book by repo.book.collectAsStateWithLifecycle()
    val link by repo.link.collectAsStateWithLifecycle()
    val projects by repo.projects.collectAsStateWithLifecycle()
    val sessions by repo.sessions.collectAsStateWithLifecycle()
    val approvals by repo.approvals.collectAsStateWithLifecycle()
    val context = LocalContext.current
    var selectedProject by remember { mutableStateOf<Project?>(null) }
    var sheet by remember { mutableStateOf(false) }
    var showNewProjectDialog by remember { mutableStateOf(false) }
    var newProjectName by remember { mutableStateOf("") }
    var newProjectPath by remember { mutableStateOf("") }
    var showUpdateDialog by remember { mutableStateOf(false) }
    var updateInfo by remember { mutableStateOf<String?>(null) }
    var isCheckingUpdate by remember { mutableStateOf(false) }
    val active = book.hosts.firstOrNull { it.id == book.activeId }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        floatingActionButton = {
            val project = selectedProject ?: projects.firstOrNull()
            if (project != null) {
                ExtendedFloatingActionButton(
                    onClick = { onNewSession(project) },
                    containerColor = PilotOrange,
                    contentColor = androidx.compose.ui.graphics.Color.White,
                    icon = { Icon(Icons.Filled.Add, null) },
                    text = { Text("新会话") },
                )
            }
        },
        topBar = {
            Column {
                Row(
                    Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 16.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    PilotVMark(compact = true)
                    Spacer(Modifier.weight(1f))
                    Surface(
                        shape = RoundedCornerShape(50),
                        color = MaterialTheme.colorScheme.surface,
                        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                        modifier = Modifier.clickable { sheet = true },
                    ) {
                        Row(Modifier.padding(horizontal = 12.dp, vertical = 7.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                            Icon(Icons.Outlined.Devices, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(15.dp))
                            Text(
                                active?.name ?: "未连接",
                                style = MaterialTheme.typography.labelSmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val dot = when (link.state) {
                                LinkState.ONLINE -> RiskLow
                                LinkState.CONNECTING, LinkState.DEGRADED -> RiskMedium
                                LinkState.OFFLINE -> RiskCritical
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            }
                            Box(Modifier.size(6.dp).background(dot, RoundedCornerShape(50)))
                        }
                    }
                    IconButton(onClick = {
                        isCheckingUpdate = true
                        repo.checkUpdate { result ->
                            updateInfo = result
                            showUpdateDialog = true
                            isCheckingUpdate = false
                        }
                    }) {
                        Icon(Icons.Filled.SystemUpdate, "检查更新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    IconButton(onClick = { repo.refreshAll() }) {
                        Icon(Icons.Filled.Refresh, "刷新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                if (link.state != LinkState.ONLINE && link.detail.isNotBlank()) {
                    Surface(color = RiskMedium.copy(alpha = 0.12f), modifier = Modifier.fillMaxWidth()) {
                        Text(
                            "${link.detail}${if (link.attempts > 0) " · 第 ${link.attempts} 次重连" else ""}",
                            style = MaterialTheme.typography.labelSmall,
                            color = RiskMedium,
                            modifier = Modifier.padding(horizontal = 20.dp, vertical = 7.dp),
                        )
                    }
                }
                if (approvals.isNotEmpty()) {
                    Surface(
                        color = PilotOrange.copy(alpha = 0.12f),
                        modifier = Modifier.fillMaxWidth().clickable(onClick = onOpenApprovals),
                    ) {
                        Row(Modifier.padding(horizontal = 20.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("${approvals.size} 条请求等你授权", style = MaterialTheme.typography.bodySmall, color = PilotOrange, fontWeight = FontWeight.SemiBold)
                            Spacer(Modifier.weight(1f))
                            Text("去处理 →", style = MaterialTheme.typography.labelSmall, color = PilotOrange)
                        }
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (projects.size > 1) {
                LazyRow(
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 20.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(projects) { project ->
                        val selected = (selectedProject ?: projects.firstOrNull())?.path == project.path
                        FilterChip(
                            selected = selected,
                            onClick = {
                                selectedProject = project
                                repo.openProject(project)
                            },
                            label = { Text(project.name, style = MaterialTheme.typography.labelSmall) },
                        )
                    }
                    item {
                        FilterChip(
                            selected = false,
                            onClick = { showNewProjectDialog = true },
                            label = { Text("+ 新建项目", style = MaterialTheme.typography.labelSmall) },
                            leadingIcon = { Icon(Icons.Filled.CreateNewFolder, null, Modifier.size(16.dp)) },
                        )
                    }
                }
            } else {
                // 只有一个项目或没有项目时，也显示新建按钮
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    projects.forEach { project ->
                        val selected = (selectedProject ?: projects.firstOrNull())?.path == project.path
                        FilterChip(
                            selected = selected,
                            onClick = {
                                selectedProject = project
                                repo.openProject(project)
                            },
                            label = { Text(project.name, style = MaterialTheme.typography.labelSmall) },
                        )
                    }
                    FilterChip(
                        selected = false,
                        onClick = { showNewProjectDialog = true },
                        label = { Text("+ 新建项目", style = MaterialTheme.typography.labelSmall) },
                        leadingIcon = { Icon(Icons.Filled.CreateNewFolder, null, Modifier.size(16.dp)) },
                    )
                }
            }

            when {
                active == null -> EmptyState("还没有配对宿主", "去「设置 → 添加宿主」扫码，或在电脑上打开 /pair")
                link.state == LinkState.CONNECTING && sessions.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                }
                sessions.isEmpty() -> EmptyState("这个项目还没有会话", "右下角「新会话」开一个，手机端也能发任务")
                else -> LazyColumn(
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 96.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(sessions, key = { it.id }) { session ->
                        SessionRow(session) { onOpenSession(session) }
                    }
                }
            }
        }
    }

    if (sheet) {
        ModalBottomSheet(
            onDismissRequest = { sheet = false },
            sheetState = rememberModalBottomSheetState(),
            containerColor = MaterialTheme.colorScheme.surface,
        ) {
            HostSwitcher(repo)
        }
    }

    if (showNewProjectDialog) {
        AlertDialog(
            onDismissRequest = { showNewProjectDialog = false },
            title = { Text("新建项目") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    OutlinedTextField(
                        value = newProjectName,
                        onValueChange = { newProjectName = it },
                        label = { Text("项目名称") },
                        placeholder = { Text("例如：我的项目") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                    OutlinedTextField(
                        value = newProjectPath,
                        onValueChange = { newProjectPath = it },
                        label = { Text("项目路径") },
                        placeholder = { Text("例如：/Users/leo/projects/my-project") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        if (newProjectName.isNotBlank() && newProjectPath.isNotBlank()) {
                            repo.createProject(newProjectName, newProjectPath) { result ->
                                result.onSuccess { project ->
                                    selectedProject = project
                                    repo.openProject(project)
                                    newProjectName = ""
                                    newProjectPath = ""
                                    showNewProjectDialog = false
                                }.onFailure { error ->
                                    // 错误处理：显示通知
                                    showNewProjectDialog = false
                                }
                            }
                        }
                    },
                    enabled = newProjectName.isNotBlank() && newProjectPath.isNotBlank(),
                ) {
                    Text("创建")
                }
            },
            dismissButton = {
                TextButton(onClick = { showNewProjectDialog = false }) {
                    Text("取消")
                }
            },
        )
    }

    if (showUpdateDialog) {
        AlertDialog(
            onDismissRequest = { showUpdateDialog = false },
            title = { Text("检查更新") },
            text = {
                Column {
                    if (isCheckingUpdate) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
                            Spacer(Modifier.width(12.dp))
                            Text("正在检查更新...")
                        }
                    } else {
                        Text(updateInfo ?: "未知状态")
                    }
                }
            },
            confirmButton = {
                if (!isCheckingUpdate && updateInfo?.contains("有可用更新") == true) {
                    TextButton(
                        onClick = {
                            // 下载更新
                            val downloadUrl = "${active?.origin ?: ""}/api/update/download"
                            val request = DownloadManager.Request(Uri.parse(downloadUrl))
                                .setTitle("PilotV 更新")
                                .setDescription("正在下载最新版本...")
                                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "pilotv-update.apk")
                            
                            val downloadManager = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                            downloadManager.enqueue(request)
                            
                            showUpdateDialog = false
                        }
                    ) {
                        Text("下载更新")
                    }
                } else {
                    TextButton(onClick = { showUpdateDialog = false }) {
                        Text("关闭")
                    }
                }
            },
            dismissButton = {
                if (!isCheckingUpdate) {
                    TextButton(onClick = { showUpdateDialog = false }) {
                        Text("取消")
                    }
                }
            },
        )
    }
}

@Composable
private fun SessionRow(session: SessionSummary, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(13.dp),
        color = MaterialTheme.colorScheme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(session.title, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(4.dp))
                Text(
                    "${session.projectName} · ${relativeTime(session.updatedAt)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.width(8.dp))
        }
    }
}

@Composable
fun HostSwitcher(repo: PilotVRepository, onAddHost: (() -> Unit)? = null) {
    val book by repo.book.collectAsStateWithLifecycle()
    Column(Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp)) {
        Text("宿主", style = MaterialTheme.typography.titleMedium)
        Spacer(Modifier.height(8.dp))
        book.hosts.forEach { host ->
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = if (host.id == book.activeId) PilotOrange.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp).clickable { repo.setActiveHost(host.id) },
            ) {
                Row(Modifier.padding(horizontal = 14.dp, vertical = 11.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(host.name, style = MaterialTheme.typography.bodyMedium)
                        Text(shortOrigin(host.origin), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (host.id == book.activeId) {
                        Text("当前", style = MaterialTheme.typography.labelSmall, color = PilotOrange)
                    }
                }
            }
        }
        if (onAddHost != null) {
            Spacer(Modifier.height(6.dp))
            TextButton(onClick = onAddHost) { Text("+ 添加宿主") }
        }
        Spacer(Modifier.height(14.dp))
    }
}
