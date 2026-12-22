package com.pilotv.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/**
 * 用真实二维码图片跑「打包 → 旋转 → 解码」整条链路。
 *
 * 图片是宿主 `/api/pilotv/pair/render.svg` 同款生成器（vendor/qrcode.mjs）产出的
 * 灰度位图，内容是完整的配对串（主入口 + 备用入口 + 6 位码 + 32 位密钥），
 * 版本 9（53×53 模块）—— 和线上实际下发的那张一样密。
 *
 * 为什么必须有这条：扫码这件事没办法在 CI 里举着手机测，而「相机有画面但永远
 * 扫不出」正是上一版发出去的状态。至少要保证：给一张正确的码，解码这层一定出结果，
 * 而且四个方向都行（手机竖着拿，传感器出来的是横着的图）。
 */
class QrDecodeTest {

    private val expected = "pilotv://pair?v=1&h=https%3A%2F%2Fnas.tail2b98e5.ts.net%3A5186" +
        "&a=http%3A%2F%2F192.168.1.24%3A5187&c=K7M2QP" +
        "&s=Zk3n0Q9r8sT2vW5xY7aB1cD4eF6gH8jK&n=nas&ttl=300"

    private val qr: GrayImage by lazy { loadPgm("/pair-qr.pgm") }

    @Test
    fun decodesRealPairQr() {
        val text = decodeGray(qr.data, qr.width, qr.height, newQrReader())
        assertEquals(expected, text)
    }

    @Test
    fun decodesWhenFrameComesInLandscape() {
        // 相机给的是传感器方向（竖持手机时整体转了 90°），两条路径都要出结果：
        // 原方向（QR 检测与方向无关）+ 转正后重试（真机上真正兜底的那条）。
        for (deg in listOf(90, 180, 270)) {
            val rotated = rotateGray(qr.data, qr.width, qr.height, deg)
            val direct = decodeGray(rotated.data, rotated.width, rotated.height, newQrReader())
            val back = rotateGray(rotated.data, rotated.width, rotated.height, 360 - deg)
            val restored = decodeGray(back.data, back.width, back.height, newQrReader())
            assertNotNull("旋转 $deg° 后直接解码失败", direct)
            assertEquals(expected, restored)
            assertEquals(expected, direct)
        }
    }

    @Test
    fun decodesWithCameraRowPadding() {
        // 真机上 Y 平面带行填充（rowStride > width）。把紧凑图重新加上填充，
        // 再用 packGray 摊平，验证跨距处理不会把图像弄斜。
        val width = qr.width
        val height = qr.height
        val rowStride = width + 64
        val padded = ByteArray(rowStride * height) { 0x7f }
        for (y in 0 until height) {
            System.arraycopy(qr.data, y * width, padded, y * rowStride, width)
        }
        val gray = packGray(padded, width, height, rowStride, 1)
        assertEquals(expected, decodeGray(gray, width, height, newQrReader()))
    }

    private fun loadPgm(path: String): GrayImage {
        val bytes = requireNotNull(javaClass.getResourceAsStream(path)) { "缺少测试资源 $path" }
            .use { it.readBytes() }
        // P5 头：魔数 / 宽高 / 最大值，三段之间用空白分隔
        val header = mutableListOf<String>()
        var index = 0
        while (header.size < 4 && index < bytes.size) {
            while (index < bytes.size && bytes[index].toInt().toChar().isWhitespace()) index++
            val start = index
            while (index < bytes.size && !bytes[index].toInt().toChar().isWhitespace()) index++
            if (index > start) header.add(String(bytes, start, index - start, Charsets.US_ASCII))
        }
        index++ // 跳过分隔空白
        val width = header[1].toInt()
        val height = header[2].toInt()
        val data = bytes.copyOfRange(index, index + width * height)
        return GrayImage(data, width, height)
    }
}
