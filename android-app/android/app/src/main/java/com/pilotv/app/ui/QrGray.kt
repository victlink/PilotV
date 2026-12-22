package com.pilotv.app.ui

import android.graphics.Bitmap
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * 相机帧 → 灰度图 的纯计算部分。
 *
 * 单独拆出来有两个原因：
 * 1. 不依赖 Android 类，能在 JVM 单测里跑（ImageProxy 在单测里造不出来），
 *    可以用真实二维码图片把「打包 → 旋转 → 解码」整条链路跑一遍；
 * 2. 这里的下标算错一格，症状是「相机有画面但永远扫不出」，很难靠肉眼看出来，
 *    必须有单测钉住。
 */

internal fun newQrReader() = MultiFormatReader().apply {
    setHints(
        mapOf(
            DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
            DecodeHintType.TRY_HARDER to true,
            DecodeHintType.CHARACTER_SET to "UTF-8",
        )
    )
}

/** 灰度图 → 文本。灰度数组必须是紧凑的 width × height（无行填充）。 */
internal fun decodeGray(gray: ByteArray, width: Int, height: Int, reader: MultiFormatReader): String? =
    runCatching {
        val source = PlanarYUVLuminanceSource(gray, width, height, 0, 0, width, height, false)
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    }.getOrNull()

/**
 * 相册选来的静态图片 → 文本。和相机帧不同，Bitmap 是 ARGB 像素，用 RGBLuminanceSource。
 *
 * 配对二维码版本偏高（地址+6 位码+32 位密钥），截图缩放后模块可能变小；ZXing 的
 * TRY_HARDER 已经在 reader hints 里打开。仍解不出时由调用方提示用户换原图/更清晰的图。
 */
internal fun decodeBitmap(bitmap: Bitmap, reader: MultiFormatReader): String? =
    runCatching {
        val w = bitmap.width
        val h = bitmap.height
        if (w <= 0 || h <= 0) return null
        val pixels = IntArray(w * h)
        bitmap.getPixels(pixels, 0, w, 0, 0, w, h)
        val source = RGBLuminanceSource(w, h, pixels)
        reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    }.getOrNull()


internal data class GrayImage(val data: ByteArray, val width: Int, val height: Int)

/**
 * 把 YUV_420_888 的 Y 平面打包成紧凑灰度图（width × height）。
 *
 * 相机给的 Y 平面几乎总带行填充（rowStride > width），直接把 buffer 丢给 ZXing
 * 会让图像斜着错位；这里统一摊平成无填充的数组，后面就不用再关心跨距了。
 */
internal fun packGray(
    yuv: ByteArray,
    width: Int,
    height: Int,
    rowStride: Int,
    pixelStride: Int,
): ByteArray {
    val w = width.coerceAtLeast(0)
    val h = height.coerceAtLeast(0)
    val out = ByteArray(w * h)
    if (w == 0 || h == 0) return out
    val ps = pixelStride.coerceAtLeast(1)
    val rs = rowStride.coerceAtLeast(w * ps)
    for (y in 0 until h) {
        val base = y * rs
        if (base >= yuv.size) break
        if (ps == 1) {
            val n = minOf(w, yuv.size - base)
            System.arraycopy(yuv, base, out, y * w, n)
        } else {
            var i = base
            var o = y * w
            for (x in 0 until w) {
                if (i >= yuv.size) break
                out[o + x] = yuv[i]
                i += ps
            }
        }
    }
    return out
}

/**
 * 顺时针旋转 degrees 度。只支持 90 的整数倍（相机上报的 rotationDegrees 就是）。
 *
 * 为什么不用 LuminanceSource.rotateCounterClockwise()：PlanarYUVLuminanceSource
 * 没有实现它，继承下来的是「抛 UnsupportedOperationException」。之前就是这么写的，
 * 于是只要 rotationDegrees != 0（竖持手机几乎必然 90），每一帧都在这里抛异常，
 * 被 catch 吞掉后表现为「相机能看到二维码，但没有任何反应」。
 */
internal fun rotateGray(src: ByteArray, width: Int, height: Int, degrees: Int): GrayImage {
    val deg = ((degrees % 360) + 360) % 360
    if (deg == 0 || width <= 0 || height <= 0) return GrayImage(src, width, height)
    val out = ByteArray(width * height)
    when (deg) {
        90 -> {
            // dst 宽 = height，高 = width
            for (y in 0 until height) {
                val row = y * width
                for (x in 0 until width) {
                    out[x * height + (height - 1 - y)] = src[row + x]
                }
            }
            return GrayImage(out, height, width)
        }
        180 -> {
            for (y in 0 until height) {
                val row = y * width
                val dstRow = (height - 1 - y) * width
                for (x in 0 until width) {
                    out[dstRow + (width - 1 - x)] = src[row + x]
                }
            }
            return GrayImage(out, width, height)
        }
        270 -> {
            for (y in 0 until height) {
                val row = y * width
                for (x in 0 until width) {
                    out[(width - 1 - x) * height + y] = src[row + x]
                }
            }
            return GrayImage(out, height, width)
        }
        else -> return GrayImage(src, width, height)
    }
}
