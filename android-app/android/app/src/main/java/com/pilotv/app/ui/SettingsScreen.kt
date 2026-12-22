package com.pilotv.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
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
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.BuildConfig
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.Host
import com.pilotv.app.data.PilotVRepository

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
            Spacer(Modifier.height(24.dp))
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
