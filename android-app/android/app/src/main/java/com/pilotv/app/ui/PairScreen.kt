package com.pilotv.app.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.unit.dp
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.PairPayload
import com.pilotv.app.data.PairUriParser
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.selectReachableEntry
import kotlinx.coroutines.launch

/**
 * 配对：扫码是主路径，粘贴/手输是兜底。
 *
 * 两种兜底都必须有：手机相机坏了、电脑上二维码被截胡、或者只有一根数据线 ——
 * 这些场景下「只能扫码」等于不能用。
 */
@Composable
fun PairScreen(
    repo: PilotVRepository,
    deviceName: String,
    onPaired: () -> Unit,
    onCancel: (() -> Unit)? = null,
    initialLink: String? = null,
    onInitialLinkConsumed: () -> Unit = {},
) {
    var tab by remember { mutableStateOf(0) }
    var manual by remember { mutableStateOf("") }
    var pasted by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var pending by remember { mutableStateOf<PendingPair?>(null) }
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current

    /** 返回 true 表示已经开始握手（扫码那边就该停下），false 表示这条内容不能用。 */
    fun begin(payload: PairPayload): Boolean {
        error = null
        if (!payload.isComplete) {
            error = "连接串不完整：需要地址、6 位码和密钥"
            return false
        }
        scope.launch {
            busy = true
            // 逐个试二维码里的全部入口，用第一个探到证书的 —— 与 performPair 一致。
            // 不能只探主入口 h：手机不在 Tailscale / 不同网络时 h 必然不通，而备用
            // 入口 a（公网隧道）通常可达，只探 h 会让用户卡在「读不到服务器证书」。
            val chosen = selectReachableEntry(payload.candidates) { repo.probe(it) }
            busy = false
            if (chosen == null) {
                error = "读不到服务器证书：二维码里的全部入口（${payload.candidates.size} 个）都连不上。" +
                    "请确认手机能访问其中至少一个，或用公网入口打开配对页。"
                return@launch
            }
            pending = PendingPair(payload, chosen.second, chosen.first)
        }
        return true
    }

    fun confirm(payload: PairPayload) {
        scope.launch {
            busy = true
            runCatching { repo.pair(payload, deviceName) }
                .onSuccess { onPaired() }
                .onFailure { error = it.message ?: "配对失败" }
            busy = false
            pending = null
        }
    }

    // 从 pilotv:// 链接进来：填进「粘贴」页并直接开始，用户只需要点一次「信任并连接」。
    LaunchedEffect(initialLink) {
        val link = initialLink?.takeIf { it.isNotBlank() } ?: return@LaunchedEffect
        pasted = link
        val parsed = PairUriParser.parse(link)
        if (parsed != null) {
            tab = 1
            begin(parsed)
        } else {
            tab = 1
            error = "这条链接不是有效的配对连接串"
        }
        onInitialLinkConsumed()
    }

    Column(Modifier.fillMaxSize().padding(horizontal = 20.dp)) {
        Spacer(Modifier.height(24.dp))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            PilotVMark()
            Spacer(Modifier.weight(1f))
            if (onCancel != null) TextButton(onClick = onCancel) { Text("取消") }
        }
        Spacer(Modifier.height(6.dp))
        Text(
            "扫码连接你的 PilotV 宿主：桌面浏览器打开 /pair 生成二维码，5 分钟内有效。",
            style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
            color = androidx.compose.material3.MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(18.dp))

        TabRow(selectedTabIndex = tab, containerColor = androidx.compose.material3.MaterialTheme.colorScheme.surface) {
            Tab(selected = tab == 0, onClick = { tab = 0 }, text = { Text("扫码") }, icon = { Icon(Icons.Outlined.QrCodeScanner, null) })
            Tab(selected = tab == 1, onClick = { tab = 1 }, text = { Text("粘贴") }, icon = { Icon(Icons.Outlined.ContentPaste, null) })
            Tab(selected = tab == 2, onClick = { tab = 2 }, text = { Text("手输") })
        }

        Spacer(Modifier.height(14.dp))
        when (tab) {
            0 -> Box(Modifier.weight(1f)) {
                QrScanner(
                    onDecoded = { text ->
                        val payload = PairUriParser.parse(text)
                        if (payload == null) {
                            error = "这不是 PilotV 的配对二维码，请对着电脑上「设置 → 关于」里的那张"
                            false
                        } else {
                            begin(payload)
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            1 -> Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = pasted,
                    onValueChange = { pasted = it },
                    label = { Text("粘贴连接串（pilotv://pair?…）") },
                    minLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(
                        onClick = { clipboard.getText()?.text?.let { pasted = it } },
                        modifier = Modifier.weight(1f),
                    ) { Text("从剪贴板读取") }
                    Button(
                        onClick = {
                            PairUriParser.parse(pasted)?.let(::begin) ?: run { error = "解析不出连接串" }
                        },
                        modifier = Modifier.weight(1f),
                    ) { Text("解析并连接") }
                }
            }
            else -> Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = manual,
                    onValueChange = { manual = it },
                    label = { Text("三行：地址 / 6 位码 / 密钥") },
                    placeholder = { Text("https://192.168.1.24:5186\nK7M2QP\n<密钥>") },
                    minLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                )
                Button(
                    onClick = {
                        PairUriParser.parseManual(manual)?.let(::begin) ?: run { error = "三行都要填：地址、码、密钥" }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("连接") }
            }
        }

        error?.let {
            Spacer(Modifier.height(10.dp))
            Text(it, color = androidx.compose.material3.MaterialTheme.colorScheme.error, style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
        }
        if (busy) {
            Row(Modifier.fillMaxWidth().padding(vertical = 14.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Text("正在与宿主握手…", style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
            }
        }
        Spacer(Modifier.height(18.dp))
    }

    val confirmPair = pending
    if (confirmPair != null) {
        val (payload, fingerprint, origin) = confirmPair
        AlertDialog(
            onDismissRequest = { pending = null },
            title = { Text("确认这台服务器") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(shortOrigin(origin), style = androidx.compose.material3.MaterialTheme.typography.titleMedium)
                    if (fingerprint != null) {
                        Text("证书指纹（SHA-256）", style = androidx.compose.material3.MaterialTheme.typography.labelSmall)
                        Text(
                            CertFingerprint.humanize(fingerprint),
                            style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                            modifier = Modifier
                                .background(androidx.compose.material3.MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(8.dp))
                                .padding(10.dp),
                        )
                        Text(
                            "和电脑上 make_tls_cert 输出的指纹核对一致再继续。之后这台机器的证书一旦变化，客户端会断开而不是自动接受。",
                            style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                            color = androidx.compose.material3.MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    } else if (origin.startsWith("https://", true)) {
                        Text(
                            "此入口使用受信任的公共证书（HTTPS），无需核对指纹，点「信任并连接」即可。",
                            style = androidx.compose.material3.MaterialTheme.typography.bodySmall,
                        )
                    } else {
                        Text("这是明文 HTTP 入口，链路上没有加密。只在完全可信的局域网里用。", style = androidx.compose.material3.MaterialTheme.typography.bodySmall)
                    }
                }
            },
            confirmButton = { Button(onClick = { confirm(payload) }) { Text("信任并连接") } },
            dismissButton = { TextButton(onClick = { pending = null }) { Text("取消") } },
        )
    }
}

/**
 * 扫码后准备展示「确认指纹」对话框时暂存的中间态：选中的入口 + 它的指纹策略。
 * 选中的不一定是主入口 h —— 手机连不上 h 时会回退到备用入口 a，这里记的是真正
 * 要连的那个，对话框标题和指纹都要和它一致。
 */
private data class PendingPair(
    val payload: PairPayload,
    val fingerprint: String?,
    val origin: String,
)
