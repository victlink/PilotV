package com.pilotv.app.ui

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.ApiException
import com.pilotv.app.data.Host
import com.pilotv.app.data.HttpClients
import com.pilotv.app.data.LinkState
import com.pilotv.app.data.PilotVRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.io.File

/**
 * 完整 Web 模式：直接承载宿主的权威 Web UI（会话、授权、语音房间舞台、
 * OBS 输出、成果标注、全部设置页），从而与 Web 端功能 100% 一致。
 *
 * 原生能力继续保留：扫码配对、证书钉扎、多宿主切换、前台服务保活与通知。
 * 原生 Compose 的轻量页仍可从导航进入，方便无网络重页面时快速处理审批。
 */
@Composable
fun WebScreen(repo: PilotVRepository, onLightMode: () -> Unit) {
    val book by repo.book.collectAsStateWithLifecycle()
    val link by repo.link.collectAsStateWithLifecycle()
    val host = book.hosts.firstOrNull { it.id == book.activeId }
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var reloadKey by remember { mutableStateOf(0) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var cleanupWebView by remember { mutableStateOf<(() -> Unit)?>(null) }
    var pendingPermission by remember { mutableStateOf<PermissionRequest?>(null) }
    var pendingFileChooser by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    var showUpdateDialog by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { results ->
        pendingPermission?.let { request ->
            val granted = request.resources.filter { res ->
                val permission = when (res) {
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
                    else -> null
                }
                permission == null || results[permission] == true
            }
            if (granted.isNotEmpty()) request.grant(granted.toTypedArray()) else request.deny()
        }
        pendingPermission = null
    }
    // Web 端有批量导入/多附件选择，必须用 OpenMultipleDocuments 而不是单文件 GetContent。
    val fileLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        pendingFileChooser?.onReceiveValue(uris.toTypedArray())
        pendingFileChooser = null
    }

    fun requestAndroidPermission(request: PermissionRequest, permissions: Array<String>) {
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(context, it) != android.content.pm.PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) request.grant(request.resources)
        else {
            pendingPermission = request
            permissionLauncher.launch(missing.toTypedArray())
        }
    }

    fun openFileChooser(callback: ValueCallback<Array<Uri>>) {
        pendingFileChooser = callback
        runCatching { fileLauncher.launch(arrayOf("*/*")) }.onFailure {
            callback.onReceiveValue(emptyArray())
            pendingFileChooser = null
        }
    }

    fun download(url: String, disposition: String?, mimeType: String?) {
        if (host == null) return
        scope.launch {
            runCatching {
                val name = downloadWithAuth(context, host, url, disposition, mimeType)
                Toast.makeText(context, "已下载：$name", Toast.LENGTH_SHORT).show()
            }.onFailure { error ->
                Toast.makeText(context, "下载失败：${error.message ?: "未知错误"}", Toast.LENGTH_LONG).show()
            }
        }
    }

    BackHandler {
        if (webViewRef?.canGoBack() == true) webViewRef?.goBack() else onLightMode()
    }

    if (host == null) {
        EmptyState("还没有配对宿主", "在电脑上打开 /pair 页面，然后扫码")
        return
    }

    Column(Modifier.fillMaxSize()) {
        Surface(color = MaterialTheme.colorScheme.surface) {
            Row(
                Modifier.fillMaxSize().padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(Icons.Outlined.Devices, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.size(6.dp))
                Text(
                    host.name,
                    style = MaterialTheme.typography.labelSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (link.state == LinkState.ONLINE) {
                    Text("在线", style = MaterialTheme.typography.labelSmall, color = RiskLow)
                }
                IconButton(onClick = { reloadKey += 1 }) {
                    Icon(Icons.Filled.Refresh, "刷新网页", Modifier.size(18.dp))
                }
                TextButton(onClick = { showUpdateDialog = true }) { Text("更新") }
                TextButton(onClick = onLightMode) { Text("轻量模式") }
            }
        }
        if (showUpdateDialog) AppUpdateDialog(repo, onDismiss = { showUpdateDialog = false })
        val url = WebRuntime.entryUrl(host)
        androidx.compose.runtime.key(host.id, reloadKey) {
            AndroidView(
                modifier = Modifier.fillMaxSize().weight(1f),
                factory = { context ->
                    WebView(context).apply {
                        cleanupWebView = WebRuntime.configure(
                            webView = this,
                            host = host,
                            callbacks = WebRuntime.Callbacks(
                                onAndroidPermission = { request, permissions ->
                                    requestAndroidPermission(request, permissions)
                                },
                                onFileChooser = { callback -> openFileChooser(callback) },
                                onDownload = { downloadUrl, disposition, mimeType ->
                                    download(downloadUrl, disposition, mimeType)
                                },
                            ),
                        )
                        webViewRef = this
                        loadUrl(url)
                    }
                },
                update = { webView ->
                    if (webView.url.isNullOrBlank()) webView.loadUrl(url)
                },
                onRelease = { webView ->
                    cleanupWebView?.invoke()
                    cleanupWebView = null
                    if (webViewRef === webView) webViewRef = null
                    webView.destroy()
                },
            )
        }
    }
}

/** WebView 的下载请求没有原生 Cookie，用配对令牌 + 设备路由头补齐后写入 Download/PilotV。 */
private suspend fun downloadWithAuth(
    context: Context,
    host: Host,
    url: String,
    disposition: String?,
    mimeType: String?,
): String = withContext(Dispatchers.IO) {
    val full = if (url.startsWith("http://", true) || url.startsWith("https://", true)) {
        url
    } else {
        host.origin.trimEnd('/') + if (url.startsWith("/")) url else "/$url"
    }
    val endpoint = host.candidates.firstOrNull { it.origin == host.origin } ?: host.candidates.first()
    val client = HttpClients.build(endpoint.origin, endpoint.pinnedSha256)
    val request = Request.Builder().url(full)
        .header("Authorization", "Bearer ${host.token}")
        .header("Accept", "*/*")
        .apply {
            if (host.deviceOrigin.isNotBlank()) header("X-PilotV-Device", host.deviceOrigin)
        }
        .get()
        .build()
    client.newCall(request).execute().use { response ->
        if (!response.isSuccessful) throw ApiException("下载失败（HTTP ${response.code}）", response.code)
        val bytes = response.body?.bytes() ?: throw ApiException("文件内容为空")
        val name = guessDownloadName(disposition, full)
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream")
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/PilotV")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw ApiException("无法创建下载文件")
            context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
            values.clear()
            values.put(MediaStore.Downloads.IS_PENDING, 0)
            context.contentResolver.update(uri, values, null, null)
        } else {
            val dir = File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "PilotV")
            dir.mkdirs()
            File(dir, name).writeBytes(bytes)
        }
        name
    }
}

private fun guessDownloadName(disposition: String?, url: String): String {
    val match = Regex("""filename\*?=(?:UTF-8'')?"?([^";]+)"?""", RegexOption.IGNORE_CASE)
        .find(disposition.orEmpty())
    val raw = match?.groupValues?.getOrNull(1)?.trim().orEmpty()
        .ifBlank { Uri.parse(url).lastPathSegment.orEmpty() }
    return raw.ifBlank { "pilotv-download" }.replace(Regex("""[\\/:*?"<>|]"""), "_").take(120)
}
