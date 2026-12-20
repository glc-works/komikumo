import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  detectOpenFormat,
  validateSelfHostedUrl,
  validateSandboxedHttpsUrl,
  parseOpds12Xml,
  parseOpds20Json,
  OpdsProvider,
  parseRssOrAtomWebcomic,
  RssWebcomicProvider,
  extractCleanComicImagesFromHtml,
  parseWebDavPropfindXml,
  extractZipComicPages,
  WebDavArchiveProvider,
  extractPdfComicPages,
  validateJsSandboxBundle,
  JsSandboxPluginRunner,
  SourcePluginClient,
  MAX_JS_SANDBOX_SCRIPT_BYTES,
} from "../src/index.mjs";

function buildStoredZip(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const [name, rawBytes, compress = false] of files) {
    const nameBytes = Buffer.from(name, "utf-8");
    const data = Buffer.from(rawBytes);
    const payload = compress ? zlib.deflateRawSync(data) : data;
    const method = compress ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(payload.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBytes.length, 26);
    lh.writeUInt16LE(0, 28);
    localChunks.push(lh, nameBytes, payload);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(0, 16);
    ch.writeUInt32LE(payload.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBytes.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt32LE(offset, 42);
    centralChunks.push(ch, nameBytes);

    offset += lh.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localChunks, centralDir, eocd]));
}

function buildMinimalComicPdf(jpegBuffers) {
  const parts = [Buffer.from("%PDF-1.4\n", "latin1")];
  jpegBuffers.forEach((jpg, idx) => {
    parts.push(Buffer.from(`${idx + 1} 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`, "latin1"));
    parts.push(Buffer.from(jpg));
    parts.push(Buffer.from("\nendstream\nendobj\n", "latin1"));
  });
  parts.push(Buffer.from("%%EOF\n", "latin1"));
  return new Uint8Array(Buffer.concat(parts));
}

