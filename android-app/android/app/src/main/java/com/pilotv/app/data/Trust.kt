package com.pilotv.app.data

import android.util.Base64
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.security.cert.CertificateNotYetValidException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * 探测日志包装：真机正常输出；单元测试里 android.util.Log 未 mock，直接调用会抛
 * RuntimeException 把「探测失败」的正常路径变成异常。这里吞掉日志侧的失败，
 * 让探测逻辑本身的行为不被日志设施影响。
 */
private fun probeLog(level: Int, msg: String, error: Throwable? = null) {
    runCatching {
        when (level) {
            Log.INFO -> Log.i("CertProbe", msg)
            Log.WARN -> Log.w("CertProbe", msg)
            Log.ERROR -> if (error != null) Log.e("CertProbe", msg, error) else Log.e("CertProbe", msg)
        }
    }
}

/**
 * 自签证书怎么信：首次信任（TOFU）+ 指纹固定。
 *
 * 为什么不能「一律信任」：配对令牌等价于登录态，Matter 任何中间人都能拿走。
 * 为什么不能用系统信任库：PilotV 网关的证书是 make_tls_cert.sh 自签的，SAN 里
 * 通常是局域网 IP 加 MagicDNS 名，公共 CA 不签这种名字。
 *
 * 所以：第一次连接时把服务器证书的 SHA-256 打给用户看，用户点「信任并连接」
 * 之后，这个指纹就钉进这台宿主记录里；之后任何一次握手只要指纹变了就断开，
 * 而不是安静地继续 —— 换证书是需要用户重新确认的事件。
 */
object CertFingerprint {
    fun of(certificate: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
        return "sha256/" + Base64.encodeToString(digest, Base64.NO_WRAP)
    }

    /** 二维码里太长，界面上按 4 位一组显示更容易核对。 */
    fun humanize(fingerprint: String): String =
        fingerprint.removePrefix("sha256/").chunked(4).joinToString(" ")
}

class PinnedTrust private constructor(
    private val pinned: String?,
) {
    /** 这次握手是「公共 CA 验证通过」还是「自签 + 指纹固定」，决定后面怎么校验主机名。 */
    private enum class Mode { UNKNOWN, PUBLIC_CA, PINNED }

    @Volatile
    var verifiedFingerprint: String? = null
        private set

    @Volatile
    private var mode: Mode = Mode.UNKNOWN

    private val systemTrust: X509TrustManager = defaultTrustManager()

    val trustManager: X509TrustManager = object : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit

        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
            if (chain.isNullOrEmpty()) throw CertificateException("服务器没有提供证书")
            val leaf = chain[0]
            val fingerprint = CertFingerprint.of(leaf)

            // 1) 正规 CA 签的证书：交给系统信任库，走标准 PKI。
            var systemError: Exception? = null
            val systemOk = try {
                systemTrust.checkServerTrusted(chain, authType ?: "ECDHE_RSA")
                true
            } catch (error: Exception) {
                systemError = error
                false
            }

            if (systemOk) {
                // 关键：这里**不再比对 pinned**。
                // Cloudflare / Let's Encrypt 的边缘证书是池化、短周期轮换的，
                // 配对当天钉下的叶子指纹几天后必然失效 —— 若继续比对，表现是
                // 「昨天还能用，今天全 401」，用户只会以为是网络问题。
                // 公共 CA 的信任由 PKI + 主机名校验保证，不需要也不应该钉叶子证书。
                mode = Mode.PUBLIC_CA
                verifiedFingerprint = fingerprint
                return
            }

            // 过期 / 未生效 / 已吊销的证书不能降级成「首次信任」：
            // 那样等于把有效期校验关掉，任何拿到过期证书的人都还能连上。
            if (systemError is CertificateExpiredException ||
                systemError is CertificateNotYetValidException ||
                systemError is java.security.cert.CertificateRevokedException
            ) {
                throw systemError
            }

            // 2) 自签：只认钉住的指纹。
            mode = Mode.PINNED
            // 自签证书不在任何信任链里，系统校验发现不了它过期 —— 得自己看。
            val now = java.util.Date()
            if (now.before(leaf.notBefore) || now.after(leaf.notAfter)) {
                throw CertificateException(
                    "服务器证书不在有效期内：${leaf.notBefore} ~ ${leaf.notAfter}"
                )
            }
            when {
                pinned == null -> {
                    // 首次连接。调用方必须先展示指纹并拿到用户确认；
                    // 没确认时这里抛错，避免「默默信任」。
                    throw UntrustedCertificateException(fingerprint)
                }
                pinned == fingerprint -> verifiedFingerprint = fingerprint
                else -> throw CertificateException("证书指纹不匹配：期望 $pinned，实际 $fingerprint")
            }
        }

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    val sslContext: SSLContext = SSLContext.getInstance("TLS").apply {
        init(null, arrayOf(trustManager), java.security.SecureRandom())
    }

    val hostnameVerifier = javax.net.ssl.HostnameVerifier { hostname, session ->
        if (mode == Mode.PUBLIC_CA) {
            // CA 通过时必须校验主机名。之前这里一律放行，等于「任何有合法证书的
            // 站点都能冒充 pilotv.victlink.com」—— 走公网入口时这是实打实的漏洞。
            javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier().verify(hostname, session)
        } else {
            // 自签场景：指纹已经钉住了，而同一台机器可能用 IP、mDNS、Tailscale 名
            // 三种写法访问，强制匹配主机名会让「明明钉住了证书」的连接失败。
            verifiedFingerprint != null
        }
    }

    companion object {
        /** 还没有指纹：只用于「先连一次拿到指纹给用户看」。 */
        fun unverified(): PinnedTrust = PinnedTrust(null)
        fun pinned(fingerprint: String): PinnedTrust = PinnedTrust(fingerprint)

        private fun defaultTrustManager(): X509TrustManager {
            val factory = javax.net.ssl.TrustManagerFactory.getInstance(
                javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm()
            )
            factory.init(null as java.security.KeyStore?)
            return factory.trustManagers.filterIsInstance<X509TrustManager>().first()
        }
    }
}

