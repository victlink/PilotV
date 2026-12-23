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
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationRail
import androidx.compose.material3.NavigationRailItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.pilotv.app.data.PilotVRepository
import com.pilotv.app.data.Project
import com.pilotv.app.service.EventService
import com.pilotv.app.ui.ApprovalsScreen
import com.pilotv.app.ui.ArtifactsScreen
import com.pilotv.app.ui.ChatScreen
import com.pilotv.app.ui.HomeScreen
import com.pilotv.app.ui.PairScreen
import com.pilotv.app.ui.PilotVTheme
import com.pilotv.app.ui.RoomsScreen
import com.pilotv.app.ui.SettingsScreen
import com.pilotv.app.ui.WebScreen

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
    Web("网页", Icons.Outlined.Language),
    Home("会话", Icons.Outlined.Home),
    Approvals("授权", Icons.Outlined.CheckCircle),
    Rooms("房间", Icons.Outlined.Forum),
    Artifacts("成果", Icons.Outlined.Image),
    Settings("设置", Icons.Outlined.Settings),
}

@Composable
private fun PilotVHost(
    repo: PilotVRepository,
    initialRoute: String?,
    deviceName: String,
    deepLink: String? = null,
    onDeepLinkHandled: () -> Unit = {},
) {
    val context = LocalContext.current
    val book by repo.book.collectAsStateWithLifecycle()
    val notice by repo.notice.collectAsStateWithLifecycle(initialValue = "")
    val snackbar = remember { SnackbarHostState() }

    var route by remember {
        mutableStateOf(
            when (initialRoute) {
                "approvals" -> Route.Approvals
                "rooms" -> Route.Rooms
                "artifacts" -> Route.Artifacts
                "settings" -> Route.Settings
                else -> Route.Web
            }
        )
    }
    var pairing by remember { mutableStateOf(false) }
    var chatOpen by remember { mutableStateOf(false) }
    var newProject by remember { mutableStateOf<Project?>(null) }

    val wide = LocalConfiguration.current.screenWidthDp >= 720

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
                },
                onCancel = if (book.hosts.isNotEmpty()) ({ pairing = false }) else null,
                initialLink = deepLink,
                onInitialLinkConsumed = onDeepLinkHandled,
            )
        } else {
            val content: @Composable () -> Unit = {
                when (route) {
                    Route.Web -> WebScreen(repo, onLightMode = { route = Route.Home })
                    Route.Home -> if (wide) {
                        Row(Modifier.fillMaxSize()) {
                            Box(Modifier.width(350.dp)) {
                                HomeSessionPane(repo, wide, onOpen = { chatOpen = true }, onNew = { project ->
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
                        )
                    } else {
                        HomeSessionPane(repo, wide, onOpen = { chatOpen = true }, onNew = { project ->
                            newProject = project
                            chatOpen = true
                        }, onApprovals = { route = Route.Approvals })
                    }

                    Route.Approvals -> ApprovalsScreen(repo)
                    Route.Rooms -> RoomsScreen(repo, wide)
                    Route.Artifacts -> ArtifactsScreen(repo)
                    Route.Settings -> SettingsScreen(repo, onAddHost = { pairing = true })
                }
            }

            if (wide) {
                Row(Modifier.fillMaxSize()) {
                    NavigationRail(containerColor = MaterialTheme.colorScheme.surface) {
                        Route.entries.forEach { item ->
                            NavigationRailItem(
                                selected = route == item,
                                onClick = { route = item },
                                icon = { Icon(item.icon, item.label) },
                                label = { Text(item.label, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                    }
                    VerticalDivider(color = MaterialTheme.colorScheme.outline)
                    Box(Modifier.weight(1f)) { content() }
                }
            } else {
                Scaffold(
                    containerColor = MaterialTheme.colorScheme.background,
                    bottomBar = {
                        NavigationBar(containerColor = MaterialTheme.colorScheme.surface) {
                            Route.entries.forEach { item ->
                                NavigationBarItem(
                                    selected = route == item,
                                    onClick = { route = item },
                                    icon = { Icon(item.icon, item.label) },
                                    label = { Text(item.label, style = MaterialTheme.typography.labelSmall) },
                                )
                            }
                        }
                    },
                ) { padding ->
                    Box(Modifier.fillMaxSize().padding(padding)) { content() }
                }
            }
        }
        SnackbarHost(snackbar, modifier = Modifier.align(Alignment.BottomCenter))
    }
}

@Composable
private fun HomeSessionPane(
    repo: PilotVRepository,
    wide: Boolean,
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
