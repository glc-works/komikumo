import {
  escapeHtml,
  getRuntimeHttpFetch,
  isNativeAppRuntime,
  sanitizeSafeImageUrl,
} from "./runtime.mjs";

const MAX_CONCURRENT_COVERS = 6;
const MAX_NATIVE_BLOB_CACHE = 160;
const MAX_LOADED_URL_CACHE = 600;
const FAILED_URL_TTL_MS = 5 * 60_000;

const COVER_FALLBACK_PALETTES = [
  ["#2a2234", "#181520"],
  ["#1d2a33", "#121920"],
  ["#2e2320", "#1b1615"],
  ["#1f2c26", "#141c18"],
  ["#2c242f", "#18151b"],
  ["#232735", "#151720"],
];

const loadedCoverUrls = new Set();
const failedCoverUrls = new Map();
const nativeBlobUrlCache = new Map();
const inflightNativeFetches = new Map();

const pendingQueue = [];
const queuedElements = new WeakSet();
let activeLoads = 0;
let sharedObserver = null;

export function pickCoverAccentGradient(seedText = "") {
  const str = String(seedText || "MSync");
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const [c1, c2] = COVER_FALLBACK_PALETTES[Math.abs(hash) % COVER_FALLBACK_PALETTES.length];
  return `linear-gradient(155deg, ${c1} 0%, ${c2} 100%)`;
}

export function isLikelyImagePayload(bytes, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.startsWith("image/") && !ct.includes("svg")) return true;
  if (!bytes || bytes.length < 12) return false;
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
  // PNG
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
  // GIF
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return true;
  // WEBP (RIFF....WEBP)
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true;
  }
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return true;
  // AVIF / HEIF (....ftyp)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  return false;
}

function rememberLoadedUrl(url) {
  if (!url) return;
  if (loadedCoverUrls.size >= MAX_LOADED_URL_CACHE) {
    const oldest = loadedCoverUrls.values().next().value;
    if (oldest) loadedCoverUrls.delete(oldest);
  }
  loadedCoverUrls.add(url);
  failedCoverUrls.delete(url);
}

function rememberFailedUrl(url) {
  if (!url) return;
  failedCoverUrls.set(url, Date.now());
}

function isRecentlyFailed(url) {
  const ts = failedCoverUrls.get(url);
  if (!ts) return false;
  if (Date.now() - ts > FAILED_URL_TTL_MS) {
    failedCoverUrls.delete(url);
    return false;
  }
  return true;
}

function getCachedNativeBlobUrl(url) {
  const existing = nativeBlobUrlCache.get(url);
  if (!existing) return "";
  // Refresh LRU recency
  nativeBlobUrlCache.delete(url);
  nativeBlobUrlCache.set(url, existing);
  return existing;
}

function cacheNativeBlobUrl(url, blobUrl) {
  if (!url || !blobUrl) return;
  if (nativeBlobUrlCache.has(url)) {
    nativeBlobUrlCache.delete(url);
  } else if (nativeBlobUrlCache.size >= MAX_NATIVE_BLOB_CACHE) {
    const oldestEntry = nativeBlobUrlCache.entries().next().value;
    if (oldestEntry) {
      nativeBlobUrlCache.delete(oldestEntry[0]);
      try {
        URL.revokeObjectURL(oldestEntry[1]);
      } catch {
        // ignore
      }
    }
  }
  nativeBlobUrlCache.set(url, blobUrl);
}

async function fetchCoverViaNativeRuntime(url) {
  const cached = getCachedNativeBlobUrl(url);
  if (cached) return cached;
  if (inflightNativeFetches.has(url)) {
    return inflightNativeFetches.get(url);
  }

  const job = (async () => {
    const parsed = new URL(url);
    const httpFetch = getRuntimeHttpFetch();
    const res = await httpFetch(url, {
      method: "GET",
      headers: {
        Referer: `${parsed.origin}/`,
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
      },
    });
    if (!res?.ok) throw new Error(`HTTP ${res?.status || 0}`);
    const blob = await res.blob();
    if (!blob || blob.size < 64) throw new Error("Empty image payload");
    const headerBytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (!isLikelyImagePayload(headerBytes, blob.type)) {
      throw new Error(`Non-image response (${blob.type || "unknown"})`);
    }
    const blobUrl = URL.createObjectURL(blob);
    cacheNativeBlobUrl(url, blobUrl);
    return blobUrl;
  })();

  inflightNativeFetches.set(url, job);
  try {
    return await job;
  } finally {
    inflightNativeFetches.delete(url);
  }
}

