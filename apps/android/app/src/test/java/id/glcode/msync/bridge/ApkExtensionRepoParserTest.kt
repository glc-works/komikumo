package id.glcode.msync.bridge

import io.kotest.assertions.throwables.shouldThrow
import io.kotest.matchers.collections.shouldHaveSize
import io.kotest.matchers.shouldBe
import org.junit.jupiter.api.Test

class ApkExtensionRepoParserTest {

    @Test
    fun `normalizeRepoIndexUrl appends index min json and enforces https`() {
        ApkExtensionRepoParser.normalizeRepoIndexUrl("https://example.org/extensions/") shouldBe
            "https://example.org/extensions/index.min.json"
        ApkExtensionRepoParser.normalizeRepoIndexUrl("https://example.org/extensions/index.min.json") shouldBe
            "https://example.org/extensions/index.min.json"
        ApkExtensionRepoParser.repoBaseUrl("https://example.org/extensions/index.min.json") shouldBe
            "https://example.org/extensions"

        shouldThrow<IllegalArgumentException> {
            ApkExtensionRepoParser.normalizeRepoIndexUrl("http://insecure.example.org/index.min.json")
        }
    }

    @Test
    fun `parseCatalog resolves apkUrl, iconUrl, and strips Tachiyomi prefix`() {
        val raw = """
            [
              {
                "name": "Tachiyomi: Demo Manga",
                "pkg": "eu.kanade.tachiyomi.extension.en.demomanga",
                "apk": "tachiyomi-en.demomanga-v1.4.2.apk",
                "lang": "en",
                "code": 2,
                "version": "1.4.2",
                "nsfw": 0,
                "sources": [
                  { "id": "1234567890", "name": "Demo Manga", "lang": "en", "baseUrl": "https://demo.example" }
                ]
              },
              {
                "name": "Adult Demo",
                "pkg": "eu.kanade.tachiyomi.extension.all.adultdemo",
                "apk": "tachiyomi-all.adultdemo-v1.4.1.apk",
                "lang": "all",
                "code": 1,
                "version": "1.4.1",
                "nsfw": 1
              }
            ]
        """.trimIndent()

        val items = ApkExtensionRepoParser.parseCatalog("https://repo.example.org/ext/index.min.json", raw)
        items shouldHaveSize 2
        items[0].name shouldBe "Demo Manga"
        items[0].apkUrl shouldBe "https://repo.example.org/ext/apk/tachiyomi-en.demomanga-v1.4.2.apk"
        items[0].iconUrl shouldBe "https://repo.example.org/ext/icon/eu.kanade.tachiyomi.extension.en.demomanga.png"
        items[0].nsfw shouldBe false
        items[0].sources shouldHaveSize 1
        items[0].sources[0].id shouldBe "1234567890"
        items[1].nsfw shouldBe true
    }

    @Test
    fun `AppUpdateChecker selects matching flavor APK asset`() {
        val releases = """
            [
              {
                "tag_name": "android-v0.6.0",
                "draft": false,
                "html_url": "https://github.com/glc-works/msync/releases/tag/android-v0.6.0",
                "assets": [
                  {
                    "name": "msync-android-v0.6.0-store.apk",
                    "browser_download_url": "https://example.org/store.apk"
                  },
                  {
                    "name": "msync-android-v0.6.0-full.apk",
                    "browser_download_url": "https://example.org/full.apk"
                  }
                ]
              }
            ]
        """.trimIndent()

        val fullRes = AppUpdateChecker.findLatestAndroidRelease(releases, "0.5.0", "full")
        fullRes.hasUpdate shouldBe true
        fullRes.downloadUrl shouldBe "https://example.org/full.apk"

        val storeRes = AppUpdateChecker.findLatestAndroidRelease(releases, "0.5.0", "store")
        storeRes.hasUpdate shouldBe true
        storeRes.downloadUrl shouldBe "https://example.org/store.apk"
    }
}
