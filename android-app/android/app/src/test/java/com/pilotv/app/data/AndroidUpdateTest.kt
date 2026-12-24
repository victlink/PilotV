package com.pilotv.app.data

import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class AndroidUpdateTest {
    private val payload = PilotJson.parseToJsonElement("""
        {
          "current": "0.5.0",
          "latest": "0.5.0",
          "versionCode": 14,
          "hasUpdate": true,
          "downloadUrl": "/api/android/update/download",
          "directUrl": "/download/pilotv-android-latest.apk",
          "sha256": "abc123",
          "size": 2559459,
          "notes": "完整 Web 模式与设置页更新"
        }
    """.trimIndent()).jsonObject

    @Test
    fun parse旧版返回有更新() {
        val info = AndroidUpdate.parse(payload, "0.4.0", 13)
        assertTrue(info.hasUpdate)
        assertEquals("0.5.0", info.latest)
        assertEquals(14, info.versionCode)
        assertEquals("/api/android/update/download", info.downloadUrl)
        assertEquals("abc123", info.sha256)
        assertEquals("完整 Web 模式与设置页更新", info.notes)
    }

    @Test
    fun parse同版或更高版不提示更新() {
        assertFalse(AndroidUpdate.parse(payload, "0.5.0", 14).hasUpdate)
        assertFalse(AndroidUpdate.parse(payload, "0.6.0", 15).hasUpdate)
    }

    @Test
    fun compareVersions按数值段比较() {
        assertTrue(AndroidUpdate.compareVersions("0.4.0", "0.5.0") < 0)
        assertTrue(AndroidUpdate.compareVersions("0.10.0", "0.9.0") > 0)
        assertEquals(0, AndroidUpdate.compareVersions("0.5.0", "0.5.0"))
    }

    @Test
    fun verifySha256校验下载完整性() {
        val file = File.createTempFile("pilotv-update-test", ".apk").apply {
            writeBytes(byteArrayOf(1, 2, 3, 4))
            deleteOnExit()
        }
        val expected = AndroidUpdate.sha256Of(file)
        assertTrue(AndroidUpdate.verifySha256(file, expected))
        assertTrue(AndroidUpdate.verifySha256(file, ""))
        assertFalse(AndroidUpdate.verifySha256(file, "deadbeef"))
    }
}
