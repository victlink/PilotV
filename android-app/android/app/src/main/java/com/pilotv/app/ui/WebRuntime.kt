package com.pilotv.app.ui

import android.Manifest
import android.app.Activity
import android.app.Dialog
import android.content.Context
import android.content.ContextWrapper
import android.net.Uri
import android.net.http.SslCertificate
import android.net.http.SslError
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebView.WebViewTransport
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.pilotv.app.MainActivity
import com.pilotv.app.data.CertFingerprint
import com.pilotv.app.data.Host
import java.security.cert.X509Certificate

/**
 * 完整 Web 模式的共享配置。
 *
 * 手机端不再逐项重写 Web UI（舞台导播、OBS 输出、成果标注、19 个设置页），
 * 而是让 WebView 直接跑宿主提供的权威页面：原生壳负责扫码配对、证书钉扎、
 * 多宿主切换和后台通知，WebView 负责与浏览器完全一致的功能与实时更新。
 *
 * 鉴权路径：打开首页时网关按 ?d= 下发 pdv_backend（设备路由）与 pdv_admin
 * （同源会话）Cookie，之后所有页面内请求与 WebSocket 都走同源 Cookie，
 * 成果台 /api/artifacts 由网关换成它自己的 artifactsToken 转发。
 */
object WebRuntime {
    /** 首页入口：带 ?d= 让网关立刻把设备路由写到 Cookie，避免落到默认设备。 */
    fun entryUrl(host: Host): String {
        val base = host.origin.trimEnd('/')
        val device = host.deviceOrigin.trim()
        return if (device.isEmpty()) "$base/" else {
            val encoded = java.net.URLEncoder.encode(device, "UTF-8").replace("+", "%20")
            "$base/?d=$encoded"
        }
    }

    /**
     * 自签证书只认配对时用户确认过的指纹；公共 CA 入口不钉叶子指纹，
     * 也不该在 WebView 里放行任何 SSL 错误（系统信任库说了算）。
     */
    fun matchesPin(certFingerprint: String?, pinnedSha256: String?): Boolean =
        pinnedSha256 != null && certFingerprint != null && pinnedSha256 == certFingerprint

    /** SslCertificate 不公开 X509Certificate，只能从框架隐藏字段取。 */
    fun fingerprintOf(error: SslError): String? = runCatching {
        val field = SslCertificate::class.java.getDeclaredField("mX509Certificate")
        field.isAccessible = true
        (field.get(error.certificate) as? X509Certificate)?.let(CertFingerprint::of)
    }.getOrNull()

    data class Callbacks(
        val onAndroidPermission: (PermissionRequest, Array<String>) -> Unit,
        val onFileChooser: (ValueCallback<Array<Uri>>) -> Unit,
        val onDownload: (String, String?, String?) -> Unit,
    )

    /** 返回清理闭包：关闭尚未关闭的输出窗口弹窗，避免泄漏 Activity。 */
    fun configure(
        webView: WebView,
        host: Host,
        callbacks: Callbacks,
        /** 弹窗输出窗口的全屏容器；主 WebView 留空，默认挂到 Activity 顶层。 */
        customViewHost: FrameLayout? = null,
    ): () -> Unit {
        val context = webView.context
        val activity = generateSequence<Context>(context) { (it as? ContextWrapper)?.baseContext }
            .filterIsInstance<Activity>()
            .firstOrNull()
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            mixedContentMode = if (host.origin.startsWith("http://", true)) {
                WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            } else {
                WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "${userAgentString.orEmpty()} PilotVAndroid/1"
        }
        CookieManager.getInstance().setAcceptCookie(true)
        webView.isVerticalScrollBarEnabled = true
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER

        val dialogs = mutableListOf<Dialog>()
        var customView: View? = null
        var customCallback: WebChromeClient.CustomViewCallback? = null
        fun hideCustomView() {
            customView?.let { (it.parent as? ViewGroup)?.removeView(it) }
            customView = null
            customCallback?.onCustomViewHidden()
            customCallback = null
            (activity as? MainActivity)?.let { it.setStatusBarHidden(it.isImmersiveStatusBar()) }
        }
        webView.webViewClient = object : WebViewClient() {
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                val pinned = host.pinnedSha256
                val fingerprint = if (pinned != null) fingerprintOf(error) else null
                if (matchesPin(fingerprint, pinned)) handler.proceed() else handler.cancel()
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                if (url.startsWith("pilotv://")) return true
                return super.shouldOverrideUrlLoading(view, url)
            }

            override fun onPageFinished(view: WebView, url: String) {
                // 输出窗口标题即「输出窗口」，便于在 OBS/录屏里区分控制页与输出页。
                if (url.contains("output=1") && view == webView) {
                    view.evaluateJavascript("document.title = 'PilotV 输出窗口'", null)
                }
            }
        }
        webView.setDownloadListener { url, _, contentDisposition, mimetype, _ ->
            callbacks.onDownload(url, contentDisposition, mimetype)
        }