test("OPDS 1.2 XML parser + OpdsProvider streams OPDS-PSE pages and search templates", async () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom"
          xmlns:opds="http://opds-spec.org/2010/catalog"
          xmlns:pse="http://vaemendis.net/opds-pse/ns">
      <title>Comic Vault OPDS</title>
      <link rel="search" href="/opds/search?q={searchTerms}" type="application/atom+xml"/>
      <link rel="next" href="/opds/all?page=2"/>
      <entry>
        <id>urn:book:99</id>
        <title>Moonlight Run Vol. 1</title>
        <author><name>M. Takahashi</name></author>
        <summary>Action comic.</summary>
        <link rel="http://opds-spec.org/image/thumbnail" href="/covers/99.jpg" type="image/jpeg"/>
        <link rel="http://vaemendis.net/opds-pse/ns" href="/pse/99/{pageNumber}.jpg" pse:count="3"/>
      </entry>
    </feed>`;

  assert.equal(detectOpenFormat("https://lib.example.org/opds", xml), "opds_1_2");
  const parsed = parseOpds12Xml(xml, "https://lib.example.org/opds/all");
  assert.equal(parsed.title, "Comic Vault OPDS");
  assert.equal(parsed.searchTemplate, "https://lib.example.org/opds/search?q={searchTerms}");
  assert.equal(parsed.nextHref, "https://lib.example.org/opds/all?page=2");
  assert.equal(parsed.entries.length, 1);

  const provider = new OpdsProvider({
    feedUrl: "https://lib.example.org/opds/all",
    httpFetch: async () => new Response(xml, { status: 200 }),
  });
  const feed = await provider.fetchFeed();
  const pages = await provider.listPages(feed.entries[0]);
  assert.equal(pages.kind, "urls");
  assert.deepEqual(pages.pageUrls, [
    "https://lib.example.org/pse/99/0.jpg",
    "https://lib.example.org/pse/99/1.jpg",
    "https://lib.example.org/pse/99/2.jpg",
  ]);
});

test("OPDS 2.0 Readium JSON parser extracts publications and readingOrder image pages", () => {
  const opds2 = JSON.stringify({
    metadata: { title: "Readium Catalog" },
    links: [{ rel: "search", href: "/opds2/search{?query}", templated: true }],
    publications: [
      {
        metadata: { identifier: "p-1", title: "Skyward", author: { name: "K. Mori" } },
        images: [{ href: "/thumb/1.webp", type: "image/webp" }],
        links: [{ rel: "self", href: "/opds2/p-1/manifest.json", type: "application/divina+json" }],
      },
    ],
  });
  assert.equal(detectOpenFormat("https://opds.example.org/feed.json", opds2), "opds_2_0");
  const parsed = parseOpds20Json(opds2, "https://opds.example.org/feed.json");
  assert.equal(parsed.title, "Readium Catalog");
  assert.equal(parsed.searchTemplate, "https://opds.example.org/opds2/search?query={searchTerms}");
  assert.equal(parsed.entries[0].manifestHref, "https://opds.example.org/opds2/p-1/manifest.json");

  const manifest = parseOpds20Json(
    {
      metadata: { title: "Skyward" },
      readingOrder: [
        { href: "/img/1.jpg", type: "image/jpeg" },
        { href: "/img/2.jpg", type: "image/jpeg" },
      ],
    },
    "https://opds.example.org/opds2/p-1/manifest.json",
  );
  assert.deepEqual(manifest.readingOrderImageUrls, [
    "https://opds.example.org/img/1.jpg",
    "https://opds.example.org/img/2.jpg",
  ]);
});

test("RSS 2.0 and Atom 1.0 webcomic parser extracts enclosures, media, and HTML images", async () => {
  const rss = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:media="http://search.yahoo.com/mrss/">
      <channel>
        <title>Pixel Strip</title>
        <link>https://strip.example.org/</link>
        <item>
          <guid>ep-5</guid>
          <title>Episode 5</title>
          <link>https://strip.example.org/ep/5</link>
          <enclosure url="https://strip.example.org/img/5a.png" type="image/png" length="999"/>
          <media:content url="https://strip.example.org/img/5b.png" medium="image"/>
          <content:encoded><![CDATA[<p><img src="/img/5c.png" /></p>]]></content:encoded>
        </item>
      </channel>
    </rss>`;

  assert.equal(detectOpenFormat("https://strip.example.org/rss.xml", rss), "rss_2_0");
  const parsed = parseRssOrAtomWebcomic(rss, "https://strip.example.org/rss.xml");
  assert.equal(parsed.title, "Pixel Strip");
  assert.deepEqual(parsed.episodes[0].imageUrls, [
    "https://strip.example.org/img/5a.png",
    "https://strip.example.org/img/5b.png",
    "https://strip.example.org/img/5c.png",
  ]);

  const provider = new RssWebcomicProvider({
    feedUrl: "https://strip.example.org/rss.xml",
    httpFetch: async () => new Response(rss, { status: 200 }),
  });
  const epPages = await provider.listEpisodePages("ep-5");
  assert.equal(epPages.pageUrls.length, 3);
});

test("WebDavArchiveProvider parses PROPFIND XML and extracts naturally-sorted CBZ pages (stored & deflated)", async () => {
  const cbz = buildStoredZip([
    ["page_10.jpg", new Uint8Array([1, 2, 3]), true],
    ["page_2.jpg", new Uint8Array([4, 5, 6]), false],
    ["__MACOSX/._page_2.jpg", new Uint8Array([9, 9]), false],
  ]);

  const rootXml = `<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/comics/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/comics/My%20Comic/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
    </d:multistatus>`;
  const seriesXml = `<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/comics/My%20Comic/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/comics/My%20Comic/Ch%201.cbz</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${cbz.byteLength}</d:getcontentlength></d:prop></d:propstat></d:response>
    </d:multistatus>`;

  assert.equal(detectOpenFormat("webdavs://drive.example.org/dav/comics/", rootXml), "webdav_multistatus");
  const rootEntries = parseWebDavPropfindXml(rootXml, "https://drive.example.org/dav/comics/");
  assert.equal(rootEntries.length, 1);
  assert.equal(rootEntries[0].name, "My Comic");

  const provider = new WebDavArchiveProvider({
    baseUrl: "webdavs://drive.example.org/dav/comics/",
    httpFetch: async (url) => {
      if (url.endsWith("/dav/comics/")) return new Response(rootXml, { status: 207 });
      if (url.endsWith("/dav/comics/My%20Comic/")) return new Response(seriesXml, { status: 207 });
      if (url.endsWith("Ch%201.cbz")) return new Response(cbz, { status: 200 });
      return new Response("Not found", { status: 404 });
    },
  });

  const series = await provider.listSeries();
  assert.equal(series[0].title, "My Comic");
  const chapters = await provider.listChapters(series[0].href);
  assert.equal(chapters[0].name, "Ch 1");
  const pagesRes = await provider.listChapterPages(chapters[0]);
  assert.equal(pagesRes.kind, "archive_pages");
  assert.deepEqual(
    pagesRes.pages.map((p) => p.name),
    ["page_2.jpg", "page_10.jpg"],
  );
  assert.deepEqual(Array.from(pagesRes.pages[0].bytes), [4, 5, 6]);
  assert.deepEqual(Array.from(pagesRes.pages[1].bytes), [1, 2, 3]);

  // Direct extractZipComicPages check
  const direct = await extractZipComicPages(cbz);
  assert.equal(direct.length, 2);
});

