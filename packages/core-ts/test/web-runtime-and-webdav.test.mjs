import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MsyncSyncClient } from "../src/index.mjs";
import {
  base64ToBytes,
  bindingKey,
  bytesToBase64,
  escapeHtml,
  guessImageMime,
  naturalCompare,
  sanitizeSafeImageUrl,
} from "../../../apps/web/src/modules/runtime.mjs";
import {
  buildCoverInnerHtml,
  isLikelyImagePayload,
  pickCoverAccentGradient,
} from "../../../apps/web/src/modules/coverLoader.mjs";
import { assembleDesktopDist } from "../../../scripts/assemble-desktop-dist.mjs";

test("web runtime helpers escape HTML, sanitize image URLs, and sort naturally", () => {
  assert.equal(escapeHtml(`<img src="x" onerror='y'>&`), "&lt;img src=&quot;x&quot; onerror=&#39;y&#39;&gt;&amp;");
  assert.equal(sanitizeSafeImageUrl("https://cdn.example/cover.webp"), "https://cdn.example/cover.webp");
  assert.equal(sanitizeSafeImageUrl("blob:https://msync.example/123"), "blob:https://msync.example/123");
  assert.equal(sanitizeSafeImageUrl("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
  assert.equal(sanitizeSafeImageUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeSafeImageUrl("data:text/html;base64,PHNjcmlwdD4="), "");

  assert.equal(guessImageMime("page_01.WEBP"), "image/webp");
  assert.equal(guessImageMime("unknown.bin"), "image/jpeg");
  assert.equal(bytesToBase64(new Uint8Array([77, 83, 121, 110, 99])), "TVN5bmM=");
  assert.deepEqual(Array.from(base64ToBytes("TVN5bmM=")), [77, 83, 121, 110, 99]);
  assert.deepEqual(Array.from(base64ToBytes("")), []);
  assert.deepEqual(["ch10", "ch2", "ch1"].sort(naturalCompare), ["ch1", "ch2", "ch10"]);
  assert.equal(
    bindingKey({ provider: "suwayomi", sourceId: 7, mangaId: 42, url: "/m/42" }),
    "suwayomi|7|42||/m/42",
  );
});

test("coverLoader generates lazy cover markup with empty alt and validates image payloads", () => {
  const html = buildCoverInnerHtml({
    coverUrl: "https://cdn.example/ao-ashi.jpg",
    title: "Ao Ashi <script>",
    kicker: "Sports",
    footer: "1 source",
  });
  assert.match(html, /data-cover-src="https:\/\/cdn\.example\/ao-ashi\.jpg"/);
  assert.match(html, /alt=""/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes(' src="https://cdn.example/ao-ashi.jpg"'));

  const noCoverHtml = buildCoverInnerHtml({ coverUrl: "", title: "Solo Leveling" });
  assert.ok(!noCoverHtml.includes("<img "));
  assert.match(noCoverHtml, /work-cover-fallback/);
  assert.equal(pickCoverAccentGradient("Ao Ashi"), pickCoverAccentGradient("Ao Ashi"));

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  const htmlErr = new TextEncoder().encode("<!DOCTYPE html><html>403</html>");
  assert.equal(isLikelyImagePayload(jpeg, "application/octet-stream"), true);
  assert.equal(isLikelyImagePayload(png, ""), true);
  assert.equal(isLikelyImagePayload(webp, ""), true);
  assert.equal(isLikelyImagePayload(htmlErr, "text/html"), false);
  assert.equal(isLikelyImagePayload(htmlErr, "image/svg+xml"), false);
});

test("MsyncSyncClient performs lazy WebDAV MKCOL only on 404/409 then retries PUT", async () => {
  const calls = [];
  let putAttempt = 0;
  const mockBridge = {
    encodeSyncOpsGzipBase64: () => JSON.stringify({ ok: true, data: "H4sIAAAAAAAAAwMAAAAAAAAAAA==" }),
  };
  const client = new MsyncSyncClient({
    bridge: mockBridge,
    httpFetch: async (url, init = {}) => {
      calls.push({ method: init.method || "GET", url });
      if ((init.method || "GET") === "PUT" && url.includes("snapshot-")) {
        putAttempt += 1;
        if (putAttempt === 1) return { ok: false, status: 409 };
        return { ok: true, status: 201 };
      }
      if (init.method === "MKCOL") return { ok: true, status: 201 };
      return { ok: true, status: 200 };
    },
  });

  const res = await client.pushSingleSnapshot({
    baseUrl: "https://dav.example/remote.php/dav/files/alice/msync",
    authHeader: "Basic dGVzdDp0ZXN0",
    devicesPrefix: "devices",
    deviceId: "web-1",
    ops: [{ opId: "1", type: "MANGA_FAVORITE" }],
    headSeq: 1,
  });

  assert.equal(res.headSeq, 1);
  assert.equal(putAttempt, 2);
  const mkcols = calls.filter((c) => c.method === "MKCOL").map((c) => c.url);
  assert.deepEqual(mkcols, [
    "https://dav.example/remote.php/dav/files/alice/msync/devices/",
    "https://dav.example/remote.php/dav/files/alice/msync/devices/web-1/",
  ]);
});

test("assembleDesktopDist bundles apps/web and packages/core-ts together for Tauri", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "msync-desktop-dist-"));
  try {
    assembleDesktopDist(tmpOut);
    assert.ok(fs.existsSync(path.join(tmpOut, "index.html")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "app.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "runtime.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "apps", "web", "src", "modules", "coverLoader.mjs")));
    assert.ok(fs.existsSync(path.join(tmpOut, "packages", "core-ts", "src", "index.mjs")));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
