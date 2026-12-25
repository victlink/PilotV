package com.pilotv.app.ui

import android.content.Intent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.BuildConfig
import com.pilotv.app.data.AndroidUpdate
import com.pilotv.app.data.AndroidUpdateInfo
import com.pilotv.app.data.PilotVRepository

/** 设置页里的「应用更新」卡片：检查版本、下载 APK 并拉起系统安装器。 */
@Composable
fun AppUpdatePanel(repo: PilotVRepository, modifier: Modifier = Modifier) {
    Panel(modifier.fillMaxWidth()) {
        AppUpdateContent(repo)
    }
}

/** Web 模式 / 轻量模式顶栏里的更新弹窗。 */
@Composable
fun AppUpdateDialog(repo: PilotVRepository, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("应用更新") },
        text = { AppUpdateContent(repo) },
        confirmButton = { TextButton(onClick = onDismiss) { Text("关闭") } },
    )
}

@Composable
private fun AppUpdateContent(repo: PilotVRepository) {
    val context = LocalContext.current
    val book by repo.book.collectAsStateWithLifecycle()
    val activeHost = book.hosts.firstOrNull { it.id == book.activeId } ?: book.hosts.firstOrNull()
    var checking by remember { mutableStateOf(false) }
    var info by remember { mutableStateOf<AndroidUpdateInfo?>(null) }
    var error by remember { mutableStateOf("") }
    var downloading by remember { mutableStateOf(false) }
    var progress by remember { mutableStateOf(0f) }
    var progressText by remember { mutableStateOf("") }

    fun check() {
        checking = true
        error = ""
        info = null
        repo.checkUpdate(
            onInfo = { latest ->
                info = latest
                checking = false
            },
            onError = { message ->
                error = message
                checking = false
            },
        )
    }

    fun downloadAndInstall(latest: AndroidUpdateInfo) {
        downloading = true
        error = ""
        progress = 0f
        progressText = "准备下载…"
        repo.downloadUpdate(
            info = latest,
            onProgress = { written, total ->
                progress = if (total > 0) (written.toFloat() / total.toFloat()).coerceIn(0f, 1f) else 0f
                progressText = if (total > 0) "${written / 1024} / ${total / 1024} KB" else "${written / 1024} KB"
            },
            onReady = { apk ->
                downloading = false
                runCatching {
                    context.startActivity(AndroidUpdate.installIntent(context, apk))
                }.onFailure { error = "无法打开系统安装器：${it.message}" }
            },
            onError = { message ->
                downloading = false
                error = message
            },
        )
    }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("当前版本 v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            "在这里检查并安装最新的安卓客户端；完整 Web 模式与浏览器端功能一致，同签名可直接覆盖旧版。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        if (activeHost != null) {
            Spacer(Modifier.height(2.dp))
            Text("升级模式", style = MaterialTheme.typography.titleSmall)
            UpdateModeToggle(
                mode = activeHost.updateMode,
                onSelect = { repo.setUpdateMode(activeHost.id, it) },
            )
            Text(
                if (activeHost.updateMode.equals("manual", ignoreCase = true))
                    "手动模式：只有点「检查更新」才会查询新版本。"
                else
                    "自动模式：连接宿主后自动检查新版本并提醒，点一下即可下载安装。",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = ::check, enabled = !checking && !downloading) {
                if (checking) {
                    CircularProgressIndicator(Modifier.height(16.dp).width(16.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.width(8.dp))
                }
                Text(if (checking) "检查中…" else "检查更新")
            }
            if (info != null && !info!!.hasUpdate) {
                Text("已是最新版本 ${info!!.versionLabel}",
                    style = MaterialTheme.typography.bodySmall,
                    color = RiskLow)
            }
        }
        info?.takeIf { it.hasUpdate }?.let { latest ->
            Spacer(Modifier.height(2.dp))
            Text("发现新版本 ${latest.versionLabel}", style = MaterialTheme.typography.titleSmall, color = PilotOrange)
            if (latest.notes.isNotBlank()) {
                Text(latest.notes, style = MaterialTheme.typography.bodySmall)
            }
            if (downloading) {
                LinearProgressIndicator(progress = { progress }, modifier = Modifier.fillMaxWidth())
                Text(progressText, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                Button(onClick = { downloadAndInstall(latest) }) { Text("更新到最新版本") }
            }
        }
        if (error.isNotBlank()) {
            Text(error, style = MaterialTheme.typography.bodySmall, color = RiskCritical)
        }
    }
}

/** 手动 / 自动 升级模式的二选一切换。 */
@Composable
private fun UpdateModeToggle(mode: String, onSelect: (String) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        UpdateModeOption("手动", mode.equals("manual", ignoreCase = true), Modifier.weight(1f)) { onSelect("manual") }
        UpdateModeOption("自动", !mode.equals("manual", ignoreCase = true), Modifier.weight(1f)) { onSelect("auto") }
    }
}

@Composable
private fun UpdateModeOption(label: String, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Surface(
        modifier = modifier.clickable(onClick = onClick),
        shape = RoundedCornerShape(10.dp),
        color = if (selected) PilotOrange.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceVariant,
        border = BorderStroke(1.dp, if (selected) PilotOrange else MaterialTheme.colorScheme.outline),
    ) {
        Text(
            label,
            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
            textAlign = TextAlign.Center,
            style = MaterialTheme.typography.bodyMedium,
            color = if (selected) PilotOrange else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 供外部在更新完成后触发安装（如手动下载场景）。 */
fun launchApkInstall(context: android.content.Context, apk: java.io.File) {
    context.startActivity(Intent(AndroidUpdate.installIntent(context, apk)))
}
