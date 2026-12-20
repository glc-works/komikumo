/**
 * Portable Non-APK Source Plugin Client (BYOR Signed Repositories + Sans-I/O JSON/HTML Plugins).
 *
 * All cryptographic verification (Ed25519 repo index signatures, SHA-256 plugin bundle hashes),
 * HTTPS-only / SSRF / allowedHosts sandboxing, NSFW profile isolation, HTML CSS selector parsing,
 * tag & chapter normalization, and Cloudflare challenge detection execute inside Rust (`msync-core`
 * via WASM / UniFFI / NAPI). This client only performs the host HTTP fetch requested by Rust.
 */

import {
  JsSandboxPluginRunner,
  validateJsSandboxBundle,
  detectOpenFormat,
  parseOpdsFeed,
  OpdsProvider,
  parseRssOrAtomWebcomic,
  RssWebcomicProvider,
  parseWebDavPropfindXml,
  WebDavArchiveProvider,
  validateSandboxedHttpsUrl,
  validateSelfHostedUrl,
} from "./openFormats.mjs";

function unwrap(rawJson) {
  const parsed = JSON.parse(rawJson);
  if (!parsed.ok) {
    const err = new Error(parsed.error || "MSync source plugin operation failed");
    if (parsed.errorCode) err.code = parsed.errorCode;
    throw err;
  }
  return parsed.data;
}

function parseHttpsHost(rawUrl, label = "URL") {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error(`Invalid ${label}: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use https:// (got ${parsed.protocol})`);
  }
  return parsed.hostname.toLowerCase();
}

function slugHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function encodeOpdsTarget(entry) {
  if (entry.subsectionHref) return `opds-sub::${entry.subsectionHref}`;
  if (entry.pseHref && entry.pseCount > 0) return `opds-pse::${entry.pseCount}::${entry.pseHref}`;
  if (entry.manifestHref) return `opds-manifest::${entry.manifestHref}`;
  if (entry.acquisitionHref) {
    const isPdf =
      String(entry.acquisitionType || "").toLowerCase().includes("pdf") ||
      /\.pdf(?:\?|$)/i.test(String(entry.acquisitionHref));
    return isPdf ? `opds-pdf::${entry.acquisitionHref}` : `opds-archive::${entry.acquisitionHref}`;
  }
  return "";
}

function decodeOpdsTargetToEntry(target) {
  const s = String(target || "");
  if (s.startsWith("opds-pse::")) {
    const rest = s.slice("opds-pse::".length);
    const sep = rest.indexOf("::");
    return { pseCount: parseInt(rest.slice(0, sep), 10) || 0, pseHref: rest.slice(sep + 2) };
  }
  if (s.startsWith("opds-manifest::")) {
    return { manifestHref: s.slice("opds-manifest::".length) };
  }
  if (s.startsWith("opds-pdf::")) {
    return { acquisitionHref: s.slice("opds-pdf::".length), acquisitionType: "application/pdf" };
  }
  if (s.startsWith("opds-archive::")) {
    return { acquisitionHref: s.slice("opds-archive::".length) };
  }
  return {};
}

export class SourcePluginClient {
  constructor({ bridge, httpFetch = globalThis.fetch?.bind(globalThis) } = {}) {
    if (!bridge) {
      throw new Error("SourcePluginClient requires a MsyncCoreBridge instance");
    }
    if (typeof httpFetch !== "function") {
      throw new Error("SourcePluginClient requires an httpFetch function");
    }
    this.bridge = bridge;
    this.httpFetch = httpFetch;
  }

