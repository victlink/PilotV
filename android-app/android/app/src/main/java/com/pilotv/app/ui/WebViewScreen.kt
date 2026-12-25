package com.pilotv.app.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.SslErrorHandler
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.pilotv.app.MainActivity
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.Host
import com.pilotv.app.data.HostEndpoint
import com.pilotv.app.data.PilotVRepository
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.security.cert.X509Certificate
import java.util.Date

/**
 * 与 Web 端完全一致的入口：直接加载宿主 5186 网关提供的官方 UI。
 *
 * 原生壳只负责四件事：
 * 1. 配对得到的 host.origin / token -> 注入官方 UI 的 localStorage；
 * 2. 沿用 PinnedTrust 的「首次信任 + SHA-256 指纹固定」校验 WebView 的 TLS；
 * 3. 文件选择 / 摄像头 / 麦克风 / 下载等 WebChrome 能力；
 * 4. 通知仍由 PilotVApp 的 EventService 在后台独立维持。
 *
 * 不额外叠加任何悬浮按钮或自定义菜单：界面、设备选择、扫码添加入口全部来自官方 UI。
 * 官方 UI 通过 JS 桥 window.PilotVApp 调起原生能力：startScan()（扫码配对）、
 * showAppUpdate()（打开原生 App 更新对话框，含手动/自动升级模式切换）。
 *
 * 入口选择（0.6.3）：WebView 走系统 DNS，Android 上经常解析不了 Tailscale MagicDNS
 * （*.ts.net），OkHttp 有 TailnetDns 兜底而 WebView 没有。所以加载前先按「IP 字面量
 * 优先」探测入口（并把 ts.net 派生为 Tailscale IP），加载失败自动换下一个候选；
 * 全部失败时给出原生兜底页（重试 / 重新扫码），不再让用户卡在无法加载的 WebView 上。
 */
