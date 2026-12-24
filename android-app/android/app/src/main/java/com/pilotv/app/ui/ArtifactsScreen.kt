package com.pilotv.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Brush
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import coil.ImageLoader
import coil.compose.AsyncImage
import com.pilotv.app.data.ArtifactFilter
import com.pilotv.app.data.PilotVRepository

/**
 * 成果台。筛选与 Web 端同源（kind/status/agent 服务端参数），
 * 手绘标注入口常驻顶栏；点任意成果卡即可在图片/视频时间帧上手绘，也可新建空白画布。
 */
@Composable
fun ArtifactsScreen(
    repo: PilotVRepository,
    imageLoader: ImageLoader,
    onOpenAnnotation: (String?) -> Unit,
) {
    val page by repo.artifactPage.collectAsStateWithLifecycle()
    val filter by repo.artifactFilter.collectAsStateWithLifecycle()

    fun update(next: ArtifactFilter) = repo.setArtifactFilter(next)

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.padding(start = 20.dp, end = 8.dp, top = 14.dp, bottom = 6.dp)) {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("成果", style = MaterialTheme.typography.headlineSmall)
                        Text(
                            "${page.items.size} / ${page.total} 件",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    FilledTonalButton(
                        onClick = { onOpenAnnotation(null) },
                        modifier = Modifier.padding(end = 6.dp),
                    ) {
                        Icon(Icons.Filled.Brush, null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(5.dp))
                        Text("手绘标注", style = MaterialTheme.typography.labelMedium)
                    }
                    IconButton(onClick = { repo.refreshArtifacts() }) {
                        Icon(Icons.Filled.Refresh, "刷新", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                    FilterChip(
                        selected = filter.kind.isBlank(),
                        onClick = { update(filter.copy(kind = "")) },
                        label = { Text("全部类型") },
                    )
                    page.byKind.keys.sorted().forEach { kind ->
                        FilterChip(
                            selected = filter.kind == kind,
                            onClick = { update(filter.copy(kind = if (filter.kind == kind) "" else kind)) },
                            label = { Text("$kind ${page.byKind[kind] ?: 0}") },
                        )
                    }
                }
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                    FilterChip(
                        selected = filter.status.isBlank(),
                        onClick = { update(filter.copy(status = "")) },
                        label = { Text("全部状态") },
                    )
                    page.byStatus.keys.sorted().forEach { status ->
                        FilterChip(
                            selected = filter.status == status,
                            onClick = { update(filter.copy(status = if (filter.status == status) "" else status)) },
                            label = { Text("$status ${page.byStatus[status] ?: 0}") },
                        )
                    }
                }
                if (page.agents.isNotEmpty()) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                        FilterChip(
                            selected = filter.agent.isBlank(),
                            onClick = { update(filter.copy(agent = "")) },
                            label = { Text("全部 agent") },
                        )
                        page.agents.forEach { (agent, count) ->
                            FilterChip(
                                selected = filter.agent == agent,
                                onClick = { update(filter.copy(agent = if (filter.agent == agent) "" else agent)) },
                                label = { Text("$agent $count") },
                            )
                        }
                    }
                }
            }
        },
    ) { padding ->
        if (page.items.isEmpty()) {
            Column(Modifier.fillMaxSize().padding(padding), horizontalAlignment = Alignment.CenterHorizontally) {
                EmptyState("没有符合条件的成果", "可以新建空白画布手绘后发到会话，或换一个筛选条件")
                FilledTonalButton(onClick = { onOpenAnnotation(null) }) {
                    Icon(Icons.Filled.Brush, null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("新建手绘画布")
                }
            }
            return@Scaffold
        }
        LazyVerticalGrid(
            columns = GridCells.Adaptive(150.dp),
            modifier = Modifier.fillMaxSize().padding(padding),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(14.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(page.items, key = { it.id }) { item ->
                Surface(
                    shape = RoundedCornerShape(13.dp),
                    color = MaterialTheme.colorScheme.surface,
                    border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                    modifier = Modifier.clickable { onOpenAnnotation(item.id) },
                ) {
                    Column {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .aspectRatio(1.25f)
                                .background(MaterialTheme.colorScheme.surfaceVariant),
                            contentAlignment = Alignment.Center,
                        ) {
                            AsyncImage(
                                model = item.previewUrl,
                                imageLoader = imageLoader,
                                contentDescription = item.title,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize(),
                            )
                            Surface(
                                color = Color.Black.copy(alpha = 0.55f),
                                shape = RoundedCornerShape(6.dp),
                                modifier = Modifier.align(Alignment.TopEnd).padding(6.dp),
                            ) {
                                Text(
                                    item.status,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = Color.White,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                                )
                            }
                            Surface(
                                color = PilotOrange.copy(alpha = 0.9f),
                                shape = RoundedCornerShape(6.dp),
                                modifier = Modifier.align(Alignment.BottomStart).padding(6.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                                ) {
                                    Icon(Icons.Filled.Brush, null, tint = Color.White, modifier = Modifier.size(12.dp))
                                    Spacer(Modifier.width(3.dp))
                                    Text(
                                        if (item.annotationCount > 0) "标注 ${item.annotationCount}" else "手绘标注",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color.White,
                                    )
                                }
                            }
                        }
                        Column(Modifier.padding(10.dp)) {
                            Text(item.title, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            Spacer(Modifier.height(3.dp))
                            Text(
                                "${item.kind} · ${relativeTime(item.updatedAt)}",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }
}