  /**
   * Unified 1-field source/repo resolver: accepts signed `index.json` plugin repos,
   * OPDS 1.2/2.0 catalogs, RSS 2.0/Atom 1.0 webcomic feeds, and WebDAV archive directories
   * (`https://`, `webdavs://`, `davs://`, plus private LAN `http://`, `webdav://`, `dav://`
   * for self-hosted OPDS/WebDAV servers).
   */
  async fetchAndDetectSourceOrRepo({
    indexUrl,
    expectedSigningKeyHex = null,
    extraAllowedHosts = [],
    allowNsfw = false,
  }) {
    const rawInput = String(indexUrl || "").trim();
    const isExplicitDav = /^(webdavs?|davs?):\/\//i.test(rawInput);
    const cleanUrl = rawInput
      .replace(/^(webdavs|davs):\/\//i, "https://")
      .replace(/^(webdav|dav):\/\//i, "http://");
    const isHttpLan = /^http:\/\//i.test(cleanUrl);
    const repoHost =
      isExplicitDav || isHttpLan
        ? validateSelfHostedUrl(cleanUrl)
        : validateSandboxedHttpsUrl(cleanUrl);

    const buildOpenSourceResult = ({ format, kind, pluginId, title, website, bundle, signingKeyLabel, feedUrl }) => {
      const sha = slugHash(`${kind}:${feedUrl}`);
      const manifest = bundle.manifest;
      const entry = {
        manifest,
        kind,
        pluginUrl: feedUrl,
        sha256Hex: sha,
      };
      const repo = {
        repoId: `${format}:${slugHash(feedUrl)}`,
        name: title,
        website: website || feedUrl,
        signingKeyHex: signingKeyLabel,
        updatedAtMs: Date.now(),
        plugins: [entry],
        format,
      };
      const autoInstallPlugin = {
        manifest,
        kind,
        sha256Hex: sha,
        bundle,
        installedAtMs: Date.now(),
        repoIndexUrl: feedUrl,
        pluginUrl: feedUrl,
      };
      return { indexUrl: feedUrl, repoHost, format, repo, autoInstallPlugin };
    };

    const buildOpdsResult = (parsed = null) => {
      const title = parsed?.title || repoHost;
      const pluginId = `opds.${repoHost}.${slugHash(cleanUrl)}`;
      const manifest = {
        pluginId,
        name: title,
        lang: "all",
        version: "1.0",
        abiVersion: 1,
        isNsfw: false,
        allowedHosts: [repoHost],
      };
      return buildOpenSourceResult({
        format: "opds_feed",
        kind: "opds_catalog",
        pluginId,
        title: `${title} (OPDS)`,
        website: new URL(cleanUrl).origin,
        signingKeyLabel: "opds-open",
        feedUrl: cleanUrl,
        bundle: {
          kind: "opds_catalog",
          manifest,
          feedUrl: cleanUrl,
          title,
          searchTemplate: parsed?.searchTemplate || null,
        },
      });
    };

    const probeWebDav = async () => {
      const davUrl = cleanUrl.endsWith("/") ? cleanUrl : `${cleanUrl}/`;
      const propfindBody =
        '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>';
      const res = await this.httpFetch(davUrl, {
        method: "PROPFIND",
        headers: { Depth: "1", "Content-Type": "application/xml; charset=utf-8" },
        body: propfindBody,
      });
      if (res.status !== 401 && !res.ok && res.status !== 207) {
        throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
      }
      const xml = res.status === 401 ? "" : await res.text();
      if (xml && detectOpenFormat(davUrl, xml) !== "webdav_multistatus") {
        throw new Error("Endpoint did not return a WebDAV multistatus response");
      }
      const seg = davUrl.replace(/\/+$/, "").split("/").pop();
      const title = seg && seg !== repoHost ? `${repoHost} / ${decodeURIComponent(seg)}` : repoHost;
      const pluginId = `webdav.${repoHost}.${slugHash(davUrl)}`;
      const manifest = {
        pluginId,
        name: title,
        lang: "all",
        version: "1.0",
        abiVersion: 1,
        isNsfw: false,
        allowedHosts: [repoHost],
      };
      return buildOpenSourceResult({
        format: "webdav_remote",
        kind: "webdav_archive",
        pluginId,
        title: `${title} (WebDAV)`,
        website: davUrl,
        signingKeyLabel: "webdav-open",
        feedUrl: davUrl,
        bundle: { kind: "webdav_archive", manifest, baseUrl: davUrl, title },
      });
    };

    if (isExplicitDav) {
      return probeWebDav();
    }

    let res;
    let rawText = "";
    let contentType = "";
    let fetchError = null;
    const looksLikeOpds = /\/opds|\.(opds|atom)(?:\?|$)/i.test(cleanUrl);
    try {
      res = await this.httpFetch(cleanUrl, {
        method: "GET",
        headers: {
          Accept:
            "application/json, application/opds+json, application/atom+xml, application/rss+xml, application/xml, text/xml, */*",
        },
      });
      if (res.status === 401 && looksLikeOpds) {
        // Allow password-protected OPDS servers to onboard so user can set credentials in Account/Login
        return buildOpdsResult(null);
      }
      if (!res.ok) {
        throw new Error(`Fetch failed: HTTP ${res.status}`);
      }
      contentType = res.headers?.get?.("content-type") || "";
      rawText = await res.text();
    } catch (err) {
      fetchError = err;
    }

    if (!fetchError) {
      const detected = detectOpenFormat(cleanUrl, rawText, contentType);
      if (detected === "opds_1_2" || detected === "opds_2_0") {
        const parsed = parseOpdsFeed(rawText, cleanUrl);
        return buildOpdsResult(parsed);
      }

      if (isHttpLan) {
        throw new Error("Cleartext http:// on LAN is only supported for OPDS catalogs and WebDAV folders.");
      }

      if (detected === "msync_signed_repo") {
        const signedIndex = JSON.parse(rawText);
        const repoAllowedHosts = Array.from(
          new Set([repoHost, ...(Array.isArray(extraAllowedHosts) ? extraAllowedHosts : [])].filter(Boolean)),
        );
        const verified = unwrap(
          this.bridge.verifySourceRepoIndex(
            JSON.stringify({
              signedIndex,
              expectedSigningKeyHex: expectedSigningKeyHex ? String(expectedSigningKeyHex).trim() : null,
              repoAllowedHosts,
              allowNsfw: Boolean(allowNsfw),
            }),
          ),
        );
        return {
          indexUrl: cleanUrl,
          repoHost,
          format: "msync_signed",
          repo: { ...verified, format: "msync_signed" },
          autoInstallPlugin: null,
        };
      }

      if (detected === "rss_2_0" || detected === "atom_1_0") {
        const parsed = parseRssOrAtomWebcomic(rawText, cleanUrl);
        const title = parsed.title || repoHost;
        const hosts = [repoHost];
        if (parsed.siteUrl) {
          try {
            const siteHost = validateSandboxedHttpsUrl(parsed.siteUrl);
            if (!hosts.includes(siteHost)) hosts.push(siteHost);
          } catch {
            // keep feed host only
          }
        }
        const pluginId = `rss.${repoHost}.${slugHash(cleanUrl)}`;
        const manifest = {
          pluginId,
          name: title,
          lang: "all",
          version: "1.0",
          abiVersion: 1,
          isNsfw: false,
          allowedHosts: hosts,
        };
        return buildOpenSourceResult({
          format: "rss_feed",
          kind: "rss_webcomic",
          pluginId,
          title: `${title} (RSS)`,
          website: parsed.siteUrl || cleanUrl,
          signingKeyLabel: "rss-open",
          feedUrl: cleanUrl,
          bundle: {
            kind: "rss_webcomic",
            manifest,
            feedUrl: cleanUrl,
            title,
            siteUrl: parsed.siteUrl || null,
          },
        });
      }

      if (detected === "js_sandbox") {
        const verified = this.verifyPluginBundleJson(rawText, null);
        return buildOpenSourceResult({
          format: "msync_signed",
          kind: "js_sandbox",
          pluginId: verified.manifest.pluginId,
          title: verified.manifest.name,
          website: verified.bundle.baseUrl,
          signingKeyLabel: "js-sandbox",
          feedUrl: cleanUrl,
          bundle: verified.bundle,
        });
      }
    }

    // Fallback WebDAV PROPFIND check
    try {
      return await probeWebDav();
    } catch {
      throw fetchError || new Error("URL did not match a signed plugin repo, OPDS catalog, RSS/Atom feed, or WebDAV folder.");
    }
  }

  /**
   * Downloads and cryptographically verifies a separate third-party BYOR plugin repository index
   * (`index.json` signed with Ed25519).
   */
  async fetchAndVerifyRepo({
    indexUrl,
    expectedSigningKeyHex = null,
    extraAllowedHosts = [],
    allowNsfw = false,
  }) {
    const repoHost = parseHttpsHost(indexUrl, "Repository index URL");
    const res = await this.httpFetch(indexUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Repository index fetch failed: HTTP ${res.status}`);
    }
    const rawText = await res.text();
    let signedIndex;
    try {
      signedIndex = JSON.parse(rawText);
    } catch (err) {
      throw new Error(`Repository index is not valid JSON: ${err.message}`);
    }

    const repoAllowedHosts = Array.from(
      new Set([repoHost, ...(Array.isArray(extraAllowedHosts) ? extraAllowedHosts : [])].filter(Boolean)),
    );
    const verified = unwrap(
      this.bridge.verifySourceRepoIndex(
        JSON.stringify({
          signedIndex,
          expectedSigningKeyHex: expectedSigningKeyHex ? String(expectedSigningKeyHex).trim() : null,
          repoAllowedHosts,
          allowNsfw: Boolean(allowNsfw),
        }),
      ),
    );
    return {
      indexUrl: String(indexUrl).trim(),
      repoHost,
      repo: verified,
    };
  }

  /**
   * Downloads a `.msync-src.json` plugin bundle and verifies its exact SHA-256 digest and manifest
   * schema inside Rust before returning the validated bundle.
   */
  async fetchAndVerifyPluginBundle({ pluginUrl, expectedSha256Hex = null }) {
    parseHttpsHost(pluginUrl, "Plugin bundle URL");
    const res = await this.httpFetch(pluginUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Plugin bundle fetch failed: HTTP ${res.status}`);
    }
    const bundleJson = await res.text();
    return this.verifyPluginBundleJson(bundleJson, expectedSha256Hex);
  }

  /**
   * Validates a local or fetched `.msync-src.json` plugin bundle string inside Rust (Tiers 1–3)
   * or Tier 4 `js_sandbox` validator, while preserving optional HTTPS-validated `auth` declaration.
   */
  verifyPluginBundleJson(bundleJson, expectedSha256Hex = null) {
    const rawStr = String(bundleJson);
    let parsedMaybe = null;
    try {
      parsedMaybe = JSON.parse(rawStr);
    } catch {
      parsedMaybe = null;
    }

    if (parsedMaybe && parsedMaybe.kind === "js_sandbox") {
      validateJsSandboxBundle(parsedMaybe);
      const authConfig = extractSafePluginAuthConfig(parsedMaybe, parsedMaybe.manifest);
      return {
        manifest: parsedMaybe.manifest,
        kind: "js_sandbox",
        sha256Hex: expectedSha256Hex ? String(expectedSha256Hex).trim().toLowerCase() : "",
        bundle: parsedMaybe,
        ...(authConfig ? { authConfig } : {}),
      };
    }

    const verified = unwrap(
      this.bridge.verifySourcePluginBundle(
        JSON.stringify({
          bundleJson: rawStr,
          expectedSha256Hex: expectedSha256Hex ? String(expectedSha256Hex).trim() : null,
        }),
      ),
    );
    try {
      const parsed = parsedMaybe || JSON.parse(rawStr);
      const authConfig = extractSafePluginAuthConfig(parsed, verified?.manifest);
      if (authConfig) {
        verified.authConfig = authConfig;
      }
    } catch {
      // Rust already validated JSON; ignore optional auth parse errors
    }
    return verified;
  }

  /**
   * Executes a sans-I/O plugin action (`search`, `chapters`, or `pages`):
   * - Tier 4 `js_sandbox` executes inside `JsSandboxPluginRunner`.
   * - Open formats (`opds_catalog`, `rss_webcomic`, `webdav_archive`) execute via native adapters.
   * - Tiers 1–3 execute inside Rust (`msync-core`) with host `httpFetch`.
   */
  async executeAction({ bundle, allowNsfw = false, action }) {
    const isJsOrOpenFormat =
      bundle?.kind === "js_sandbox" ||
      bundle?.kind === "opds_catalog" ||
      bundle?.kind === "rss_webcomic" ||
      bundle?.kind === "webdav_archive";
    if (isJsOrOpenFormat && bundle?.manifest?.isNsfw && !allowNsfw) {
      const err = new Error(`NSFW source '${bundle.manifest.pluginId}' is blocked by active profile policy`);
      err.code = "NSFW_BLOCKED";
      throw err;
    }
    if (bundle?.kind === "js_sandbox") {
      return JsSandboxPluginRunner.executeAction({
        bundle,
        action,
        allowNsfw,
        httpFetch: this.httpFetch,
      });
    }
    if (bundle?.kind === "opds_catalog") {
      const opds = new OpdsProvider({ feedUrl: bundle.feedUrl, authHeader: bundle.authHeader || null, httpFetch: this.httpFetch });
      if (bundle.searchTemplate) opds.searchTemplate = bundle.searchTemplate;
      if (action?.action === "chapters") {
        const target = String(action.mangaId || "");
        if (target.startsWith("opds-sub::")) {
          const subFeed = await opds.fetchFeedWithAutoDescent(target.slice("opds-sub::".length), 1);
          return {
            chapters: subFeed.entries
              .map((entry, idx) => {
                const chTarget = encodeOpdsTarget(entry);
                return chTarget
                  ? { id: chTarget, url: chTarget, name: entry.title, chapterNumber: subFeed.entries.length - idx }
                  : null;
              })
              .filter(Boolean),
          };
        }
        return { chapters: [{ id: target, url: target, name: bundle.title || "Volume 1", chapterNumber: 1 }] };
      }
      if (action?.action === "pages") {
        const entry = decodeOpdsTargetToEntry(action.chapterId || "");
        const pages = await opds.listPages(entry);
        return { pages: { chapterId: String(action.chapterId || ""), ...pages } };
      }
      const feed = await opds.search(action?.query || "");
      return {
        page: {
          hasNextPage: Boolean(feed.nextHref),
          items: feed.entries
            .map((entry) => {
              const id = encodeOpdsTarget(entry);
              if (!id) return null;
              return {
                id,
                url: id,
                title: entry.title,
                author: entry.author || null,
                thumbnailUrl: entry.thumbnailUrl || null,
                canonicalTags: [],
              };
            })
            .filter(Boolean),
        },
      };
    }
    if (bundle?.kind === "rss_webcomic") {
      const rss = new RssWebcomicProvider({ feedUrl: bundle.feedUrl, httpFetch: this.httpFetch });
      if (action?.action === "chapters") {
        const feed = await rss.getFeed();
        return {
          chapters: feed.episodes.map((ep, idx) => ({
            id: ep.id,
            url: ep.link || ep.id,
            name: ep.title,
            chapterNumber: feed.episodes.length - idx,
            scanlator: ep.author || null,
          })),
        };
      }
      if (action?.action === "pages") {
        const pages = await rss.listEpisodePages(String(action.chapterId || ""));
        return { pages: { chapterId: String(action.chapterId || ""), pageUrls: pages.pageUrls || [] } };
      }
      const feed = await rss.getFeed();
      const q = String(action?.query || "").trim().toLowerCase();
      const hit =
        !q ||
        feed.title.toLowerCase().includes(q) ||
        feed.episodes.some((e) => e.title.toLowerCase().includes(q));
      return {
        page: {
          hasNextPage: false,
          items: hit
            ? [
                {
                  id: "rss-series::root",
                  url: feed.siteUrl || bundle.feedUrl,
                  title: feed.title,
                  author: feed.episodes[0]?.author || "Webcomic Feed",
                  thumbnailUrl: feed.iconUrl || null,
                  canonicalTags: ["webcomic"],
                },
              ]
            : [],
        },
      };
    }
    if (bundle?.kind === "webdav_archive") {
      const dav = new WebDavArchiveProvider({ baseUrl: bundle.baseUrl, authHeader: bundle.authHeader || null, httpFetch: this.httpFetch });
      if (action?.action === "chapters") {
        const chapters = await dav.listChapters(String(action.mangaId || bundle.baseUrl));
        return {
          chapters: chapters.map((ch, idx) => ({
            id: ch.isPdf ? `webdav-pdf::${ch.href}` : ch.isArchive ? ch.href : `webdav-img::${ch.href}`,
            url: ch.href,
            name: ch.name,
            chapterNumber: idx + 1,
          })),
        };
      }
      if (action?.action === "pages") {
        const cid = String(action.chapterId || "");
        const isImgDir = cid.startsWith("webdav-img::");
        const isPdf = cid.startsWith("webdav-pdf::") || /\.pdf(?:\?|$)/i.test(cid);
        const href = isImgDir
          ? cid.slice("webdav-img::".length)
          : cid.startsWith("webdav-pdf::")
            ? cid.slice("webdav-pdf::".length)
            : cid;
        const pages = await dav.listChapterPages({ href, isArchive: !isImgDir, isPdf });
        return { pages: { chapterId: cid, ...pages } };
      }
      const series = await dav.listSeries();
      const q = String(action?.query || "").trim().toLowerCase();
      return {
        page: {
          hasNextPage: false,
          items: series
            .filter((s) => !q || s.title.toLowerCase().includes(q))
            .map((s) => ({
              id: s.href,
              url: s.href,
              title: s.title,
              author: "WebDAV Archive",
              thumbnailUrl: null,
              canonicalTags: [],
            })),
        },
      };
    }

    const reqSpec = unwrap(
      this.bridge.buildSourcePluginRequest(
        JSON.stringify({
          bundle,
          allowNsfw: Boolean(allowNsfw),
          action,
        }),
      ),
    );

    const res = await this.httpFetch(reqSpec.url, {
      method: reqSpec.method || "GET",
      headers: reqSpec.headers || {},
      ...(reqSpec.body != null ? { body: reqSpec.body } : {}),
    });
    const body = await res.text();

    return unwrap(
      this.bridge.parseSourcePluginResponse(
        JSON.stringify({
          bundle,
          action,
          requestUrl: reqSpec.url,
          status: res.status,
          body,
        }),
      ),
    );
  }

  async search({
    bundle,
    allowNsfw = false,
    query = "",
    page = 1,
    sort = null,
    status = null,
    genre = null,
    hideLocked = null,
  }) {
    const action = {
      action: "search",
      query: String(query || ""),
      page: Math.max(1, Number(page) || 1),
      ...(sort ? { sort: String(sort) } : {}),
      ...(status ? { status: String(status) } : {}),
      ...(genre ? { genre: String(genre) } : {}),
      ...(hideLocked != null ? { hideLocked: Boolean(hideLocked) } : {}),
    };
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action,
    });
    return out.page;
  }

  async latest({ bundle, allowNsfw = false, page = 1, hideLocked = null }) {
    return this.search({
      bundle,
      allowNsfw,
      query: "",
      page,
      sort: "latest",
      hideLocked,
    });
  }

  async chapters({ bundle, allowNsfw = false, mangaId }) {
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action: { action: "chapters", mangaId: String(mangaId || "") },
    });
    return out.chapters;
  }

  async pages({ bundle, allowNsfw = false, chapterId }) {
    const out = await this.executeAction({
      bundle,
      allowNsfw,
      action: { action: "pages", chapterId: String(chapterId || "") },
    });
    return out.pages;
  }
}

