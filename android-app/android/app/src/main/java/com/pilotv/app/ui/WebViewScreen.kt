package com.pilotv.app.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.SslErrorHandler
import android.widget.FrameLayout
import android.widget.Toast
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.pilotv.app.MainActivity
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.Host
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
 * 项目团队（指挥/执行/审查/监督/巡检）、审核、任务等所有业务界面都来自官方 UI，
 * 不再在客户端复刻，因此不存在 Web/App 功能漂移。
 */
@Composable
fun WebViewScreen(
    host: Host,
    onAddHost: () -> Unit,
    onSwitchHost: (String) -> Unit,
    otherHosts: List<Host>,
) {
    val context = LocalContext.current
    var webView by remember { mutableStateOf<WebView?>(null) }
    var cleanupFullscreen by remember { mutableStateOf<(() -> Unit)?>(null) }
    var menuOpen by remember { mutableStateOf(false) }
    var desktopMode by remember { mutableStateOf(false) }
    var fileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    var pageTitle by remember { mutableStateOf("") }

    val fileChooser = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        fileCallback?.onReceiveValue(uris.map { it }.toTypedArray())
        fileCallback = null
    }

    val url = remember(host.id, host.origin, host.deviceOrigin) {
        buildWebUrl(host)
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
                            it.setStatusBarHidden(it.isImmersiveStatusBar())
                        }
                    }
                    cleanupFullscreen = { hideCustomView() }
                    configureSettings(this, desktopMode)
                    val currentWebView = this
                    CookieManager.getInstance().apply {
                        setAcceptCookie(true)
                        setAcceptThirdPartyCookies(currentWebView, true)
                    }
                    webViewClient = object : WebViewClient() {
                        private var tokenInjected = false

                        @SuppressLint("WebViewClientOnReceivedSslError")
                        override fun onReceivedSslError(
                            view: WebView?,
                            handler: SslErrorHandler?,
                            error: android.net.http.SslError?,
                        ) {
                            val cert = error?.certificate?.x509Certificate as? X509Certificate
                            val pinned = host.pinnedSha256
                            val now = Date()
                            val valid = cert != null && !now.before(cert.notBefore) && !now.after(cert.notAfter)
                            if (pinned != null && valid && cert != null && CertFingerprint.of(cert) == pinned) {
                                // 自签证书且指纹与配对时一致：与 PinnedTrust 相同的放行策略。
                                handler?.proceed()
                            } else {
                                handler?.cancel()
                                Toast.makeText(ctx, "证书校验失败，请重新配对", Toast.LENGTH_LONG).show()
                            }
                        }

                        override fun shouldOverrideUrlLoading(
                            view: WebView?,
                            request: WebResourceRequest?,
                        ): Boolean {
                            val target = request?.url?.toString() ?: return false
                            if (target.startsWith("pilotv://", ignoreCase = true)) {
                                onAddHost()
                                return true
                            }
                            val origin = host.origin.trimEnd('/')
                            if (target.startsWith(origin, ignoreCase = true)) return false
                            // 外链交给系统浏览器，避免把 WebView 劫持到无关站点。
                            runCatching {
                                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target)))
                            }
                            return true
                        }

                        override fun onPageFinished(view: WebView?, loadedUrl: String?) {
                            pageTitle = view?.title.orEmpty()
                            if (!tokenInjected) {
                                tokenInjected = true
                                injectAuthToken(view, host)
                                view?.reload()
                            }
                        }

                        override fun onReceivedError(
                            view: WebView?,
                            request: WebResourceRequest?,
                            error: android.webkit.WebResourceError?,
                        ) {
                            if (request?.isForMainFrame == true) {
                                Toast.makeText(ctx, "无法连接宿主：${error?.description ?: "网络错误"}", Toast.LENGTH_LONG).show()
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
                            val accept = fileChooserParams?.acceptTypes
                                ?.takeIf { it.isNotEmpty() && !it.contains("*/*") }
                                ?: arrayOf("*/*")
                            runCatching { fileChooser.launch(accept) }
                                .onFailure {
                                    fileCallback?.onReceiveValue(null)
                                    fileCallback = null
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
                configureSettings(view, desktopMode)
                if (view.url != url) view.loadUrl(url)
            },
        )

        // 悬浮菜单：不占官方 UI 的布局高度，避免和移动端侧栏/底部栏冲突。
        FloatingActionButton(
            onClick = { menuOpen = true },
            modifier = Modifier
                .align(Alignment.TopEnd)
                .windowInsetsPadding(WindowInsets.statusBars)
                .padding(12.dp)
                .size(42.dp),
            containerColor = MaterialTheme.colorScheme.surface.copy(alpha = 0.88f),
            contentColor = MaterialTheme.colorScheme.onSurface,
            shape = CircleShape,
        ) {
            Icon(Icons.Outlined.MoreVert, contentDescription = "PilotV 菜单")
        }

        DropdownMenu(
            expanded = menuOpen,
            onDismissRequest = { menuOpen = false },
            modifier = Modifier.background(MaterialTheme.colorScheme.surface),
        ) {
            DropdownMenuItem(
                text = { Text("刷新") },
                onClick = { menuOpen = false; webView?.reload() },
            )
            DropdownMenuItem(
                text = { Text(if (desktopMode) "切回移动视图" else "桌面视图（完整侧栏）") },
                onClick = {
                    menuOpen = false
                    desktopMode = !desktopMode
                    webView?.let { configureSettings(it, desktopMode) }
                    webView?.reload()
                },
            )
            otherHosts.forEach { item ->
                DropdownMenuItem(
                    text = { Text("切换宿主：${item.name}") },
                    onClick = { menuOpen = false; onSwitchHost(item.id) },
                )
            }
            DropdownMenuItem(
                text = { Text("扫码 / 添加宿主") },
                onClick = { menuOpen = false; onAddHost() },
            )
            if (pageTitle.isNotBlank()) {
                DropdownMenuItem(
                    text = { Text("当前：${pageTitle.take(28)}", color = Color.Gray) },
                    onClick = { menuOpen = false },
                    enabled = false,
                )
            }
        }
    }
}

/** 官方 UI 的 WS 与 REST 都读 localStorage 中的 token；用配对凭据免掉二次登录。 */
private fun injectAuthToken(view: WebView?, host: Host) {
    val token = host.token.ifBlank { return }
    val safeToken = JSONObject.quote(token)
    val js = """
      (function(){
        try {
          localStorage.setItem('auth-token', $safeToken);
          var key = window.location.origin;
          var map = {};
          try { map = JSON.parse(localStorage.getItem('pilotdeck-tokens') || '{}') || {}; } catch(e) {}
          map[key] = $safeToken;
          localStorage.setItem('pilotdeck-tokens', JSON.stringify(map));
        } catch(e) {}
      })();
    """.trimIndent()
    view?.evaluateJavascript(js, null)
}

private fun buildWebUrl(host: Host): String {
    val base = host.origin.trimEnd('/')
    return if (host.deviceOrigin.isNotBlank()) {
        "$base/?d=${Uri.encode(host.deviceOrigin)}"
    } else base + "/"
}

@SuppressLint("SetJavaScriptEnabled")
private fun configureSettings(view: WebView, desktopMode: Boolean) {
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
        userAgentString = if (desktopMode) {
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        } else {
            "Mozilla/5.0 (Linux; Android 13; PilotV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
        }
    }
}
