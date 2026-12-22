package com.pilotv.app.data

import java.net.URI
import java.net.URLDecoder

/**
 * `pilotv://pair?v=1&h=<origin>&a=<alt1>|<alt2>&c=<code>&s=<secret>&n=<server>`
 *
 * `a` 是备用入口：二维码里同时写局域网和公网隧道两条路，手机按顺序试连，
 * 哪个通就用哪个 —— 这正是「不依赖 Tailscale」的实现方式。
 *
 * 只用 java.net，不用 android.net.Uri：这一段是纯逻辑，能在 JVM 单测里跑，
 * 不用为了测一个字符串解析去起 Robolectric。
 */
data class PairPayload(
    val origin: String,
    val code: String,
    val secret: String,
    val serverName: String = "",
    val alternates: List<String> = emptyList(),
) {
    val isComplete: Boolean get() = origin.isNotBlank() && code.isNotBlank() && secret.length >= 16

    /** 主入口在前，备用在后，顺序去重（同一台机器可能既是页面 origin 又在备用里）。 */
    val candidates: List<String>
        get() = (listOf(origin) + alternates).distinct()
}

object PairUriParser {
    private const val SCHEME = "pilotv"
    private const val HOST = "pair"
    private const val MARKER = "pilotv://"

    fun parse(raw: String?): PairPayload? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        // 二维码可能是「一段文字里夹着 URI」（分享、转发都会这样）。
        val start = text.indexOf(MARKER, ignoreCase = true)
        if (start < 0) return parseManual(text)
        val candidate = text.substring(start).trimEnd()
            .substringBefore(' ').substringBefore('\n').substringBefore('\r')
        val uri = runCatching { URI(candidate) }.getOrNull() ?: return parseManual(text)
        if (!uri.scheme.equals(SCHEME, ignoreCase = true)) return parseManual(text)
        if (!uri.host.equals(HOST, ignoreCase = true)) return parseManual(text)

        val params = parseQuery(uri.rawQuery)
        val origin = params["h"]?.trimEnd('/')
        val code = params["c"]?.uppercase()
        val secret = params["s"]
        val name = params["n"].orEmpty()
        if (origin.isNullOrBlank() || code.isNullOrBlank() || secret.isNullOrBlank()) return parseManual(text)
        // 备用入口是可选项：老版本服务端不会带 a，解析不出来也不能让整张码作废。
        val alternates = params["a"].orEmpty()
            .split('|')
            .mapNotNull { normalizeOrigin(it) }
            .filter { it != origin }
            .distinct()
        return PairPayload(
            origin = origin,
            code = code,
            secret = secret,
            serverName = name,
            alternates = alternates,
        )
    }

    /** 手输：三行 / 逗号分隔 —— 「地址、6 位码、密钥」。 */
    fun parseManual(text: String): PairPayload? {
        val parts = text.split('\n', '\r', ',', '，', '；', ';').map { it.trim() }.filter { it.isNotEmpty() }
        if (parts.size < 3) return null
        val origin = normalizeOrigin(parts[0]) ?: return null
        val code = parts[1].uppercase().filter { it.isLetterOrDigit() }
        val secret = parts[2]
        if (code.length < 4 || secret.length < 16) return null
        return PairPayload(origin = origin, code = code, secret = secret)
    }

    fun normalizeOrigin(raw: String): String? {
        var value = raw.trim().trimEnd('/')
        if (value.isEmpty()) return null
        if (!value.startsWith("http://", true) && !value.startsWith("https://", true)) {
            value = "https://$value"
        }
        val uri = runCatching { URI(value) }.getOrNull() ?: return null
        val host = uri.host ?: return null
        val scheme = uri.scheme?.lowercase() ?: "https"
        val port = if (uri.port > 0) ":${uri.port}" else ""
        return "$scheme://$host$port"
    }

    private fun parseQuery(raw: String?): Map<String, String> {
        if (raw.isNullOrBlank()) return emptyMap()
        return raw.split('&').mapNotNull { pair ->
            val index = pair.indexOf('=')
            if (index <= 0) return@mapNotNull null
            val key = pair.substring(0, index)
            val value = runCatching { URLDecoder.decode(pair.substring(index + 1), "UTF-8") }.getOrDefault("")
            key to value
        }.toMap()
    }
}

/**
 * 从二维码的全部候选入口里挑第一个能探到证书的。
 *
 * 这是「扫码就能连、不依赖 Tailscale」的核心：主入口 h 是浏览器打开配对页时用的
 * 地址（很可能是 Tailscale 域名），手机不在那个网络 / 没装 Tailscale 时必然不通；
 * 备用入口 a 通常含公网隧道，是可达的。只探 h 会让用户卡在「读不到服务器证书」。
 *
 * 与 PilotVRepository.performPair 的入口选择顺序保持一致：谁先探到算谁的，
 * 这样扫码时展示的指纹和真正配对时钉住的指纹是同一个。
 *
 * @param probe 探测某入口 → 证书结论；返回 null 表示该入口连不上（网络不通 /
 *             对方不是 HTTPS）。客户端传 [com.pilotv.app.data.PilotVRepository.probe]，
 *             单测传假实现。
 * @return 选中的入口 + 它的指纹策略（公共 CA 签发的为 null，自签为指纹）
 */
suspend fun selectReachableEntry(
    candidates: List<String>,
    probe: suspend (String) -> CertificateProbeResult?,
): Pair<String, String?>? {
    for (candidate in candidates) {
        val result = runCatching { probe(candidate) }.getOrNull() ?: continue
        // 明文 HTTP：没有证书可钉，fingerprint 记 null，对话框按「明文」提示。
        // 公共 CA：不钉叶子指纹（会轮换）。自签：带回指纹让用户核对。
        val fingerprint = when {
            result.plaintext -> null
            result.trustedBySystem -> null
            else -> result.fingerprint
        }
        return candidate to fingerprint
    }
    return null
}
