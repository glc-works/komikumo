package id.glcode.msync

import io.kotest.matchers.collections.shouldContainExactly
import org.junit.jupiter.api.Test

class SyncBackgroundWorkerTest {
    @Test
    fun `extractPeerDeviceIds parses WebDAV PROPFIND hrefs and excludes local device`() {
        val xml = """
            <?xml version="1.0" encoding="utf-8"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/apps/mihon-sync-efd3f074/devices/</D:href></D:response>
              <D:response><D:href>/apps/mihon-sync-efd3f074/devices/local-phone/</D:href></D:response>
              <D:response><D:href>/apps/mihon-sync-efd3f074/devices/mihon-android-1/</D:href></D:response>
              <D:response><D:href>/apps/mihon-sync-efd3f074/devices/desktop-mac/</D:href></D:response>
              <D:response><D:href>/apps/mihon-sync-efd3f074/devices/desktop-mac/head.json</D:href></D:response>
            </D:multistatus>
        """.trimIndent()

        val peers = SyncBackgroundWorker.extractPeerDeviceIds(
            xml = xml,
            devicesPrefix = "devices",
            localDeviceId = "local-phone",
        )
        peers shouldContainExactly listOf("mihon-android-1", "desktop-mac")
    }
}
