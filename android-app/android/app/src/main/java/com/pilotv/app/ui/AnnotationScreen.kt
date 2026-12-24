package com.pilotv.app.ui

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Path as AndroidPath
import android.media.MediaMetadataRetriever
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.filled.Undo
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Deselect
import androidx.compose.material.icons.filled.Save
import androidx.compose.material.icons.filled.Send
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import coil.ImageLoader
import coil.request.ImageRequest
import coil.request.SuccessResult
import com.pilotv.app.data.AnnotationDraft
import com.pilotv.app.data.AnnotationItem
import com.pilotv.app.data.ArtifactDetail
import com.pilotv.app.data.PilotVRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

private val InkPalette = listOf(
    0xFFFF3B30L, // 红：最醒目的修改意见
    0xFFFF9500L, // 橙
    0xFF007AFFL, // 蓝
    0xFF34C759L, // 绿
    0xFF1C1C1EL, // 黑
    0xFFFFFFFFL, // 白：深色底图时用
)
private val Widths = listOf(0.004f to "细", 0.008f to "中", 0.015f to "粗")
private val Severities = listOf("minor" to "一般", "major" to "重要", "blocker" to "阻塞")

/** 一笔手绘；坐标全部归一化到 0..1，因此换分辨率、回写后端锚点都不会错位。 */
private data class InkStroke(val color: Long, val width: Float, val points: List<Offset>) {
    fun path(size: Size): Path = Path().apply {
        if (points.isEmpty()) return@apply
        moveTo(points.first().x * size.width, points.first().y * size.height)
        if (points.size == 1) {
            lineTo(points.first().x * size.width + 0.5f, points.first().y * size.height)
        } else {
            for (i in 1 until points.size) {
                val cur = points[i]
                lineTo(cur.x * size.width, cur.y * size.height)
            }
        }
    }

    fun bounds(): FloatArray {
        var minX = 1f; var minY = 1f; var maxX = 0f; var maxY = 0f
        points.forEach { p ->
            minX = minOf(minX, p.x); minY = minOf(minY, p.y)
            maxX = maxOf(maxX, p.x); maxY = maxOf(maxY, p.y)
        }
        return floatArrayOf(
            minX.coerceIn(0f, 1f), minY.coerceIn(0f, 1f),
            (maxX - minX).coerceIn(0.005f, 1f), (maxY - minY).coerceIn(0.005f, 1f),
        )
    }

    fun toJson(): kotlinx.serialization.json.JsonObject = buildJsonObject {
        put("c", "#%08X".format(color.toInt()))
        put("w", (width * 1000).roundToInt() / 1000.0)
        put("p", buildJsonArray {
            points.forEach { p ->
                add(buildJsonArray {
                    add(JsonPrimitive((p.x * 10000).roundToInt() / 10000.0))
                    add(JsonPrimitive((p.y * 10000).roundToInt() / 10000.0))
                })
            }
        })
    }

    companion object {
        fun fromJson(raw: kotlinx.serialization.json.JsonObject): InkStroke? {
            val color = runCatching { raw["c"]!!.jsonPrimitive.content.removePrefix("#").toLong(16) }.getOrNull() ?: return null
            val width = runCatching { raw["w"]!!.jsonPrimitive.content.toFloat() }.getOrDefault(0.008f)
            val pts = runCatching { raw["p"]!!.jsonArray }.getOrDefault(JsonArray(emptyList()))
                .mapNotNull { pair ->
                    val arr = runCatching { pair.jsonArray }.getOrNull() ?: return@mapNotNull null
                    val x = runCatching { arr[0].jsonPrimitive.content.toFloat() }.getOrNull() ?: return@mapNotNull null
                    val y = runCatching { arr[1].jsonPrimitive.content.toFloat() }.getOrNull() ?: return@mapNotNull null
                    Offset(x, y)
                }
            return if (pts.isEmpty()) null else InkStroke(color, width, pts)
        }
    }
}