test("extractPdfComicPages extracts embedded JPEG comic pages from PDF bytes", () => {
  const fakeJpg1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0xff, 0xd9]);
  const fakeJpg2 = new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x10, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0xff, 0xd9]);
  const pdf = buildMinimalComicPdf([fakeJpg1, fakeJpg2]);

  const pages = extractPdfComicPages(pdf);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].mime, "image/jpeg");
  assert.deepEqual(Array.from(pages[0].bytes), Array.from(fakeJpg1));
  assert.deepEqual(Array.from(pages[1].bytes), Array.from(fakeJpg2));

  assert.throws(() => extractPdfComicPages(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), /Invalid PDF header/);
});

test("Tier 4 JsSandboxPluginRunner executes sans-I/O scripts with strict global shadowing and SSRF guards", async () => {
  const bundle = {
    kind: "js_sandbox",
    manifest: {
      pluginId: "js.demo",
      name: "Demo JS Source",
      lang: "en",
      version: "1.0.0",
      abiVersion: 1,
      isNsfw: false,
      allowedHosts: ["api.example.org"],
    },
    baseUrl: "https://api.example.org",
    script: `
      function buildRequest(ctx) {
        if (typeof fetch !== "undefined" || typeof process !== "undefined" || typeof require !== "undefined") {
          throw new Error("Sandbox leaked globals!");
        }
        if (ctx.action === "chapters") return { url: ctx.baseUrl + "/manga/" + ctx.mangaId + "/chapters" };
        if (ctx.action === "pages") return { url: ctx.baseUrl + "/chapter/" + ctx.chapterId + "/pages" };
        return { url: ctx.baseUrl + "/search?q=" + encodeURIComponent(ctx.query || "") };
      }
      function parseSearch(ctx) {
        var data = JSON.parse(ctx.body);
        return { hasNextPage: false, items: data.results };
      }
      function parseChapters(ctx) {
        return JSON.parse(ctx.body);
      }
      function parsePages(ctx) {
        return { chapterId: ctx.chapterId, pageUrls: JSON.parse(ctx.body).pages };
      }
    `,
  };

  assert.equal(detectOpenFormat("", JSON.stringify(bundle)), "js_sandbox");
  assert.equal(validateJsSandboxBundle(bundle), true);

  const mockFetch = async (url) => {
    if (url.includes("/search")) {
      return new Response(
        JSON.stringify({
          results: [{ id: "m1", url: "/m/1", title: "Sandbox Tale", thumbnailUrl: "/img/m1.jpg" }],
        }),
        { status: 200 },
      );
    }
    if (url.includes("/chapters")) {
      return new Response(JSON.stringify([{ id: "c1", url: "/c/1", name: "Chapter 1", chapterNumber: 1 }]), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ pages: ["https://api.example.org/p1.jpg", "/p2.jpg"] }), { status: 200 });
  };

  // Works directly via SourcePluginClient too
  const client = new SourcePluginClient({ bridge: {}, httpFetch: mockFetch });
  const verified = client.verifyPluginBundleJson(JSON.stringify(bundle));
  assert.equal(verified.kind, "js_sandbox");

  const page = await client.search({ bundle: verified.bundle, query: "tale" });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, "Sandbox Tale");
  assert.equal(page.items[0].thumbnailUrl, "https://api.example.org/img/m1.jpg");

  const chapters = await client.chapters({ bundle: verified.bundle, mangaId: "m1" });
  assert.equal(chapters.length, 1);

  const pages = await client.pages({ bundle: verified.bundle, chapterId: "c1" });
  assert.deepEqual(pages.pageUrls, ["https://api.example.org/p1.jpg", "https://api.example.org/p2.jpg"]);

  // SSRF / off-host rejection
  const evilBundle = {
    ...bundle,
    script: `function buildRequest() { return { url: "https://evil.invalid/steal" }; }`,
  };
  assert.throws(() => JsSandboxPluginRunner.buildRequest(evilBundle, { action: "search" }), /not in allowedHosts/);

  // Oversized script rejection
  const hugeBundle = { ...bundle, script: "a".repeat(MAX_JS_SANDBOX_SCRIPT_BYTES + 1) };
  assert.throws(() => validateJsSandboxBundle(hugeBundle), /exceeds/);
});

