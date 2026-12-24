package com.pilotv.app.ui

import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.LinkState
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.Project
import com.pilotv.app.data.SessionSummary

/**
 * WorkBuddy 风格的全局左侧栏：项目目录 + 会话目录常驻，随时可收起。
 * 收起后底栏只留「会话 / 成果 / 房间 / 设置」四个导航入口，内容区全宽。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkSidebar(
    repo: PilotVRepository,
    onClose: () -> Unit,
    onOpenSession: (SessionSummary) -> Unit,
    onNewSession: (Project?) -> Unit,
    onOpenApprovals: () -> Unit,
    onOpenWeb: () -> Unit,
    onAddHost: () -> Unit = {},
    approvalCount: Int = 0,
) {
    val book by repo.book.collectAsStateWithLifecycle()
    val link by repo.link.collectAsStateWithLifecycle()
    val projects by repo.projects.collectAsStateWithLifecycle()
    val selected by repo.selectedProject.collectAsStateWithLifecycle()
    val sessions by repo.sessions.collectAsStateWithLifecycle()
    val active = book.hosts.firstOrNull { it.id == book.activeId }
    var hostSheet by remember { mutableStateOf(false) }
    var newProjectDialog by remember { mutableStateOf(false) }
    var projectPath by remember { mutableStateOf("") }
    var showFolderPicker by remember { mutableStateOf(false) }
    var createError by remember { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surface)) {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 6.dp, top = 14.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PilotVMark(compact = true)
            Spacer(Modifier.weight(1f))
            IconButton(onClick = onClose) {
                Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "收起侧栏")
            }
        }

        // 宿主/连接状态：跟 HomeScreen 的切换器是同一套
        Surface(
            shape = RoundedCornerShape(10.dp),
            color = MaterialTheme.colorScheme.surfaceVariant,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp).clickable { hostSheet = true },
        ) {
            Row(
                Modifier.padding(horizontal = 10.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Devices, null, modifier = Modifier.size(15.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Column(Modifier.weight(1f)) {
                    Text(
                        active?.name ?: "未连接宿主",
                        style = MaterialTheme.typography.labelMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (link.state != LinkState.ONLINE && link.detail.isNotBlank()) {
                        Text(link.detail, style = MaterialTheme.typography.labelSmall, color = RiskMedium, maxLines = 1)
                    }
                }
                val dot = when (link.state) {
                    LinkState.ONLINE -> RiskLow
                    LinkState.CONNECTING, LinkState.DEGRADED -> RiskMedium
                    LinkState.OFFLINE -> RiskCritical
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                }
                Box(Modifier.size(6.dp).background(dot, RoundedCornerShape(50)))
            }
        }
        HorizontalDivider(Modifier.padding(top = 10.dp), color = MaterialTheme.colorScheme.outline)

        LazyColumn(
            Modifier.fillMaxSize().weight(1f),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 10.dp, vertical = 8.dp),
        ) {
            item {
                SectionHeader(
                    title = "项目",
                    action = "+ 新建",
                    onAction = { newProjectDialog = true },
                )
                Spacer(Modifier.height(4.dp))
            }
            items(projects, key = { "p-${it.path}" }) { project ->
                val isSelected = selected?.path == project.path
                SidebarRow(
                    icon = Icons.Outlined.Folder,
                    label = project.name,
                    sub = if (project.sessionCount > 0) "${project.sessionCount} 个会话" else null,
                    selected = isSelected,
                    onClick = { repo.openProject(project) },
                )
            }
            if (projects.isEmpty()) {
                item {
                    Text("还没有项目", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(12.dp))
                }
            }
            item {
                Spacer(Modifier.height(12.dp))
                SectionHeader(
                    title = "会话",
                    action = "+ 新会话",
                    onAction = { onNewSession(selected ?: projects.firstOrNull()) },
                )
                Spacer(Modifier.height(4.dp))
            }
            items(sessions, key = { "s-${it.id}" }) { session ->
                SidebarRow(
                    icon = Icons.Filled.Forum,
                    label = session.title,
                    sub = relativeTime(session.updatedAt),
                    selected = false,
                    onClick = { onOpenSession(session) },
                )
            }
            if (sessions.isEmpty()) {
                item {
                    Text("这个项目还没有会话", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(12.dp))
                }
            }
        }

        HorizontalDivider(color = MaterialTheme.colorScheme.outline)
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            TextButton(onClick = onOpenApprovals) {
                Icon(Icons.Outlined.CheckCircle, null, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(4.dp))
                Text(if (approvalCount > 0) "授权 $approvalCount" else "授权", style = MaterialTheme.typography.labelSmall)
            }
            TextButton(onClick = onOpenWeb) {
                Icon(Icons.Outlined.Language, null, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(4.dp))
                Text("网页", style = MaterialTheme.typography.labelSmall)
            }
        }
    }

    if (hostSheet) {
        ModalBottomSheet(
            onDismissRequest = { hostSheet = false },
            sheetState = rememberModalBottomSheetState(),
            containerColor = MaterialTheme.colorScheme.surface,
        ) { HostSwitcher(repo, onAddHost = { hostSheet = false; onAddHost() }) }
    }

    if (newProjectDialog) {
        AlertDialog(
            onDismissRequest = { newProjectDialog = false },
            title = { Text("新建项目") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "选择电脑上的目录作为工作区，或新建文件夹；也可以直接粘贴路径（不存在时会自动创建）。项目名默认取目录名。",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedTextField(
                        value = projectPath,
                        onValueChange = { projectPath = it },
                        label = { Text("项目目录") },
                        placeholder = { Text("例如：C:\\Users\\leo\\projects\\my-project") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        trailingIcon = {
                            IconButton(onClick = { showFolderPicker = true }) {
                                Icon(Icons.Filled.CreateNewFolder, "浏览目录")
                            }
                        },
                    )
                    TextButton(onClick = { showFolderPicker = true }) {
                        Icon(Icons.Outlined.Folder, null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("从目录中选择 / 新建文件夹")
                    }
                    if (createError != null) {
                        Text(createError!!, style = MaterialTheme.typography.labelSmall, color = RiskCritical)
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = projectPath.isNotBlank(),
                    onClick = {
                        val path = projectPath.trim().trimEnd('/', '\\')
                        if (path.isNotBlank()) {
                            createError = null
                            repo.createWorkspace("new", path) { result ->
                                result.onSuccess { newProjectDialog = false; projectPath = ""; createError = null }
                                    .onFailure { createError = it.message ?: "创建项目失败" }
                            }
                        }
                    },
                ) { Text("创建") }
            },
            dismissButton = { TextButton(onClick = { newProjectDialog = false }) { Text("取消") } },
        )
    }

    if (showFolderPicker) {
        FolderPickerDialog(
            repo = repo,
            initialPath = projectPath.ifBlank { selected?.path },
            onDismiss = { showFolderPicker = false },
            onPicked = { path ->
                projectPath = path
                createError = null
                showFolderPicker = false
            },
        )
    }
}

@Composable
private fun SectionHeader(title: String, action: String, onAction: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, fontWeight = FontWeight.SemiBold)
        Spacer(Modifier.weight(1f))
        TextButton(onClick = onAction) {
            Icon(Icons.Filled.Add, null, modifier = Modifier.size(13.dp))
            Spacer(Modifier.width(3.dp))
            Text(action, style = MaterialTheme.typography.labelSmall)
        }
    }
}

@Composable
private fun SidebarRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    sub: String?,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (selected) PilotOrange.copy(alpha = 0.13f) else androidx.compose.ui.graphics.Color.Transparent,
        border = if (selected) BorderStroke(1.dp, PilotOrange.copy(alpha = 0.4f)) else null,
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp).clickable(onClick = onClick),
    ) {
        Row(
            Modifier.padding(horizontal = 10.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(9.dp),
        ) {
            Icon(icon, null, modifier = Modifier.size(16.dp), tint = if (selected) PilotOrange else MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f)) {
                Text(
                    label,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (selected) PilotOrange else MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (sub != null) {
                    Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                }
            }
        }
    }
}
