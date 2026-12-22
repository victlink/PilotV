package com.pilotv.app.data

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 入口回退逻辑的单测：这是「手机没装 Tailscale 也能扫码连上」的关键。
 * 用假 probe 把网络层完全替掉，只验证「主入口不通就落到备用入口」。
 */
@OptIn(ExperimentalCoroutinesApi::class)
class PairUriSelectReachableTest {

    /** 主入口（Tailscale 域名）连不上，但备用公网隧道可达 → 必须落到公网入口。 */
    @Test
    fun `主入口不通时回退到备用公网入口`() = runTest {
        val candidates = listOf("https://nas.tail2b98e5.ts.net:5186", "https://pilotv.victlink.com")
        val probe: suspend (String) -> CertificateProbeResult? = { origin ->
            if (origin.startsWith("https://nas.tail2b98e5")) null
            else CertificateProbeResult("sha256/PUBLIC_CA", trustedBySystem = true)
        }
        val chosen = selectReachableEntry(candidates, probe)
        assertEquals("https://pilotv.victlink.com", chosen?.first)
        assertNull(chosen?.second) // 公共 CA 不钉指纹
    }

    /** 全部入口都不通 → 返回 null，上层据此提示用户。 */
    @Test
    fun `全部入口不通时返回 null`() = runTest {
        val candidates = listOf("https://a.example.com", "https://b.example.com")
        val probe: suspend (String) -> CertificateProbeResult? = { null }
        val chosen = selectReachableEntry(candidates, probe)
        assertNull(chosen)
    }

    /** 主入口是自签 HTTPS → 探到即选，指纹要带回来给用户核对。 */
    @Test
    fun `主入口是自签证书时带回指纹`() = runTest {
        val candidates = listOf("https://192.168.0.172:5187", "https://pilotv.victlink.com")
        val probe: suspend (String) -> CertificateProbeResult? = { origin ->
            if (origin.startsWith("https://192.168")) CertificateProbeResult("sha256/SELF_SIGNED", trustedBySystem = false)
            else null
        }
        val chosen = selectReachableEntry(candidates, probe)
        assertEquals("https://192.168.0.172:5187", chosen?.first)
        assertEquals("sha256/SELF_SIGNED", chosen?.second)
    }

    /** 主入口是明文 HTTP（无证书）→ 也算「探到」，指纹为 null，交给上层按 HTTP 处理。 */
    @Test
    fun `明文 HTTP 主入口也被视为可达`() = runTest {
        val candidates = listOf("http://192.168.0.172:5187")
        // 用假实现模拟「明文可达」：plaintext=true、fingerprint 无意义。
        val probe: suspend (String) -> CertificateProbeResult? = {
            CertificateProbeResult("", trustedBySystem = false, plaintext = true)
        }
        val chosen = selectReachableEntry(candidates, probe)
        assertEquals("http://192.168.0.172:5187", chosen?.first)
        assertNull(chosen?.second) // 明文：不钉指纹
    }

    /** 真实探测：明文入口连不上时返回失败，而不是被误判成「探到」。 */
    @Test
    fun `明文 HTTP 不可达时探测失败`() = runTest {
        // 127.0.0.1:1 没有任何服务，连接必然失败。
        val result = CertificateProbe.probe("http://127.0.0.1:1")
        assertTrue(result.isFailure)
    }
}