@Composable
fun WebViewScreen(
    host: Host,
    repo: PilotVRepository,
    onAddHost: () -> Unit,
    onRepair: () -> Unit,
    /** 宿主入口全部不可达时返回设备列表，让用户切到其它已配对宿主。 */
    onSwitchHost: () -> Unit = {},
    /** 当前宿主自动探测失败时上抛一次，原生层可直接落到设备选择页。 */
    onUnreachable: () -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val currentOnSwitchHost by rememberUpdatedState(onSwitchHost)
    val currentOnUnreachable by rememberUpdatedState(onUnreachable)
    var endpoint by remember(host.id) { mutableStateOf<HostEndpoint?>(null) }
    var failed by remember(host.id) { mutableStateOf(false) }
    var failureDetail by remember(host.id) { mutableStateOf("") }
    var attempt by remember(host.id) { mutableStateOf(0) }
    val tried = remember(host.id) { mutableSetOf<String>() }

    LaunchedEffect(host.id, attempt) {
        failed = false
        failureDetail = ""
        endpoint = null
        val picked = repo.pickWebEndpoint(host, tried.toSet())
        if (picked == null) {
            failed = true
            failureDetail = if (tried.isEmpty()) {
                "宿主入口都不可达，请检查手机与宿主的网络连接"
            } else {
                "已尝试：${tried.joinToString("、") { it.substringAfter("://") }}"
            }
            currentOnUnreachable()
        } else {
            endpoint = picked
        }
    }

    if (failed) {
        Column(
            modifier = Modifier.fillMaxSize().padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Text("无法连接宿主", style = MaterialTheme.typography.titleMedium)
            Spacer(Modifier.height(8.dp))
            Text(
                failureDetail.ifBlank { "宿主暂时不可达" },
                style = MaterialTheme.typography.bodySmall,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(20.dp))
            Button(onClick = currentOnSwitchHost) { Text("选择其他设备") }
            Spacer(Modifier.height(8.dp))
            OutlinedButton(onClick = { tried.clear(); attempt += 1 }) { Text("重试当前设备") }
            Spacer(Modifier.height(8.dp))
            OutlinedButton(onClick = onRepair) { Text("重新扫码配对") }
        }
        return
    }

    val selected = endpoint
    if (selected == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                CircularProgressIndicator()
                Spacer(Modifier.height(12.dp))
                Text("正在连接宿主…", style = MaterialTheme.typography.bodyMedium)
            }
        }
        return
    }

    key(selected.origin) {
        val currentOnAddHost by rememberUpdatedState(onAddHost)
        val currentHost by rememberUpdatedState(host)
        val currentEndpoint by rememberUpdatedState(selected)
        val url = remember(selected.origin, host.deviceOrigin) { buildWebUrl(host, selected) }
        var webView by remember { mutableStateOf<WebView?>(null) }
        var cleanupFullscreen by remember { mutableStateOf<(() -> Unit)?>(null) }
        var fileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
        var showAppUpdateDialog by remember { mutableStateOf(false) }
        val autoUpdateChecked = remember { mutableStateOf(false) }

        // auto 模式下宿主页面加载成功后自动查一次新版本；同一入口只查一次，
        // 且只在「发现新版本且该版本还没提醒过」时弹窗，避免每次启动都打扰。
        fun maybeAutoCheckAppUpdate() {
            if (autoUpdateChecked.value) return
            autoUpdateChecked.value = true
            val h = currentHost
            if (!h.updateMode.equals("auto", ignoreCase = true)) return
            repo.checkUpdate(
                onInfo = { info ->
                    if (info.hasUpdate && info.latest.isNotBlank() && info.latest != h.updateNotifiedVersion) {
                        showAppUpdateDialog = true
                        repo.markUpdateNotified(h.id, info.latest)
                    }
                },
                onError = { /* auto 模式静默失败，不打扰用户 */ },
            )
        }

        val fileChooser = rememberLauncherForActivityResult(
            ActivityResultContracts.OpenMultipleDocuments()
        ) { uris ->
            fileCallback?.onReceiveValue(uris.map { it }.toTypedArray())
            fileCallback = null
        }

        BackHandler {
            if (webView?.canGoBack() == true) webView?.goBack()
            else (context as? Activity)?.finish()
        }

        DisposableEffect(Unit) {
            onDispose {
                cleanupFullscreen?.invoke()
                cleanupFullscreen = null
                fileCallback?.onReceiveValue(null)
                fileCallback = null
                webView?.destroy()
                webView = null
            }
        }

        Box(Modifier.fillMaxSize()) {
            AndroidView(
                modifier = Modifier.fillMaxSize(),
                factory = { ctx ->
                    WebView(ctx).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                        val hostActivity = generateSequence<Context>(ctx) { (it as? ContextWrapper)?.baseContext }
                            .filterIsInstance<Activity>()
                            .firstOrNull()
                        var customView: View? = null
                        var customCallback: WebChromeClient.CustomViewCallback? = null
                        fun hideCustomView() {
                            customView?.let { (it.parent as? ViewGroup)?.removeView(it) }
                            customView = null
                            customCallback?.onCustomViewHidden()
                            customCallback = null
                            (hostActivity as? MainActivity)?.let {
                                it.setStatusBarHidden(false)
                            }
                        }
                        cleanupFullscreen = { hideCustomView() }
                        configureSettings(this)
                        val currentWebView = this
                        // 官方 UI「增加设备 -> 扫码添加」「检查 App 更新」的原生入口。
                        // JS 桥回调运行在后台线程，切回主线程再改 Compose 状态。
                        addJavascriptInterface(
                            PilotVBridge(
                                onScan = { Handler(Looper.getMainLooper()).post { currentOnAddHost() } },
                                onShowAppUpdate = { Handler(Looper.getMainLooper()).post { showAppUpdateDialog = true } },
                            ),
                            "PilotVApp",
                        )
                        CookieManager.getInstance().apply {
                            setAcceptCookie(true)
                            setAcceptThirdPartyCookies(currentWebView, true)
                        }
                        var tokenInjected = false
                        var mainFrameFailed = false
                        val failover = {
                            mainFrameFailed = true
                            tried += currentEndpoint.origin
                            attempt += 1
                        }
                        webViewClient = object : WebViewClient() {
                            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                                // 用户在 Web 设备选择器里切到别的设备时 URL 会带新的 ?d=，
                                // 记回宿主记录，下次启动直接进这台而不是回到旧设备。
                                val switched = deviceOriginFromWebUrl(url) ?: return
                                if (switched != currentHost.deviceOrigin) {
                                    scope.launch { repo.adoptDeviceOrigin(currentHost.id, switched) }
                                }
                            }

                            @SuppressLint("WebViewClientOnReceivedSslError")
                            override fun onReceivedSslError(
                                view: WebView?,
                                handler: SslErrorHandler?,
                                error: android.net.http.SslError?,
                            ) {
                                val cert = error?.certificate?.x509Certificate as? X509Certificate
                                val pinned = currentEndpoint.pinnedSha256
                                val now = Date()
                                val valid = cert != null && !now.before(cert.notBefore) && !now.after(cert.notAfter)
                                if (pinned != null && valid && cert != null && CertFingerprint.of(cert) == pinned) {
                                    // 自签 / IP 字面量入口（证书 SAN 是域名）且指纹与配对时一致：与 PinnedTrust 相同的放行策略。
                                    handler?.proceed()
                                } else {
                                    handler?.cancel()
                                    Toast.makeText(ctx, "证书校验失败，请重新配对", Toast.LENGTH_LONG).show()
                                    failover()
                                }
                            }

                            override fun shouldOverrideUrlLoading(
                                view: WebView?,
                                request: WebResourceRequest?,
                            ): Boolean {
                                val target = request?.url?.toString() ?: return false
                                if (target.startsWith("pilotv://", ignoreCase = true)) {
                                    currentOnAddHost()
                                    return true
                                }
                                val origin = currentEndpoint.origin.trimEnd('/')
                                if (target.startsWith(origin, ignoreCase = true)) return false
                                // 外链交给系统浏览器，避免把 WebView 劫持到无关站点。
                                runCatching {
                                    ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)))
                                }
                                return true
                            }

                            override fun onPageFinished(view: WebView?, loadedUrl: String?) {
                                if (mainFrameFailed) return
                                if (!tokenInjected) {
                                    tokenInjected = true
                                    injectAuthToken(view, currentHost, currentEndpoint)
                                    view?.reload()
                                } else {
                                    // 真正加载成功：记住这个入口，原生 API/WS 也切过来。
                                    scope.launch { repo.adoptEndpoint(currentHost.id, currentEndpoint) }
                                    maybeAutoCheckAppUpdate()
                                }
                            }

                            override fun onReceivedError(
                                view: WebView?,
                                request: WebResourceRequest?,
                                error: android.webkit.WebResourceError?,
                            ) {
                                if (request?.isForMainFrame == true && !mainFrameFailed) {
                                    val desc = error?.description ?: "网络错误"
                                    Toast.makeText(ctx, "无法连接宿主：$desc", Toast.LENGTH_LONG).show()
                                    failover()
                                }
                            }
                        }
                        webChromeClient = object : WebChromeClient() {
                            /** Web 端「⛶ 全屏」走 HTML Fullscreen API，必须把 customView 提到最顶层并隐藏系统顶栏。 */
                            override fun onShowCustomView(
                                view: View,
                                callback: WebChromeClient.CustomViewCallback,
                            ) {
                                hideCustomView()
                                val container = hostActivity?.findViewById<FrameLayout>(android.R.id.content)
                                    ?: run { callback.onCustomViewHidden(); return }
                                container.addView(
                                    view,
                                    FrameLayout.LayoutParams(
                                        FrameLayout.LayoutParams.MATCH_PARENT,
                                        FrameLayout.LayoutParams.MATCH_PARENT,
                                    ),
                                )
                                customView = view
                                customCallback = callback
                                (hostActivity as? MainActivity)?.setStatusBarHidden(true)
                            }

                            override fun onHideCustomView() = hideCustomView()

                            override fun onPermissionRequest(request: android.webkit.PermissionRequest?) {
                                val resources = request?.resources ?: return
                                val granted = mutableListOf<String>()
                                for (res in resources) {
                                    if (res == android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
                                        res == android.webkit.PermissionRequest.RESOURCE_AUDIO_CAPTURE
                                    ) granted.add(res)
                                }
                                if (granted.isNotEmpty()) request.grant(granted.toTypedArray())
                                else request.deny()
                            }

                            override fun onShowFileChooser(
                                view: WebView?,
                                filePathCallback: ValueCallback<Array<Uri>>?,
                                fileChooserParams: FileChooserParams?,
                            ): Boolean {
                                fileCallback?.onReceiveValue(null)
                                fileCallback = filePathCallback
                                // acceptTypes 可能是扩展名（.png）/ 空串 / 混合串，直接交给 SAF 会把
                                // 文件全过滤成不可选（表现为「无法选择文件」）。先归一化成合法 MIME。
                                val accept = normalizeChooserMimeTypes(fileChooserParams?.acceptTypes?.toList()) { ext ->
                                    MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                                }
                                runCatching { fileChooser.launch(accept) }
                                    .onFailure {
                                        // 个别 ROM 对特定 MIME 组合直接抛异常：退回不限类型再试一次。
                                        runCatching { fileChooser.launch(arrayOf("*/*")) }
                                            .onFailure {
                                                fileCallback?.onReceiveValue(null)
                                                fileCallback = null
                                            }
                                    }
                                return true
                            }
                        }
                        setDownloadListener(DownloadListener { downloadUrl, _, contentDisposition, mimeType, _ ->
                            val name = android.webkit.URLUtil.guessFileName(downloadUrl, contentDisposition, mimeType)
                            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl)).apply {
                                type = mimeType.ifBlank { "application/octet-stream" }
                                putExtra(Intent.EXTRA_TITLE, name)
                            }
                            runCatching { ctx.startActivity(intent) }
                                .onFailure { Toast.makeText(ctx, "无法打开下载：$name", Toast.LENGTH_LONG).show() }
                        })
                    }
                },
                update = { view ->
                    webView = view
                    if (view.url != url) view.loadUrl(url)
                },
            )
            if (showAppUpdateDialog) {
                AppUpdateDialog(repo, onDismiss = { showAppUpdateDialog = false })
            }
        }
    }
}

