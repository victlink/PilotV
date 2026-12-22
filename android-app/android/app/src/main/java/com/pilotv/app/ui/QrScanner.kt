package com.pilotv.app.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Size
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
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
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.MultiFormatReader
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 扫码。用 CameraX 取流 + ZXing 纯 JVM 解码，不依赖 Google Play 服务 ——
 * 国内不少机型没有 GMS，用 ML Kit 会直接「扫码按钮点了没反应」。
 *
 * onDecoded 返回 true 表示这条内容被接住了（停止取流），返回 false 表示不是我们要的
 * 内容（界面已经提示过），扫码头会自己恢复，用户可以接着扫下一张 —— 之前这里固定只
 * 认第一张，扫错一次就得退出重进。
 */
@Composable
fun QrScanner(onDecoded: (String) -> Boolean, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    var granted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        )
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        granted = ok
    }
    LaunchedEffect(Unit) {
        if (!granted) launcher.launch(Manifest.permission.CAMERA)
    }

    if (!granted) {
        // 相机权限被拒时也必须能选图：联想/国产平板首次安装常默认拒相机，
        // 不能让「不给相机权限」等于「完全没法配对」。
        var pickErr by remember { mutableStateOf<String?>(null) }
        val fallbackReader = remember { newQrReader() }
        val pickFallback = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
            if (uri == null) return@rememberLauncherForActivityResult
            pickErr = null
            val text = runCatching {
                context.contentResolver.openInputStream(uri)?.use { input ->
                    BitmapFactory.decodeStream(input)?.let { decodeBitmap(it, fallbackReader) }
                }
            }.getOrNull()
            if (text.isNullOrBlank()) {
                pickErr = "这张图里没识别到二维码，请选清晰、完整的原图"
            } else {
                beepAndVibrate(context)
                onDecoded(text)
            }
        }
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("相机未授权，可以直接从相册选二维码截图", style = MaterialTheme.typography.bodyMedium)
                Button(onClick = { launcher.launch(Manifest.permission.CAMERA) }) { Text("授权相机") }
                OutlinedButton(onClick = { pickFallback.launch("image/*") }) { Text("从相册选图") }
                pickErr?.let { Text(it, color = androidx.compose.ui.graphics.Color(0xFFFFCC80), style = MaterialTheme.typography.bodySmall) }
            }
        }
        return
    }

    val lifecycleOwner = LocalLifecycleOwner.current
    val executor = remember { Executors.newSingleThreadExecutor() }
    val handled = remember { AtomicBoolean(false) }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val reader = remember { newQrReader() }
    val previewView = remember { PreviewView(context).apply { scaleType = PreviewView.ScaleType.FILL_CENTER } }
    var pickError by remember { mutableStateOf<String?>(null) }

    // 从相册选一张已经保存好的二维码截图来配对。相机扫不到（无摄像头、二维码只存在
    // 相册里、平板前置对着屏幕反光）时的兜底路径。解码走与相机帧同一个 reader / 回调，
    // 复用「确认证书 → 握手」整套流程，不引入第二套配对逻辑。
    val pickImage = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        pickError = null
        val text = runCatching {
            context.contentResolver.openInputStream(uri)?.use { input ->
                BitmapFactory.decodeStream(input)?.let { decodeBitmap(it, reader) }
            }
        }.getOrNull()
        if (text.isNullOrBlank()) {
            pickError = "这张图里没识别到二维码，请选清晰、完整的原图（不要被缩放/裁切）"
        } else if (handled.compareAndSet(false, true)) {
            beepAndVibrate(context)
            if (!onDecoded(text)) {
                mainHandler.postDelayed({ handled.set(false) }, 1200)
            }
        }
    }

    DisposableEffect(Unit) {
        val future = ProcessCameraProvider.getInstance(context)
        val listener = Runnable {
            val provider = future.get()
            val preview = Preview.Builder().build().also { it.setSurfaceProvider(previewView.surfaceProvider) }
            // 默认分析分辨率只有 640×480。配对串带地址+6 位码+32 位密钥，二维码版本偏高
            // （v8 以上），480p 下模块只有两三个像素，远一点就解不出来。抬到 720p 一档，
            // 再用 CLOSEST_HIGHER_THEN_LOWER 兜住不支持 1280×720 的机型。
            val resolution = ResolutionSelector.Builder()
                .setResolutionStrategy(
                    ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)
                )
                .build()
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setResolutionSelector(resolution)
                .build()

            analysis.setAnalyzer(executor) { proxy ->
                if (handled.get()) {
                    proxy.close()
                    return@setAnalyzer
                }
                val text = decodeQr(proxy, reader)
                proxy.close()
                if (!text.isNullOrBlank() && handled.compareAndSet(false, true)) {
                    mainHandler.post {
                        beepAndVibrate(context)
                        if (!onDecoded(text)) {
                            // 不是配对码：停 1.2 秒再恢复，避免同一张错码每秒响一次。
                            mainHandler.postDelayed({ handled.set(false) }, 1200)
                        }
                    }
                }
            }
            runCatching {
                provider.unbindAll()
                provider.bindToLifecycle(lifecycleOwner, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
            }
        }
        future.addListener(listener, ContextCompat.getMainExecutor(context))

        onDispose {
            runCatching { future.get().unbindAll() }
            executor.shutdown()
        }
    }

    Box(modifier.fillMaxSize()) {
        AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
        pickError?.let { msg ->
            Text(
                msg,
                style = MaterialTheme.typography.bodySmall,
                color = androidx.compose.ui.graphics.Color(0xFFFFCC80),
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(16.dp),
            )
        }
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            OutlinedButton(onClick = { pickImage.launch("image/*") }) {
                Text("从相册选图")
            }
            Text(
                "把电脑上的二维码放进画面，或从相册选一张截图",
                style = MaterialTheme.typography.bodySmall,
                color = androidx.compose.ui.graphics.Color.White,
            )
        }
    }
}

private fun decodeQr(proxy: ImageProxy, reader: MultiFormatReader): String? {
    return try {
        val plane = proxy.planes.firstOrNull() ?: return null
        val buffer = plane.buffer
        val bytes = ByteArray(buffer.remaining())
        buffer.get(bytes)

        val width = proxy.width
        val height = proxy.height
        val gray = packGray(bytes, width, height, plane.rowStride, plane.pixelStride)

        // 先按原方向解一次：ZXing 的 QR 检测靠三个定位图形，本身与方向无关，
        // 绝大多数机型这一步就能出结果。
        decodeGray(gray, width, height, reader)?.let { return it }

        // 再转正一次重试：部分机型/角度的检出版本差异会把原方向的图漏掉。
        val rotation = ((proxy.imageInfo.rotationDegrees % 360) + 360) % 360
        if (rotation == 0) return null
        val rotated = rotateGray(gray, width, height, rotation)
        decodeGray(rotated.data, rotated.width, rotated.height, reader)
    } catch (_: Throwable) {
        null
    }
}

/** 识别成功的反馈：提示音 + 短震动。静音场景靠震动，嘈杂场景靠声音。 */
private fun beepAndVibrate(context: Context) {
    runCatching {
        val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 90)
        tone.startTone(ToneGenerator.TONE_PROP_BEEP, 140)
        Handler(Looper.getMainLooper()).postDelayed({ runCatching { tone.release() } }, 400)
    }
    runCatching {
        val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val manager = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            manager?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        vibrator?.vibrate(VibrationEffect.createOneShot(45, VibrationEffect.DEFAULT_AMPLITUDE))
    }
}
