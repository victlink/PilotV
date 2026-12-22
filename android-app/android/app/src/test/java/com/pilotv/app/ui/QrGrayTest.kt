package com.pilotv.app.ui

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 灰度打包/旋转的下标，错一格就是「相机有画面但永远扫不出」，
 * 肉眼几乎看不出来，所以逐格钉住。
 *
 * 用 3×2 的图（不是正方形）：正方形的图旋转写错 x/y 也能凑巧对上。
 */
class QrGrayTest {
    private val src = byteArrayOf(
        1, 2, 3,
        4, 5, 6,
    )

    @Test
    fun packsRowsSkippingPadding() {
        // 宽 3、高 2，rowStride 取 5（每行多 2 字节填充）
        val yuv = byteArrayOf(
            1, 2, 3, 0, 0,
            4, 5, 6, 0, 0,
        )
        assertArrayEquals(src, packGray(yuv, 3, 2, 5, 1))
    }

    @Test
    fun packsPixelStride() {
        // 理论上 Y 平面 pixelStride 是 1，但驱动不一定守规矩
        val yuv = byteArrayOf(
            1, 9, 2, 9, 3, 9,
            4, 9, 5, 9, 6, 9,
        )
        assertArrayEquals(src, packGray(yuv, 3, 2, 6, 2))
    }

    @Test
    fun packStopsAtBufferEnd() {
        // 缓冲区比 rowStride*height 短（最后一行的填充常被裁掉），不能越界
        val yuv = byteArrayOf(
            1, 2, 3, 0, 0,
            4, 5, 6,
        )
        assertArrayEquals(src, packGray(yuv, 3, 2, 5, 1))
    }

    @Test
    fun rotatesClockwise90() {
        // 3×2 → 2×3
        val out = rotateGray(src, 3, 2, 90)
        assertEquals(2, out.width)
        assertEquals(3, out.height)
        // 原图：
        //   1 2 3
        //   4 5 6
        // 顺时针 90°：
        //   4 1
        //   5 2
        //   6 3
        assertArrayEquals(byteArrayOf(4, 1, 5, 2, 6, 3), out.data)
    }

    @Test
    fun rotates180() {
        val out = rotateGray(src, 3, 2, 180)
        assertEquals(3, out.width)
        assertEquals(2, out.height)
        assertArrayEquals(byteArrayOf(6, 5, 4, 3, 2, 1), out.data)
    }

    @Test
    fun rotates270() {
        val out = rotateGray(src, 3, 2, 270)
        assertEquals(2, out.width)
        assertEquals(3, out.height)
        // 逆时针 90°：
        //   3 6
        //   2 5
        //   1 4
        assertArrayEquals(byteArrayOf(3, 6, 2, 5, 1, 4), out.data)
    }

    @Test
    fun zeroRotationIsNoop() {
        val out = rotateGray(src, 3, 2, 0)
        assertEquals(3, out.width)
        assertEquals(2, out.height)
        assertArrayEquals(src, out.data)
    }

    @Test
    fun negativeRotationNormalizes() {
        assertEquals(rotateGray(src, 3, 2, 270).data.toList(), rotateGray(src, 3, 2, -90).data.toList())
    }
}
