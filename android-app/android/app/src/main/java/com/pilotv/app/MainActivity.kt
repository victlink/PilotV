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
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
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
import com.pilotv.app.ui.HostPickerScreen
import com.pilotv.app.ui.PairScreen
import com.pilotv.app.ui.PilotVTheme
import com.pilotv.app.ui.WebViewScreen
import com.pilotv.app.ui.shortOrigin

class MainActivity : ComponentActivity() {
    companion object {
        const val EXTRA_SESSION_ID = "sessionId"
        const val EXTRA_ROUTE = "route"
        const val EXTRA_REQUEST_ID = "requestId"
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    /** 从浏览器 / 分享面板点开的 `pilotv://pair?…` 链接。 */
    private val deepLink = mutableStateOf<String?>(null)

    /** 仅 HTML 全屏（视频等）时临时隐藏系统顶栏；退出全屏立即恢复，不做常驻沉浸。 */
    fun setStatusBarHidden(hidden: Boolean) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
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
        // 统一走 edge-to-edge：系统顶栏始终保留，由 Compose 按状态栏/键盘 inset 给内容让位。
        // 之前连接后隐藏状态栏（常驻沉浸）会让 Web 顶栏直接顶到屏幕上沿，还会盖住刘海/挖孔。
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val repo = (application as PilotVApp).repo
        maybeAskNotifications()
        deepLink.value = pairLinkOf(intent)

        setContent {
            val dark = isSystemInDarkTheme()
            // 状态栏透明铺底色后，图标颜色要跟着宿主主题走，否则浅色底上白字看不见。
            SideEffect {
                WindowInsetsControllerCompat(window, window.decorView).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
            PilotVTheme {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    PilotVHost(
                        repo = repo,
                        deviceName = Build.MODEL ?: "Android",
                        deepLink = deepLink.value,
                        onDeepLinkHandled = { deepLink.value = null },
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
) {
    val context = LocalContext.current
    val book by repo.book.collectAsStateWithLifecycle()
    val notice by repo.notice.collectAsStateWithLifecycle(initialValue = "")
    val snackbar = remember { SnackbarHostState() }
    var pairing by remember { mutableStateOf(false) }
    var showHosts by remember { mutableStateOf(false) }
    var pickerNotice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(book.hosts.size) {
        if (book.hosts.isNotEmpty()) EventService.start(context, "已连接 ${book.hosts.size} 台宿主")
    }
    LaunchedEffect(deepLink) {
        if (!deepLink.isNullOrBlank()) pairing = true
    }
    LaunchedEffect(notice) {
        if (notice.isNotBlank()) snackbar.showSnackbar(notice)
    }

    val activeHost = remember(book) { book.activeHost() }

    // 给系统状态栏和软键盘留出空间：连接后也保留手机顶栏，不再让 Web 顶栏顶到屏幕上沿。
    Box(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.ime))
    ) {
        if (activeHost == null) {
            // 一台宿主都没配过：直接进配对页打开扫描器，配对成功后自动进入 WebView。
            PairScreen(
                repo = repo,
                deviceName = deviceName,
                onPaired = {
                    pairing = false
                    showHosts = false
                    pickerNotice = null
                },
                onCancel = null,
                initialLink = deepLink,
                onInitialLinkConsumed = onDeepLinkHandled,
            )
        } else {
            if (showHosts) {
                HostPickerScreen(
                    repo = repo,
                    notice = pickerNotice,
                    onSelected = {
                        showHosts = false
                        pickerNotice = null
                    },
                    onAddHost = { pairing = true },
                )
            } else {
                androidx.compose.runtime.key(activeHost.id, activeHost.origin) {
                    WebViewScreen(
                        host = activeHost,
                        repo = repo,
                        onAddHost = { pairing = true },
                        onRepair = { pairing = true },
                        onSwitchHost = {
                            pickerNotice = null
                            showHosts = true
                        },
                        onUnreachable = {
                            // 活动宿主断联时不要把人困在错误页：直接展示设备列表，
                            // 让用户切到其它已配对宿主（如另一台电脑）或重新扫码。
                            pickerNotice = "「${activeHost.name.ifBlank { shortOrigin(activeHost.origin) }}」暂时连不上，请选择其他设备，或扫码添加新宿主。"
                            showHosts = true
                        },
                    )
                }
            }
            // 扫码 / 添加宿主以整屏浮层盖在当前页上：取消后原页面保持原状，
            // 配对成功则 activeHost 变更，key 触发重载到新宿主。
            if (pairing) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
                    PairScreen(
                        repo = repo,
                        deviceName = deviceName,
                        onPaired = {
                            pairing = false
                            showHosts = false
                            pickerNotice = null
                        },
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