        webView.webChromeClient = object : WebChromeClient() {
            /** Web 端「⛶ 全屏」走 HTML Fullscreen API，必须把 customView 提到最顶层并隐藏系统顶栏。 */
            override fun onShowCustomView(view: View, callback: WebChromeClient.CustomViewCallback) {
                hideCustomView()
                val container = customViewHost
                    ?: activity?.findViewById<FrameLayout>(android.R.id.content)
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
                (activity as? MainActivity)?.setStatusBarHidden(true)
            }

            override fun onHideCustomView() = hideCustomView()

            override fun onPermissionRequest(request: PermissionRequest) {
                val needed = mutableListOf<String>()
                request.resources.forEach { res ->
                    when (res) {
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> needed += Manifest.permission.CAMERA
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> needed += Manifest.permission.RECORD_AUDIO
                    }
                }
                if (needed.isEmpty()) {
                    request.grant(request.resources)
                    return
                }
                callbacks.onAndroidPermission(request, needed.toTypedArray())
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams,
            ): Boolean {
                callbacks.onFileChooser(filePathCallback)
                return true
            }

            /**
             * Web 端「输出窗口」用 window.open 打开 ?output=1，并通过
             * window.opener.__pilotvGetVideo() 复用控制页的同一路视频流。
             * 必须走 WebViewTransport 创建子窗口才能保留 opener；另起 Activity
             * 会让 opener 为 null，输出窗口拿不到摄像头画面。
             */
            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message,
            ): Boolean {
                val transport = resultMsg.obj as? WebViewTransport ?: return false
                val popup = WebView(context)
                val dialogRoot = FrameLayout(context)
                configure(popup, host, callbacks, customViewHost = dialogRoot)
                transport.webView = popup
                resultMsg.sendToTarget()
                val dialog = Dialog(context, android.R.style.Theme_NoTitleBar_Fullscreen).apply {
                    setContentView(dialogRoot)
                    setOnDismissListener {
                        dialogs.remove(this)
                        popup.destroy()
                        (activity as? MainActivity)?.let { it.setStatusBarHidden(it.isImmersiveStatusBar()) }
                    }
                }
                dialogs.add(dialog)
                dialog.show()
                // 输出窗口是独立 Window，必须单独隐藏系统顶栏，否则安卓顶栏会盖在画面上方。
                dialog.window?.let { w ->
                    w.setLayout(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT,
                    )
                    WindowCompat.setDecorFitsSystemWindows(w, false)
                    WindowInsetsControllerCompat(w, w.decorView).apply {
                        hide(WindowInsetsCompat.Type.statusBars())
                        systemBarsBehavior =
                            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    }
                }
                return true
            }
        }
        return {
            hideCustomView()
            dialogs.toList().forEach { runCatching { it.dismiss() } }
            dialogs.clear()
        }
    }
}
