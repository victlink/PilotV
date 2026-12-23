package com.pilotv.app.ui

import com.pilotv.app.data.Host
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRuntimeTest {
    private fun host(origin: String, deviceOrigin: String = "", pinned: String? = null) = Host(
        id = "dev_1",
        name = "test",
        origin = origin,
        token = "jwt",
        pinnedSha256 = pinned,
        deviceOrigin = deviceOrigin,
    )

    @Test
    fun entryUrlWithoutDeviceOriginUsesRoot() {
        assertEquals("https://pilotv.example/", WebRuntime.entryUrl(host("https://pilotv.example/")))
    }

    @Test
    fun entryUrlEncodesDeviceOrigin() {
        val url = WebRuntime.entryUrl(host("https://pilotv.example", "http://127.0.0.1:3001"))
        assertEquals("https://pilotv.example/?d=http%3A%2F%2F127.0.0.1%3A3001", url)
    }

    @Test
    fun matchesPinRequiresPinnedFingerprint() {
        val pin = "sha256/abc123"
        assertTrue(WebRuntime.matchesPin(pin, pin))
        assertFalse(WebRuntime.matchesPin("sha256/other", pin))
        assertFalse(WebRuntime.matchesPin(null, pin))
        assertFalse(WebRuntime.matchesPin(pin, null))
    }
}