const ALLOWED_PLUGIN_AUTH_TYPES = new Set(["webview_cookie", "bearer_token", "basic_auth"]);

export function extractSafePluginAuthConfig(rawBundle, manifest = null) {
  if (!rawBundle || typeof rawBundle !== "object") return null;
  const rawAuth =
    (rawBundle.manifest && typeof rawBundle.manifest === "object" && rawBundle.manifest.auth) ||
    rawBundle.auth ||
    null;
  if (!rawAuth || typeof rawAuth !== "object") return null;
  const type = String(rawAuth.type || "").trim().toLowerCase();
  if (!ALLOWED_PLUGIN_AUTH_TYPES.has(type)) return null;

  let loginUrl = null;
  if (typeof rawAuth.loginUrl === "string" && rawAuth.loginUrl.trim()) {
    try {
      const parsed = new URL(rawAuth.loginUrl.trim());
      if (parsed.protocol === "https:") {
        const hosts = Array.isArray(manifest?.allowedHosts) ? manifest.allowedHosts : [];
        if (!hosts.length || isHostAllowedForPluginAuth(parsed.toString(), hosts)) {
          loginUrl = parsed.toString();
        }
      }
    } catch {
      loginUrl = null;
    }
  }

  const rawHeader = typeof rawAuth.headerName === "string" ? rawAuth.headerName.trim() : "";
  const headerName =
    rawHeader && /^[A-Za-z0-9-]+$/.test(rawHeader) && rawHeader.length <= 64 ? rawHeader : null;

  return {
    type,
    ...(loginUrl ? { loginUrl } : {}),
    ...(headerName ? { headerName } : {}),
  };
}