test("SourcePluginClient.fetchAndDetectSourceOrRepo auto-detects and executes OPDS, RSS, and WebDAV as multi-entry sources", async () => {
  const opdsXml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:pse="http://vaemendis.net/opds-pse/ns">
      <title>Unified OPDS</title>
      <entry>
        <id>b1</id>
        <title>Vol 1</title>
        <link rel="http://vaemendis.net/opds-pse/ns" href="/pse/1/{pageNumber}.jpg" pse:count="2"/>
      </entry>
    </feed>`;
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <title>Unified Strip</title>
      <link>https://comic.example.org/</link>
      <item><guid>ep1</guid><title>Ep 1</title><enclosure url="https://comic.example.org/1.png" type="image/png"/></item>
    </channel></rss>`;
  const davXml = `<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/comics/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/comics/SeriesA/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
    </d:multistatus>`;

  const client = new SourcePluginClient({
    bridge: {},
    httpFetch: async (url, init) => {
      if (url.includes("/opds")) return new Response(opdsXml, { status: 200 });
      if (url.includes("/feed.xml")) return new Response(rssXml, { status: 200 });
      if (init?.method === "PROPFIND") return new Response(davXml, { status: 207 });
      return new Response("Not Found", { status: 404 });
    },
  });

  // 1. OPDS auto-detect + execute
  const opdsRes = await client.fetchAndDetectSourceOrRepo({ indexUrl: "https://lib.example.org/opds" });
  assert.equal(opdsRes.format, "opds_feed");
  assert.equal(opdsRes.autoInstallPlugin.kind, "opds_catalog");
  const opdsSearch = await client.search({ bundle: opdsRes.autoInstallPlugin.bundle, query: "" });
  assert.equal(opdsSearch.items[0].title, "Vol 1");
  const opdsPages = await client.pages({ bundle: opdsRes.autoInstallPlugin.bundle, chapterId: opdsSearch.items[0].id });
  assert.deepEqual(opdsPages.pageUrls, [
    "https://lib.example.org/pse/1/0.jpg",
    "https://lib.example.org/pse/1/1.jpg",
  ]);

  // 2. RSS auto-detect + execute
  const rssRes = await client.fetchAndDetectSourceOrRepo({ indexUrl: "https://comic.example.org/feed.xml" });
  assert.equal(rssRes.format, "rss_feed");
  const rssChapters = await client.chapters({ bundle: rssRes.autoInstallPlugin.bundle, mangaId: "rss-series::root" });
  assert.equal(rssChapters[0].name, "Ep 1");

  // 3. WebDAV auto-detect + execute
  const davRes = await client.fetchAndDetectSourceOrRepo({ indexUrl: "webdavs://drive.example.org/dav/comics/" });
  assert.equal(davRes.format, "webdav_remote");
  const davSearch = await client.search({ bundle: davRes.autoInstallPlugin.bundle, query: "" });
  assert.equal(davSearch.items[0].title, "SeriesA");
});

