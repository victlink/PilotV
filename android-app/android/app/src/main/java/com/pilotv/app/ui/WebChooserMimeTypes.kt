package com.pilotv.app.ui

/**
 * 把 WebView `FileChooserParams.acceptTypes` 归一化成 Android SAF 能识别的 MIME 列表。
 *
 * 网页里 `<input type="file" accept=".png,.jpg">` 或 react-dropzone「仅图片」给出的
 * 可能是**扩展名**而不是 MIME（`[".png", "image/*"]`），甚至夹着空串 / `*`。
 * 这些值如果原样塞给 `ACTION_OPEN_DOCUMENT` 的 EXTRA_MIME_TYPES，系统文件选择器
 * 会把所有文件都过滤成不可选（或直接抛异常），表现就是「无法选择文件／无法添加附件」。
 *
 * 规则：
 * - 出现 `*/*`、`*` 或空列表 → 不限类型；
 * - `type/subtype`（含 `image/*`）→ 保留；
 * - 扩展名（`.png` / `png`）→ 查 MimeTypeMap 换成 MIME；
 * - 有任何一个值映射不了 → 整组退回 `*/*`，宁可放宽也不能把文件全灰掉。
 */
internal fun normalizeChooserMimeTypes(
    acceptTypes: List<String>?,
    extensionResolver: (String) -> String? = { null },
): Array<String> {
    if (acceptTypes.isNullOrEmpty()) return arrayOf("*/*")
    val result = LinkedHashSet<String>()
    for (raw in acceptTypes) {
        // Chromium 偶尔把整串 accept 用逗号塞进一个元素里。
        for (part in raw.split(',')) {
            val entry = part.trim().trim('"').lowercase()
            if (entry.isEmpty()) continue
            if (entry == "*" || entry == "*/*") return arrayOf("*/*")
            if (entry.contains('/')) {
                result.add(entry)
                continue
            }
            val extension = entry.trimStart('.').trim()
            if (extension.isEmpty()) return arrayOf("*/*")
            val mime = extensionResolver(extension)?.trim()?.lowercase()
            if (mime.isNullOrEmpty() || !mime.contains('/')) return arrayOf("*/*")
            result.add(mime)
        }
    }
    return if (result.isEmpty()) arrayOf("*/*") else result.toTypedArray()
}
