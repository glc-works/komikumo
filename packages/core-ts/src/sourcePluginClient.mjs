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
   * - Tier 4 `js_sandbox` executes inside `JsSandboxPluginRunner` with strict global shadowing & SSRF checks.
   * - Tiers 1–3 execute inside Rust (`msync-core`) with host `httpFetch`.
   */
  async executeAction({ bundle, allowNsfw = false, action }) {
    if (bundle?.kind === "js_sandbox") {
      return JsSandboxPluginRunner.executeAction({
        bundle,
        action,
        allowNsfw,
        httpFetch: this.httpFetch,
      });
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
