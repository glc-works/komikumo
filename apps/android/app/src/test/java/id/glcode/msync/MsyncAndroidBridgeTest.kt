package id.glcode.msync

import com.sun.net.httpserver.HttpServer
import id.glcode.msync.bridge.AppUpdateChecker
import id.glcode.msync.bridge.AssetMimeResolver
import id.glcode.msync.bridge.NativeFetchRequest
import id.glcode.msync.bridge.NativeHttpClient
import id.glcode.msync.bridge.NotificationHelper
import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import kotlinx.coroutines.test.runTest
import org.junit.jupiter.api.Test
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.Base64

class MsyncAndroidBridgeTest {

    @Test
    fun `AssetMimeResolver resolves root, OAuth callback paths, ES modules, WASM, and parent traversal`() {
        val root = AssetMimeResolver.resolveAppAsset("/")!!
        root.assetPath shouldBe "msync/index.html"
        root.mimeType shouldBe "text/html"
        root.encoding shouldBe "utf-8"

        val empty = AssetMimeResolver.resolveAppAsset("")!!
        empty.assetPath shouldBe "msync/index.html"

        val mjs = AssetMimeResolver.resolveAppAsset("/src/app.mjs")!!
        mjs.assetPath shouldBe "msync/src/app.mjs"
        mjs.mimeType shouldBe "application/javascript"

        val wasm = AssetMimeResolver.resolveAppAsset("/wasm/msync_wasm_bg.wasm")!!
        wasm.assetPath shouldBe "msync/wasm/msync_wasm_bg.wasm"
        wasm.mimeType shouldBe "application/wasm"
        wasm.encoding shouldBe null

        val parentRelative = AssetMimeResolver.resolveAppAsset("/src/modules/../../../../packages/core-ts/src/index.mjs")!!
        parentRelative.assetPath shouldBe "msync/packages/core-ts/src/index.mjs"
        parentRelative.mimeType shouldBe "application/javascript"

        AssetMimeResolver.resolveAppAsset("/bad\\path") shouldBe null
        AssetMimeResolver.resolveAppAsset("/null\u0000byte") shouldBe null
    }

    @Test
    fun `AssetMimeResolver keeps MSync and GLC OAuth hosts in-app and routes external links out`() {
        AssetMimeResolver.isAppAssetUrl("https://msync-app.glcode.id/?code=abc&state=123") shouldBe true
        AssetMimeResolver.isAppAssetUrl("https://account.glcode.id/oauth/authorize") shouldBe false

        AssetMimeResolver.shouldLoadInWebView("https://msync-app.glcode.id/") shouldBe true
        AssetMimeResolver.shouldLoadInWebView("https://account.glcode.id/oauth/authorize?client_id=x") shouldBe true
        AssetMimeResolver.shouldLoadInWebView("https://panel.glcode.id/drive") shouldBe true
        AssetMimeResolver.shouldLoadInWebView("https://msync.glcode.id/faq") shouldBe false
        AssetMimeResolver.shouldLoadInWebView("https://github.com/glc-works/msync") shouldBe false
        AssetMimeResolver.shouldLoadInWebView("http://msync-app.glcode.id/") shouldBe false
    }

    @Test
    fun `NativeHttpClient validates URLs, headers, and private hosts strictly`() {
        shouldThrow<IllegalArgumentException> {
            NativeHttpClient.validateHttpUrl("javascript:alert(1)")
        }
        shouldThrow<IllegalArgumentException> {
            NativeHttpClient.validateHttpUrl("https://example.com/\r\nX-Injected: 1")
        }
        shouldThrow<IllegalArgumentException> {
            NativeHttpClient.validateHeader("Bad Header", "ok")
        }
        shouldThrow<IllegalArgumentException> {
            NativeHttpClient.validateHeader("X-Test", "line1\r\nline2")
        }

        NativeHttpClient.isPrivateHost("localhost") shouldBe true
        NativeHttpClient.isPrivateHost("127.0.0.1") shouldBe true
        NativeHttpClient.isPrivateHost("192.168.1.50") shouldBe true
        NativeHttpClient.isPrivateHost("100.64.0.1") shouldBe true
        NativeHttpClient.isPrivateHost("169.254.169.254") shouldBe true
        NativeHttpClient.isPrivateHost("api.example.com") shouldBe false
        NativeHttpClient.isPrivateAddress(InetAddress.getByName("8.8.8.8")) shouldBe false
        NativeHttpClient.isPrivateAddress(InetAddress.getByName("10.0.0.1")) shouldBe true
        NativeHttpClient.isPrivateAddress(InetAddress.getByName("::1")) shouldBe true
    }