test("validateSelfHostedUrl allows LAN http while blocking public http and cloud metadata SSRF", () => {
  assert.equal(validateSelfHostedUrl("http://192.168.1.50:25600/opds/v1.2"), "192.168.1.50");
  assert.equal(validateSelfHostedUrl("http://nas.local/dav/"), "nas.local");
  assert.equal(validateSelfHostedUrl("http://localhost:8080/opds"), "localhost");
  assert.equal(validateSelfHostedUrl("http://10.0.0.5/comics/"), "10.0.0.5");
  assert.equal(validateSelfHostedUrl("https://library.example.org/opds"), "library.example.org");

  assert.throws(() => validateSelfHostedUrl("http://public.example.org/opds"), /private LAN or localhost/);
  assert.throws(() => validateSelfHostedUrl("http://169.254.169.254/latest/meta-data/"), /cloud metadata/);
  assert.throws(() => validateSelfHostedUrl("https://169.254.169.254/latest/meta-data/"), /cloud metadata/);
  assert.throws(
    () => validateSandboxedHttpsUrl("http://192.168.1.50/api", ["192.168.1.50"]),
    /must be https/,
  );
});

test("OPDS HTTP 401 onboarding, multi-level auto-descent, and WebDAV PDF chapter extraction", async () => {
  const realJpg = new Uint8Array(5000);
  realJpg.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 0);
  realJpg.set([0xff, 0xd9], realJpg.length - 2);
  const samplePdf = buildMinimalComicPdf([realJpg]);

  const rootNavXml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Komga Root</title>
      <entry>
        <id>nav-series</id>
        <title>All Series</title>
        <link rel="subsection" href="/opds/v1.2/series" type="application/atom+xml;profile=opds-catalog"/>
      </entry>
    </feed>`;
  const seriesFeedXml = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>All Series</title>
      <entry>
        <id>book-pdf</id>
        <title>Atlas PDF</title>
        <link rel="http://opds-spec.org/acquisition" href="/download/atlas.pdf" type="application/pdf"/>
      </entry>
    </feed>`;
  const davRootXml = `<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      <d:response><d:href>/dav/books/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/dav/books/Volume%201.pdf</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${samplePdf.byteLength}</d:getcontentlength></d:prop></d:propstat></d:response>
    </d:multistatus>`;

  let authConfigured = false;
  const client = new SourcePluginClient({
    bridge: {},
    httpFetch: async (url, init) => {
      if (url.endsWith("/opds/v1.2") && !authConfigured) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.endsWith("/opds/v1.2")) return new Response(rootNavXml, { status: 200 });
      if (url.endsWith("/opds/v1.2/series")) return new Response(seriesFeedXml, { status: 200 });
      if (url.endsWith("/download/atlas.pdf")) return new Response(samplePdf, { status: 200 });
      if (init?.method === "PROPFIND") return new Response(davRootXml, { status: 207 });
      if (url.endsWith("Volume%201.pdf")) return new Response(samplePdf, { status: 200 });
      return new Response("Not Found", { status: 404 });
    },
  });

  // 1. Private LAN OPDS returning 401 still onboards cleanly
  const opds401 = await client.fetchAndDetectSourceOrRepo({ indexUrl: "http://192.168.1.50:25600/opds/v1.2" });
  assert.equal(opds401.format, "opds_feed");
  assert.equal(opds401.autoInstallPlugin.kind, "opds_catalog");

  // 2. Once credentials are configured, auto-descends Root -> All Series and reads PDF acquisition
  authConfigured = true;
  const page = await client.search({ bundle: opds401.autoInstallPlugin.bundle, query: "" });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].title, "Atlas PDF");
  assert.ok(page.items[0].id.startsWith("opds-pdf::"));
  const opdsPdfPages = await client.pages({ bundle: opds401.autoInstallPlugin.bundle, chapterId: page.items[0].id });
  assert.equal(opdsPdfPages.kind, "archive_pages");
  assert.equal(opdsPdfPages.pageCount, 1);

  // 3. LAN WebDAV .pdf file listed & extracted directly
  const davRes = await client.fetchAndDetectSourceOrRepo({ indexUrl: "webdav://nas.local/dav/books/" });
  assert.equal(davRes.format, "webdav_remote");
  const davSeries = await client.search({ bundle: davRes.autoInstallPlugin.bundle, query: "" });
  assert.equal(davSeries.items[0].title, "Volume 1");
  const davChapters = await client.chapters({ bundle: davRes.autoInstallPlugin.bundle, mangaId: davSeries.items[0].id });
  assert.ok(davChapters[0].id.startsWith("webdav-pdf::"));
  const davPages = await client.pages({ bundle: davRes.autoInstallPlugin.bundle, chapterId: davChapters[0].id });
  assert.equal(davPages.kind, "archive_pages");
  assert.equal(davPages.pageCount, 1);
});