/** JS 桥对象：方法名与官方 UI 里 pilotvNative.ts 调用的 window.PilotVApp.* 对应。 */
class PilotVBridge(
    private val onScan: () -> Unit,
    private val onShowAppUpdate: () -> Unit,
) {
    @JavascriptInterface
    fun startScan() = onScan()

    @JavascriptInterface
    fun showAppUpdate() = onShowAppUpdate()
}

/** 官方 UI 的 WS 与 REST 都读 localStorage 中的 token；用配对凭据免掉二次登录。 */
private fun injectAuthToken(view: WebView?, host: Host, endpoint: HostEndpoint) {
    val token = host.token.ifBlank { return }
    val safeToken = JSONObject.quote(token)
    // Web 端按「当前后端 origin」（pilotvRuntime.activeBackendOrigin）存令牌：
    // 用 ?d= 指定了设备时是设备源地址，否则是页面自身 origin。这里把宿主主地址、
    // 设备源与实际加载的入口都写一份，刷新 / 换入口后必然命中。
    val keys = listOf(
        host.deviceOrigin.trimEnd('/'),
        host.origin.trimEnd('/'),
        endpoint.origin.trimEnd('/'),
    ).filter { it.isNotBlank() }.distinct()
    val keysJson = keys.joinToString(",") { JSONObject.quote(it) }
    val js = """
      (function(){
        try {
          var t = $safeToken;
          var map = {};
          try { map = JSON.parse(localStorage.getItem('pilotdeck-tokens') || '{}') || {}; } catch(e) {}
          map[window.location.origin] = t;
          [$keysJson].forEach(function(k){ if (k) map[k] = t; });
          localStorage.setItem('pilotdeck-tokens', JSON.stringify(map));
          localStorage.setItem('auth-token', t);
        } catch(e) {}
      })();
    """.trimIndent()
    view?.evaluateJavascript(js, null)
}

