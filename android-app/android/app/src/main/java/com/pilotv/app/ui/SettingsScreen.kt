package com.pilotv.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.BuildConfig
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.Host
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.SettingsSection

@Composable
fun SettingsScreen(repo: PilotVRepository, onAddHost: () -> Unit) {
    val book by repo.book.collectAsStateWithLifecycle()
    val link by repo.link.collectAsStateWithLifecycle()
    var updateText by remember { mutableStateOf("") }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.padding(start = 20.dp, end = 20.dp, top = 14.dp, bottom = 6.dp)) {
                Text("设置", style = MaterialTheme.typography.headlineSmall)
                Text("v${BuildConfig.VERSION_NAME} · 直连你的自托管实例", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("已配对宿主", style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.weight(1f))
                OutlinedButton(onClick = onAddHost) { Text("+ 扫码添加") }
            }

            if (book.hosts.isEmpty()) {
                EmptyState("还没有宿主", "在电脑上打开 PilotV 的 /pair 页面，然后扫码")
            }

            book.hosts.forEach { host ->
                HostCard(
                    host = host,
                    isActive = host.id == book.activeId,
                    linkText = if (host.id == book.activeId) link.detail.ifBlank { link.state.name } else "",
                    onActivate = { repo.setActiveHost(host.id) },
                    onRemove = { repo.unpair(host.id) },
                    onNotifyTasks = { repo.setNotify(host.id, tasks = it) },
                    onNotifyApprovals = { repo.setNotify(host.id, approvals = it) },
                )
            }

            Spacer(Modifier.height(4.dp))
            Panel(Modifier.fillMaxWidth()) {
                Column {
                    Text("宿主更新", style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(4.dp))
                    Text(
                        "客户端不自己改宿主代码。这里查的是宿主已有的 /api/update，应用更新仍在桌面端完成。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Button(onClick = { repo.checkUpdate { updateText = it } }) { Text("检查更新") }
                        if (updateText.isNotBlank()) {
                            Text(updateText, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
            }

            Panel(Modifier.fillMaxWidth()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("这个客户端不做什么", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "· 不做成果标注（需要精确落点，桌面端才是正确工具）\n" +
                            "· 不缓存宿主代码或凭据到云端；换机请重新扫码\n" +
                            "· 高风险授权不在一键按钮里放行，必须回到会话内确认",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            WebSettingsPanel(repo)
            Spacer(Modifier.height(24.dp))
        }
    }
}

private val WEB_SETTINGS = listOf(
    SettingsSection("permissions", "工具权限", "/api/settings/permissions", "允许/拒绝工具调用的全局策略", true),
    SettingsSection("workspace", "通用工作区", "/api/settings/general-workspace", "默认工作目录与通用偏好", true),
    SettingsSection("notifications", "通知偏好", "/api/settings/notification-preferences", "Web 端通知渠道与开关", true),
    SettingsSection("config", "模型与服务配置", "/api/config", "与桌面端设置页同一份配置（改完需重启部分服务）", true),
    SettingsSection("api-keys", "API Keys", "/api/settings/api-keys", "列出/新增/删除 API Key；新增用 POST {\"keyName\":\"…\"}", true, "POST"),
    SettingsSection("credentials", "凭据", "/api/settings/credentials", "新增用 POST {\"credentialName\":…,\"credentialType\":…,\"credentialValue\":…}", true, "POST"),
    SettingsSection("models", "模型目录", "/api/models?includeAuto=true", "当前宿主可用的模型列表"),
    SettingsSection("memory", "记忆概览", "/api/memory/overview", "agent 记忆索引状态"),
    SettingsSection("usage", "用量", "/api/usage", "模型调用统计"),
    SettingsSection("gateway", "网关状态", "/api/gateway/status", "已接入的通道与状态"),
    SettingsSection("update", "更新信息", "/api/update/info", "宿主版本与可用更新"),
)

@Composable
private fun WebSettingsPanel(repo: PilotVRepository) {
    var selected by remember { mutableStateOf<SettingsSection?>(null) }
    var raw by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    Panel(Modifier.fillMaxWidth()) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Web 设置", style = MaterialTheme.typography.titleMedium)
            Text(
                "直接读写桌面端设置页背后的接口。敏感项（API Key / 凭据）在此只做管理，明文不会缓存到手机。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (selected == null) {
                WEB_SETTINGS.forEach { section ->
                    OutlinedButton(onClick = {
                        selected = section
                        raw = ""
                        error = ""
                        scope.launch {
                            busy = true
                            runCatching { repo.loadSettingsJson(section.path) }
                                .onSuccess { raw = it }
                                .onFailure { error = it.message ?: "读取失败" }
                            busy = false
                        }
                    }, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.fillMaxWidth()) {
                            Text(section.title)
                            Text(section.description, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
            } else {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(selected!!.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
                    TextButton(onClick = { selected = null }) { Text("返回") }
                }
                if (busy) Text("读取中…", style = MaterialTheme.typography.labelSmall)
                OutlinedTextField(
                    value = raw,
                    onValueChange = { raw = it },
                    modifier = Modifier.fillMaxWidth().height(260.dp),
                    label = { Text("JSON") },
                    maxLines = 20,
                )
                if (error.isNotBlank()) Text(error, style = MaterialTheme.typography.labelSmall, color = RiskCritical)
                if (selected!!.writable) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = {
                            scope.launch {
                                busy = true
                                runCatching { repo.saveSettingsJson(selected!!.path, raw, selected!!.method) }
                                    .onSuccess { error = "已保存" }
                                    .onFailure { error = it.message ?: "保存失败" }
                                busy = false
                            }
                        }) { Text("保存") }
                        if (selected!!.key in setOf("api-keys", "credentials")) {
                            OutlinedButton(onClick = {
                                error = "删除请在 JSON 中确认对象 id 后，用桌面端设置页操作"
                            }) { Text("删除说明") }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HostCard(
    host: Host,
    isActive: Boolean,
    linkText: String,
    onActivate: () -> Unit,
    onRemove: () -> Unit,
    onNotifyTasks: (Boolean) -> Unit,
    onNotifyApprovals: (Boolean) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = if (isActive) PilotOrange.copy(alpha = 0.08f) else MaterialTheme.colorScheme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(host.name, style = MaterialTheme.typography.titleMedium)
                    Text(shortOrigin(host.origin), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (!isActive) {
                    OutlinedButton(onClick = onActivate) { Text("切到这台") }
                } else {
                    Surface(color = PilotOrange.copy(alpha = 0.16f), shape = RoundedCornerShape(50)) {
                        Text("当前", color = PilotOrange, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp))
                    }
                }
            }
            if (isActive && linkText.isNotBlank()) {
                Spacer(Modifier.height(6.dp))
                Text(linkText, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            host.pinnedSha256?.let { fp ->
                Spacer(Modifier.height(6.dp))
                Text(
                    "指纹 " + CertFingerprint.humanize(fp).take(24) + "…",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.height(10.dp))
            HorizontalDivider(color = MaterialTheme.colorScheme.outline)
            ToggleRow("任务完成提醒", host.notifyTasks, onNotifyTasks)
            ToggleRow("待授权提醒", host.notifyApprovals, onNotifyApprovals)
            Spacer(Modifier.height(6.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                OutlinedButton(onClick = onRemove) { Text("移除这台", color = RiskCritical) }
            }
        }
    }
}

@Composable
private fun ToggleRow(label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = MaterialTheme.typography.bodyMedium)
        Spacer(Modifier.weight(1f))
        Switch(checked = checked, onCheckedChange = onChange)
    }
}