test("extractPdfComicPages scans raw bytes and drops tiny EXIF thumbnails when full pages exist", () => {
  const tinyThumb = new Uint8Array(64);
  tinyThumb.set([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x20], 0);
  tinyThumb.set([0xff, 0xd9], tinyThumb.length - 2);

  const fullPage = new Uint8Array(6000);
  fullPage.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 0);
  fullPage.set([0xff, 0xd9], fullPage.length - 2);

  const pdf = buildMinimalComicPdf([tinyThumb, fullPage]);
  const pages = extractPdfComicPages(pdf);
  assert.equal(pages.length, 1);
  assert.equal(pages[0].bytes.byteLength, 6000);
  assert.equal(pages[0].name, "page_0001.jpg");
});

test("RssWebcomicProvider caches feeds for 60s and strips page chrome from HTML fallback", async () => {
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel>
      <title>Clean Strip</title>
      <link>https://strip.example.org/</link>
      <item>
        <guid>ep-1</guid>
        <title>Ep 1</title>
        <link>https://strip.example.org/ep/1</link>
      </item>
    </channel></rss>`;
  const html = `<html><body>
    <header><img src="/assets/logo.png" width="200" height="60"/></header>
    <nav><img src="/icons/home.svg"/></nav>
    <main>
      <img src="/uploads/avatar-me.jpg" width="32" height="32"/>
      <img src="/comics/panel1.png" width="900" height="1200"/>
      <img src="/comics/panel2.webp" width="900" height="1200"/>
    </main>
    <footer><img src="/tracking/pixel.gif" width="1" height="1"/></footer>
  </body></html>`;

  assert.deepEqual(extractCleanComicImagesFromHtml(html, "https://strip.example.org/ep/1"), [
    "https://strip.example.org/comics/panel1.png",
    "https://strip.example.org/comics/panel2.webp",
  ]);

  let feedFetches = 0;
  const provider = new RssWebcomicProvider({
    feedUrl: "https://strip.example.org/feed.xml",
    httpFetch: async (url) => {
      if (url.endsWith("/feed.xml")) {
        feedFetches += 1;
        return new Response(rssXml, { status: 200 });
      }
      return new Response(html, { status: 200 });
    },
  });
  await provider.getFeed();
  const ep = await provider.listEpisodePages("ep-1");
  assert.equal(feedFetches, 1);
  assert.deepEqual(ep.pageUrls, [
    "https://strip.example.org/comics/panel1.png",
    "https://strip.example.org/comics/panel2.webp",
  ]);
});

test("JsSandboxPluginRunner blocks escape tokens and terminates infinite loops via node:vm timeout", async () => {
  const baseBundle = {
    kind: "js_sandbox",
    manifest: {
      pluginId: "js.hardened",
      name: "Hardened JS",
      lang: "en",
      version: "1.0.0",
      abiVersion: 1,
      isNsfw: false,
      allowedHosts: ["api.example.org"],
    },
    baseUrl: "https://api.example.org",
    script: "function buildRequest(ctx) { return { url: ctx.baseUrl }; }",
  };

  for (const badScript of [
    "function buildRequest(ctx) { return ({}).constructor.constructor('return this')(); }",
    "function buildRequest(ctx) { var a = {}; a.__proto__.x = 1; return { url: ctx.baseUrl }; }",
    "function buildRequest(ctx) { return eval('({ url: ctx.baseUrl })'); }",
    "function buildRequest(ctx) { return new Function('return {}')(); }",
    "function buildRequest(ctx) { require('node:fs'); return { url: ctx.baseUrl }; }",
  ]) {
    assert.throws(() => validateJsSandboxBundle({ ...baseBundle, script: badScript }), /forbidden escape token/);
  }

  const loopBundle = {
    ...baseBundle,
    script: "function buildRequest(ctx) { while (true) {} }",
  };
  await assert.rejects(
    () => JsSandboxPluginRunner.executeAction({ bundle: loopBundle, action: { action: "search" }, timeoutMs: 80 }),
    /timed out/i,
  );
});

