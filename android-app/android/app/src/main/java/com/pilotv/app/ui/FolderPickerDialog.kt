package com.pilotv.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.pilotv.app.data.DirectoryEntry
import com.pilotv.app.data.PilotVRepository
import kotlinx.coroutines.launch

/**
 * 宿主目录选择器：浏览电脑上的目录、进入子目录、新建文件夹，或直接粘贴路径跳转。
 *
 * 项目工作区位于配对宿主（电脑）上，所以这里浏览的是宿主文件系统（复用 Web 端
 * /api/browse-filesystem 与 /api/create-folder），平板上也能远程点选与新建。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FolderPickerDialog(
    repo: PilotVRepository,
    initialPath: String? = null,
    onDismiss: () -> Unit,
    onPicked: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var requestPath by remember { mutableStateOf(initialPath.orEmpty()) }
    var currentPath by remember { mutableStateOf("") }
    var pathInput by remember { mutableStateOf(initialPath.orEmpty()) }
    var entries by remember { mutableStateOf<List<DirectoryEntry>>(emptyList()) }
    var rootsPath by remember { mutableStateOf<String?>(null) }
    var showHidden by remember { mutableStateOf(false) }
    var reloadTick by remember { mutableIntStateOf(0) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    var showCreateFolder by remember { mutableStateOf(false) }
    var newFolderName by remember { mutableStateOf("") }
    var createError by remember { mutableStateOf<String?>(null) }
    var creating by remember { mutableStateOf(false) }

    LaunchedEffect(requestPath, showHidden, reloadTick) {
        loading = true
        error = null
        runCatching { repo.browseDirectories(requestPath.ifBlank { null }, showHidden) }
            .onSuccess { listing ->
                currentPath = listing.path
                entries = listing.entries
                rootsPath = listing.rootsPath
            }
            .onFailure { error = it.message ?: "读取目录失败" }
        loading = false
    }

    LaunchedEffect(currentPath) {
        if (currentPath.isNotBlank()) pathInput = currentPath
    }

    // Windows 上 path="/" 是虚拟盘符列表，不能在 "/" 下建文件夹
    val isDriveRootList = currentPath == "/" && rootsPath == "/"

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("选择项目目录") },
        text = {
            Column(Modifier.fillMaxWidth().heightIn(max = 440.dp)) {
                OutlinedTextField(
                    value = pathInput,
                    onValueChange = { pathInput = it },
                    label = { Text("目录路径（可粘贴完整路径）") },
                    modifier = Modifier.fillMaxWidth(),
                    singleLine = true,
                    trailingIcon = {
                        IconButton(onClick = { requestPath = pathInput.trim() }) {
                            Icon(Icons.AutoMirrored.Filled.ArrowForward, "前往")
                        }
                    },
                )
                Spacer(Modifier.height(8.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    IconButton(
                        onClick = { parentOf(currentPath)?.let { requestPath = it } },
                        enabled = currentPath.isNotBlank() && !isDriveRootList,
                    ) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, "上级目录")
                    }
                    TextButton(
                        onClick = { showCreateFolder = true },
                        enabled = !loading && currentPath.isNotBlank() && !isDriveRootList,
                    ) {
                        Icon(Icons.Filled.CreateNewFolder, null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("新建文件夹", style = MaterialTheme.typography.labelSmall)
                    }
                    Spacer(Modifier.weight(1f))
                    if (rootsPath != null) {
                        TextButton(onClick = { requestPath = rootsPath!! }) {
                            Text("盘符/根目录", style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    TextButton(onClick = { showHidden = !showHidden }) {
                        Text(if (showHidden) "隐藏✓" else "隐藏", style = MaterialTheme.typography.labelSmall)
                    }
                    IconButton(onClick = { reloadTick++ }) {
                        Icon(Icons.Filled.Refresh, "刷新")
                    }
                }
                HorizontalDivider(color = MaterialTheme.colorScheme.outline)
                if (error != null) {
                    Text(
                        error!!,
                        style = MaterialTheme.typography.labelSmall,
                        color = RiskCritical,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                }
                if (loading) {
                    Row(Modifier.fillMaxWidth().padding(vertical = 24.dp), horizontalArrangement = Arrangement.Center) {
                        CircularProgressIndicator(Modifier.size(22.dp), strokeWidth = 2.dp)
                    }
                } else {
                    LazyColumn(Modifier.fillMaxWidth().weight(1f)) {
                        items(entries, key = { it.path }) { entry ->
                            Surface(
                                shape = RoundedCornerShape(8.dp),
                                modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp).clickable {
                                    requestPath = entry.path
                                },
                            ) {
                                Row(
                                    Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(
                                        if (entry.type == "drive") Icons.Outlined.Storage else Icons.Outlined.Folder,
                                        null,
                                        modifier = Modifier.size(18.dp),
                                        tint = PilotOrange,
                                    )
                                    Column(Modifier.weight(1f)) {
                                        Text(
                                            entry.name,
                                            style = MaterialTheme.typography.bodySmall,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            entry.path,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                        if (entries.isEmpty()) {
                            item {
                                Text(
                                    "这个目录下没有子目录",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(vertical = 18.dp),
                                )
                            }
                        }
                    }
                }
                if (currentPath.isNotBlank()) {
                    Text(
                        "当前目录：$currentPath",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = currentPath.isNotBlank() && !loading,
                onClick = { onPicked(currentPath) },
            ) { Text("选择此目录") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )

    if (showCreateFolder) {
        AlertDialog(
            onDismissRequest = { if (!creating) showCreateFolder = false },
            title = { Text("新建文件夹") },
            text = {
                Column {
                    Text(
                        "位置：${currentPath.ifBlank { "/" }}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = newFolderName,
                        onValueChange = { newFolderName = it },
                        label = { Text("文件夹名") },
                        placeholder = { Text("例如：my-project") },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                    )
                    if (createError != null) {
                        Spacer(Modifier.height(6.dp))
                        Text(createError!!, style = MaterialTheme.typography.labelSmall, color = RiskCritical)
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = newFolderName.isNotBlank() && !creating,
                    onClick = {
                        creating = true
                        createError = null
                        scope.launch {
                            val target = joinPath(currentPath, newFolderName.trim())
                            runCatching { repo.createFolder(target) }
                                .onSuccess { created ->
                                    showCreateFolder = false
                                    newFolderName = ""
                                    requestPath = created
                                }
                                .onFailure { createError = it.message ?: "新建文件夹失败" }
                            creating = false
                        }
                    },
                ) { Text(if (creating) "创建中…" else "创建") }
            },
            dismissButton = {
                TextButton(onClick = { showCreateFolder = false }, enabled = !creating) { Text("取消") }
            },
        )
    }
}

/** 计算上级目录；Windows 盘符根（C:\）回到虚拟盘符列表 "/" 。 */
private fun parentOf(path: String): String? {
    val trimmed = path.trimEnd('/', '\\')
    if (trimmed.isEmpty()) return null
    if (trimmed.length == 2 && trimmed[1] == ':') return "/"
    val idx = maxOf(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (idx <= 0) return "/"
    return trimmed.substring(0, idx).let { if (it.endsWith(":")) "$it\\" else it }
}

private fun joinPath(parent: String, name: String): String =
    if (parent.endsWith('/') || parent.endsWith('\\')) parent + name
    else parent + (if (parent.contains('\\')) "\\" else "/") + name
