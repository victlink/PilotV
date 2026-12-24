package com.pilotv.app.data

import java.net.URI

private val IPV4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")

/** 入口主机名是不是 IP 字面量（这种地址不需要 DNS，WebView 也能直接加载）。 */
fun isIpLiteralOrigin(origin: String): Boolean {
    val afterScheme = origin.substringAfter("://", origin).substringBefore('/')
    if (afterScheme.startsWith("[")) {
        return afterScheme.takeWhile { it != ']' }.length > 1
    }
    val host = if (afterScheme.count { it == ':' } == 1) afterScheme.substringBefore(':') else afterScheme
    return IPV4.matches(host)
}

/**
 * ts.net（Tailscale MagicDNS）入口派生出的 IP 字面量备用入口。
 *
 * 手机 App 的 WebView 走系统 DNS，Android 上经常解析不了 *.ts.net（Tailscale 按应用
 * 排除 DNS / 未开 MagicDNS）；OkHttp 有 TailnetDns 兜底，但 WebView 没有。把主机名
 * 换成内置映射里的 Tailscale IP 后不再需要 DNS，证书由首次信任/指纹钉扎校验。
 */
fun derivedIpOrigins(origin: String): List<String> {
    val uri = runCatching { URI(origin) }.getOrNull() ?: return emptyList()
    val host = uri.host?.lowercase() ?: return emptyList()
    val ip = TailnetDns.ipLiteralFor(host) ?: return emptyList()
    val scheme = uri.scheme?.lowercase() ?: "https"
    val port = if (uri.port > 0) uri.port else -1
    val out = mutableListOf<String>()
    // 443/缺省端口多半是 Tailscale Serve（按 SNI/Host 路由），IP 直连握不上手；
    // 改指网关固定监听的 5186。其它显式端口原样保留。
    val gatewayPort = if (port <= 0 || port == 443) 5186 else port
    out += "$scheme://$ip:$gatewayPort"
    if (port > 0 && port != gatewayPort) out += "$scheme://$ip:$port"
    return out
}

/**
 * WebView 可尝试的入口顺序：现有 IP 字面量入口 → 由 MagicDNS 派生的 IP 入口 →
 * 其余域名入口。IP 字面量不需要系统 DNS，优先加载能避免「配对成功但 WebView
 * 报无法连接宿主（ERR_NAME_NOT_RESOLVED）」。
 */
fun webEndpointOrder(candidates: List<HostEndpoint>): List<HostEndpoint> {
    val out = mutableListOf<HostEndpoint>()
    candidates.filter { isIpLiteralOrigin(it.origin) }.forEach { out += it }
    for (entry in candidates) {
        if (isIpLiteralOrigin(entry.origin)) continue
        for (ipOrigin in derivedIpOrigins(entry.origin)) {
            if (candidates.none { it.origin == ipOrigin } && out.none { it.origin == ipOrigin }) {
                out += HostEndpoint(origin = ipOrigin, pinnedSha256 = null)
            }
        }
    }
    candidates.filterNot { isIpLiteralOrigin(it.origin) }.forEach { out += it }
    return out.distinctBy { it.origin }
}
