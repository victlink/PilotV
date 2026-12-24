package com.pilotv.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * WebView 入口排序：手机 WebView 走系统 DNS，解析不了 Tailscale MagicDNS（*.ts.net），
 * 所以要优先加载 IP 字面量入口（现有局域网 IP / 由域名派生的 Tailscale IP）。
 */
class WebOriginsTest {
    @Test
    fun detectsIpLiteralOrigins() {
        assertTrue(isIpLiteralOrigin("https://192.168.1.179:5186"))
        assertTrue(isIpLiteralOrigin("http://10.0.0.5:3001"))
        assertTrue(isIpLiteralOrigin("https://100.120.169.61:5186"))
        assertFalse(isIpLiteralOrigin("https://marc-pc.tail2b98e5.ts.net:5186"))
        assertFalse(isIpLiteralOrigin("https://pilotv.victlink.com"))
    }

    @Test
    fun derivesTailscaleIpForMagicDnsOrigin() {
        // 无端口 / 443 的 ts.net 入口多半是 Tailscale Serve，改指网关固定监听的 5186。
        assertEquals(listOf("https://100.120.169.61:5186"), derivedIpOrigins("https://marc-pc.tail2b98e5.ts.net"))
        assertEquals(listOf("https://100.120.169.61:5186"), derivedIpOrigins("https://marc-pc.tail2b98e5.ts.net:5186"))
        assertEquals(listOf("https://100.117.103.34:5186"), derivedIpOrigins("https://leos-mac-studio.tail2b98e5.ts.net"))
        assertTrue(derivedIpOrigins("https://pilotv.victlink.com").isEmpty())
    }

    @Test
    fun prefersIpEndpointsForWebView() {
        val ts = HostEndpoint("https://marc-pc.tail2b98e5.ts.net", null)
        val lan = HostEndpoint("https://192.168.1.179:5186", "sha256/lan")
        val order = webEndpointOrder(listOf(ts, lan)).map { it.origin }
        assertEquals(
            listOf(
                "https://192.168.1.179:5186",
                "https://100.120.169.61:5186",
                "https://marc-pc.tail2b98e5.ts.net",
            ),
            order,
        )
    }

    @Test
    fun keepsExistingIpEndpointPinAndDoesNotDuplicateDerived() {
        val lan = HostEndpoint("https://192.168.1.179:5186", "sha256/lan")
        val tsTail = HostEndpoint("https://marc-pc.tail2b98e5.ts.net:5186", null)
        val order = webEndpointOrder(listOf(tsTail, lan))
        assertEquals("https://192.168.1.179:5186", order.first().origin)
        assertEquals("sha256/lan", order.first().pinnedSha256)
        assertEquals(3, order.size)
    }
}
