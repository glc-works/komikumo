/**
 * Shared runtime constants, pure formatting/sanitization helpers, and Tauri/Browser HTTP adapter.
 */
export const VIEW_TITLES = {
  home: "Home",
  library: "Library",
  browse: "Browse",
  search: "Search",
  reader: "Reader",
};

export const GLC_PKCE_SESSION_KEY = "msync.v1.glcPkcePending";

export function bytesToBase64(uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < uint8Array.length; i += chunkSize) {
    binary += String.fromCharCode(...uint8Array.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function guessImageMime(name) {
  const ext = String(name).split(".").pop()?.toLowerCase();
  const map = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    avif: "image/avif",
    gif: "image/gif",
    bmp: "image/bmp",
  };
  return map[ext] || "image/jpeg";
}

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

export function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeSafeImageUrl(rawUrl) {
  const value = String(rawUrl ?? "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value) || /^blob:/i.test(value)) {
    return value;
  }
  if (/^data:image\/(png|jpeg|jpg|webp|gif|avif|bmp);base64,/i.test(value)) {
    return value;
  }
  return "";
}

export function bindingKey(b) {
  return [b.provider || "", b.sourceId ?? "", b.mangaId ?? "", b.seriesId ?? "", b.url || ""].join("|");
}

export function getOnlineProviderBinding(work) {
  return (
    (work.sourceBindings || []).find(
      (b) => b.provider === "suwayomi" || b.provider === "komga" || b.provider === "msync_plugin",
    ) || null
  );
}

export function getRuntimeHttpFetch() {
  const tauriInvoke = window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke;
  if (typeof tauriInvoke !== "function") {
    return window.fetch.bind(window);
  }
  return async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const headers = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else {
        Object.assign(headers, init.headers);
      }
    }
    let bodyBase64 = null;
    if (init.body instanceof Uint8Array) {
      bodyBase64 = bytesToBase64(init.body);
    } else if (typeof init.body === "string") {
      bodyBase64 = bytesToBase64(new TextEncoder().encode(init.body));
    }
    const resp = await tauriInvoke("msync_native_fetch", {
      req: { url: String(url), method, headers, bodyBase64 },
    });
    const rawBytes = Uint8Array.from(atob(resp.bodyBase64 || ""), (c) => c.charCodeAt(0));
    const text = new TextDecoder().decode(rawBytes);
    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () =>
        rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
      blob: async () => new Blob([rawBytes], { type: resp.contentType || "application/octet-stream" }),
    };
  };
}

/**
 * Wraps an HTTP fetch function so browser-side Portable Plugin and page-image requests can route
 * through a user's personal HTTPS CORS Relay Worker without touching GLC Drive/OIDC or Tauri native fetch.
 */
export function createRelayAwareHttpFetch({ baseFetch, relayConfig, isNativeTauri = false }) {
  const relayUrl = String(relayConfig?.url || "").trim().replace(/\/+$/, "");
  const enabled = Boolean(relayConfig?.enabled) && relayUrl.toLowerCase().startsWith("https://");
  if (!enabled || isNativeTauri) {
    return baseFetch;
  }
  const relayOrigin = (() => {
    try {
      return new URL(relayUrl).origin;
    } catch {
      return "";
    }
  })();
  const relayToken = String(relayConfig?.token || "").trim();

  return async (url, init = {}) => {
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      return baseFetch(url, init);
    }
    const host = parsed.hostname.toLowerCase();
    // Never relay non-HTTPS, localhost, same-origin relay, or GLC first-party endpoints
    if (
      parsed.protocol !== "https:" ||
      parsed.origin === relayOrigin ||
      host === "localhost" ||
      host === "127.0.0.1" ||
      host.endsWith(".glcode.id") ||
      host === "glcode.id"
    ) {
      return baseFetch(url, init);
    }

    const targetHeaders = {};
    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          targetHeaders[k] = v;
        });
      } else {
        Object.assign(targetHeaders, init.headers);
      }
    }

    const relayHeaders = {};
    if (relayToken) relayHeaders.Authorization = `Bearer ${relayToken}`;
    if (targetHeaders["Content-Type"] || targetHeaders["content-type"]) {
      relayHeaders["Content-Type"] = targetHeaders["Content-Type"] || targetHeaders["content-type"];
    }
    if (targetHeaders.Accept || targetHeaders.accept) {
      relayHeaders.Accept = targetHeaders.Accept || targetHeaders.accept;
    }
    if (Object.keys(targetHeaders).length > 0) {
      relayHeaders["X-MSync-Target-Headers"] = JSON.stringify(targetHeaders);
    }

    const proxiedUrl = `${relayUrl}/?url=${encodeURIComponent(parsed.toString())}`;
    return baseFetch(proxiedUrl, {
      ...init,
      headers: relayHeaders,
    });
  };
}

export function getPluginHttpFetch(relayConfig) {
  const isNativeTauri = Boolean(window.__TAURI_INTERNALS__?.invoke || window.__TAURI__?.core?.invoke);
  return createRelayAwareHttpFetch({
    baseFetch: getRuntimeHttpFetch(),
    relayConfig,
    isNativeTauri,
  });
}