export function isHostAllowedForPluginAuth(requestUrl, allowedHosts) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return false;
  let parsed;
  try {
    parsed = new URL(String(requestUrl || "").trim());
  } catch {
    return false;
  }
  if (parsed.protocol === "http:") {
    try {
      validateSelfHostedUrl(parsed.toString(), allowedHosts);
      return true;
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((allowed) => {
    const clean = String(allowed || "").trim().toLowerCase().replace(/\.$/, "");
    if (!clean) return false;
    return host === clean || host.endsWith(`.${clean}`);
  });
}

function encodeBase64Utf8(str) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(str, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function buildPluginAuthHeaders(authEntry, authConfig = null) {
  if (!authEntry || typeof authEntry !== "object") return {};
  const type = String(authEntry.type || authConfig?.type || "").trim().toLowerCase();
  if (type === "webview_cookie" || type === "cookie") {
    const cookie = String(authEntry.cookie || "").trim();
    return cookie ? { Cookie: cookie } : {};
  }
  if (type === "bearer_token" || type === "bearer") {
    const token = String(authEntry.token || "").trim();
    if (!token) return {};
    const headerName =
      (authEntry.headerName && /^[A-Za-z0-9-]+$/.test(authEntry.headerName) && authEntry.headerName) ||
      authConfig?.headerName ||
      "Authorization";
    if (headerName.toLowerCase() === "authorization" && !/^bearer\s+/i.test(token)) {
      return { Authorization: `Bearer ${token}` };
    }
    return { [headerName]: token };
  }
  if (type === "basic_auth" || type === "basic") {
    const user = String(authEntry.username || "").trim();
    const pass = String(authEntry.password || "");
    if (!user && !pass) return {};
    return { Authorization: `Basic ${encodeBase64Utf8(`${user}:${pass}`)}` };
  }
  return {};
}

export function wrapFetchWithPluginAuth(baseFetch, { allowedHosts = [], authEntry = null, authConfig = null } = {}) {
  const extraHeaders = buildPluginAuthHeaders(authEntry, authConfig);
  const keys = Object.keys(extraHeaders);
  if (!keys.length) return baseFetch;
  return async (url, init = {}) => {
    if (!isHostAllowedForPluginAuth(url, allowedHosts)) {
      return baseFetch(url, init);
    }
    const mergedHeaders = { ...(init?.headers || {}), ...extraHeaders };
    return baseFetch(url, { ...init, headers: mergedHeaders });
  };
}