function getCoverHost(img) {
  return img.closest("[data-cover-host]") || img.parentElement;
}

function markCoverLoaded(img, originalUrl) {
  rememberLoadedUrl(originalUrl);
  img.dataset.coverState = "loaded";
  img.classList.add("loaded");
  const host = getCoverHost(img);
  if (host) {
    host.classList.remove("is-loading", "cover-failed");
    host.classList.add("cover-loaded");
  }
  const bgTargetId = img.dataset.coverBgTarget;
  if (bgTargetId) {
    const bgEl = document.getElementById(bgTargetId);
    const activeSrc = img.currentSrc || img.src || originalUrl;
    if (bgEl && activeSrc) {
      bgEl.style.backgroundImage = `url('${activeSrc.replace(/'/g, "\\'")}')`;
    }
  }
}

function markCoverFailed(img, originalUrl) {
  rememberFailedUrl(originalUrl);
  img.dataset.coverState = "failed";
  img.classList.remove("loaded");
  const host = getCoverHost(img);
  if (host) {
    host.classList.remove("is-loading", "cover-loaded");
    host.classList.add("cover-failed");
  }
  const bgTargetId = img.dataset.coverBgTarget;
  if (bgTargetId) {
    const bgEl = document.getElementById(bgTargetId);
    if (bgEl) bgEl.style.backgroundImage = "none";
  }
}

function startLoadingImage(img, { bypassQueue = false } = {}) {
  if (!img || !img.isConnected) return;
  const originalUrl = sanitizeSafeImageUrl(img.dataset.coverSrc);
  if (!originalUrl) {
    markCoverFailed(img, "");
    return;
  }

  if (img.dataset.coverState === "loaded" || img.dataset.coverState === "loading") {
    return;
  }

  const cachedBlob = getCachedNativeBlobUrl(originalUrl);
  if (cachedBlob) {
    img.dataset.coverState = "loading";
    img.addEventListener("load", () => markCoverLoaded(img, originalUrl), { once: true });
    img.addEventListener("error", () => markCoverFailed(img, originalUrl), { once: true });
    img.src = cachedBlob;
    return;
  }

  if (isRecentlyFailed(originalUrl)) {
    markCoverFailed(img, originalUrl);
    return;
  }

  img.dataset.coverState = "loading";
  if (!bypassQueue) activeLoads += 1;

  let settled = false;
  const finishSlot = () => {
    if (settled) return;
    settled = true;
    if (!bypassQueue) {
      activeLoads = Math.max(0, activeLoads - 1);
      drainQueue();
    }
  };

  const onLoad = () => {
    markCoverLoaded(img, originalUrl);
    finishSlot();
  };

  const onError = async () => {
    if (isNativeAppRuntime() && img.dataset.coverRetried !== "1" && /^https?:\/\//i.test(originalUrl)) {
      img.dataset.coverRetried = "1";
      try {
        const blobUrl = await fetchCoverViaNativeRuntime(originalUrl);
        if (!img.isConnected) {
          finishSlot();
          return;
        }
        img.addEventListener("load", onLoad, { once: true });
        img.addEventListener(
          "error",
          () => {
            markCoverFailed(img, originalUrl);
            finishSlot();
          },
          { once: true },
        );
        img.src = blobUrl;
        return;
      } catch {
        // Fall through to clean fallback
      }
    }
    markCoverFailed(img, originalUrl);
    finishSlot();
  };

  img.addEventListener("load", onLoad, { once: true });
  img.addEventListener("error", onError, { once: true });
  img.src = originalUrl;
}

function drainQueue() {
  while (activeLoads < MAX_CONCURRENT_COVERS && pendingQueue.length > 0) {
    const nextImg = pendingQueue.shift();
    if (!nextImg || !nextImg.isConnected) continue;
    if (nextImg.dataset.coverState === "loaded" || nextImg.dataset.coverState === "failed") continue;
    startLoadingImage(nextImg);
  }
}

