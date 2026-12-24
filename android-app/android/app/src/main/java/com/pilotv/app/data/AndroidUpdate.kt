package com.pilotv.app.data

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import kotlinx.serialization.json.JsonObject
import com.pilotv.app.data.FieldReader.bool
import com.pilotv.app.data.FieldReader.int
import com.pilotv.app.data.FieldReader.long
import com.pilotv.app.data.FieldReader.str
import java.io.File
import java.security.MessageDigest

/** 网关 /api/android/update/info 的响应；版本比较以客户端 versionCode 为准。 */
data class AndroidUpdateInfo(
    val latest: String,
    val versionCode: Int,
    val hasUpdate: Boolean,
    val downloadUrl: String,
    val directUrl: String,
    val sha256: String,
    val size: Long,
    val notes: String,
    val updatedAt: String,
) {
    val versionLabel: String get() = "v$latest ($versionCode)"
}

object AndroidUpdate {
    fun parse(payload: JsonObject, clientVersion: String, clientCode: Int): AndroidUpdateInfo {
        val latest = payload.str("latest", "current").orEmpty()
        val code = payload.int("versionCode") ?: 0
        val hasUpdate = when {
            code > 0 && clientCode > 0 -> clientCode < code
            latest.isNotBlank() && clientVersion.isNotBlank() -> compareVersions(clientVersion, latest) < 0
            else -> payload.bool("hasUpdate") ?: false
        }
        return AndroidUpdateInfo(
            latest = latest,
            versionCode = code,
            hasUpdate = hasUpdate,
            downloadUrl = payload.str("downloadUrl") ?: "/api/android/update/download",
            directUrl = payload.str("directUrl") ?: payload.str("apk")?.let { "/download/$it" }.orEmpty(),
            sha256 = payload.str("sha256").orEmpty(),
            size = payload.long("size") ?: 0L,
            notes = payload.str("notes").orEmpty(),
            updatedAt = payload.str("updatedAt").orEmpty(),
        )
    }

    /** 比较 x.y.z 形式版本号；无法解析时返回 0。 */
    fun compareVersions(a: String, b: String): Int {
        fun parts(value: String) = value.split('-', '+').firstOrNull().orEmpty()
            .split('.').map { it.toIntOrNull() ?: 0 }
        val left = parts(a)
        val right = parts(b)
        for (i in 0 until maxOf(left.size, right.size)) {
            val diff = (left.getOrNull(i) ?: 0) - (right.getOrNull(i) ?: 0)
            if (diff != 0) return if (diff > 0) 1 else -1
        }
        return 0
    }

    fun sha256Of(file: File): String = runCatching {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(8192)
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        digest.digest().joinToString("") { "%02x".format(it) }
    }.getOrElse { "" }

    fun verifySha256(file: File, expected: String): Boolean {
        if (expected.isBlank()) return true
        return sha256Of(file).equals(expected.trim(), ignoreCase = true)
    }

    /** 同签名覆盖安装：把私有缓存里的 APK 经 FileProvider 临时授权给系统安装器。 */
    fun installIntent(context: Context, apk: File): Intent {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apk)
        return Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }
}