class UntrustedCertificateException(val fingerprint: String) :
    CertificateException("首次连接，需要确认证书指纹")

/**
 * 一次探测的结论：证书指纹 + 这张证书是不是公共 CA 签发的 + 是不是明文 HTTP。
 *
 * 分这三种很关键：
 *   * 公共 CA 签发（Cloudflare 隧道、Let's Encrypt）时，指纹会随边缘节点轮换，
 *     让用户核对毫无意义，也不该钉死；
 *   * 自签证书（Tailscale / 网关自签）才需要人工确认指纹；
 *   * 明文 HTTP（同一可信局域网里直连网关 5187）根本没有证书，只需确认「连得上」，
 *     不钉指纹、也不走 TLS。
 */
data class CertificateProbeResult(
    val fingerprint: String,
    val trustedBySystem: Boolean,
    val plaintext: Boolean = false,
)

/**
 * 只用来「问一下对方是谁」：拿证书指纹给用户核对。
 *
 * 先用系统信任库正常握一次手 —— 成功就说明是公共 CA，顺带从 handshake 里取指纹；
 * 失败（多半是自签）才用「握手后立刻失败」的 recorder 把指纹抓出来。
 */
object CertificateProbe {
    fun probe(origin: String, timeoutSeconds: Long = 6): Result<CertificateProbeResult> {
        // 明文局域网入口（http://）：没有证书可核对，只做连通性探测。
        // 连得上（哪怕返回非 2xx）就算「可达」，交给上层按明文处理；连不上才失败。
        // 这一步必须放在最前面：之前这里对 http 直接抛异常，导致 selectReachableEntry
        // 和 performPair 把明文候选静默丢弃 —— 明明同一 Wi-Fi 能直连，扫码却报
        // 「读不到服务器证书」。
        if (origin.startsWith("http://", true)) {
            val client = OkHttpClient.Builder()
                .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
                .retryOnConnectionFailure(false)
                .build()
            return try {
                client.newCall(Request.Builder().url("$origin/health").build()).execute().close()
                probeLog(Log.INFO, "PLAINTEXT OK: $origin")
                Result.success(CertificateProbeResult("", trustedBySystem = false, plaintext = true))
            } catch (e: Exception) {
                probeLog(Log.ERROR, "PLAINTEXT FAIL: $origin -> ${e.javaClass.simpleName}: ${e.message}", e)
                Result.failure(IllegalStateException("明文入口不可达，检查地址与网络"))
            }
        }
        if (!origin.startsWith("https://", true)) {
            return Result.failure(IllegalArgumentException("未知协议，仅支持 http/https"))
        }

        val systemClient = OkHttpClient.Builder()
            .dns(TailnetDns)
            .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
        val trusted = runCatching {
            systemClient.newCall(Request.Builder().url("$origin/health").build()).execute().use { response ->
                val leaf = response.handshake?.peerCertificates?.firstOrNull() as? X509Certificate
                leaf?.let { CertificateProbeResult(CertFingerprint.of(it), true) }
            }
        }.onFailure { e ->
            probeLog(Log.WARN, "SYSTEM TLS failed: $origin -> ${e.javaClass.simpleName}: ${e.message}")
        }.getOrNull()
        if (trusted != null) {
            probeLog(Log.INFO, "SYSTEM TLS OK (public CA): $origin")
            return Result.success(trusted)
        }

        var seen: String? = null
        val recorder = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                seen = chain?.firstOrNull()?.let(CertFingerprint::of)
                throw CertificateException("probe")
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val context = SSLContext.getInstance("TLS").apply {
            init(null, arrayOf<X509TrustManager>(recorder), java.security.SecureRandom())
        }
        val client = OkHttpClient.Builder()
            .dns(TailnetDns)
            .sslSocketFactory(context.socketFactory, recorder)
            .hostnameVerifier { _, _ -> true }
            .connectTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .readTimeout(timeoutSeconds, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
        return try {
            client.newCall(Request.Builder().url("$origin/health").build()).execute().close()
            probeLog(Log.INFO, "RECORDER TLS OK: $origin")
            seen?.let { Result.success(CertificateProbeResult(it, false)) }
                ?: Result.failure(IllegalStateException("没有读到证书"))
        } catch (e: Exception) {
            probeLog(Log.ERROR, "RECORDER TLS FAIL: $origin -> ${e.javaClass.simpleName}: ${e.message}", e)
            seen?.let { Result.success(CertificateProbeResult(it, false)) }
                ?: Result.failure(IllegalStateException("连接失败，检查地址与网络"))
        }
    }
}