function enqueueCoverImage(img) {
  if (!img || !img.isConnected) return;
  const originalUrl = sanitizeSafeImageUrl(img.dataset.coverSrc);
  if (!originalUrl) {
    markCoverFailed(img, "");
    return;
  }
  if (img.dataset.coverState === "loaded" || img.dataset.coverState === "loading") return;

  // Instant hit for cached native blobs, previously loaded URLs, or known-dead URLs
  if (getCachedNativeBlobUrl(originalUrl) || loadedCoverUrls.has(originalUrl) || isRecentlyFailed(originalUrl)) {
    startLoadingImage(img, { bypassQueue: true });
    return;
  }

  if (queuedElements.has(img)) return;
  queuedElements.add(img);
  pendingQueue.push(img);
  drainQueue();
}

function getSharedObserver() {
  if (typeof IntersectionObserver !== "function") return null;
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const img = entry.target;
          sharedObserver.unobserve(img);
          enqueueCoverImage(img);
        }
      },
      {
        rootMargin: "280px 0px",
        threshold: 0.01,
      },
    );
  }
  return sharedObserver;
}

/**
 * Builds clean cover HTML with a shimmer state, graceful typographic fallback,
 * and lazy-loaded `<img>` (empty `alt=""` so WebView never renders broken-image text).
 */
export function buildCoverInnerHtml({
  coverUrl = "",
  title = "",
  kicker = "",
  footer = "",
  compactFallback = false,
  eager = false,
  bgTargetId = "",
} = {}) {
  const safeUrl = sanitizeSafeImageUrl(coverUrl);
  const bgGradient = pickCoverAccentGradient(title);
  const titleStyle = compactFallback ? ' style="font-size:12.5px;"' : "";
  const fallbackHtml = `<div class="work-cover-fallback" style="background:${bgGradient};">
    ${kicker ? `<span class="work-cover-fallback-meta">${escapeHtml(kicker)}</span>` : "<span></span>"}
    <span class="work-cover-fallback-title"${titleStyle}>${escapeHtml(title)}</span>
    ${footer ? `<span class="work-cover-fallback-meta">${escapeHtml(footer)}</span>` : "<span></span>"}
  </div>`;

  if (!safeUrl) {
    return fallbackHtml;
  }

  const bgAttr = bgTargetId ? ` data-cover-bg-target="${escapeHtml(bgTargetId)}"` : "";
  const eagerAttr = eager ? ` data-cover-eager="1"` : "";
  return `${fallbackHtml}<img class="cover-img" data-cover-src="${escapeHtml(safeUrl)}"${bgAttr}${eagerAttr} alt="" decoding="async" referrerpolicy="no-referrer" />`;
}

/**
 * Observes all lazy cover `<img>` elements inside `root` (defaults to `document`).
 * Eager covers (e.g., modal hero / continue card) start loading immediately.
 */
export function observeLazyCovers(root = document) {
  if (!root || typeof root.querySelectorAll !== "function") return;
  const imgs = root.querySelectorAll("img[data-cover-src]");
  const observer = getSharedObserver();
  for (const img of imgs) {
    const state = img.dataset.coverState;
    if (state === "loaded" || state === "loading" || state === "failed") continue;
    const url = sanitizeSafeImageUrl(img.dataset.coverSrc);
    if (!url) {
      markCoverFailed(img, "");
      continue;
    }
    if (img.dataset.coverEager === "1" || !observer) {
      enqueueCoverImage(img);
    } else if (getCachedNativeBlobUrl(url) || loadedCoverUrls.has(url) || isRecentlyFailed(url)) {
      startLoadingImage(img, { bypassQueue: true });
    } else {
      observer.observe(img);
    }
  }
}

export function resetCoverLoaderCachesForTest() {
  loadedCoverUrls.clear();
  failedCoverUrls.clear();
  for (const blobUrl of nativeBlobUrlCache.values()) {
    try {
      URL.revokeObjectURL(blobUrl);
    } catch {
      // ignore
    }
  }
  nativeBlobUrlCache.clear();
  pendingQueue.length = 0;
  activeLoads = 0;
}
