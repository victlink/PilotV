package com.pilotv.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.service.EventService
import com.pilotv.app.ui.PairScreen
import com.pilotv.app.ui.PilotVTheme
import com.pilotv.app.ui.WebViewScreen

class MainActivity : ComponentActivity() {
    companion object {
        const val EXTRA_SESSION_ID = "sessionId"
        const val EXTRA_ROUTE = "route"
        const val EXTRA_REQUEST_ID = "requestId"
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    /** 从浏览器 / 分享面板点开的 `pilotv://pair?…` 链接。 */
    private val deepLink = mutableStateOf<String?>(null)

    /** 已配对宿主后常驻沉浸；从边缘下滑可临时唤出系统栏。 */
    private var immersiveStatusBar = false

    override fun onResume() {
        super.onResume()
        if (immersiveStatusBar) setStatusBarHidden(true)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && immersiveStatusBar) setStatusBarHidden(true)
    }

    /** 连接后 / 全屏输出时调用：隐藏安卓顶栏，让画面真正铺到屏幕最上沿。 */
    fun setImmersiveStatusBar(immersive: Boolean) {
        immersiveStatusBar = immersive
        setStatusBarHidden(immersive)
    }

    fun isImmersiveStatusBar(): Boolean = immersiveStatusBar

    /** 仅调整当前显示态，不改变常驻沉浸开关（供 WebView 全屏进出使用）。 */
    fun setStatusBarHidden(hidden: Boolean) {
        WindowCompat.setDecorFitsSystemWindows(window, !hidden)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            if (hidden) {
                hide(WindowInsetsCompat.Type.statusBars())
                systemBarsBehavior =
                    WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            } else {
                show(WindowInsetsCompat.Type.statusBars())
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val repo = (application as PilotVApp).repo
        maybeAskNotifications()
        deepLink.value = pairLinkOf(intent)

        setContent {
            PilotVTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    PilotVHost(
                        repo = repo,
                        deviceName = Build.MODEL ?: "Android",
                        deepLink = deepLink.value,
                        onDeepLinkHandled = { deepLink.value = null },
                        onImmersiveChange = { hidden -> setImmersiveStatusBar(hidden) },
                    )
                }
            }
        }
    }

    private fun pairLinkOf(intent: Intent?): String? =
        intent?.dataString?.takeIf { it.startsWith("pilotv://", ignoreCase = true) }

    private fun maybeAskNotifications() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        if (!granted) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        pairLinkOf(intent)?.let { deepLink.value = it }
    }
}

/**
 * 0.6.0 起主界面改为 WebView 直连官方 UI（宿主的 5186 网关）。
 * 配对页、证书指纹固定、后台通知和 pilotv:// 深链全部保留；
 * 所有业务功能由官方 UI 提供，与 Web 端 100% 一致。
 */
@Composable
private fun PilotVHost(
    repo: PilotVRepository,
    deviceName: String,
    deepLink: String? = null,
    onDeepLinkHandled: () -> Unit = {},
    onImmersiveChange: (Boolean) -> Unit = {},
) {
    val context = LocalContext.current
    val book by repo.book.collectAsStateWithLifecycle()
    val notice by repo.notice.collectAsStateWithLifecycle(initialValue = "")
    val snackbar = remember { SnackbarHostState() }
    var pairing by remember { mutableStateOf(false) }

    LaunchedEffect(book.hosts.size) {
        if (book.hosts.isNotEmpty()) EventService.start(context, "已连接 ${book.hosts.size} 台宿主")
    }
    LaunchedEffect(deepLink) {
        if (!deepLink.isNullOrBlank()) pairing = true
    }
    LaunchedEffect(notice) {
        if (notice.isNotBlank()) snackbar.showSnackbar(notice)
    }

    // 配对连接后进入沉浸全屏；配对页/未连接时保留系统顶栏方便操作。
    val connected = book.hosts.isNotEmpty() && !pairing
    DisposableEffect(connected, onImmersiveChange) {
        onImmersiveChange(connected)
        onDispose { }
    }

    val activeHost = remember(book) {
        book.hosts.firstOrNull { it.id == book.activeId } ?: book.hosts.firstOrNull()
    }

    Box(Modifier.fillMaxSize()) {
        if (activeHost == null) {
            PairScreen(
                repo = repo,
                deviceName = deviceName,
                onPaired = { pairing = false },
                onCancel = null,
                initialLink = deepLink,
                onInitialLinkConsumed = onDeepLinkHandled,
            )
        } else {
            androidx.compose.runtime.key(activeHost.id, activeHost.origin) {
                WebViewScreen(
                    host = activeHost,
                    repo = repo,
                    onAddHost = { pairing = true },
                    onRepair = { pairing = true },
                )
            }
            // 扫码 / 添加宿主以整屏浮层盖在 WebView 上：取消后 Web 页面保持原状，
            // 配对成功则 activeHost 变更，key 触发重载到新宿主。
            if (pairing) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    PairScreen(
                        repo = repo,
                        deviceName = deviceName,
                        onPaired = { pairing = false },
                        onCancel = { pairing = false },
                        initialLink = deepLink,
                        onInitialLinkConsumed = onDeepLinkHandled,
                    )
                }
            }
        }
        SnackbarHost(snackbar, modifier = Modifier.align(Alignment.BottomCenter))
    }
}
