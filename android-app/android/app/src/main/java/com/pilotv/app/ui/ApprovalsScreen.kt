package com.pilotv.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.ApprovalRequest
import com.pilotv.app.data.PilotVRepository

/**
 * 授权中心。
 *
 * 这是手机端最值钱的页面：agent 半夜要跑一条命令，人不用爬回电脑。
 * 但高风险不能在这里放行 —— 服务端会 409，客户端也必须提前说清楚，
 * 而不是让人点了「允许」再看到一句看不懂的报错。
 */
@Composable
fun ApprovalsScreen(repo: PilotVRepository) {
    val approvals by repo.approvals.collectAsStateWithLifecycle()
    val busy by repo.busy.collectAsStateWithLifecycle()

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Row(
                Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, top = 14.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("待授权", style = MaterialTheme.typography.headlineSmall)
                    Text(
                        if (approvals.isEmpty()) "没有待处理请求" else "${approvals.size} 条等待你决定",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(onClick = { repo.refreshApprovals() }) {
                    Icon(Icons.Filled.Refresh, "刷新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        },
    ) { padding ->
        if (approvals.isEmpty()) {
            Column(Modifier.fillMaxSize().padding(padding)) {
                EmptyState("干净", "agent 现在不需要你做什么。有请求时会弹通知。")
            }
            return@Scaffold
        }
        LazyColumn(
            Modifier.fillMaxSize().padding(padding),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(approvals, key = { it.id }) { request ->
                ApprovalCard(request, busy) { allow ->
                    repo.decide(request, allow)
                }
            }
        }
    }
}

@Composable
private fun ApprovalCard(request: ApprovalRequest, busy: Boolean, onDecide: (Boolean) -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = MaterialTheme.colorScheme.surface,
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(request.toolName, style = MaterialTheme.typography.titleMedium, fontFamily = FontFamily.Monospace)
                Spacer(Modifier.weight(1f))
                RiskChip(request.risk)
            }
            Spacer(Modifier.height(6.dp))
            Text(request.summary, style = MaterialTheme.typography.bodyMedium)
            if (request.projectName != null) {
                Text(request.projectName, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            request.payloadPreview?.takeIf { it.isNotBlank() }?.let {
                Spacer(Modifier.height(8.dp))
                Text(
                    it.take(400),
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(8.dp),
                )
            }
            Spacer(Modifier.height(12.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Button(onClick = { onDecide(true) }, enabled = !busy, modifier = Modifier.weight(1f)) {
                    Text(if (request.risk.requiresSourceSession) "在会话内确认" else "允许")
                }
                OutlinedButton(onClick = { onDecide(false) }, enabled = !busy, modifier = Modifier.weight(1f)) {
                    Text("拒绝")
                }
            }
            if (request.risk.requiresSourceSession) {
                Spacer(Modifier.height(8.dp))
                Text(
                    "高风险请求不能在这里一键放行：点「在会话内确认」会走原生授权通道，保留上下文与审计。",
                    style = MaterialTheme.typography.labelSmall,
                    color = RiskMedium,
                )
            }
        }
    }
}
