package com.pilotv.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PairUriTest {
    private val uri = "pilotv://pair?v=1&h=https%3A%2F%2F192.168.1.24%3A5186&c=k7m2qp&s=" +
        "Zk3n0Q9r8sT2vW5xY7aB1cD4eF6gH8jK&n=nas"

    @Test
    fun parsesQrUri() {
        val payload = PairUriParser.parse(uri)
        requireNotNull(payload)
        assertEquals("https://192.168.1.24:5186", payload.origin)
        assertEquals("K7M2QP", payload.code)
        assertEquals("Zk3n0Q9r8sT2vW5xY7aB1cD4eF6gH8jK", payload.secret)
        assertEquals("nas", payload.serverName)
        assertTrue(payload.isComplete)
    }

    @Test
    fun findsUriInsideSharedText() {
        val text = "把这台机器连上手机：\n$uri\n5 分钟内有效"
        assertEquals("K7M2QP", PairUriParser.parse(text)?.code)
    }

    @Test
    fun parsesManualThreeLines() {
        val payload = PairUriParser.parseManual("192.168.1.24:5186\nK7M2QP\nABCDEFGH1234567890")
        requireNotNull(payload)
        assertEquals("https://192.168.1.24:5186", payload.origin)
        assertEquals("K7M2QP", payload.code)
    }

    @Test
    fun keepsExplicitSchemeAndPort() {
        assertEquals("http://10.0.0.5:3001", PairUriParser.normalizeOrigin("http://10.0.0.5:3001/"))
        assertEquals("https://nas.tail2b98e5.ts.net", PairUriParser.normalizeOrigin("nas.tail2b98e5.ts.net"))
    }

    @Test
    fun rejectsGarbage() {
        assertNull(PairUriParser.parse("https://example.com"))
        assertNull(PairUriParser.parseManual("only one line"))
        assertNull(PairUriParser.parse("pilotv://pair?c=ABC&s=short"))
    }

    @Test
    fun parsesAlternateOrigins() {
        // 服务端把「局域网 + 公网隧道」两个入口一起写进 a 参数，用 | 分隔。
        val withAlts = "pilotv://pair?v=1&h=https%3A%2F%2Fpilotv.victlink.com" +
            "&a=http%3A%2F%2F192.168.1.24%3A5187%7Chttps%3A%2F%2Fnas.tail2b98e5.ts.net%3A5186" +
            "&c=k7m2qp&s=Zk3n0Q9r8sT2vW5xY7aB1cD4eF6gH8jK"
        val payload = requireNotNull(PairUriParser.parse(withAlts))
        assertEquals("https://pilotv.victlink.com", payload.origin)
        assertEquals(
            listOf("http://192.168.1.24:5187", "https://nas.tail2b98e5.ts.net:5186"),
            payload.alternates,
        )
        // 主入口永远排在最前面，试连顺序由它决定。
        assertEquals("https://pilotv.victlink.com", payload.candidates.first())
        assertEquals(3, payload.candidates.size)
    }

    @Test
    fun dropsDuplicateAndMalformedAlternates() {
        // javascript: 这种不是 http(s) 入口，必须丢弃；单标签主机名（Tailscale 的 nas）
        // 是合法的，不能顺手拒掉。
        val messy = "pilotv://pair?v=1&h=https%3A%2F%2Fpilotv.victlink.com" +
            "&a=https%3A%2F%2Fpilotv.victlink.com%7Cjavascript%3Aalert(1)%7Chttp%3A%2F%2F10.0.0.9%3A5187" +
            "&c=K7M2QP&s=Zk3n0Q9r8sT2vW5xY7aB1cD4eF6gH8jK"
        val payload = requireNotNull(PairUriParser.parse(messy))
        // 主地址又出现在备用里要去掉；解析不出来的条目丢掉，不能让整张码作废。
        assertEquals(listOf("http://10.0.0.9:5187"), payload.alternates)
        assertEquals(2, payload.candidates.size)
    }

    @Test
    fun oldServerWithoutAlternatesStillWorks() {
        // 老版本服务端不写 a 参数；这种情况必须照旧可用，否则升级顺序会变成硬耦合。
        val payload = requireNotNull(PairUriParser.parse(uri))
        assertTrue(payload.alternates.isEmpty())
        assertEquals(listOf("https://192.168.1.24:5186"), payload.candidates)
    }
}
