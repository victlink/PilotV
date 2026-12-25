package com.pilotv.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.Host
import com.pilotv.app.data.PilotVRepository
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

private enum class HostProbeState { PROBING, ONLINE, OFFLINE }

/**
 * 设备选择页。
 *
 * 入口一层直连「当前宿主」的 WebView，所以活动宿主断联时用户会完全看不到其它
 * 已配对宿主。这个页面是原生兜底层：即使所有宿主都不可达，也能正常打开、看到
 * 每台机器的在线状态、切到能连的那台，或者直接扫码新增配对。
 */
@Composable
fun HostPickerScreen(
    repo: PilotVRepository,
    onSelected: () -> Unit,
    onAddHost: () -> Unit,
    notice: String? = null,
) {
    val book by repo.book.collectAsStateWithLifecycle()
    val hosts = book.hosts
    var probes by remember { mutableStateOf<Map<String, HostProbeState>>(emptyMap()) }
    var probeRound by remember { mutableStateOf(0) }
    var switchingId by remember { mutableStateOf<String?>(null) }

    // 进入列表或手动刷新时并行探测每个宿主：WebView 入口选择本身就会按
    // 「IP 字面量优先」逐个试候选地址，这里复用同一套探测避免两处判定不一致。
    LaunchedEffect(hosts.map { it.id to it.candidates }, probeRound) {
        probes = hosts.associate { it.id to HostProbeState.PROBING }
        coroutineScope {
            hosts.forEach { host ->
                launch {
                    val reachable = runCatching { repo.pickWebEndpoint(host) }.getOrNull() != null
                    probes = probes + (host.id to if (reachable) HostProbeState.ONLINE else HostProbeState.OFFLINE)
                }
            }
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp),
    ) {
        Spacer(Modifier.height(24.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            PilotVMark(compact = true)
            Spacer(Modifier.weight(1f))
            OutlinedButton(
                onClick = { probeRound += 1 },
                enabled = switchingId == null,
            ) { Text("重新检测") }
        }
        Spacer(Modifier.height(12.dp))
        Text("选择设备", style = MaterialTheme.typography.headlineSmall)
        Spacer(Modifier.height(6.dp))
        Text(
            notice?.takeIf { it.isNotBlank() }
                ?: "当前设备不可达时也能在这里换一台已配对的宿主，或扫码添加新的宿主。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(16.dp))

        if (hosts.isEmpty()) {
            EmptyState(
                "还没有配对宿主",
                "在电脑上打开 PilotV 的 /pair 页面生成二维码，然后用手机扫码。",
            )
        } else {
            hosts.forEach { host ->
                val hostId = host.id
                HostPickerRow(
                    host = host,
                    active = host.id == book.activeHost()?.id,
                    probe = probes[host.id] ?: HostProbeState.PROBING,
                    switching = switchingId == host.id,
                    enabled = switchingId == null,
                    onClick = {
                        if (switchingId == null) {
                            switchingId = hostId
                            repo.setActiveHost(hostId) {
                                switchingId = null
                                onSelected()
                            }
                        }
                    },
                )
                Spacer(Modifier.height(8.dp))
            }
        }

        Spacer(Modifier.height(8.dp))
        Button(
            onClick = onAddHost,
            enabled = switchingId == null,
            modifier = Modifier.fillMaxWidth(),
        ) { Text("扫码 / 添加宿主") }
        Spacer(Modifier.height(24.dp))
    }
}

@Composable
private fun HostPickerRow(
    host: Host,
    active: Boolean,
    probe: HostProbeState,
    switching: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val (statusColor, statusText) = when (probe) {
        HostProbeState.PROBING -> RiskMedium to "检测中…"
        HostProbeState.ONLINE -> RiskLow to "在线"
        HostProbeState.OFFLINE -> RiskCritical to "离线"
    }
    val displayName = host.name.ifBlank {
        host.serverName.ifBlank { shortOrigin(host.origin) }
    }

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = enabled) { onClick() },
        shape = RoundedCornerShape(14.dp),
        color = if (active) PilotOrange.copy(alpha = 0.08f) else MaterialTheme.colorScheme.surface,
        border = BorderStroke(
            1.dp,
            if (active) PilotOrange.copy(alpha = 0.45f) else MaterialTheme.colorScheme.outline,
        ),
    ) {
        Row(
            Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        displayName,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (active) {
                        Surface(
                            color = PilotOrange.copy(alpha = 0.16f),
                            shape = RoundedCornerShape(50),
                        ) {
                            Text(
                                "当前",
                                color = PilotOrange,
                                style = MaterialTheme.typography.labelSmall,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                            )
                        }
                    }
                }
                Text(
                    shortOrigin(host.origin),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (host.deviceOrigin.isNotBlank()) {
                    Text(
                        "设备 ${shortOrigin(host.deviceOrigin)}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Column(horizontalAlignment = Alignment.End) {
                if (probe == HostProbeState.PROBING) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.5.dp)
                        Text(
                            statusText,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                } else {
                    StatusDot(statusColor, statusText)
                }
                if (switching) {
                    Text(
                        "正在切换…",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}