/**
 * 手绘标注画布。三种底图：
 *  1. artifactId = null → 空白画布（可切 16:9 / 9:16 / 1:1），画完直接发到会话输入框；
 *  2. 图片成果 → /raw 原图上方叠加手绘，既能「发送到输入框」也能回写 annotations；
 *  3. 视频成果 → 时间轴抽帧（MediaMetadataRetriever）后在当前帧上标注，锚点带 t/fps/frame。
 */
@Composable
fun AnnotationScreen(
    repo: PilotVRepository,
    artifactId: String?,
    origin: String,
    imageLoader: ImageLoader,
    onBack: () -> Unit,
    onNotice: (String) -> Unit,
    onSentToChat: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var detail by remember { mutableStateOf<ArtifactDetail?>(null) }
    var blankMode by remember { mutableStateOf(artifactId == null) }
    var blankRatio by remember { mutableFloatStateOf(1f) }
    var baseBitmap by remember { mutableStateOf<androidx.compose.ui.graphics.ImageBitmap?>(null) }
    var localMedia by remember { mutableStateOf<File?>(null) }
    var loading by remember { mutableStateOf(artifactId != null) }
    var frameError by remember { mutableStateOf("") }
    val strokes = remember { mutableStateListOf<InkStroke>() }
    var redo by remember { mutableStateOf<List<InkStroke>>(emptyList()) }
    var ink by remember { mutableStateOf(InkPalette[0]) }
    var strokeWidth by remember { mutableFloatStateOf(Widths[1].first) }
    var erasing by remember { mutableStateOf(false) }
    var note by remember { mutableStateOf("") }
    var severity by remember { mutableStateOf("minor") }
    var timeSec by remember { mutableFloatStateOf(0f) }
    var saving by remember { mutableStateOf(false) }
    var showHistory by remember { mutableStateOf(false) }

    val isVideo = !blankMode && detail?.item?.kind == "video"
    val duration = detail?.duration ?: 0.0
    val fps = detail?.fps ?: 0.0

    // 载入成果详情（含历史标注 + 视频 duration/fps）
    LaunchedEffect(artifactId) {
        val aid = artifactId
        if (aid == null) {
            detail = null; baseBitmap = null; localMedia = null; loading = false
            return@LaunchedEffect
        }
        loading = true
        runCatching { repo.fetchArtifactDetail(aid) }
            .onSuccess { d ->
                detail = d
                timeSec = 0f
                strokes.clear()
                if (d.item.kind == "video" || d.item.kind == "audio") baseBitmap = null
            }
            .onFailure { loading = false; onNotice("读取成果失败：${it.message}") }
    }

    // 图片成果：用带鉴权的 ImageLoader 取 /raw 原图
    LaunchedEffect(artifactId, detail?.item?.id, blankMode) {
        val aid = artifactId ?: return@LaunchedEffect
        val art = detail?.item ?: return@LaunchedEffect
        if (blankMode || art.kind == "video" || art.kind == "audio") return@LaunchedEffect
        loading = true
        val result = runCatching {
            val url = origin.trimEnd('/') + "/api/artifacts/$aid/raw"
            val res = imageLoader.execute(ImageRequest.Builder(context).data(url).build())
            val drawable = (res as? SuccessResult)?.drawable ?: throw IllegalStateException("底图加载失败")
            val bmp = when (drawable) {
                is android.graphics.drawable.BitmapDrawable -> drawable.bitmap
                else -> {
                    val w = drawable.intrinsicWidth.coerceAtLeast(1)
                    val h = drawable.intrinsicHeight.coerceAtLeast(1)
                    val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
                    val c = AndroidCanvas(out)
                    drawable.setBounds(0, 0, w, h)
                    drawable.draw(c)
                    out
                }
            }
            bmp.asImageBitmap()
        }
        baseBitmap = result.getOrNull()
        if (result.isFailure) onNotice("成果图片加载失败：${result.exceptionOrNull()?.message}")
        loading = false
    }

    // 视频成果：原文件先带鉴权落本地，再按时间轴抽帧（MediaMetadataRetriever 不能带 header）
    LaunchedEffect(artifactId, detail?.item?.kind) {
        val aid = artifactId ?: return@LaunchedEffect
        if (detail?.item?.kind != "video" || blankMode) return@LaunchedEffect
        loading = true
        val file = withContext(Dispatchers.IO) {
            runCatching {
                val dest = File(context.cacheDir, "annotation-media/$aid.mp4")
                if (dest.isFile && dest.length() > 0) dest else repo.downloadArtifactBytes(aid, dest)
            }
        }
        localMedia = file.getOrNull()
        if (file.isFailure) {
            frameError = "视频下载失败：${file.exceptionOrNull()?.message}"
            loading = false
        }
    }

    LaunchedEffect(localMedia, timeSec, blankMode) {
        val media = localMedia ?: return@LaunchedEffect
        if (blankMode) return@LaunchedEffect
        delay(90) // 拖时间轴时合帧，别每像素都解码一次
        val frame = withContext(Dispatchers.IO) {
            runCatching {
                val retriever = MediaMetadataRetriever()
                retriever.use {
                    it.setDataSource(media.absolutePath)
                    it.getFrameAtTime((timeSec.toDouble() * 1_000_000).toLong(), MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                        ?.asImageBitmap()
                }
            }
        }
        baseBitmap = frame.getOrNull()
        frameError = frame.exceptionOrNull()?.message.orEmpty()
        loading = false
    }

    val existingStrokes = remember(detail?.annotations) {
        detail?.annotations?.flatMap { note ->
            val arr = runCatching { note.anchor["strokes"]!!.jsonArray }.getOrDefault(JsonArray(emptyList()))
            arr.mapNotNull { e -> runCatching { InkStroke.fromJson(e.jsonObject) }.getOrNull() }
        }.orEmpty()
    }

    fun startBlank() {
        blankMode = true
        baseBitmap = null
        strokes.clear()
        redo = emptyList()
        loading = false
    }

    fun exportPng(): File = buildExportPng(context, baseBitmap, strokes.toList(), detail?.item?.title ?: "空白画布", blankRatio)

    fun buildAnchor(): kotlinx.serialization.json.JsonObject = buildJsonObject {
        val b = strokes.flatMap { it.points }
        if (b.isNotEmpty()) {
            val minX = b.minOf { it.x }.coerceIn(0f, 1f)
            val minY = b.minOf { it.y }.coerceIn(0f, 1f)
            val maxX = b.maxOf { it.x }.coerceIn(0f, 1f)
            val maxY = b.maxOf { it.y }.coerceIn(0f, 1f)
            put("rect", buildJsonObject {
                put("x", (minX * 10000).roundToInt() / 10000.0)
                put("y", (minY * 10000).roundToInt() / 10000.0)
                put("w", ((maxX - minX).coerceIn(0.005f, 1f) * 10000).roundToInt() / 10000.0)
                put("h", ((maxY - minY).coerceIn(0.005f, 1f) * 10000).roundToInt() / 10000.0)
            })
        }
        put("strokes", buildJsonArray { strokes.forEach { add(it.toJson()) } })
        if (isVideo) {
            put("part", "video")
            put("t", (timeSec * 100).roundToInt() / 100.0)
            if (fps > 0) {
                put("fps", fps)
                put("frame", (timeSec * fps).roundToInt())
            }
        }
    }

    fun sendToChat() {
        if (strokes.isEmpty()) {
            onNotice("先在画布上画几笔")
            return
        }
        val file = runCatching { exportPng() }.getOrElse {
            onNotice("导出图片失败：${it.message}")
            return
        }
        val label = note.trim().ifBlank { "手绘标注" }
        val text = if (isVideo) "$label（视频第 ${timeSec.roundToInt()} 秒）" else label
        repo.queueAnnotation(
            AnnotationDraft(
                file = file,
                name = file.name,
                note = text,
                artifactId = if (blankMode) null else artifactId,
                anchor = buildAnchor(),
            )
        )
        onSentToChat()
    }

    fun saveToArtifact() {
        val aid = artifactId
        if (aid == null || blankMode) {
            onNotice("空白画布没有对应成果，可直接「发送到输入框」")
            return
        }
        if (strokes.isEmpty()) {
            onNotice("先在画布上画几笔")
            return
        }
        saving = true
        val body = buildString {
            append(note.trim().ifBlank { "手绘标注" })
            if (isVideo) append("（视频第 ${(timeSec * 100).roundToInt() / 100.0} 秒）")
        }
        val payload = buildJsonObject {
            put("body", body)
            put("severity", severity)
            put("surface", "image")
            put("author", "android")
            put("anchor", buildAnchor())
            if (isVideo) {
                put("t", (timeSec * 100).roundToInt() / 100.0)
                if (fps > 0) put("fps", fps)
            }
        }
        scope.launch {
            runCatching { repo.postAnnotation(aid, payload) }
                .onSuccess {
                    onNotice("手绘标注已保存到成果")
                    runCatching { repo.fetchArtifactDetail(aid) }.onSuccess { detail = it }
                }
                .onFailure { onNotice("保存标注失败：${it.message}") }
            saving = false
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.padding(start = 4.dp, end = 8.dp, top = 6.dp, bottom = 4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "返回") }
                    Column(Modifier.weight(1f)) {
                        Text("手绘标注", style = MaterialTheme.typography.titleMedium, maxLines = 1)
                        Text(
                            if (blankMode) "空白画布 · 画完发到会话输入框"
                            else detail?.item?.title ?: "正在载入成果…",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (artifactId != null) {
                        TextButton(onClick = { if (blankMode) blankMode = false else startBlank() }) {
                            Text(if (blankMode) "回到成果" else "空白画布", style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    if (!blankMode && artifactId != null) {
                        IconButton(onClick = ::saveToArtifact, enabled = !saving && strokes.isNotEmpty()) {
                            Icon(Icons.Filled.Save, "保存标注到成果", tint = if (strokes.isNotEmpty()) PilotOrange else MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                if (!blankMode && detail != null) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                        FilterChip(selected = !showHistory, onClick = { showHistory = false }, label = { Text("画布") })
                        FilterChip(
                            selected = showHistory,
                            onClick = { showHistory = true },
                            label = { Text("已有标注 ${detail?.annotations?.size ?: 0}") },
                        )
                        if (isVideo) FilterChip(
                            selected = false,
                            onClick = { showHistory = false },
                            label = { Text("视频 · ${duration.roundToInt()}s / ${fps.roundToInt()}fps") },
                        )
                    }
                }
            }
        },
        bottomBar = {
            Surface(color = MaterialTheme.colorScheme.surface) {
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    if (blankMode) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("画布比例", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Spacer(Modifier.width(6.dp))
                            listOf(16f / 9f to "16:9", 9f / 16f to "9:16", 1f to "1:1").forEach { (r, label) ->
                                FilterChip(
                                    selected = blankRatio == r,
                                    onClick = { blankRatio = r },
                                    label = { Text(label, style = MaterialTheme.typography.labelSmall) },
                                )
                                Spacer(Modifier.width(4.dp))
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                    }
                    if (isVideo) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("时间帧", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Spacer(Modifier.width(8.dp))
                            Slider(
                                value = timeSec,
                                onValueChange = { timeSec = it },
                                valueRange = 0f..(duration.toFloat().coerceAtLeast(0.1f)),
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                "${timeSec.roundToInt()}s${if (fps > 0) " · #${(timeSec * fps).roundToInt()}" else ""}",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    // 画笔工具条
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        InkPalette.forEach { c ->
                            Box(
                                Modifier.size(24.dp)
                                    .clip(CircleShape)
                                    .background(Color(c))
                                    .border(
                                        if (ink == c && !erasing) 2.dp else 1.dp,
                                        if (ink == c && !erasing) PilotOrange else MaterialTheme.colorScheme.outline,
                                        CircleShape,
                                    )
                                    .clickable { ink = c; erasing = false },
                            )
                        }
                        Spacer(Modifier.width(4.dp))
                        Widths.forEach { (w, label) ->
                            FilterChip(
                                selected = !erasing && strokeWidth == w,
                                onClick = { strokeWidth = w; erasing = false },
                                label = { Text(label, style = MaterialTheme.typography.labelSmall) },
                            )
                        }
                        IconButton(
                            onClick = { erasing = !erasing },
                            modifier = Modifier.size(32.dp).background(
                                if (erasing) PilotOrange.copy(alpha = 0.16f) else Color.Transparent,
                                RoundedCornerShape(8.dp),
                            ),
                        ) {
                            Icon(Icons.Filled.Deselect, "擦除笔画", tint = if (erasing) PilotOrange else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(18.dp))
                        }
                        IconButton(onClick = {
                            if (strokes.isNotEmpty()) { redo = redo + strokes.last(); strokes.removeAt(strokes.lastIndex) }
                        }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.AutoMirrored.Filled.Undo, "撤销", modifier = Modifier.size(18.dp))
                        }
                        IconButton(onClick = { strokes.clear(); redo = emptyList() }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Filled.Delete, "清空", modifier = Modifier.size(18.dp))
                        }
                    }
                    Spacer(Modifier.height(6.dp))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = note,
                            onValueChange = { note = it },
                            placeholder = { Text("补一句修改要求（可选）", style = MaterialTheme.typography.labelSmall) },
                            modifier = Modifier.weight(1f),
                            singleLine = true,
                            shape = RoundedCornerShape(14.dp),
                        )
                        if (!blankMode) {
                            Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                Severities.forEach { (key, label) ->
                                    FilterChip(
                                        selected = severity == key,
                                        onClick = { severity = key },
                                        label = { Text(label, style = MaterialTheme.typography.labelSmall) },
                                    )
                                }
                            }
                        }
                        Row(
                            Modifier.background(PilotOrange, RoundedCornerShape(14.dp))
                                .clickable(enabled = strokes.isNotEmpty(), onClick = ::sendToChat)
                                .padding(horizontal = 12.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, null, tint = Color.White, modifier = Modifier.size(16.dp))
                            Text("发到输入框", style = MaterialTheme.typography.labelMedium, color = Color.White)
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            if (showHistory && detail != null) {
                AnnotationHistory(detail!!, onDelete = { nid ->
                    val aid = detail!!.item.id
                    scope.launch {
                        runCatching { repo.removeAnnotation(aid, nid) }
                            .onSuccess { runCatching { repo.fetchArtifactDetail(aid) }.onSuccess { detail = it } }
                            .onFailure { onNotice("删除标注失败：${it.message}") }
                    }
                })
            } else if (loading || (artifactId != null && !blankMode && detail == null)) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp, color = PilotOrange)
                        if (frameError.isNotBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Text(frameError, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
                        }
                    }
                }
            } else {
                BoxWithConstraints(
                    Modifier.fillMaxSize().padding(12.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    val ratio = baseBitmap?.let { it.width.toFloat() / it.height.coerceAtLeast(1) } ?: blankRatio
                    val w = if (maxWidth.value / maxHeight.value > ratio) maxHeight * ratio else maxWidth
                    val h = (w.value / ratio).dp
                    Box(
                        Modifier
                            .size(w, h)
                            .clip(RoundedCornerShape(10.dp))
                            .border(BorderStroke(1.dp, MaterialTheme.colorScheme.outline))
                            .background(Color.White),
                    ) {
                        Canvas(
                            Modifier.fillMaxSize().pointerInput(erasing, ink, strokeWidth) {
                                detectDragGestures(
                                    onDragStart = { pos ->
                                        val p = Offset((pos.x / size.width).coerceIn(0f, 1f), (pos.y / size.height).coerceIn(0f, 1f))
                                        if (erasing) {
                                            strokes.removeAll { s -> s.points.any { (it - p).getDistance() < 0.035f } }
                                        } else {
                                            strokes.add(InkStroke(ink, strokeWidth, listOf(p)))
                                        }
                                    },
                                    onDrag = { change, _ ->
                                        val p = Offset((change.position.x / size.width).coerceIn(0f, 1f), (change.position.y / size.height).coerceIn(0f, 1f))
                                        if (erasing) {
                                            strokes.removeAll { s -> s.points.any { (it - p).getDistance() < 0.035f } }
                                        } else {
                                            val last = strokes.lastOrNull() ?: return@detectDragGestures
                                            strokes[strokes.lastIndex] = last.copy(points = last.points + p)
                                        }
                                    },
                                    onDragEnd = { redo = emptyList() },
                                )
                            },
                        ) {
                            val bitmap = baseBitmap
                            if (bitmap != null) {
                                drawImage(bitmap, dstSize = IntSize(size.width.toInt(), size.height.toInt()))
                            } else {
                                // 空白画布淡网格，方便定位
                                val step = size.width / 8f
                                for (i in 1..7) {
                                    drawLine(Color(0xFFE5E7EBL), Offset(i * step, 0f), Offset(i * step, size.height), 1f)
                                    drawLine(Color(0xFFE5E7EBL), Offset(0f, i * step), Offset(size.width, i * step), 1f)
                                }
                            }
                            existingStrokes.forEach { s ->
                                drawPath(
                                    path = s.path(size),
                                    color = Color(s.color).copy(alpha = 0.35f),
                                    style = Stroke(width = s.width * size.width, cap = StrokeCap.Round, join = StrokeJoin.Round),
                                )
                            }
                            strokes.forEach { s ->
                                drawPath(
                                    path = s.path(size),
                                    color = Color(s.color),
                                    style = Stroke(width = s.width * size.width, cap = StrokeCap.Round, join = StrokeJoin.Round),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AnnotationHistory(detail: ArtifactDetail, onDelete: (String) -> Unit) {
    Column(Modifier.fillMaxSize().padding(14.dp)) {
        Text("已有标注（${detail.annotations.size}）", style = MaterialTheme.typography.titleSmall)
        Spacer(Modifier.height(8.dp))
        if (detail.annotations.isEmpty()) {
            EmptyState("还没有标注", "回到画布画几笔，或保存后会显示在这里")
        } else {
            androidx.compose.foundation.lazy.LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                items(detail.annotations.size) { idx ->
                    val note: AnnotationItem = detail.annotations[idx]
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = MaterialTheme.colorScheme.surface,
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
                    ) {
                        Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text("#${note.seq} ${note.body}", style = MaterialTheme.typography.bodySmall, maxLines = 3)
                                val t = runCatching { note.anchor["t"]?.jsonPrimitive?.content }.getOrNull()
                                val info = listOfNotNull(note.severity, if (t != null) "${t}s" else null, relativeTime(note.createdAt)).joinToString(" · ")
                                Text(info, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            IconButton(onClick = { onDelete(note.id) }) {
                                Icon(Icons.Filled.Delete, "删除标注", modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

/** 把底图与手绘合成为一张 PNG，作为会话输入框的待发图片附件。 */
private fun buildExportPng(
    context: Context,
    base: androidx.compose.ui.graphics.ImageBitmap?,
    strokes: List<InkStroke>,
    title: String,
    blankRatio: Float,
): File {
    val width = base?.width ?: 1080
    val height = base?.height ?: (1080f / blankRatio).roundToInt().coerceAtLeast(1)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    val canvas = AndroidCanvas(bitmap)
    canvas.drawColor(android.graphics.Color.WHITE)
    if (base != null) {
        canvas.drawBitmap(base.asAndroidBitmap(), 0f, 0f, null)
    } else {
        val grid = Paint().apply { color = 0xFFE5E7EB.toInt(); strokeWidth = 1f }
        val step = width / 8f
        for (i in 1..7) {
            canvas.drawLine(i * step, 0f, i * step, height.toFloat(), grid)
            canvas.drawLine(0f, i * step, width.toFloat(), i * step, grid)
        }
    }
    val paint = Paint().apply {
        isAntiAlias = true
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    strokes.forEach { s ->
        paint.color = s.color.toInt()
        paint.strokeWidth = s.width * width
        val path = AndroidPath()
        s.points.forEachIndexed { idx, p ->
            val x = p.x * width
            val y = p.y * height
            if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        if (s.points.size == 1) path.lineTo(s.points[0].x * width + 1f, s.points[0].y * height)
        canvas.drawPath(path, paint)
    }
    val dir = File(context.cacheDir, "annotations").apply { mkdirs() }
    val stamp = SimpleDateFormat("MMdd-HHmmss", Locale.CHINA).format(Date())
    val safe = title.replace(Regex("""[\\/:*?"<>|\s]+"""), "_").take(24)
    val file = File(dir, "手绘标注-$safe-$stamp.png")
    file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 95, it) }
    return file
}
