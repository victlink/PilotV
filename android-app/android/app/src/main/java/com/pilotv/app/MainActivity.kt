package com.pilotv.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.ImageLoader
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.Project
import com.pilotv.app.service.EventService
import com.pilotv.app.ui.AnnotationScreen
import com.pilotv.app.ui.ApprovalsScreen
import com.pilotv.app.ui.ArtifactsScreen
import com.pilotv.app.ui.ChatScreen
import com.pilotv.app.ui.HomeScreen
import com.pilotv.app.ui.PairScreen
import com.pilotv.app.ui.PilotVTheme
import com.pilotv.app.ui.RoomsScreen
import com.pilotv.app.ui.SettingsScreen
import com.pilotv.app.ui.WebScreen
import com.pilotv.app.ui.WorkSidebar
import com.pilotv.app.ui.imageLoader
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    companion object {
        const val EXTRA_SESSION_ID = "sessionId"
        const val EXTRA_ROUTE = "route"
        const val EXTRA_REQUEST_ID = "requestId"
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    /**
     * 从浏览器 / 分享面板点开的 `pilotv://pair?…` 链接。
     * 用 State 而不是直接塞进 Intent 读一次：Activity 已在前台时系统走 onNewIntent，
     * 只有 State 变化才能让 Compose 重新响应。
     */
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
                        initialRoute = intent.getStringExtra(EXTRA_ROUTE),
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

private enum class Route(val label: String, val icon: ImageVector) {
    Home("会话", Icons.Filled.Home),
    Artifacts("成果", Icons.Filled.Image),
    Rooms("房间", Icons.Filled.Forum),
    Settings("设置", Icons.Filled.Settings),
    Approvals("授权", Icons.Filled.CheckCircle),
    Web("网页", Icons.Filled.Menu),
}

/** 底栏只放主导航；授权/网页从侧栏进入，避免 6 个入口挤成一排。 */
private val BottomRoutes = listOf(Route.Home, Route.Artifacts, Route.Rooms, Route.Settings)

/** null = 新建空白画布；非 null = 在该成果上叠加手绘（图片或视频时间帧）。 */
private data class AnnotationTarget(val aid: String?)

@Composable
private fun PilotVHost(
    repo: PilotVRepository,
    initialRoute: String?,
    deviceName: String,
    deepLink: String? = null,
    onDeepLinkHandled: () -> Unit = {},
    onImmersiveChange: (Boolean) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val book by repo.book.collectAsStateWithLifecycle()
    val notice by repo.notice.collectAsStateWithLifecycle(initialValue = "")
    val approvals by repo.approvals.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    val wide = LocalConfiguration.current.screenWidthDp >= 720
    var sidebarOpen by rememberSaveable { mutableStateOf(wide) }

    var route by remember {
        mutableStateOf(
            when (initialRoute) {
                "home" -> Route.Home
                "approvals" -> Route.Approvals
                "rooms" -> Route.Rooms
                "artifacts" -> Route.Artifacts
                "settings" -> Route.Settings
                "web" -> Route.Web
                else -> Route.Home
            }
        )
    }
    var pairing by remember { mutableStateOf(false) }
    var chatOpen by remember { mutableStateOf(false) }
    var newProject by remember { mutableStateOf<Project?>(null) }
    var annotationTarget by remember { mutableStateOf<AnnotationTarget?>(null) }

    // 配对连接后进入沉浸全屏；配对页/未连接时保留系统顶栏方便操作。
    val connected = book.hosts.isNotEmpty() && !pairing
    DisposableEffect(connected, onImmersiveChange) {
        onImmersiveChange(connected)
        onDispose { }
    }

    val host = book.hosts.firstOrNull { it.id == book.activeId } ?: book.hosts.firstOrNull()
    val imageLoader = remember(host?.id, host?.token, host?.deviceOrigin, host?.origin, context) {
        host?.imageLoader(context) ?: ImageLoader(context)
    }
    val origin = host?.origin.orEmpty()

    LaunchedEffect(book.hosts.size) {
        if (book.hosts.isNotEmpty()) EventService.start(context, "已连接 ${book.hosts.size} 台宿主")
    }
    // 点开 pilotv:// 链接时不管当前在哪一屏，都直接进配对并预填连接串。
    LaunchedEffect(deepLink) {
        if (!deepLink.isNullOrBlank()) pairing = true
    }
    LaunchedEffect(notice) {
        if (notice.isNotBlank()) snackbar.showSnackbar(notice)
    }

    Box(Modifier.fillMaxSize()) {
        if (book.hosts.isEmpty() || pairing) {
            PairScreen(
                repo = repo,
                deviceName = deviceName,
                onPaired = {
                    pairing = false
                    route = Route.Home
                    sidebarOpen = wide
                },
                onCancel = if (book.hosts.isNotEmpty()) ({ pairing = false }) else null,
                initialLink = deepLink,
                onInitialLinkConsumed = onDeepLinkHandled,
            )
        } else {
            val sidebar: @Composable () -> Unit = {
                WorkSidebar(
                    repo = repo,
                    onClose = { sidebarOpen = false },
                    onOpenSession = { session ->
                        repo.openSession(session)
                        route = Route.Home
                        chatOpen = true
                        newProject = null
                        if (!wide) sidebarOpen = false
                    },
                    onNewSession = { project ->
                        newProject = project
                        chatOpen = true
                        route = Route.Home
                        if (!wide) sidebarOpen = false
                    },
                    onOpenApprovals = { route = Route.Approvals; if (!wide) sidebarOpen = false },
                    onOpenWeb = { route = Route.Web; if (!wide) sidebarOpen = false },
                    onAddHost = { pairing = true },
                    approvalCount = approvals.size,
                )
            }

            val content: @Composable () -> Unit = {
                val target = annotationTarget
                if (target != null) {
                    AnnotationScreen(
                        repo = repo,
                        artifactId = target.aid,
                        origin = origin,
                        imageLoader = imageLoader,
                        onBack = { annotationTarget = null },
                        onNotice = { msg -> scope.launch { snackbar.showSnackbar(msg) } },
                        onSentToChat = {
                            annotationTarget = null
                            route = Route.Home
                            chatOpen = true
                            newProject = null
                        },
                    )
                } else {
                    when (route) {
                        Route.Web -> WebScreen(repo, onLightMode = { route = Route.Home })
                        Route.Home -> if (wide) {
                            Row(Modifier.fillMaxSize()) {
                                Box(Modifier.width(350.dp)) {
                                    HomeSessionPane(repo, onOpen = { chatOpen = true }, onNew = { project ->
                                        newProject = project
                                        chatOpen = true
                                    }, onApprovals = { route = Route.Approvals })
                                }
                                VerticalDivider(color = MaterialTheme.colorScheme.outline)
                                Box(Modifier.weight(1f)) {
                                    if (chatOpen) {
                                        ChatScreen(
                                            repo = repo,
                                            projectPath = newProject?.path,
                                            isNewSession = newProject != null,
                                            onBack = { chatOpen = false; newProject = null },
                                            onOpenApprovals = { route = Route.Approvals },
                                            onOpenAnnotation = { annotationTarget = AnnotationTarget(null) },
                                        )
                                    } else {
                                        EmptyChatPane()
                                    }
                                }
                            }
                        } else if (chatOpen) {
                            ChatScreen(
                                repo = repo,
                                projectPath = newProject?.path,
                                isNewSession = newProject != null,
                                onBack = { chatOpen = false; newProject = null },
                                onOpenApprovals = { route = Route.Approvals },
                                onOpenAnnotation = { annotationTarget = AnnotationTarget(null) },
                            )
                        } else {
                            HomeSessionPane(repo, onOpen = { chatOpen = true }, onNew = { project ->
                                newProject = project
                                chatOpen = true
                            }, onApprovals = { route = Route.Approvals })
                        }

                        Route.Approvals -> ApprovalsScreen(repo)
                        Route.Rooms -> RoomsScreen(repo, wide)
                        Route.Artifacts -> ArtifactsScreen(
                            repo = repo,
                            imageLoader = imageLoader,
                            onOpenAnnotation = { aid -> annotationTarget = AnnotationTarget(aid) },
                        )
                        Route.Settings -> SettingsScreen(repo, onAddHost = { pairing = true })
                    }
                }
            }

            Row(Modifier.fillMaxSize()) {
                if (sidebarOpen && wide) {
                    Box(Modifier.width(300.dp).fillMaxHeight()) { sidebar() }
                    VerticalDivider(color = MaterialTheme.colorScheme.outline)
                }
                Box(Modifier.weight(1f).fillMaxHeight()) {
                    Scaffold(
                        containerColor = MaterialTheme.colorScheme.background,
                        bottomBar = {
                            NavigationBar(containerColor = MaterialTheme.colorScheme.surface) {
                                IconButton(
                                    onClick = { sidebarOpen = !sidebarOpen },
                                    modifier = Modifier.size(48.dp),
                                ) {
                                    Icon(
                                        if (sidebarOpen && !wide) Icons.AutoMirrored.Filled.KeyboardArrowLeft else Icons.Filled.Menu,
                                        "项目与会话",
                                    )
                                }
                                Row(Modifier.weight(1f)) {
                                    BottomRoutes.forEach { item ->
                                        NavigationBarItem(
                                            selected = route == item,
                                            onClick = { route = item },
                                            icon = { Icon(item.icon, item.label) },
                                            label = { Text(item.label, style = MaterialTheme.typography.labelSmall) },
                                        )
                                    }
                                }
                            }
                        },
                    ) { padding ->
                        Box(Modifier.fillMaxSize().padding(padding)) {
                            content()
                            if (sidebarOpen && !wide) {
                                Box(
                                    Modifier.fillMaxSize()
                                        .background(Color.Black.copy(alpha = 0.35f))
                                        .clickable { sidebarOpen = false },
                                )
                                Box(
                                    Modifier.align(Alignment.TopStart)
                                        .fillMaxHeight()
                                        .width(300.dp),
                                ) { sidebar() }
                            }
                        }
                    }
                }
            }
        }
        SnackbarHost(snackbar, modifier = Modifier.align(Alignment.BottomCenter))
    }
}

@Composable
private fun HomeSessionPane(
    repo: PilotVRepository,
    onOpen: () -> Unit,
    onNew: (Project) -> Unit,
    onApprovals: () -> Unit,
) {
    HomeScreen(
        repo = repo,
        onOpenSession = { session ->
            repo.openSession(session)
            onOpen()
        },
        onNewSession = { project -> onNew(project) },
        onOpenApprovals = onApprovals,
    )
}

@Composable
private fun EmptyChatPane() {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Text(
            "从左边挑一个会话，或者在桌面端继续",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}