    @Test
    fun `NativeHttpClient executes GET, POST, and WebDAV PROPFIND and enforces response size cap`() = runTest {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/echo") { ex ->
            val reqMethod = ex.requestMethod
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            val reply = "$reqMethod:$body".toByteArray(Charsets.UTF_8)
            ex.responseHeaders.add("Content-Type", "text/plain; charset=utf-8")
            ex.sendResponseHeaders(200, reply.size.toLong())
            ex.responseBody.use { it.write(reply) }
        }
        server.createContext("/big") { ex ->
            val reply = ByteArray(2048) { 'A'.code.toByte() }
            ex.sendResponseHeaders(200, reply.size.toLong())
            ex.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val base = "http://127.0.0.1:${server.address.port}"
            val client = NativeHttpClient(maxResponseBytes = 512)

            val postResp = client.execute(
                NativeFetchRequest(
                    url = "$base/echo",
                    method = "POST",
                    headers = mapOf("Content-Type" to "text/plain"),
                    bodyBase64 = Base64.getEncoder().encodeToString("hello-msync".toByteArray()),
                ),
            )
            postResp.status shouldBe 200
            String(Base64.getDecoder().decode(postResp.bodyBase64)) shouldBe "POST:hello-msync"

            val propfindResp = client.execute(
                NativeFetchRequest(
                    url = "$base/echo",
                    method = "PROPFIND",
                    headers = mapOf("Depth" to "1"),
                ),
            )
            propfindResp.status shouldBe 200
            String(Base64.getDecoder().decode(propfindResp.bodyBase64)) shouldBe "PROPFIND:"

            val mkcolResp = client.execute(
                NativeFetchRequest(
                    url = "$base/echo",
                    method = "MKCOL",
                ),
            )
            mkcolResp.status shouldBe 200
            String(Base64.getDecoder().decode(mkcolResp.bodyBase64)) shouldBe "MKCOL:"

            val capErr = shouldThrow<IOException> {
                client.execute(NativeFetchRequest(url = "$base/big", method = "GET"))
            }
            capErr.message shouldContain "exceed"
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `AppUpdateChecker compares semver, ignores desktop tags and drafts, and resolves APK download URL`() {
        AppUpdateChecker.parseAndroidTagVersion("android-v0.5.1") shouldBe "0.5.1"
        AppUpdateChecker.parseAndroidTagVersion("desktop-v0.3.0") shouldBe null
        AppUpdateChecker.compareSemver("0.5.1", "0.5.0") shouldBe 1
        AppUpdateChecker.compareSemver("0.10.0", "0.5.9") shouldBe 1
        AppUpdateChecker.compareSemver("0.5.0", "0.5.0") shouldBe 0

        val releasesJson = """
            [
              {
                "tag_name": "desktop-v0.9.0",
                "draft": false,
                "html_url": "https://github.com/glc-works/msync/releases/tag/desktop-v0.9.0",
                "assets": []
              },
              {
                "tag_name": "android-v0.9.9",
                "draft": true,
                "html_url": "https://github.com/glc-works/msync/releases/tag/android-v0.9.9",
                "assets": []
              },
              {
                "tag_name": "android-v0.5.1",
                "draft": false,
                "html_url": "https://github.com/glc-works/msync/releases/tag/android-v0.5.1",
                "body": "## What's New\n- In-app APK updater\n- Smart chapter updates",
                "assets": [
                  {
                    "name": "msync-android-v0.5.1.apk",
                    "size": 14820352,
                    "browser_download_url": "https://github.com/glc-works/msync/releases/download/android-v0.5.1/msync-android-v0.5.1.apk"
                  }
                ]
              },
              {
                "tag_name": "android-v0.4.1",
                "draft": false,
                "html_url": "https://github.com/glc-works/msync/releases/tag/android-v0.4.1",
                "assets": []
              }
            ]
        """.trimIndent()

        val found = AppUpdateChecker.findLatestAndroidRelease(releasesJson, currentVersion = "0.5.0")
        found.hasUpdate shouldBe true
        found.latestTag shouldBe "android-v0.5.1"
        found.latestVersion shouldBe "0.5.1"
        found.downloadUrl shouldBe "https://github.com/glc-works/msync/releases/download/android-v0.5.1/msync-android-v0.5.1.apk"
        found.releaseNotes shouldContain "In-app APK updater"
        found.assetSizeBytes shouldBe 14820352L

        val upToDate = AppUpdateChecker.findLatestAndroidRelease(releasesJson, currentVersion = "0.5.1")
        upToDate.hasUpdate shouldBe false

        AppUpdateChecker.isTrustedUpdateUrl("https://github.com/glc-works/komikumo/releases/download/android-v0.9.7/msync-android-v0.9.7-full.apk") shouldBe true
        AppUpdateChecker.isTrustedUpdateUrl("https://github.com/glc-works/msync/releases/download/android-v0.9.7/msync-android-v0.9.7-full.apk") shouldBe true
        AppUpdateChecker.isTrustedUpdateUrl("https://objects.githubusercontent.com/github-production-release-asset-123/msync.apk") shouldBe true
        AppUpdateChecker.isTrustedUpdateUrl("https://evil.example.com/fake.apk") shouldBe false
        AppUpdateChecker.isTrustedUpdateUrl("http://github.com/glc-works/komikumo/releases/download/a/b.apk") shouldBe false

        NotificationHelper.resolveChannelId("downloads") shouldBe NotificationHelper.CHANNEL_DOWNLOADS
        NotificationHelper.resolveChannelId("app_update") shouldBe NotificationHelper.CHANNEL_SYNC
        NotificationHelper.resolveChannelId("updates") shouldBe NotificationHelper.CHANNEL_UPDATES
    }

    @Test
    fun `AssetMimeResolver resolves msync and komikumo custom schemes and msync glcode id App Links safely`() {
        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "msync://add-repo?url=https%3A%2F%2Fplugins.example.com%2Findex.json&key=deadbeef",
        ) shouldBe "https://msync-app.glcode.id/?addRepo=https%3A%2F%2Fplugins.example.com%2Findex.json&key=deadbeef"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "komikumo://add-repo?url=https%3A%2F%2Fplugins.example.com%2Findex.json&key=deadbeef",
        ) shouldBe "https://msync-app.glcode.id/?addRepo=https%3A%2F%2Fplugins.example.com%2Findex.json&key=deadbeef"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "https://msync.glcode.id/title/solo-leveling",
        ) shouldBe "https://msync-app.glcode.id/?openTitle=solo-leveling&q=solo+leveling"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "https://komikumo.com/work/solo-leveling",
        ) shouldBe "https://msync-app.glcode.id/?openTitle=solo-leveling&q=solo+leveling"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "https://komikumo.com/l/top-manhwa",
        ) shouldBe "https://msync-app.glcode.id/?importList=top-manhwa"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "msync://sync",
        ) shouldBe "https://msync-app.glcode.id/?open=sync"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "komikumo://sync",
        ) shouldBe "https://msync-app.glcode.id/?open=sync"

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "msync://add-repo?url=javascript:alert(1)",
        ) shouldBe null

        AssetMimeResolver.resolveDeepLinkToAppUrl(
            "https://evil.example.com/title/solo-leveling",
        ) shouldBe null
    }

    @Test
    fun `SyncBackgroundWorker refreshes expired OAuth access tokens via form POST and handles 401 cleanly`() = runTest {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/oauth/token") { ex ->
            val body = ex.requestBody.readBytes().toString(Charsets.UTF_8)
            if (body.contains("refresh_token=good_rt") && body.contains("client_id=test-client")) {
                val reply = """{"access_token":"new_at_123","refresh_token":"rotated_rt_456","expires_in":3600}""".toByteArray(Charsets.UTF_8)
                ex.responseHeaders.add("Content-Type", "application/json")
                ex.sendResponseHeaders(200, reply.size.toLong())
                ex.responseBody.use { it.write(reply) }
            } else {
                val reply = """{"error":"invalid_grant"}""".toByteArray(Charsets.UTF_8)
                ex.sendResponseHeaders(401, reply.size.toLong())
                ex.responseBody.use { it.write(reply) }
            }
        }
        server.start()
        try {
            val endpoint = "http://127.0.0.1:${server.address.port}/oauth/token"
            val http = NativeHttpClient()

            val rotated = SyncBackgroundWorker.refreshOAuthAccessToken(
                http = http,
                tokenEndpoint = endpoint,
                clientId = "test-client",
                refreshToken = "good_rt",
            )
            rotated?.accessToken shouldBe "new_at_123"
            rotated?.refreshToken shouldBe "rotated_rt_456"

            val failed = SyncBackgroundWorker.refreshOAuthAccessToken(
                http = http,
                tokenEndpoint = endpoint,
                clientId = "test-client",
                refreshToken = "revoked_rt",
            )
            failed shouldBe null
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `AppIconManager resolves presets safely and enables target alias first`() {
        id.glcode.msync.bridge.AppIconPreset.fromId("bookworm") shouldBe id.glcode.msync.bridge.AppIconPreset.BOOKWORM
        id.glcode.msync.bridge.AppIconPreset.fromId("KUMO") shouldBe id.glcode.msync.bridge.AppIconPreset.KUMO
        id.glcode.msync.bridge.AppIconPreset.fromId("invalid") shouldBe id.glcode.msync.bridge.AppIconPreset.DEFAULT

        val plan = id.glcode.msync.bridge.AppIconManager.resolveComponentPlan(
            id.glcode.msync.bridge.AppIconPreset.NIGHT,
        )
        plan.size shouldBe id.glcode.msync.bridge.AppIconPreset.entries.size
        plan.first() shouldBe (id.glcode.msync.bridge.AppIconPreset.NIGHT to true)
        plan.drop(1).all { !it.second } shouldBe true
        plan.map { it.first.aliasClassName }.toSet().size shouldBe id.glcode.msync.bridge.AppIconPreset.entries.size
    }
}