private fun buildWebUrl(host: Host, endpoint: HostEndpoint): String {
    val base = endpoint.origin.trimEnd('/')
    return if (host.deviceOrigin.isNotBlank()) {
        "$base/?d=${Uri.encode(host.deviceOrigin)}"
    } else base + "/"
}

/** 从 Web UI 当前 URL 的 `?d=` 参数取出设备源 origin；不是合法 http(s) 地址就忽略。 */
internal fun deviceOriginFromWebUrl(url: String?): String? {
    if (url.isNullOrBlank()) return null
    val rawQuery = runCatching { java.net.URI(url).rawQuery }.getOrNull() ?: return null
    val raw = rawQuery.split('&')
        .firstOrNull { it == "d" || it.startsWith("d=") }
        ?.substringAfter('=', "")
        .orEmpty()
    if (raw.isBlank()) return null
    val decoded = runCatching {
        java.net.URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8")
    }.getOrNull() ?: return null
    return decoded.takeIf { it.startsWith("http://", true) || it.startsWith("https://", true) }
}

@SuppressLint("SetJavaScriptEnabled")
private fun configureSettings(view: WebView) {
    view.settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        databaseEnabled = true
        allowFileAccess = true
        allowContentAccess = true
        mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        mediaPlaybackRequiresUserGesture = false
        cacheMode = WebSettings.LOAD_DEFAULT
        setSupportZoom(false)
        builtInZoomControls = false
        displayZoomControls = false
        userAgentString =
            "Mozilla/5.0 (Linux; Android 13; PilotV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
}
