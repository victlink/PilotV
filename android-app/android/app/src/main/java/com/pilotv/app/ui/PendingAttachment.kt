package com.pilotv.app.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File
import java.util.UUID

/**
 * SAF（系统文件选择器）返回的 content:// uri 不能直接 multipart 上传，
 * 先复制到应用私有缓存，并记录显示名；发送完成后由系统按缓存策略回收。
 */
data class PendingAttachment(val file: File, val name: String) {
    companion object {
        fun resolve(context: Context, uri: Uri): PendingAttachment? = runCatching {
            val display = context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null }
                ?: uri.lastPathSegment.orEmpty()
            val safe = File(display.replace(Regex("""[\\/:*?"<>|]"""), "_")).name
                .ifBlank { "attachment-${System.currentTimeMillis()}" }
            val dir = File(context.cacheDir, "chat-attachments").apply { mkdirs() }
            val dest = File(dir, "${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(8)}-$safe")
            context.contentResolver.openInputStream(uri)?.use { input ->
                dest.outputStream().use { out -> input.copyTo(out) }
            } ?: return null
            PendingAttachment(dest, safe)
        }.getOrNull()
    }
}
