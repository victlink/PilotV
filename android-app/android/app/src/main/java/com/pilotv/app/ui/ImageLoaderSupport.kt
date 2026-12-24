package com.pilotv.app.ui

import android.content.Context
import coil.ImageLoader
import com.pilotv.app.data.Host
import com.pilotv.app.data.HttpClients

/**
 * 成果缩略图/原图接口受 @_guard 保护，必须带 Bearer 与设备路由头，
 * 否则手机远程访问一律 401。这边按宿主缓存一份带鉴权拦截器的 ImageLoader。
 */
fun Host.imageLoader(context: Context): ImageLoader = runCatching {
    val endpoint = candidates.firstOrNull { it.origin == origin } ?: candidates.first()
    val http = HttpClients.build(endpoint.origin, endpoint.pinnedSha256).newBuilder()
        .addInterceptor { chain ->
            val request = chain.request().newBuilder()
                .header("Authorization", "Bearer $token")
                .apply { if (deviceOrigin.isNotBlank()) header("X-PilotV-Device", deviceOrigin) }
                .build()
            chain.proceed(request)
        }
        .build()
    ImageLoader.Builder(context).okHttpClient(http).build()
}.getOrDefault(ImageLoader(context))
