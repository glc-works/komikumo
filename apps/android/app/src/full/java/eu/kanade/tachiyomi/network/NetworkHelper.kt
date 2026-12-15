// Adapted from https://github.com/mihonapp/mihon
// Copyright The Mihon Open Source Project, Apache-2.0

package eu.kanade.tachiyomi.network

import android.content.Context
import okhttp3.Cache
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit

class NetworkHelper(
    private val context: Context,
) {
    val cookieJar = AndroidCookieJar()

    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cookieJar(cookieJar)
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .callTimeout(2, TimeUnit.MINUTES)
            .cache(
                Cache(
                    directory = File(context.cacheDir, "ext_network_cache"),
                    maxSize = 5L * 1024 * 1024,
                ),
            )
            .addInterceptor(Interceptor { chain ->
                val req = chain.request()
                val nextReq = if (req.header("User-Agent").isNullOrBlank()) {
                    req.newBuilder().header("User-Agent", defaultUserAgentProvider()).build()
                } else {
                    req
                }
                try {
                    chain.proceed(nextReq)
                } catch (e: Exception) {
                    if (e is IOException) throw e
                    throw IOException(e)
                }
            })
            .build()
    }

    @Deprecated("The regular client handles Cloudflare by default")
    @Suppress("UNUSED")
    val cloudflareClient: OkHttpClient get() = client

    fun defaultUserAgentProvider(): String = DEFAULT_USER_AGENT

    companion object {
        const val DEFAULT_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
}
