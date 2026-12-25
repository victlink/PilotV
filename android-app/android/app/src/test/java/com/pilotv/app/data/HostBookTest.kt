package com.pilotv.app.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 这几条测的不是「代码能跑」，而是两种真会出事的场景：
 *  · 升级 App 后旧的本机记录读不出来 → 用户被无故踢下线、要重新扫码；
 *  · 风险等级判错 → 高风险请求从通知栏一键放行，或者反过来低风险也要回电脑。
 */
class HostBookTest {
    private fun host(id: String = "dev_1"): Host = Host(
        id = id,
        name = "nas",
        origin = "https://192.168.1.24:5186",
        token = "jwt-token",
        pinnedSha256 = "sha256/abc",
        deviceOrigin = "http://127.0.0.1:3001",
        serverName = "nas",
        pairedAt = 1_700_000_000_000L,
        lastSeenAt = 1_700_000_100_000L,
    )

    @Test
    fun roundTripsBook() {
        val book = HostBook(hosts = listOf(host()), activeId = "dev_1")
        val raw = PilotJson.encodeToString(HostBook.serializer(), book)
        val back = PilotJson.decodeFromString(HostBook.serializer(), raw)
        assertEquals(book, back)
        assertEquals("http://127.0.0.1:3001", back.hosts.single().deviceOrigin)
    }

    @Test
    fun decodesBookWrittenByOlderVersion() {
        // 老版本没有 deviceOrigin / serverName / 通知开关这几个字段。
        val raw = """
            {"version":1,"hosts":[{"id":"dev_1","name":"nas","origin":"http://127.0.0.1:5186","token":"t"}],"activeId":"dev_1"}
        """.trimIndent()
        val book = PilotJson.decodeFromString(HostBook.serializer(), raw)
        val only = book.hosts.single()
        assertEquals("dev_1", only.id)
        assertEquals("", only.deviceOrigin)
        assertNull(only.pinnedSha256)
        // 默认值必须是「提醒开着」：升级后悄悄把提醒关掉，比没有提醒更糟。
        assertTrue(only.notifyTasks)
        assertTrue(only.notifyApprovals)
    }

    @Test
    fun ignoresUnknownFields() {
        val raw = """
            {"version":1,"hosts":[{"id":"d","name":"n","origin":"http://h:1","token":"t","futureField":42}],
             "activeId":"d","somethingNew":true}
        """.trimIndent()
        assertEquals("d", PilotJson.decodeFromString(HostBook.serializer(), raw).activeId)
    }

    @Test
    fun fallsBackToFirstHostWhenActiveIdIsMissing() {
        val book = HostBook(hosts = listOf(host("a"), host("b")), activeId = "gone")
        assertEquals("a", book.activeHost()?.id)
        assertEquals("b", book.copy(activeId = "b").activeHost()?.id)
        assertNull(HostBook().activeHost())
    }

    @Test
    fun highRiskMustGoBackToSourceSession() {
        assertTrue(Risk.of("high").requiresSourceSession)
        assertTrue(Risk.of("CRITICAL").requiresSourceSession)
        // 认不出的风险按最严处理：宁可多一步，也别把未知放行。
        assertTrue(Risk.of(null).requiresSourceSession)
        assertTrue(Risk.of("weird").requiresSourceSession)
        assertFalse(Risk.of("low").requiresSourceSession)
        assertFalse(Risk.of("medium").requiresSourceSession)
    }
}
