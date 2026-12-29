import {
  SuwayomiProvider,
  KomgaProvider,
  OpdsProvider,
  RssWebcomicProvider,
  WebDavArchiveProvider,
  SourcePluginClient,
  wrapFetchWithPluginAuth,
  filterAndSortChapters,
  normalizeSourceId,
  computePortableSourceId,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProviderConfig,
  saveProviderConfig,
  loadCorsRelayConfig,
  saveCorsRelayConfig,
  loadProfileProgress,
  saveProfileProgress,
  loadUpdateAlertsConfig,
  saveUpdateAlertsConfig,
  loadProfilePluginRepos,
  saveProfilePluginRepos,
  loadProfilePluginRepoTombstones,
  saveProfilePluginRepoTombstones,
  loadProfileInstalledPluginTombstones,
  saveProfileInstalledPluginTombstones,
  loadProfileSyncedExtensionStores,
  loadProfileInstalledPlugins,
  saveProfileInstalledPlugins,
  loadProfilePluginAuth,
  saveProfilePluginAuth,
  loadProfileCategories,
} from "../store.mjs";
import {
  detectDeviceDownloadRecommendation,
  escapeHtml,
  getRuntimeHttpFetch,
  getPluginHttpFetch,
  isLikelyBrowserCorsOrNetworkError,
  isNativeAppRuntime,
  sanitizeSafeImageUrl,
} from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";
import { getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { triggerHaptic } from "./haptics.mjs";
import { createUpdateCircuitBreaker } from "./updateDiagnostics.mjs";

const SMART_UPDATE_SKIP_COMPLETED_KEY = "msync.v1.smartUpdateSkipCompleted";
const UPDATE_CATEGORY_FILTER_KEY = "msync.v1.chapterUpdateCategoryId";
const AUTO_CHAPTER_CHECK_HOURS_KEY = "msync.v1.autoChapterCheckHours";
const WORK_UPDATE_STREAKS_KEY = "msync.v1.workUpdateFailureStreaks";

export function isSmartUpdateSkipCompletedEnabled() {
  try {
    if (typeof localStorage === "undefined") return true;
    const raw = localStorage.getItem(SMART_UPDATE_SKIP_COMPLETED_KEY);
    if (raw === null) return true;
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

export function setSmartUpdateSkipCompletedEnabled(enabled) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(SMART_UPDATE_SKIP_COMPLETED_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

export function getChapterUpdateCategoryFilter() {
  try {
    if (typeof localStorage === "undefined") return "all";
    return localStorage.getItem(UPDATE_CATEGORY_FILTER_KEY) || "all";
  } catch {
    return "all";
  }
}

export function setChapterUpdateCategoryFilter(catId) {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = String(catId || "all").trim() || "all";
    localStorage.setItem(UPDATE_CATEGORY_FILTER_KEY, clean);
  } catch {
    // ignore storage errors
  }
}

export function getAutoChapterCheckIntervalHours() {
  try {
    if (typeof localStorage === "undefined") return 0;
    const n = Number(localStorage.getItem(AUTO_CHAPTER_CHECK_HOURS_KEY) || 0);
    return n === 12 || n === 24 ? n : 0;
  } catch {
    return 0;
  }
}

export function setAutoChapterCheckIntervalHours(hours) {
  try {
    if (typeof localStorage === "undefined") return;
    const clean = hours === 12 || hours === 24 ? hours : 0;
    localStorage.setItem(AUTO_CHAPTER_CHECK_HOURS_KEY, String(clean));
  } catch {
    // ignore storage errors
  }
}

export function shouldRunScheduledChapterCheck({
  intervalHours = 0,
  lastCheckedAtMs = 0,
  nowMs = Date.now(),
  online = true,
  wifiBlocked = false,
} = {}) {
  const hrs = Number(intervalHours) || 0;
  if (hrs <= 0 || !online || wifiBlocked) return false;
  const elapsedMs = nowMs - (Number(lastCheckedAtMs) || 0);
  return elapsedMs >= hrs * 60 * 60 * 1000;
}

/**
 * Pure tracker for consecutive per-work update failures.
 * Works reaching >= 2 consecutive failures (or circuit open) are flagged for quick migration.
 */
export function updateWorkFailureStreaks(prevStreaks = {}, { succeededWorkIds = [], failedEntries = [] } = {}) {
  const next = { ...(prevStreaks && typeof prevStreaks === "object" ? prevStreaks : {}) };
  for (const wid of succeededWorkIds || []) {
    if (wid) delete next[wid];
  }
  const now = Date.now();
  for (const f of failedEntries || []) {
    if (!f?.workId) continue;
    const prev = next[f.workId];
    const count = (Number(prev?.count) || 0) + 1;
    next[f.workId] = {
      workId: f.workId,
      title: String(f.title || prev?.title || "Untitled"),
      sourceKey: String(f.sourceKey || prev?.sourceKey || ""),
      label: String(f.label || prev?.label || "Error"),
      count,
      lastFailedAtMs: now,
    };
  }
  return next;
}

export function compareVersionStrings(a = "", b = "") {
  const pa = String(a || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

/**
 * Pure detector: compares installed Portable Plugins against saved repo indexes
 * and returns plugins with a newer semver version or updated verified SHA-256 bundle.
 */
export function findAvailablePortablePluginUpdates(installedPlugins = [], savedRepos = []) {
  const entryByPluginId = new Map();
  for (const repo of savedRepos || []) {
    const repoUrl = String(repo?.indexUrl || "").trim();
    for (const entry of repo?.plugins || []) {
      const pid = String(entry?.manifest?.pluginId || "").trim();
      if (!pid) continue;
      const prev = entryByPluginId.get(pid);
      const nextVer = String(entry?.manifest?.version || "0.0.0");
      if (!prev || compareVersionStrings(nextVer, prev.entry?.manifest?.version || "0.0.0") > 0) {
        entryByPluginId.set(pid, { entry, repoIndexUrl: repoUrl });
      }
    }
  }

  const updates = [];
  for (const rec of installedPlugins || []) {
    const pid = String(rec?.manifest?.pluginId || "").trim();
    if (!pid) continue;
    const match = entryByPluginId.get(pid);
    if (!match) continue;
    const curVer = String(rec?.manifest?.version || "0.0.0");
    const nextVer = String(match.entry?.manifest?.version || "0.0.0");
    const curHash = String(rec?.sha256Hex || "").toLowerCase();
    const nextHash = String(match.entry?.sha256Hex || "").toLowerCase();
    const verNewer = compareVersionStrings(nextVer, curVer) > 0;
    const hashChanged = Boolean(curHash && nextHash && curHash !== nextHash && compareVersionStrings(nextVer, curVer) >= 0);
    if (verNewer || hashChanged) {
      updates.push({
        pluginId: pid,
        name: String(match.entry?.manifest?.name || rec?.manifest?.name || pid),
        currentVersion: curVer,
        latestVersion: nextVer,
        repoIndexUrl: match.repoIndexUrl,
        entry: match.entry,
      });
    }
  }
  return updates;
}

/**
 * Pure selector for chapter update checks:
 * - Supports Portable Plugins, MSync Creators, Suwayomi/Komga, explicit `android_apk`,
 *   AND Mihon Sync bindings with numeric `sourceId` (even when `provider` is omitted)
 *   whenever the matching APK extension is installed on the device.
 * - Supports Smart Update filtering (`skipCompleted`) and per-category filtering (`categoryId`).
 */
export function selectChapterUpdateCandidates({
  works = [],
  installedPlugins = [],
  installedApkSources = [],
  providerConfig = null,
  progressMap = {},
  skipCompleted = true,
  categoryId = "all",
  onlyWorkIds = null,
  maxWorks = 50,
} = {}) {
  const filterSet = Array.isArray(onlyWorkIds) && onlyWorkIds.length ? new Set(onlyWorkIds) : null;
  const activeCatId = String(categoryId || "all").trim();
  const filterCategory = !filterSet && activeCatId && activeCatId !== "all" ? activeCatId : "";
  const pluginIds = new Set(
    (installedPlugins || []).map((r) => String(r?.manifest?.pluginId || r?.pluginId || "").trim()).filter(Boolean),
  );
  const apkSourceIds = new Set(
    (installedApkSources || []).map((s) => String(s?.sourceId ?? s?.id ?? "").trim()).filter((id) => id && id !== "0"),
  );
  const provUrl = String(providerConfig?.baseUrl || "").trim();
  const hasServer = Boolean(provUrl && provUrl !== "http://127.0.0.1:4567");

  const candidates = [];
  let skippedCompletedCount = 0;
  let skippedCategoryCount = 0;

  for (const w of works || []) {
    if (filterSet && !filterSet.has(w.workId)) continue;
    if (filterCategory) {
      const workCats = Array.isArray(w.categoryIds) ? w.categoryIds.map(String) : [];
      if (!workCats.includes(filterCategory)) {
        skippedCategoryCount += 1;
        continue;
      }
    }

    let chosenBinding = null;
    let resolvedType = "";
    for (const b of w.sourceBindings || []) {
      if (!b || typeof b !== "object") continue;
      if (b.provider === "msync_plugin" && b.pluginId && pluginIds.has(String(b.pluginId))) {
        chosenBinding = b;
        resolvedType = "msync_plugin";
        break;
      }
      const sidStr = normalizeSourceId(b.sourceId);
      if ((b.provider === "android_apk" || (!b.provider && sidStr !== "0")) && sidStr !== "0" && apkSourceIds.has(sidStr)) {
        chosenBinding = { ...b, provider: "android_apk", sourceId: sidStr };
        resolvedType = "android_apk";
        break;
      }
      if (b.provider === "msync_creator") {
        chosenBinding = b;
        resolvedType = "msync_creator";
        break;
      }
      if ((b.provider === "suwayomi" || b.provider === "komga") && hasServer) {
        chosenBinding = b;
        resolvedType = b.provider;
        break;
      }
    }
    if (!chosenBinding) continue;

    if (skipCompleted && !filterSet) {
      const pubStatus = String(w.publicationStatus || w.status || "").toLowerCase();
      const summary = getWorkProgressSummary(w, progressMap);
      if (pubStatus === "completed" && summary.unreadCount === 0 && summary.readCount > 0) {
        skippedCompletedCount += 1;
        continue;
      }
    }

    candidates.push({ work: w, binding: chosenBinding, resolvedType });
    if (candidates.length >= maxWorks) break;
  }

  return { candidates, skippedCompletedCount, skippedCategoryCount };
}

export function createPluginsManager(ctx) {
  const updateBreaker = createUpdateCircuitBreaker({ failureThreshold: 3, cooldownMs: 10 * 60 * 1000 });
  let lastFailedUpdateWorkIds = [];
  let chapterUpdateInFlight = false;
  let chapterUpdateCancelled = false;
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    switchView,
    upsertWorkWithCanonicalMatch,
    openWorkDetail,
  } = ctx;
  const loadReaderChapter = (...args) => ctx.reader.loadReaderChapter(...args);
  const revokeReaderUrls = (...args) => ctx.reader.revokeReaderUrls(...args);
  const getPluginFetch = () => getPluginHttpFetch(loadCorsRelayConfig());

  function getPluginFetchFor(pluginRecordOrBundle) {
    const baseFetch = getPluginFetch();
    const manifest = pluginRecordOrBundle?.manifest || null;
    const pluginId = manifest?.pluginId || null;
    if (!pluginId) return baseFetch;
    const profileId = getActiveProfile().profileId;
    const authMap = loadProfilePluginAuth(profileId);
    const authEntry = authMap[pluginId] || null;
    if (!authEntry) return baseFetch;
    return wrapFetchWithPluginAuth(baseFetch, {
      allowedHosts: manifest?.allowedHosts || [],
      authEntry,
      authConfig: pluginRecordOrBundle?.authConfig || null,
    });
  }

  function hideBrowserLimitationBanner(target = "browse") {
    const el = $(target === "detail" ? "detail-cors-banner" : "browser-limit-banner");
    if (el) el.hidden = true;
  }

  function showBrowserLimitationBanner(target = "browse", err = null) {
    if (err && !isLikelyBrowserCorsOrNetworkError(err)) return;
    const rec = detectDeviceDownloadRecommendation();
    if (rec.isNativeApp) return;
    if (target === "detail") {
      const banner = $("detail-cors-banner");
      if (!banner) return;
      if ($("detail-cors-banner-text")) $("detail-cors-banner-text").textContent = rec.note;
      const cta = $("btn-detail-cors-cta");
      if (cta) {
        cta.textContent = rec.ctaLabel;
        cta.href = rec.downloadUrl;
      }
      banner.hidden = false;
      return;
    }
    const banner = $("browser-limit-banner");
    if (!banner) return;
    if ($("browser-limit-text")) $("browser-limit-text").textContent = rec.note;
    const cta = $("btn-browser-limit-cta");
    if (cta) {
      cta.textContent = rec.ctaLabel;
      cta.href = rec.downloadUrl;
    }
    banner.hidden = false;
  }

  function getProviderUiMeta(type) {
    switch (String(type || "suwayomi")) {
      case "komga":
        return {
          statusLabel: "Komga",
          urlLabel: "Komga Server URL",
          urlPlaceholder: "https://komga.example.org",
          queryPlaceholder: "Search Komga series…",
          showSourceId: false,
          showAuth: true,
        };
      case "opds":
        return {
          statusLabel: "OPDS 1.2 / 2.0",
          urlLabel: "OPDS Feed URL",
          urlPlaceholder: "https://library.example.org/opds/v1.2",
          queryPlaceholder: "Search OPDS catalog…",
          showSourceId: false,
          showAuth: true,
        };
      case "rss_webcomic":
        return {
          statusLabel: "RSS / Atom Feed",
          urlLabel: "RSS / Atom Feed URL",
          urlPlaceholder: "https://comic.example.org/feed.xml",
          queryPlaceholder: "Filter webcomic episodes…",
          showSourceId: false,
          showAuth: false,
        };
      case "webdav_archive":
        return {
          statusLabel: "WebDAV Archive",
          urlLabel: "WebDAV Directory URL",
          urlPlaceholder: "https://drive.example.org/dav/comics/",
          queryPlaceholder: "Filter WebDAV folders / .cbz…",
          showSourceId: false,
          showAuth: true,
        };
      default:
        return {
          statusLabel: "Suwayomi",
          urlLabel: "Suwayomi Server URL",
          urlPlaceholder: "http://127.0.0.1:4567",
          queryPlaceholder: "Browse connected Suwayomi catalog…",
          showSourceId: true,
          showAuth: true,
        };
    }
  }

  function formatPluginKindLabel(kind) {
    switch (String(kind || "")) {
      case "wasm_sandbox":
        return "WASM Sandbox";
      case "declarative_html":
        return "HTML Selectors";
      case "js_sandbox":
        return "Sandboxed JS";
      case "opds_catalog":
        return "OPDS 1.2 / 2.0";
      case "rss_webcomic":
        return "RSS / Atom";
      case "webdav_archive":
        return "WebDAV Archive";
      default:
        return "JSON API";
    }
  }

  function syncProviderFormUi(type) {
    const meta = getProviderUiMeta(type);
    if ($("prov-source-wrap")) $("prov-source-wrap").hidden = !meta.showSourceId;
    if ($("btn-prov-list-sources")) $("btn-prov-list-sources").hidden = !meta.showSourceId;
    if (!meta.showSourceId && $("prov-sources-list")) $("prov-sources-list").hidden = true;
    if ($("prov-auth-wrap")) $("prov-auth-wrap").hidden = !meta.showAuth;
    if ($("prov-url-label")) $("prov-url-label").textContent = meta.urlLabel;
    if ($("prov-url")) $("prov-url").placeholder = meta.urlPlaceholder;
    if ($("prov-query")) $("prov-query").placeholder = meta.queryPlaceholder;
    if ($("browse-server-status")) $("browse-server-status").textContent = meta.statusLabel;
  }

  function hydrateProviderForm() {
    const cfg = loadProviderConfig();
    if ($("prov-type")) $("prov-type").value = cfg.type;
    if ($("prov-url")) $("prov-url").value = cfg.baseUrl;
    if ($("prov-source-id")) $("prov-source-id").value = cfg.sourceId;
    if ($("prov-auth")) $("prov-auth").value = cfg.authHeader;
    syncProviderFormUi(cfg.type);
    hydrateRelayForm();
  }

  function hydrateRelayForm() {
    const relay = loadCorsRelayConfig();
    if ($("relay-url")) $("relay-url").value = relay.url;
    if ($("relay-token")) $("relay-token").value = relay.token;
    if ($("relay-enabled")) $("relay-enabled").checked = relay.enabled;
  }

  function saveRelayConfigFromForm() {
    const url = ($("relay-url")?.value || "").trim().replace(/\/+$/, "");
    const token = ($("relay-token")?.value || "").trim();
    const enabled = Boolean($("relay-enabled")?.checked);
    if (enabled && url && !url.toLowerCase().startsWith("https://")) {
      showToast("CORS Relay URL must start with https://");
      return false;
    }
    saveCorsRelayConfig({ enabled: enabled && Boolean(url), url, token });
    ctx.sync?.scheduleAutoPush?.("relay_config");
    if ($("relay-status")) {
      $("relay-status").textContent = enabled && url
        ? `Browser CORS Relay enabled (${url})`
        : "Browser CORS Relay disabled (direct fetch)";
      $("relay-status").hidden = false;
    }
    showToast(enabled && url ? "Saved & enabled Browser CORS Relay" : "Saved CORS Relay settings");
    return true;
  }

  async function testCorsRelay() {
    const url = ($("relay-url")?.value || loadCorsRelayConfig().url || "").trim().replace(/\/+$/, "");
    const token = ($("relay-token")?.value || loadCorsRelayConfig().token || "").trim();
    const statusEl = $("relay-status");
    if (!url || !url.toLowerCase().startsWith("https://")) {
      if (statusEl) {
        statusEl.textContent = "Enter a valid https:// Cloudflare Worker Relay URL first.";
        statusEl.hidden = false;
      }
      return false;
    }
    if (statusEl) {
      statusEl.textContent = `Testing ${url}/health…`;
      statusEl.hidden = false;
    }
    try {
      const res = await getRuntimeHttpFetch()(`${url}/health`, {
        method: "GET",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => ({}));
      const msg = data?.ok
        ? `Relay reachable (${data.service || "msync-cors-relay"}${data.authRequired ? " · token protected" : ""})`
        : "Relay responded with HTTP 200";
      if (statusEl) statusEl.textContent = msg;
      showToast(msg);
      return true;
    } catch (err) {
      const msg = `Relay check failed: ${err.message}`;
      if (statusEl) statusEl.textContent = msg;
      showToast(msg);
      return false;
    }
  }

  function getProviderRuntimeConfig(binding = null) {
    const saved = loadProviderConfig();
    const formUrl = $("prov-url")?.value?.trim() || "";
    const formAuth = $("prov-auth")?.value?.trim() || "";
    return {
      type: binding?.provider || $("prov-type")?.value || saved.type || "suwayomi",
      baseUrl: (binding?.baseUrl || formUrl || saved.baseUrl || "").replace(/\/+$/, ""),
      authHeader: formAuth || saved.authHeader || null,
    };
  }

  async function resolvePageUrlsForReader(pageUrls, authHeader, extraHeaders = null) {
    const isNative = isNativeAppRuntime();
    const hasExtra = extraHeaders && Object.keys(extraHeaders).length > 0;
    const relayCfg = loadCorsRelayConfig();
    const useRelay = Boolean(relayCfg.enabled && relayCfg.url);
    if (!authHeader && !isNative && !hasExtra && !useRelay) return pageUrls;
    const httpFetch = useRelay && !isNative ? getPluginFetch() : getRuntimeHttpFetch();
    const blobUrls = new Array(pageUrls.length);
    const concurrency = 4;
    let cursor = 0;

    async function worker() {
      while (cursor < pageUrls.length) {
        const idx = cursor++;
        const headers = { ...(extraHeaders || {}) };
        if (authHeader) headers.Authorization = authHeader;
        const res = await httpFetch(pageUrls[idx], {
          method: "GET",
          headers,
        });
        if (!res.ok) {
          throw new Error(`Page ${idx + 1} failed: HTTP ${res.status}`);
        }
        const blob = await res.blob();
        blobUrls[idx] = URL.createObjectURL(blob);
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, pageUrls.length) }, () => worker()));
      return blobUrls;
    } catch (err) {
      for (const u of blobUrls) {
        if (typeof u === "string" && u.startsWith("blob:")) URL.revokeObjectURL(u);
      }
      throw err;
    }
  }

  async function resolveApkPageUrlsForReader(sourceId, pageUrls) {
    const blobUrls = new Array(pageUrls.length);
    const concurrency = 4;
    let cursor = 0;

    async function worker() {
      while (cursor < pageUrls.length) {
        const idx = cursor++;
        const blob = await ctx.apkExt.fetchApkImageBlob(sourceId, pageUrls[idx]);
        blobUrls[idx] = URL.createObjectURL(blob);
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, pageUrls.length) }, () => worker()));
      return blobUrls;
    } catch (err) {
      for (const u of blobUrls) {
        if (typeof u === "string" && u.startsWith("blob:")) URL.revokeObjectURL(u);
      }
      throw err;
    }
  }

  async function openOnlineChapter({
    providerType,
    baseUrl,
    authHeader,
    pluginBundle = null,
    sourceId = null,
    seriesTitle,
    chapter,
    chapterQueue = null,
    chapterQueueIndex = -1,
  }) {
    if (
      await ctx.downloads?.openOfflineChapterIfAvailable?.(seriesTitle, chapter, {
        chapterQueue,
        chapterQueueIndex,
      })
    ) {
      return;
    }
    showToast(`Loading pages for "${chapter.name}"…`);
    try {
      const pluginRecForAuth =
        providerType === "msync_plugin"
          ? getInstalledPluginRecord(pluginBundle?.manifest?.pluginId) || pluginBundle
          : null;
      const httpFetch =
        providerType === "msync_plugin" ? getPluginFetchFor(pluginRecForAuth) : getRuntimeHttpFetch();
      const preloaded =
        chapterQueueIndex >= 0 &&
        state.reader.preloadedNext &&
        state.reader.preloadedNext.index === chapterQueueIndex &&
        !state.reader.preloadedNext.pending
          ? state.reader.preloadedNext.pageInfo
          : null;
      const effectiveSourceId = sourceId || chapter?.sourceId;
      const rawPageInfo =
        preloaded ||
        (providerType === "msync_creator"
          ? await ctx.creators.fetchCreatorPages(chapter.chapterId || chapter.id || chapter.url, baseUrl)
          : providerType === "android_apk"
            ? await ctx.apkExt.fetchApkPages(effectiveSourceId, chapter.url || chapter.id, chapter.name)
            : providerType === "msync_plugin"
              ? await new SourcePluginClient({ bridge: state.bridge, httpFetch }).pages({
                  bundle: pluginBundle,
                  allowNsfw: activeProfileAllowsNsfw(),
                  chapterId: chapter.id || chapter.url,
                })
              : providerType === "opds"
                ? await new OpdsProvider({ feedUrl: baseUrl, authHeader, httpFetch }).listPages(chapter)
                : providerType === "rss_webcomic"
                  ? await new RssWebcomicProvider({ feedUrl: baseUrl, httpFetch }).listEpisodePages(
                      chapter.id || chapter.url,
                    )
                  : providerType === "webdav_archive"
                    ? await new WebDavArchiveProvider({ baseUrl, authHeader, httpFetch }).listChapterPages(chapter)
                    : providerType === "komga"
                      ? await new KomgaProvider({ baseUrl, authHeader, httpFetch }).listBookPages(chapter.bookId)
                      : await new SuwayomiProvider({ baseUrl, authHeader, httpFetch }).listChapterPages(
                          chapter.mangaId,
                          chapter.chapterIndex,
                        ));

      const pageInfo =
        rawPageInfo?.kind === "archive_pages" && Array.isArray(rawPageInfo.pages)
          ? {
              pageUrls: rawPageInfo.pages.map((p) => URL.createObjectURL(new Blob([p.bytes], { type: p.mime }))),
              alreadyBlobUrls: true,
            }
          : rawPageInfo;

      if (!pageInfo?.pageUrls?.length) {
        showToast("Source returned 0 pages for this chapter.");
        return;
      }

      const pluginHeaders =
        providerType === "msync_plugin" && pluginBundle?.headers ? pluginBundle.headers : null;
      const resolvedUrls = pageInfo.alreadyBlobUrls
        ? pageInfo.pageUrls
        : providerType === "android_apk"
          ? await resolveApkPageUrlsForReader(effectiveSourceId, pageInfo.pageUrls)
          : providerType === "msync_creator"
            ? pageInfo.pageUrls
            : await resolvePageUrlsForReader(pageInfo.pageUrls, authHeader, pluginHeaders);
      revokeReaderUrls();
      $("modal-work-detail").classList.remove("open");
      const readerTitle = `${seriesTitle} — ${chapter.name}`;
      loadReaderChapter(
        readerTitle,
        resolvedUrls,
        {
          seriesTitle,
          chapterTitle: chapter.name,
          chapterNumber: chapter.chapterNumber,
        },
        { looseFiles: null, chapterQueue, chapterQueueIndex },
      );
      showToast(`Streaming ${resolvedUrls.length} pages from ${providerType.toUpperCase()}`);
    } catch (err) {
      showBrowserLimitationBanner("detail", err);
      showToast(`Failed to open online chapter: ${err.message}`);
    }
  }

  async function loadWorkOnlineChapters(work, binding) {
    hideBrowserLimitationBanner("detail");
    const statusEl = $("detail-chapters-status");
    const listEl = $("detail-chapters-list");
    const loadBtn = $("btn-detail-load-chapters");
    const { type, baseUrl, authHeader } = getProviderRuntimeConfig(binding);
    const httpFetch = type === "msync_plugin" ? getPluginFetch() : getRuntimeHttpFetch();

    if (type !== "msync_plugin" && type !== "android_apk" && type !== "msync_creator" && !baseUrl) {
      statusEl.textContent = "Set your Server / Feed Base URL in the Sources tab first.";
      statusEl.hidden = false;
      return;
    }

    let pluginRecord = null;
    if (type === "msync_plugin") {
      pluginRecord = getInstalledPluginRecord(binding.pluginId);
      if (!pluginRecord) {
        statusEl.textContent = `Portable plugin '${binding.pluginId}' is not installed (or blocked by this profile's NSFW policy).`;
        statusEl.hidden = false;
        return;
      }
    }

    loadBtn.disabled = true;
    statusEl.textContent =
      type === "msync_creator"
        ? `Fetching chapters from Komikumo Creators…`
        : type === "android_apk"
          ? `Fetching chapters via APK extension ${binding.sourceName || `#${binding.sourceId}`}…`
          : type === "msync_plugin"
            ? `Fetching chapters via sandboxed plugin ${pluginRecord.manifest.name}…`
            : `Fetching chapters from ${type.toUpperCase()} (${baseUrl})…`;
    statusEl.hidden = false;
    listEl.innerHTML = "";

    try {
      let chapters = [];
      if (type === "msync_creator") {
        const slugOrId = binding.slug || binding.seriesId || binding.mangaId || binding.url;
        if (!slugOrId) throw new Error("Missing series slug/id on Komikumo Creator binding.");
        chapters = await ctx.creators.fetchCreatorChapters(slugOrId, binding.baseUrl || baseUrl);
      } else if (type === "android_apk") {
        const mangaUrl = binding.mangaId || binding.url;
        if (!mangaUrl || !binding.sourceId) throw new Error("Missing sourceId or mangaUrl on APK extension binding.");
        chapters = await ctx.apkExt.fetchApkChapters(binding.sourceId, mangaUrl, work.canonicalTitle);
      } else if (type === "msync_plugin") {
        const mangaId = binding.mangaId || binding.url;
        if (!mangaId) throw new Error("Missing mangaId on portable plugin binding.");
        chapters = await new SourcePluginClient({
          bridge: state.bridge,
          httpFetch: getPluginFetchFor(pluginRecord),
        }).chapters({
          bundle: pluginRecord.bundle,
          allowNsfw: activeProfileAllowsNsfw(),
          mangaId,
        });
      } else if (type === "opds") {
        const opds = new OpdsProvider({ feedUrl: baseUrl, authHeader, httpFetch });
        if (binding.subsectionHref) {
          const subFeed = await opds.fetchFeed(binding.subsectionHref);
          chapters = subFeed.entries.map((entry, idx) => ({
            ...entry,
            name: entry.title,
            chapterNumber: subFeed.entries.length - idx,
          }));
        } else {
          chapters = [
            {
              id: binding.url || work.workId,
              name: work.canonicalTitle || "Volume 1",
              chapterNumber: 1,
              pseHref: binding.pseHref || null,
              pseCount: Number(binding.pseCount) || 0,
              manifestHref: binding.manifestHref || null,
              acquisitionHref: binding.acquisitionHref || null,
            },
          ];
        }
      } else if (type === "rss_webcomic") {
        const feed = await new RssWebcomicProvider({ feedUrl: baseUrl, httpFetch }).getFeed();
        chapters = feed.episodes.map((ep, idx) => ({
          id: ep.id,
          url: ep.link || ep.id,
          name: ep.title,
          chapterNumber: feed.episodes.length - idx,
          scanlator: ep.author || null,
        }));
      } else if (type === "webdav_archive") {
        const seriesHref = binding.url || baseUrl;
        chapters = await new WebDavArchiveProvider({ baseUrl, authHeader, httpFetch }).listChapters(seriesHref);
      } else if (type === "komga") {
        const seriesId = binding.seriesId || binding.url;
        if (!seriesId) throw new Error("Missing Komga seriesId on source binding.");
        chapters = await new KomgaProvider({ baseUrl, authHeader, httpFetch }).listBooks(seriesId);
      } else {
        const mangaId =
          binding.mangaId ||
          (typeof binding.url === "string" && binding.url.match(/\/manga\/(\d+)/)?.[1]) ||
          null;
        if (!mangaId) {
          throw new Error("Missing Suwayomi mangaId on source binding. Re-add from Sources to refresh.");
        }
        chapters = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch }).listChapters(mangaId);
      }

      if (!chapters.length) {
        statusEl.textContent = "Source returned 0 chapters.";
        return;
      }
      statusEl.textContent = `${chapters.length} chapter(s) available — click Read to stream directly in Komikumo Reader.`;
      if (type !== "msync_creator") {
        ctx.social?.syncCloudChapters?.(work, chapters).catch(() => {});
      }

      const queue = chapters.map((ch) => ({
        kind: "online",
        providerType: type,
        baseUrl,
        authHeader,
        pluginBundle: pluginRecord ? pluginRecord.bundle : null,
        sourceId: type === "android_apk" ? String(binding.sourceId) : null,
        seriesTitle: work.canonicalTitle,
        chapter: ch,
      }));

      const dlUnreadBtn = $("btn-detail-download-unread");
      if (dlUnreadBtn) {
        dlUnreadBtn.hidden = false;
        dlUnreadBtn.onclick = () => {
          const unreadItems = queue.filter((q) => !q.chapter?.read);
          ctx.downloads?.enqueueBulkChapters?.(unreadItems.length ? unreadItems : queue.slice(0, 10));
        };
      }

      const chapterButtons = [];
      const refreshChapterRowButtons = () => {
        for (const entry of chapterButtons) {
          const dlState = ctx.downloads?.getChapterDownloadState?.(work.canonicalTitle, entry.ch);
          if (!dlState) continue;
          if (dlState.downloaded) {
            entry.btn.textContent = "✓ Offline";
            entry.btn.className = "btn btn-sm btn-ghost";
            entry.btn.title = "Saved offline — tap to remove offline copy";
          } else if (dlState.item?.status === "downloading") {
            const p = dlState.item.totalPages
              ? `${dlState.item.completedPages}/${dlState.item.totalPages}`
              : "…";
            entry.btn.textContent = `⏳ ${p}`;
            entry.btn.className = "btn btn-sm btn-ghost";
            entry.btn.title = "Downloading…";
          } else if (dlState.item?.status === "queued") {
            entry.btn.textContent = "Queued";
            entry.btn.className = "btn btn-sm btn-ghost";
            entry.btn.title = "Queued for download";
          } else {
            entry.btn.textContent = "⬇";
            entry.btn.className = "btn btn-sm btn-ghost";
            entry.btn.title = "Download chapter for offline reading";
          }
        }
      };
      state.refreshDetailChapterDownloads = refreshChapterRowButtons;

      const profileId = getActiveProfile().profileId;
      const mSource = Number(binding.sourceId) || 0;
      const mUrl = String(binding.url || binding.mangaId || binding.seriesId || "");
      const makeChapterKey = (ch) => {
        const chUrl = String(ch.url || ch.id || ch.bookId || ch.chapterIndex || "");
        const chName = String(ch.name || `Ch. ${ch.chapterNumber ?? "?"}`);
        return mUrl ? `${mSource}|${mUrl}|${chUrl || chName}` : `${work.canonicalTitle} — ${chName}`;
      };

      const normalizedEntries = chapters.map((ch, originalIndex) => {
        let parsedNum = typeof ch.chapterNumber === "number" && Number.isFinite(ch.chapterNumber) ? ch.chapterNumber : null;
        if (parsedNum === null && state.bridge) {
          try {
            const parsed = unwrapEnvelope(state.bridge.parseChapterNumber(ch.name, ch.chapterNumber));
            if (typeof parsed?.number === "number" && Number.isFinite(parsed.number)) {
              parsedNum = parsed.number;
            }
          } catch {
            // ignore
          }
        }
        return { ch, originalIndex, key: makeChapterKey(ch), chapterNumber: parsedNum };
      });

      let chapterFilter = state.detailChapterFilter || "all";
      let chapterSort = state.detailChapterSort || "desc";

      const renderFilteredChapters = () => {
        const progressMap = loadProfileProgress(profileId);
        chapterButtons.length = 0;
        listEl.innerHTML = "";

        const toolbar = document.createElement("div");
        toolbar.className = "detail-chapter-toolbar";
        toolbar.innerHTML = `
          <div class="row" style="gap:4px; flex-wrap:wrap;">
            ${[
              ["all", "All"],
              ["unread", "Unread"],
              ["downloaded", "Offline"],
              ["bookmarked", "★ Saved"],
            ]
              .map(
                ([val, label]) =>
                  `<button class="chip-tab${chapterFilter === val ? " active" : ""}" type="button" data-ch-filter="${val}" style="padding:4px 10px; font-size:11.5px;">${label}</button>`,
              )
              .join("")}
          </div>
          <button class="btn btn-sm btn-ghost" type="button" data-ch-sort="1" title="Toggle chapter sort order">${chapterSort === "asc" ? "Oldest ↑" : "Newest ↓"}</button>
        `;
        toolbar.querySelectorAll("[data-ch-filter]").forEach((btn) => {
          btn.addEventListener("click", () => {
            chapterFilter = btn.dataset.chFilter || "all";
            state.detailChapterFilter = chapterFilter;
            renderFilteredChapters();
          });
        });
        toolbar.querySelector("[data-ch-sort]")?.addEventListener("click", () => {
          chapterSort = chapterSort === "asc" ? "desc" : "asc";
          state.detailChapterSort = chapterSort;
          renderFilteredChapters();
        });
        listEl.appendChild(toolbar);

        const enriched = normalizedEntries.map((item) => {
          const p = progressMap[item.key] || progressMap[`${work.canonicalTitle} — ${item.ch.name}`] || {};
          const dlState = ctx.downloads?.getChapterDownloadState?.(work.canonicalTitle, item.ch);
          return {
            ...item,
            read: Boolean(p.read || item.ch.read),
            bookmark: Boolean(p.bookmark),
            downloaded: Boolean(dlState?.downloaded),
          };
        });

        const visible = filterAndSortChapters(enriched, { filter: chapterFilter, sort: chapterSort });
        if (!visible.length) {
          const emptyNote = document.createElement("div");
          emptyNote.className = "muted";
          emptyNote.style.cssText = "font-size:12.5px; padding:10px 4px;";
          emptyNote.textContent = "No chapters match this filter.";
          listEl.appendChild(emptyNote);
          return;
        }

        for (const entry of visible) {
          const { ch, originalIndex: chIdx, key, chapterNumber, read, bookmark } = entry;
          const badgeText = chapterNumber !== null ? `Ch. ${chapterNumber}` : "";
          const row = document.createElement("div");
          row.className = `profile-item${read ? " chapter-is-read" : ""}`;
          row.innerHTML = `
            <div style="min-width:0; flex:1;">
              <div style="font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${bookmark ? "★ " : ""}${escapeHtml(ch.name)}</div>
              <div class="row" style="margin-top:4px; gap:6px;">
                ${badgeText ? `<span class="tag-badge">${escapeHtml(badgeText)}</span>` : ""}
                ${ch.scanlator ? `<span class="tag-badge">${escapeHtml(ch.scanlator)}</span>` : ""}
                ${ch.pageCount ? `<span class="tag-badge">${ch.pageCount} pages</span>` : ""}
                ${read ? `<span class="tag-badge sage">Read</span>` : ""}
              </div>
            </div>
            <div class="row" style="gap:4px; flex-shrink:0;">
              <button class="btn btn-sm btn-ghost" data-bm-ch="1" type="button" title="${bookmark ? "Remove bookmark" : "Bookmark chapter"}">${bookmark ? "★" : "☆"}</button>
              <button class="btn btn-sm btn-ghost" data-mark-prev="1" type="button" title="Mark this &amp; previous chapters as read">«✓</button>
              <button class="btn btn-sm btn-ghost" data-dl-ch="1" type="button" title="Download chapter for offline reading">⬇</button>
              <button class="btn btn-primary btn-sm" data-read-ch="1" type="button">Read</button>
            </div>
          `;
          row.querySelector("[data-bm-ch]").addEventListener("click", () => {
            const nextMap = loadProfileProgress(profileId);
            const prev = nextMap[key] && typeof nextMap[key] === "object" ? nextMap[key] : {};
            nextMap[key] = {
              ...prev,
              bookmark: !bookmark,
              workId: work.workId,
              mangaUrl: mUrl,
              mangaSource: mSource,
              mangaTitle: work.canonicalTitle,
              chapterName: ch.name,
              chapterNumber: chapterNumber ?? undefined,
              updatedAt: Date.now(),
            };
            saveProfileProgress(profileId, nextMap);
            ctx.sync?.scheduleAutoPush?.("chapter_bookmark");
            renderFilteredChapters();
          });
          row.querySelector("[data-mark-prev]").addEventListener("click", () => {
            const nextMap = loadProfileProgress(profileId);
            const now = Date.now();
            let marked = 0;
            for (const other of normalizedEntries) {
              const isOlderOrSame =
                chapterNumber !== null && other.chapterNumber !== null
                  ? other.chapterNumber <= chapterNumber
                  : other.originalIndex >= chIdx;
              if (!isOlderOrSame) continue;
              const prev = nextMap[other.key] && typeof nextMap[other.key] === "object" ? nextMap[other.key] : {};
              if (!prev.read) {
                nextMap[other.key] = {
                  ...prev,
                  read: true,
                  workId: work.workId,
                  mangaUrl: mUrl,
                  mangaSource: mSource,
                  mangaTitle: work.canonicalTitle,
                  chapterName: other.ch.name,
                  chapterNumber: other.chapterNumber ?? undefined,
                  readAtMs: now,
                  updatedAt: now,
                };
                marked += 1;
              }
            }
            saveProfileProgress(profileId, nextMap);
            ctx.sync?.scheduleAutoPush?.("chapter_mark_prev");
            renderLibrary();
            ctx.renderHome?.();
            renderFilteredChapters();
            showToast(marked > 0 ? `Marked ${marked} chapter(s) as read` : "Chapters already marked read");
          });
          const dlBtn = row.querySelector("[data-dl-ch]");
          chapterButtons.push({ ch, btn: dlBtn });
          dlBtn.addEventListener("click", async () => {
            const dlState = ctx.downloads?.getChapterDownloadState?.(work.canonicalTitle, ch);
            if (dlState?.downloaded) {
              if (window.confirm(`Delete offline copy of "${ch.name}"?`)) {
                await ctx.downloads.deleteDownloadedChapter(work.canonicalTitle, ch);
              }
              return;
            }
            if (dlState?.item?.status === "queued" || dlState?.item?.status === "downloading") {
              $("modal-download-queue")?.classList.add("open");
              return;
            }
            ctx.downloads?.enqueueChapter?.({
              providerType: type,
              baseUrl,
              authHeader,
              pluginBundle: pluginRecord ? pluginRecord.bundle : null,
              sourceId: type === "android_apk" ? String(binding.sourceId) : null,
              seriesTitle: work.canonicalTitle,
              chapter: ch,
            });
          });
          row.querySelector("[data-read-ch]").addEventListener("click", () => {
            openOnlineChapter({
              providerType: type,
              baseUrl,
              authHeader,
              pluginBundle: pluginRecord ? pluginRecord.bundle : null,
              sourceId: type === "android_apk" ? String(binding.sourceId) : null,
              seriesTitle: work.canonicalTitle,
              chapter: ch,
              chapterQueue: queue,
              chapterQueueIndex: chIdx,
            });
          });
          listEl.appendChild(row);
        }
        refreshChapterRowButtons();
      };

      renderFilteredChapters();
    } catch (err) {
      statusEl.textContent = `Could not load chapters: ${err.message}`;
      showBrowserLimitationBanner("detail", err);
    } finally {
      loadBtn.disabled = false;
    }
  }

  async function listSuwayomiSources() {
    const baseUrl = $("prov-url").value.trim();
    const authHeader = $("prov-auth").value.trim() || null;
    const listEl = $("prov-sources-list");
    $("prov-error").hidden = true;

    if (!baseUrl) {
      $("prov-error").textContent = "Enter your Suwayomi server URL first.";
      $("prov-error").hidden = false;
      return;
    }

    try {
      const sources = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch: getRuntimeHttpFetch() }).listSources();
      listEl.innerHTML = "";
      if (!sources.length) {
        listEl.hidden = true;
        showToast("Suwayomi returned 0 installed sources.");
        return;
      }
      const currentId = $("prov-source-id").value.trim();
      for (const src of sources) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `chip${src.id === currentId ? " selected" : ""}`;
        chip.innerHTML = `<span>${escapeHtml(src.name)}</span>${src.lang ? `<span class="chip-badge">${escapeHtml(src.lang.toUpperCase())}</span>` : ""}`;
        chip.addEventListener("click", () => {
          $("prov-source-id").value = src.id;
          listEl.querySelectorAll(".chip").forEach((c) => c.classList.remove("selected"));
          chip.classList.add("selected");
          showToast(`Selected source: ${src.name} (${src.id})`);
        });
        listEl.appendChild(chip);
      }
      listEl.hidden = false;
      showToast(`Loaded ${sources.length} Suwayomi source(s)`);
    } catch (err) {
      $("prov-error").textContent = `Could not list Suwayomi sources: ${err.message}`;
      $("prov-error").hidden = false;
    }
  }

  function buildWorkFromProviderItem(type, baseUrl, item) {
    const rawTags = [...(item.genres || []), ...(item.tags || [])];
    const canonicalTags = rawTags
      .map((t) => {
        try {
          return state.bridge ? unwrapEnvelope(state.bridge.canonicalizeTag(t)).id : t.toLowerCase();
        } catch {
          return t.toLowerCase();
        }
      })
      .filter(Boolean);
    const binding =
      type === "komga"
        ? {
            provider: "komga",
            baseUrl: baseUrl.replace(/\/+$/, ""),
            sourceId: 0,
            seriesId: item.seriesId,
            url: `/series/${item.seriesId}`,
          }
        : type === "opds"
          ? {
              provider: "opds",
              baseUrl: baseUrl.trim(),
              sourceId: 0,
              url: item.subsectionHref || item.id,
              subsectionHref: item.subsectionHref || null,
              pseHref: item.pseHref || null,
              pseCount: item.pseCount || 0,
              manifestHref: item.manifestHref || null,
              acquisitionHref: item.acquisitionHref || null,
            }
          : type === "rss_webcomic"
            ? {
                provider: "rss_webcomic",
                baseUrl: baseUrl.trim(),
                sourceId: 0,
                url: item.siteUrl || baseUrl.trim(),
              }
            : type === "webdav_archive"
              ? {
                  provider: "webdav_archive",
                  baseUrl: baseUrl.trim(),
                  sourceId: 0,
                  url: item.href || item.id,
                }
              : {
                  provider: "suwayomi",
                  baseUrl: baseUrl.replace(/\/+$/, ""),
                  sourceId: Number(item.sourceId) || 0,
                  mangaId: item.mangaId,
                  url: item.url || (item.mangaId ? `/manga/${item.mangaId}` : ""),
                };
    return {
      workId: `msw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      canonicalTitle: item.title,
      author: item.author || null,
      coverUrl: item.thumbnailUrl,
      canonicalTags: Array.from(new Set(canonicalTags)),
      externalIds: {},
      sourceBindings: [binding],
    };
  }

  async function searchProvider() {
    const type = $("prov-type").value;
    const baseUrl = $("prov-url").value.trim();
    const sourceId = $("prov-source-id").value.trim() || "0";
    const authHeader = $("prov-auth").value.trim() || null;
    const query = $("prov-query").value.trim();
    $("prov-error").hidden = true;

    if (!baseUrl) {
      $("prov-error").textContent = "Enter your Server, OPDS, RSS/Atom, or WebDAV URL.";
      $("prov-error").hidden = false;
      return;
    }

    try {
      const httpFetch = getRuntimeHttpFetch();
      let res;
      if (type === "komga") {
        res = await new KomgaProvider({ baseUrl, authHeader, httpFetch }).searchSeries(query);
      } else if (type === "opds") {
        const feed = await new OpdsProvider({ feedUrl: baseUrl, authHeader, httpFetch }).search(query);
        res = { hasNextPage: Boolean(feed.nextHref), items: feed.entries };
      } else if (type === "rss_webcomic") {
        const feed = await new RssWebcomicProvider({ feedUrl: baseUrl, httpFetch }).getFeed();
        const matches =
          !query ||
          feed.title.toLowerCase().includes(query.toLowerCase()) ||
          feed.episodes.some((e) => e.title.toLowerCase().includes(query.toLowerCase()));
        res = {
          hasNextPage: false,
          items: matches
            ? [
                {
                  id: baseUrl,
                  title: feed.title,
                  author: feed.episodes[0]?.author || "Webcomic Feed",
                  thumbnailUrl: feed.iconUrl,
                  siteUrl: feed.siteUrl,
                },
              ]
            : [],
        };
      } else if (type === "webdav_archive") {
        const series = await new WebDavArchiveProvider({ baseUrl, authHeader, httpFetch }).listSeries();
        const q = query.toLowerCase();
        res = {
          hasNextPage: false,
          items: series.filter((s) => !q || s.title.toLowerCase().includes(q)),
        };
      } else {
        res = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch }).searchManga(sourceId, query);
      }

      const grid = $("prov-results");
      grid.innerHTML = "";
      if (!res.items.length) {
        grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No results</h3><p>Server responded cleanly with 0 matching titles.</p></div>`;
        return;
      }

      for (const item of res.items) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeThumb = sanitizeSafeImageUrl(item.thumbnailUrl);
        card.innerHTML = `
          <div class="work-cover${safeThumb ? " is-loading" : ""}" data-cover-host>
            ${buildCoverInnerHtml({ coverUrl: safeThumb, title: item.title, kicker: type.toUpperCase() })}
            <span class="work-badge">${escapeHtml(type.toUpperCase())}</span>
          </div>
          <div class="work-title">${escapeHtml(item.title)}</div>
          <div class="work-sub">${escapeHtml(item.author || type.toUpperCase())}</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-prov-read="1">Chapters</button>
            <button class="btn btn-sm" data-prov-add="1">+ Add</button>
          </div>
        `;

        const addCandidateToLibrary = () => {
          const candidate = buildWorkFromProviderItem(type, baseUrl, item);
          const result = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
          setLibrary(result.works);
          renderLibrary();
          if (result.action === "linked") {
            showToast(`Auto-linked "${item.title}" to existing "${result.target.canonicalTitle}"`);
          } else if (result.action === "suggested") {
            showToast(`Added "${item.title}" — possible duplicate detected in Library`);
          } else {
            showToast(`Added "${item.title}" to ${getActiveProfile().displayName}`);
          }
          return result.target;
        };

        card.querySelector("[data-prov-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          addCandidateToLibrary();
        });
        card.querySelector("[data-prov-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const work = buildWorkFromProviderItem(type, baseUrl, item);
          openWorkDetail(work, { autoLoadChapters: true });
        });
        grid.appendChild(card);
      }
      observeLazyCovers(grid);
    } catch (err) {
      $("prov-error").textContent = `Could not reach ${baseUrl}: ${err.message}`;
      $("prov-error").hidden = false;
    }
  }

  /* ---------- PORTABLE NON-APK SOURCE PLUGINS (BYOR SIGNED REPOS) ---------- */
  function activeProfileAllowsNsfw() {
    const active = getActiveProfile();
    return String(active?.nsfwPolicy || "BLOCK").toUpperCase() === "ALLOW";
  }

  function getInstalledPluginRecord(pluginId) {
    const allowNsfw = activeProfileAllowsNsfw();
    const list = loadProfileInstalledPlugins(getActiveProfile().profileId);
    const found = list.find((p) => p?.manifest?.pluginId === pluginId) || null;
    if (!found) return null;
    if (found.manifest?.isNsfw && !allowNsfw) return null;
    return found;
  }

  function renderPortablePluginsPanel() {
    const repoListEl = $("plugin-repo-list");
    const installedListEl = $("plugin-installed-list");
    const selectEl = $("plugin-active-select");
    const nsfwBadge = $("plugin-nsfw-badge");
    if (!repoListEl || !installedListEl || !selectEl) return;

    const profile = getActiveProfile();
    const allowNsfw = activeProfileAllowsNsfw();
    if (nsfwBadge) {
      nsfwBadge.textContent = allowNsfw
        ? `Profile '${profile.displayName}': NSFW Allowed (Vault)`
        : `Profile '${profile.displayName}': SFW Only (NSFW plugins hidden)`;
    }

    const repos = loadProfilePluginRepos(profile.profileId);
    const installed = loadProfileInstalledPlugins(profile.profileId).filter(
      (p) => allowNsfw || !p?.manifest?.isNsfw,
    );
    const installedMap = new Map(installed.map((p) => [p.manifest.pluginId, p]));

    repoListEl.innerHTML = "";
    if (!repos.length) {
      repoListEl.innerHTML = `<div class="muted" style="font-size:13px;">No third-party plugin repositories added to this profile yet.</div>`;
    } else {
      for (const savedRepo of repos) {
        const visibleEntries = (savedRepo.plugins || []).filter(
          (e) => allowNsfw || !e?.manifest?.isNsfw,
        );
        const wrap = document.createElement("div");
        wrap.className = "panel stack";
        wrap.style.padding = "12px 14px";
        wrap.style.gap = "10px";

        const keyShort = savedRepo.signingKeyHex
          ? `${savedRepo.signingKeyHex.slice(0, 12)}…${savedRepo.signingKeyHex.slice(-8)}`
          : "unpinned";
        const isPendingVerify = Boolean(savedRepo.syncedFromPeer) && visibleEntries.length === 0;
        wrap.innerHTML = `
          <div class="row-between">
            <div style="min-width:0;">
              <div style="font-weight:600; font-size:14px;">${escapeHtml(savedRepo.name || savedRepo.repoId)}</div>
              <div class="muted mono" style="font-size:11.5px; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(savedRepo.indexUrl)}</div>
              <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
                ${
                  savedRepo.format === "opds_feed"
                    ? `<span class="tag-badge sage">OPDS Feed</span>`
                    : savedRepo.format === "rss_feed"
                      ? `<span class="tag-badge sage">RSS / Atom</span>`
                      : savedRepo.format === "webdav_remote"
                        ? `<span class="tag-badge sage">WebDAV</span>`
                        : `<span class="tag-badge ${isPendingVerify ? "" : "sage"}">${isPendingVerify ? "Synced · Tap Refresh" : "Ed25519 Verified"}</span>
                           <span class="tag-badge mono">Key: ${escapeHtml(keyShort)}</span>`
                }
                <span class="tag-badge">${visibleEntries.length} source(s)</span>
              </div>
            </div>
            <button class="btn btn-sm btn-ghost" data-remove-repo="1">Remove</button>
          </div>
          <div class="profile-list" data-repo-entries="1"></div>
        `;

        wrap.querySelector("[data-remove-repo]").addEventListener("click", () => {
          const next = loadProfilePluginRepos(profile.profileId).filter(
            (r) => r.indexUrl !== savedRepo.indexUrl,
          );
          saveProfilePluginRepos(profile.profileId, next);
          const isDirectOpenSource =
            savedRepo.format === "opds_feed" ||
            savedRepo.format === "rss_feed" ||
            savedRepo.format === "webdav_remote";
          if (isDirectOpenSource) {
            const removedIds = new Set((savedRepo.plugins || []).map((e) => e?.manifest?.pluginId).filter(Boolean));
            const remaining = loadProfileInstalledPlugins(profile.profileId).filter(
              (p) => p?.repoIndexUrl !== savedRepo.indexUrl && !removedIds.has(p?.manifest?.pluginId),
            );
            saveProfileInstalledPlugins(profile.profileId, remaining);
          }
          const tombstones = loadProfilePluginRepoTombstones(profile.profileId);
          tombstones[savedRepo.indexUrl] = Date.now();
          saveProfilePluginRepoTombstones(profile.profileId, tombstones);
          ctx.sync?.scheduleAutoPush?.("plugin_repo_remove");
          renderPortablePluginsPanel();
          showToast(`Removed "${savedRepo.name || savedRepo.repoId}"`);
        });

        const resolvePluginIconUrl = (manifest, explicitIconUrl = "", bundle = null) => {
          const direct = String(explicitIconUrl || manifest?.iconUrl || bundle?.iconUrl || "").trim();
          if (/^https:\/\//i.test(direct)) return direct;
          const base = String(bundle?.baseUrl || bundle?.siteUrl || bundle?.feedUrl || "").trim();
          if (/^https:\/\//i.test(base)) {
            try {
              const host = new URL(base).host;
              if (host) return `https://${host}/favicon.ico`;
            } catch {
              // ignore invalid url
            }
          }
          const firstHost = String((manifest?.allowedHosts || [])[0] || "").trim().toLowerCase();
          if (firstHost && !firstHost.includes("*") && firstHost.includes(".")) {
            return `https://${firstHost}/favicon.ico`;
          }
          return "";
        };
        const renderPluginIconHtml = (name, iconUrl) => {
          const initial = String(name || "?").trim().charAt(0).toUpperCase() || "?";
          if (!iconUrl) {
            return `<span class="tag-badge" style="display:inline-flex;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`;
          }
          return `<img src="${escapeHtml(iconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:7px;object-fit:cover;flex-shrink:0;background:var(--surface-2);" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';"><span class="tag-badge" style="display:none;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`;
        };
        const entriesEl = wrap.querySelector("[data-repo-entries]");
        for (const entry of visibleEntries) {
          const already = installedMap.get(entry.manifest.pluginId);
          const upToDate =
            already &&
            already.sha256Hex?.toLowerCase() === String(entry.sha256Hex || "").toLowerCase();
          const entryIconUrl = resolvePluginIconUrl(entry.manifest, entry.iconUrl, entry.bundle);
          const row = document.createElement("div");
          row.className = "profile-item";
          row.innerHTML = `
            <div class="row" style="gap:10px; align-items:center; min-width:0; flex:1;">
              ${renderPluginIconHtml(entry.manifest.name, entryIconUrl)}
              <div style="min-width:0;">
                <div style="font-weight:600; font-size:13.5px;">${escapeHtml(entry.manifest.name)} <span class="muted mono" style="font-weight:400; font-size:11.5px;">v${escapeHtml(entry.manifest.version)}</span></div>
                <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
                  <span class="tag-badge">${escapeHtml(String(entry.manifest.lang || "all").toUpperCase())}</span>
                  <span class="tag-badge">${escapeHtml(formatPluginKindLabel(entry.kind))}</span>
                  ${entry.manifest.isNsfw ? `<span class="tag-badge" style="color:var(--accent);">NSFW</span>` : ""}
                  <span class="tag-badge mono">SHA-256: ${escapeHtml(String(entry.sha256Hex || "").slice(0, 10))}…</span>
                </div>
              </div>
            </div>
            <button class="btn btn-sm ${upToDate ? "" : "btn-primary"}" data-install-entry="1">${upToDate ? "Installed ✓" : already ? "Update" : "Install"}</button>
          `;
          row.querySelector("[data-install-entry]").addEventListener("click", () => {
            installPluginFromRepoEntry(entry, { repoIndexUrl: savedRepo.indexUrl });
          });
          entriesEl.appendChild(row);
        }
        repoListEl.appendChild(wrap);
      }
    }

    const syncedApkStores = loadProfileSyncedExtensionStores(profile.profileId);
    if (syncedApkStores.length > 0) {
      const canApkHost = typeof ctx.isApkExtensionsSupported === "function" ? ctx.isApkExtensionsSupported() : false;
      const apkCard = document.createElement("div");
      apkCard.className = "panel stack";
      apkCard.style.padding = "12px 14px";
      apkCard.style.gap = "8px";
      const rowsHtml = syncedApkStores
        .map(
          (s) => `
            <div class="profile-item">
              <div style="min-width:0;">
                <div style="font-weight:600; font-size:13px;">${escapeHtml(s.name || "Android APK Repo")}</div>
                <div class="muted mono" style="font-size:11px; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(s.url)}</div>
              </div>
              <span class="tag-badge">Android APK</span>
            </div>
          `,
        )
        .join("");
      apkCard.innerHTML = `
        <div class="row-between" style="gap:10px; flex-wrap:wrap;">
          <div style="min-width:0; flex:1 1 200px;">
            <div style="font-weight:600; font-size:13.5px;">Synced Android Extension Repos (${syncedApkStores.length})</div>
            <div class="muted" style="font-size:12px;">${
              canApkHost
                ? "Auto-import these repos and install only the extensions used by your synced library, or migrate titles to Non-APK Portable Plugins."
                : "Web &amp; Store builds cannot execute Android <code>.apk</code> extensions directly. Use a Portable Plugin Repo above or migrate titles to Non-APK sources."
            }</div>
          </div>
          <div class="row" style="gap:6px; flex-shrink:0;">
            ${
              canApkHost
                ? `<button class="btn btn-primary btn-sm" type="button" data-sa-import-apk="1">Import &amp; Match Sources</button>`
                : ""
            }
            <button class="btn btn-sm" type="button" data-sa-migrate-nonapk="1">Migrate to Non-APK</button>
          </div>
        </div>
        <div class="profile-list">${rowsHtml}</div>
      `;
      apkCard.querySelector("[data-sa-import-apk]")?.addEventListener("click", () => {
        ctx.sourceAssistant?.openModal?.({ preferredTab: "apk", autoScanApk: true });
      });
      apkCard.querySelector("[data-sa-migrate-nonapk]")?.addEventListener("click", () => {
        ctx.sourceAssistant?.openModal?.({ preferredTab: "migrate" });
      });
      repoListEl.appendChild(apkCard);
    }

    const emptyGuide = $("browse-empty-guide");
    const repoPanel = $("plugin-repo-panel");
    const hasApkSources = (ctx.apkExt?.getInstalledApkSources?.()?.length || 0) > 0;
    if (emptyGuide) emptyGuide.hidden = installed.length > 0 || hasApkSources;
    if (repoPanel) repoPanel.hidden = installed.length === 0 && repos.length === 0;

    const updatesBannerEl = $("plugin-updates-banner");
    if (updatesBannerEl) {
      const availableUpdates = findAvailablePortablePluginUpdates(installed, repos);
      if (availableUpdates.length === 0) {
        updatesBannerEl.hidden = true;
        updatesBannerEl.innerHTML = "";
      } else {
        updatesBannerEl.hidden = false;
        const names = availableUpdates
          .slice(0, 3)
          .map((u) => `${u.name} (v${u.currentVersion} → v${u.latestVersion})`)
          .join(", ");
        updatesBannerEl.innerHTML = `
          <div style="min-width:0; flex:1 1 180px;">
            <div style="font-weight:700; font-size:13px;">${availableUpdates.length} plugin ${availableUpdates.length === 1 ? "update" : "updates"} available</div>
            <div class="muted" style="font-size:12px;">${escapeHtml(names)}${availableUpdates.length > 3 ? ` +${availableUpdates.length - 3} more` : ""}</div>
          </div>
          <button class="btn btn-primary btn-sm" type="button" data-plugin-update-all="1">Update All (${availableUpdates.length})</button>
        `;
        updatesBannerEl.querySelector("[data-plugin-update-all]")?.addEventListener("click", async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          triggerHaptic("light");
          let updatedOk = 0;
          for (let i = 0; i < availableUpdates.length; i += 1) {
            const u = availableUpdates[i];
            btn.textContent = `Updating ${i + 1} / ${availableUpdates.length}…`;
            try {
              await installPluginFromRepoEntry(u.entry, { repoIndexUrl: u.repoIndexUrl, silent: true });
              updatedOk += 1;
            } catch {
              // continue remaining plugin updates
            }
          }
          renderPortablePluginsPanel();
          triggerHaptic(updatedOk > 0 ? "confirm" : "reject");
          showToast(
            updatedOk > 0
              ? `Updated ${updatedOk} portable plugin(s)!`
              : "Could not update portable plugins right now.",
          );
        });
      }
    }

    installedListEl.innerHTML = "";
    const prevSelected = selectEl.value;
    selectEl.innerHTML = "";
    if (!installed.length) {
      installedListEl.innerHTML = `<div class="muted" style="font-size:13px;">Install a source from your added repo above to start browsing.</div>`;
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "No source installed yet";
      selectEl.appendChild(opt);
    } else {
      const localAuthMap = loadProfilePluginAuth(profile.profileId);
      for (const rec of installed) {
        const m = rec.manifest;
        const opt = document.createElement("option");
        opt.value = m.pluginId;
        opt.textContent = `${m.name} (${String(m.lang || "all").toUpperCase()})`;
        selectEl.appendChild(opt);

        const hasAuth = Boolean(localAuthMap[m.pluginId]);
        const iconUrl = (() => {
          const direct = String(rec.iconUrl || m.iconUrl || rec.bundle?.iconUrl || "").trim();
          if (/^https:\/\//i.test(direct)) return direct;
          const base = String(rec.bundle?.baseUrl || rec.bundle?.siteUrl || rec.bundle?.feedUrl || "").trim();
          if (/^https:\/\//i.test(base)) {
            try {
              const host = new URL(base).host;
              if (host) return `https://${host}/favicon.ico`;
            } catch {
              // ignore
            }
          }
          const firstHost = String((m.allowedHosts || [])[0] || "").trim().toLowerCase();
          if (firstHost && !firstHost.includes("*") && firstHost.includes(".")) {
            return `https://${firstHost}/favicon.ico`;
          }
          return "";
        })();
        const initial = String(m.name || "?").trim().charAt(0).toUpperCase() || "?";
        const iconHtml = iconUrl
          ? `<img src="${escapeHtml(iconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:7px;object-fit:cover;flex-shrink:0;background:var(--surface-2);" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';"><span class="tag-badge" style="display:none;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`
          : `<span class="tag-badge" style="display:inline-flex;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`;
        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div class="row" style="gap:10px; align-items:center; min-width:0; flex:1;">
            ${iconHtml}
            <div style="min-width:0;">
              <div style="font-weight:600; font-size:13.5px;">${escapeHtml(m.name)}</div>
              <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
                <span class="tag-badge">${escapeHtml(String(m.lang || "all").toUpperCase())}</span>
                <span class="tag-badge">v${escapeHtml(m.version)}</span>
                ${hasAuth ? `<span class="tag-badge" style="color:var(--ok);">🔑 Signed In</span>` : ""}
                ${m.isNsfw ? `<span class="tag-badge" style="color:var(--accent);">18+</span>` : ""}
              </div>
            </div>
          </div>
          <div class="row" style="gap:6px; flex-shrink:0;">
            <button class="btn btn-sm btn-ghost" data-plugin-auth="1" type="button">${hasAuth ? "Account" : "Login"}</button>
            <button class="btn btn-sm btn-ghost" data-uninstall-plugin="1" type="button">Remove</button>
          </div>
        `;
        row.querySelector("[data-plugin-auth]").addEventListener("click", () => {
          openPluginAuthModal(rec);
        });
        row.querySelector("[data-uninstall-plugin]").addEventListener("click", () => {
          const next = loadProfileInstalledPlugins(profile.profileId).filter(
            (p) => p?.manifest?.pluginId !== m.pluginId,
          );
          saveProfileInstalledPlugins(profile.profileId, next);
          const nextAuth = loadProfilePluginAuth(profile.profileId);
          if (nextAuth[m.pluginId]) {
            delete nextAuth[m.pluginId];
            saveProfilePluginAuth(profile.profileId, nextAuth);
          }
          const tombstones = loadProfileInstalledPluginTombstones(profile.profileId);
          tombstones[m.pluginId] = Date.now();
          saveProfileInstalledPluginTombstones(profile.profileId, tombstones);
          ctx.sync?.scheduleAutoPush?.("plugin_uninstall");
          renderPortablePluginsPanel();
          showToast(`Removed "${m.name}"`);
        });
        installedListEl.appendChild(row);
      }
      if (prevSelected && installedMap.has(prevSelected)) {
        selectEl.value = prevSelected;
      }
    }
  }

  async function addSignedPluginRepo() {
    if (!state.bridge) return;
    const indexUrl = $("plugin-repo-url").value.trim();
    const pinnedKey = $("plugin-repo-key").value.trim() || null;
    const errEl = $("plugin-error");
    errEl.hidden = true;

    if (!indexUrl) {
      errEl.textContent = "Enter a source URL (index.json, OPDS, RSS/Atom, or WebDAV).";
      errEl.hidden = false;
      return;
    }

    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getPluginFetch(),
      });
      const verified = await client.fetchAndDetectSourceOrRepo({
        indexUrl,
        expectedSigningKeyHex: pinnedKey,
        allowNsfw: activeProfileAllowsNsfw(),
      });
      const profileId = getActiveProfile().profileId;
      const repos = loadProfilePluginRepos(profileId).filter((r) => r.indexUrl !== verified.indexUrl);
      repos.unshift({
        indexUrl: verified.indexUrl,
        repoId: verified.repo.repoId,
        name: verified.repo.name,
        website: verified.repo.website || null,
        signingKeyHex: verified.repo.signingKeyHex,
        updatedAtMs: Math.max(Number(verified.repo.updatedAtMs) || 0, Date.now()),
        plugins: verified.repo.plugins,
        format: verified.format || "msync_signed",
      });
      saveProfilePluginRepos(profileId, repos);

      if (verified.autoInstallPlugin) {
        const installed = loadProfileInstalledPlugins(profileId).filter(
          (p) => p?.manifest?.pluginId !== verified.autoInstallPlugin.manifest.pluginId,
        );
        installed.unshift(verified.autoInstallPlugin);
        saveProfileInstalledPlugins(profileId, installed);
        const pluginTombstones = loadProfileInstalledPluginTombstones(profileId);
        if (pluginTombstones[verified.autoInstallPlugin.manifest.pluginId]) {
          delete pluginTombstones[verified.autoInstallPlugin.manifest.pluginId];
          saveProfileInstalledPluginTombstones(profileId, pluginTombstones);
        }
      }

      const tombstones = loadProfilePluginRepoTombstones(profileId);
      if (tombstones[verified.indexUrl]) {
        delete tombstones[verified.indexUrl];
        saveProfilePluginRepoTombstones(profileId, tombstones);
      }
      ctx.sync?.scheduleAutoPush?.("plugin_repo_add");
      $("plugin-repo-url").value = "";
      $("plugin-repo-key").value = "";
      renderPortablePluginsPanel();

      if (verified.autoInstallPlugin) {
        if ($("plugin-active-select")) {
          $("plugin-active-select").value = verified.autoInstallPlugin.manifest.pluginId;
        }
        if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = true;
        searchPortablePlugin({ mode: "popular", silent: true }).catch(() => {});
        showToast(`Added "${verified.autoInstallPlugin.manifest.name}" — ready to browse`);
      } else {
        showToast(
          `Verified & pinned repo "${verified.repo.name}" (${verified.repo.plugins.length} plugin(s))`,
        );
      }
    } catch (err) {
      errEl.textContent = `Could not add source: ${err.message}`;
      errEl.hidden = false;
      showBrowserLimitationBanner("browse", err);
    }
  }

  async function refreshAllPluginRepos({ silent = false } = {}) {
    if (!state.bridge) return;
    const profileId = getActiveProfile().profileId;
    const repos = loadProfilePluginRepos(profileId);
    const errEl = $("plugin-error");
    if (!silent && errEl) errEl.hidden = true;
    if (!repos.length) {
      if (!silent) showToast("No repositories to refresh.");
      return;
    }

    const client = new SourcePluginClient({
      bridge: state.bridge,
      httpFetch: getPluginFetch(),
    });
    const updated = [];
    const errors = [];
    for (const r of repos) {
      try {
        const isSigned = !r.format || r.format === "msync_signed";
        const verified = await client.fetchAndDetectSourceOrRepo({
          indexUrl: r.indexUrl,
          expectedSigningKeyHex: isSigned ? r.signingKeyHex || null : null,
          allowNsfw: activeProfileAllowsNsfw(),
        });
        updated.push({
          indexUrl: verified.indexUrl,
          repoId: verified.repo.repoId,
          name: verified.repo.name,
          website: verified.repo.website || null,
          signingKeyHex: verified.repo.signingKeyHex,
          updatedAtMs: Math.max(Number(verified.repo.updatedAtMs) || 0, Number(r.updatedAtMs) || 0),
          plugins: verified.repo.plugins,
          format: verified.format || r.format || "msync_signed",
        });
      } catch (err) {
        errors.push(`${r.name || r.indexUrl}: ${err.message}`);
        updated.push(r);
      }
    }
    saveProfilePluginRepos(profileId, updated);
    renderPortablePluginsPanel();
    if (!silent) {
      if (errors.length) {
        if (errEl) {
          errEl.textContent = `Some sources failed refresh: ${errors.join("; ")}`;
          errEl.hidden = false;
        }
      } else {
        showToast(`Refreshed ${updated.length} source(s)`);
      }
    }
  }

  async function installPluginFromRepoEntry(entry, { repoIndexUrl = null } = {}) {
    if (!state.bridge) return;
    const errEl = $("plugin-error");
    if (errEl) errEl.hidden = true;
    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getPluginFetch(),
      });
      const verified = await client.fetchAndVerifyPluginBundle({
        pluginUrl: entry.pluginUrl,
        expectedSha256Hex: entry.sha256Hex,
      });
      if (verified.manifest.isNsfw && !activeProfileAllowsNsfw()) {
        throw new Error(`NSFW plugin '${verified.manifest.name}' is blocked by active profile policy.`);
      }
      const profileId = getActiveProfile().profileId;
      const list = loadProfileInstalledPlugins(profileId).filter(
        (p) => p?.manifest?.pluginId !== verified.manifest.pluginId,
      );
      list.unshift({
        manifest: verified.manifest,
        sha256Hex: verified.sha256Hex,
        kind: verified.kind,
        bundle: verified.bundle,
        iconUrl: entry.iconUrl || verified.manifest.iconUrl || verified.bundle?.iconUrl || null,
        authConfig: verified.authConfig || null,
        repoIndexUrl: repoIndexUrl || null,
        pluginUrl: entry.pluginUrl || null,
        installedAtMs: Date.now(),
      });
      saveProfileInstalledPlugins(profileId, list);
      const tombstones = loadProfileInstalledPluginTombstones(profileId);
      if (tombstones[verified.manifest.pluginId]) {
        delete tombstones[verified.manifest.pluginId];
        saveProfileInstalledPluginTombstones(profileId, tombstones);
      }
      ctx.sync?.scheduleAutoPush?.("plugin_install");
      renderPortablePluginsPanel();
      showToast(`Installed & SHA-256 verified "${verified.manifest.name}"`);
    } catch (err) {
      if (errEl) {
        errEl.textContent = `Plugin install blocked: ${err.message}`;
        errEl.hidden = false;
      }
      showBrowserLimitationBanner("browse", err);
    }
  }

  /**
   * Reconciles synced installed portable plugins from peers:
   * - Refreshes Ed25519-verified repos first so pinned plugin URLs & SHA-256 hashes are fresh
   * - Enforces active profile NSFW policy both pre-fetch and post-verification
   * - Strictly verifies SHA-256 digest via Rust WASM before persisting any plugin bundle
   * - Applies LWW uninstall tombstones without triggering echo pushes
   */
  async function reconcileSyncedPortablePlugins(remotePluginsMap, { silent = true } = {}) {
    if (!state.bridge) return { installed: 0, uninstalled: 0, skipped: 0 };
    const profileId = getActiveProfile().profileId;
    const allowNsfw = activeProfileAllowsNsfw();

    // Hydrate any newly synced repos via Ed25519 verification before resolving plugins
    const initialRepos = loadProfilePluginRepos(profileId);
    const needsRefresh = initialRepos.some(
      (r) => r.syncedFromPeer && (!Array.isArray(r.plugins) || r.plugins.length === 0),
    );
    if (needsRefresh) {
      await refreshAllPluginRepos({ silent: true });
    }

    const entries = Object.values(remotePluginsMap || {});
    if (entries.length === 0) return { installed: 0, uninstalled: 0, skipped: 0 };

    const verifiedRepos = loadProfilePluginRepos(profileId);
    const repoUrlSet = new Set(verifiedRepos.map((r) => String(r.indexUrl || "").trim()).filter(Boolean));
    const verifiedEntryByPluginId = new Map();
    for (const r of verifiedRepos) {
      for (const e of r.plugins || []) {
        const pid = e?.manifest?.pluginId;
        if (pid && !verifiedEntryByPluginId.has(pid)) {
          verifiedEntryByPluginId.set(pid, { entry: e, repoIndexUrl: r.indexUrl });
        }
      }
    }

    const localInstalled = loadProfileInstalledPlugins(profileId);
    const installedById = new Map(
      localInstalled.filter((p) => p?.manifest?.pluginId).map((p) => [p.manifest.pluginId, p]),
    );
    const tombstones = loadProfileInstalledPluginTombstones(profileId);
    const client = new SourcePluginClient({
      bridge: state.bridge,
      httpFetch: getPluginFetch(),
    });

    let installedCount = 0;
    let uninstalledCount = 0;
    let skippedCount = 0;
    let changed = false;
    const hex64 = /^[0-9a-f]{64}$/i;

    for (const remote of entries) {
      const pluginId = String(remote?.pluginId || "").trim();
      if (!pluginId) continue;
      const remoteTs = Number(remote.updatedAtMs) || 0;
      const existing = installedById.get(pluginId);
      const localDeletedAt = Number(tombstones[pluginId]) || 0;

      if (remote.deleted) {
        if (remoteTs > localDeletedAt) {
          tombstones[pluginId] = remoteTs;
          changed = true;
        }
        if (existing && remoteTs >= (Number(existing.installedAtMs) || 0)) {
          installedById.delete(pluginId);
          uninstalledCount += 1;
          changed = true;
        }
        continue;
      }

      if (localDeletedAt > remoteTs) {
        skippedCount += 1;
        continue;
      }
      if (localDeletedAt > 0) {
        delete tombstones[pluginId];
        changed = true;
      }
      if (remote.isNsfw && !allowNsfw) {
        skippedCount += 1;
        continue;
      }

      // Trust anchor: prefer Ed25519-verified repo manifest entry, otherwise require HTTPS + 64-hex SHA-256 + synced repo
      const verifiedMatch = verifiedEntryByPluginId.get(pluginId) || null;
      const candidateUrl = verifiedMatch?.entry?.pluginUrl || remote.pluginUrl || "";
      const candidateSha = String(verifiedMatch?.entry?.sha256Hex || remote.sha256Hex || "").trim().toLowerCase();
      const candidateRepoUrl = verifiedMatch?.repoIndexUrl || remote.repoIndexUrl || null;

      if (!verifiedMatch && (!candidateRepoUrl || !repoUrlSet.has(candidateRepoUrl))) {
        skippedCount += 1;
        continue;
      }
      if (!candidateUrl.toLowerCase().startsWith("https://") || !hex64.test(candidateSha)) {
        skippedCount += 1;
        continue;
      }
      if (existing && String(existing.sha256Hex || "").toLowerCase() === candidateSha) {
        continue;
      }

      try {
        const verified = await client.fetchAndVerifyPluginBundle({
          pluginUrl: candidateUrl,
          expectedSha256Hex: candidateSha,
        });
        if (verified.manifest.isNsfw && !allowNsfw) {
          skippedCount += 1;
          continue;
        }
        installedById.set(verified.manifest.pluginId, {
          manifest: verified.manifest,
          sha256Hex: verified.sha256Hex,
          kind: verified.kind,
          bundle: verified.bundle,
          repoIndexUrl: candidateRepoUrl,
          pluginUrl: candidateUrl,
          installedAtMs: remoteTs || Date.now(),
          syncedFromPeer: true,
        });
        installedCount += 1;
        changed = true;
      } catch {
        // Reject tampered SHA-256, unreachable URL, or invalid bundle silently
        skippedCount += 1;
      }
    }

    if (changed) {
      saveProfileInstalledPlugins(profileId, Array.from(installedById.values()));
      saveProfileInstalledPluginTombstones(profileId, tombstones);
      renderPortablePluginsPanel();
    }
    if (installedCount > 0 && silent) {
      showToast(`Auto-installed ${installedCount} verified portable plugin(s)`);
    }
    return { installed: installedCount, uninstalled: uninstalledCount, skipped: skippedCount };
  }

  async function importLocalPluginBundleFile(file) {
    if (!state.bridge || !file) return;
    const errEl = $("plugin-error");
    errEl.hidden = true;
    try {
      const text = await file.text();
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getPluginFetch(),
      });
      const verified = client.verifyPluginBundleJson(text, null);
      if (verified.manifest.isNsfw && !activeProfileAllowsNsfw()) {
        throw new Error(`NSFW plugin '${verified.manifest.name}' is blocked by active profile policy.`);
      }
      const profileId = getActiveProfile().profileId;
      const list = loadProfileInstalledPlugins(profileId).filter(
        (p) => p?.manifest?.pluginId !== verified.manifest.pluginId,
      );
      list.unshift({
        manifest: verified.manifest,
        sha256Hex: verified.sha256Hex,
        kind: verified.kind,
        bundle: verified.bundle,
        authConfig: verified.authConfig || null,
        installedAtMs: Date.now(),
      });
      saveProfileInstalledPlugins(profileId, list);
      renderPortablePluginsPanel();
      showToast(`Imported sandboxed plugin "${verified.manifest.name}"`);
    } catch (err) {
      errEl.textContent = `Invalid .msync-src.json plugin bundle: ${err.message}`;
      errEl.hidden = false;
    }
  }

  function buildWorkFromPluginItem(pluginRec, item) {
    const m = pluginRec.manifest;
    const binding = {
      provider: "msync_plugin",
      pluginId: m.pluginId,
      pluginName: m.name,
      sourceId: computePortableSourceId(m.pluginId, m.lang),
      mangaId: item.id || item.url,
      url: item.url || item.id,
    };
    return {
      workId: `msw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      canonicalTitle: item.title,
      author: item.author || null,
      coverUrl: item.thumbnailUrl || null,
      canonicalTags: Array.from(new Set(item.canonicalTags || [])),
      externalIds: {},
      sourceBindings: [binding],
    };
  }

  let autoLoadedBrowseKey = "";

  async function searchPortablePlugin({ mode = "search", silent = false } = {}) {
    if (!state.bridge) return;
    const pluginId = $("plugin-active-select")?.value || "";
    const rawQuery = ($("plugin-search-query")?.value || "").trim();
    const query = mode === "popular" || mode === "latest" ? "" : rawQuery;
    const errEl = $("plugin-error");
    if (errEl) errEl.hidden = true;
    hideBrowserLimitationBanner("browse");

    if (!pluginId) {
      if (!silent && errEl) {
        errEl.textContent = "Add and install a comic source first.";
        errEl.hidden = false;
      }
      return;
    }
    const pluginRec = getInstalledPluginRecord(pluginId);
    if (!pluginRec) {
      if (!silent && errEl) {
        errEl.textContent = `Source '${pluginId}' is not available in the active profile.`;
        errEl.hidden = false;
      }
      return;
    }

    const grid = $("prov-results");
    if (grid) {
      grid.innerHTML = `<div class="muted" style="grid-column:1/-1; font-size:13px; padding:12px 4px;">Loading ${escapeHtml(pluginRec.manifest.name)}…</div>`;
    }

    try {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: getPluginFetchFor(pluginRec),
      });
      const res =
        mode === "latest"
          ? await client.latest({
              bundle: pluginRec.bundle,
              allowNsfw: activeProfileAllowsNsfw(),
              page: 1,
            })
          : await client.search({
              bundle: pluginRec.bundle,
              allowNsfw: activeProfileAllowsNsfw(),
              query,
              page: 1,
            });
      if (!grid) return;
      grid.innerHTML = "";
      if (!res.items.length) {
        grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No results</h3><p>"${escapeHtml(pluginRec.manifest.name)}" returned 0 matching titles.</p></div>`;
        return;
      }

      for (const item of res.items) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeThumb = sanitizeSafeImageUrl(item.thumbnailUrl);
        card.innerHTML = `
          <div class="work-cover${safeThumb ? " is-loading" : ""}" data-cover-host>
            ${buildCoverInnerHtml({ coverUrl: safeThumb, title: item.title, kicker: pluginRec.manifest.name })}
            <span class="work-badge">${escapeHtml(pluginRec.manifest.name)}</span>
          </div>
          <div class="work-title">${escapeHtml(item.title)}</div>
          <div class="work-sub">${escapeHtml(item.author || (item.canonicalTags || []).slice(0, 3).join(" • ") || pluginRec.manifest.lang.toUpperCase())}</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-plugin-read="1">Read</button>
            <button class="btn btn-sm" data-plugin-add="1">+ Save</button>
          </div>
        `;

        card.querySelector("[data-plugin-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromPluginItem(pluginRec, item);
          const result = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
          setLibrary(result.works);
          renderLibrary();
          if (result.action === "linked") {
            showToast(`Linked "${item.title}" to "${result.target.canonicalTitle}"`);
          } else if (result.action === "suggested") {
            showToast(`Saved "${item.title}" — possible duplicate detected`);
          } else {
            showToast(`Saved "${item.title}" to ${getActiveProfile().displayName}`);
          }
        });

        card.querySelector("[data-plugin-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const work = buildWorkFromPluginItem(pluginRec, item);
          openWorkDetail(work, { autoLoadChapters: true });
        });

        grid.appendChild(card);
      }
      observeLazyCovers(grid);
    } catch (err) {
      if (grid) grid.innerHTML = "";
      if (errEl) {
        errEl.textContent = `Could not load source: ${err.message}`;
        errEl.hidden = false;
      }
      showBrowserLimitationBanner("browse", err);
    }
  }

  function maybeAutoLoadBrowseFeed() {
    if (!state.bridge) return;
    const pluginId = $("plugin-active-select")?.value || "";
    if (!pluginId) return;
    const key = `${getActiveProfile().profileId}:${pluginId}`;
    const grid = $("prov-results");
    if (autoLoadedBrowseKey === key && grid && grid.children.length > 0) return;
    autoLoadedBrowseKey = key;
    document.querySelectorAll("[data-plugin-feed]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.pluginFeed === "popular"));
    });
    searchPortablePlugin({ mode: "popular", silent: true }).catch(() => {});
  }


  function loadWorkFailureStreaks() {
    try {
      if (typeof localStorage === "undefined") return {};
      const raw = localStorage.getItem(WORK_UPDATE_STREAKS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveWorkFailureStreaks(streaks) {
    try {
      if (typeof localStorage === "undefined") return;
      localStorage.setItem(WORK_UPDATE_STREAKS_KEY, JSON.stringify(streaks || {}));
    } catch {
      // ignore storage errors
    }
  }

  function renderChapterUpdateCategoryFilter() {
    const sel = $("home-update-category-select");
    if (!sel) return;
    const active = getActiveProfile?.();
    const cats = active ? loadProfileCategories(active.profileId) : [];
    const current = getChapterUpdateCategoryFilter();
    sel.innerHTML = `<option value="all">All Categories</option>`;
    for (const c of cats || []) {
      const opt = document.createElement("option");
      opt.value = String(c.id);
      opt.textContent = String(c.name || c.id);
      sel.appendChild(opt);
    }
    const exists = current === "all" || (cats || []).some((c) => String(c.id) === current);
    sel.value = exists ? current : "all";
    if (!exists) setChapterUpdateCategoryFilter("all");
  }

  function renderDeadSourceAlerts() {
    const wrap = $("home-update-dead-sources");
    if (!wrap) return;
    const streaks = loadWorkFailureStreaks();
    const works = getLibrary();
    const workById = new Map(works.map((w) => [w.workId, w]));
    const deadEntries = Object.values(streaks)
      .filter((s) => Number(s?.count) >= 2 && workById.has(s.workId))
      .sort((a, b) => (b.count || 0) - (a.count || 0))
      .slice(0, 4);

    if (!deadEntries.length) {
      wrap.hidden = true;
      wrap.innerHTML = "";
      return;
    }

    wrap.hidden = false;
    wrap.innerHTML = `
      <div class="row-between" style="gap:8px;">
        <div style="font-weight:700; font-size:12.5px;">Failing sources detected (${deadEntries.length})</div>
        <button class="btn btn-ghost btn-sm" type="button" data-dead-dismiss-all="1" style="font-size:11px; padding:2px 8px;">Dismiss</button>
      </div>
      ${deadEntries
        .map(
          (entry) => `
          <div class="row-between" style="gap:8px; font-size:12px;">
            <div style="min-width:0; flex:1;">
              <div style="font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(entry.title)}</div>
              <div class="muted" style="font-size:11px;">Failed ${entry.count}× · ${escapeHtml(entry.label)}</div>
            </div>
            <button class="btn btn-primary btn-sm" type="button" data-dead-migrate="${escapeHtml(entry.workId)}">Migrate</button>
          </div>
        `,
        )
        .join("")}
    `;
    wrap.querySelector("[data-dead-dismiss-all]")?.addEventListener("click", () => {
      saveWorkFailureStreaks({});
      renderDeadSourceAlerts();
    });
    for (const btn of wrap.querySelectorAll("[data-dead-migrate]")) {
      btn.addEventListener("click", () => {
        const wid = btn.getAttribute("data-dead-migrate");
        const w = workById.get(wid);
        if (!w) return;
        triggerHaptic("light");
        if (typeof ctx.openWorkDetail === "function") {
          ctx.openWorkDetail(w);
          setTimeout(() => $("btn-detail-migrate")?.click(), 120);
        }
      });
    }
  }

  async function maybeRunScheduledChapterCheck({ wifiBlocked = false } = {}) {
    const intervalHours = getAutoChapterCheckIntervalHours();
    const alertCfg = loadUpdateAlertsConfig();
    const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
    if (
      !shouldRunScheduledChapterCheck({
        intervalHours,
        lastCheckedAtMs: Number(alertCfg?.lastCheckedAtMs) || 0,
        online,
        wifiBlocked,
      })
    ) {
      return false;
    }
    await checkOnlineChapterUpdates({ silent: true, maxWorks: 50 });
    return true;
  }

  /**
   * Checks online-bound library titles (Portable Plugins / Suwayomi / Komga / Android APK) for newer chapters,
   * records newly discovered unread chapters in profile progress so Home -> Updates reflects them,
   * and optionally dispatches an opt-in browser Notification.
   */
  async function checkOnlineChapterUpdates({ silent = false, maxWorks = 50, onlyWorkIds = null } = {}) {
    if (!state.bridge) return { checked: 0, newChapters: 0, updatedTitles: [], failures: [] };
    if (chapterUpdateInFlight) {
      if (!silent) showToast("Chapter update check is already running…");
      return { checked: 0, newChapters: 0, updatedTitles: [], failures: [] };
    }
    const profileId = getActiveProfile().profileId;
    const works = getLibrary();
    const filterSet = Array.isArray(onlyWorkIds) && onlyWorkIds.length ? new Set(onlyWorkIds) : null;
    if (filterSet) {
      updateBreaker.reset();
    }

    const progressMap = loadProfileProgress(profileId);
    const installedPlugins = getInstalledPluginsList(profileId);
    const installedApkSources = ctx.apkExt?.getInstalledApkSources?.() || [];
    const providerConfig = loadProviderConfig();
    const skipCompleted = isSmartUpdateSkipCompletedEnabled();
    const categoryId = getChapterUpdateCategoryFilter();

    const { candidates, skippedCompletedCount, skippedCategoryCount } = selectChapterUpdateCandidates({
      works,
      installedPlugins,
      installedApkSources,
      providerConfig,
      progressMap,
      skipCompleted,
      categoryId,
      onlyWorkIds,
      maxWorks,
    });

    if (candidates.length === 0) {
      if (!silent) {
        showToast(
          skippedCompletedCount > 0
            ? `All ${skippedCompletedCount} completed title(s) skipped by Smart Update.`
            : skippedCategoryCount > 0
              ? "No active online titles in this category — switch category filter to All."
              : "No active online sources found — use Restore / Migrate Sources first.",
        );
      }
      return { checked: 0, newChapters: 0, updatedTitles: [], failures: [] };
    }

    chapterUpdateInFlight = true;
    chapterUpdateCancelled = false;
    const progWrap = $("home-update-progress-wrap");
    const progFill = $("home-update-progress-fill");
    const progLabel = $("home-update-progress-label");
    const showProgress = !silent && Boolean(progWrap);
    const updateProgressUi = (doneCount, currentTitle = "") => {
      if (!showProgress) return;
      progWrap.hidden = false;
      const pct = Math.max(4, Math.min(100, Math.round((doneCount / candidates.length) * 100)));
      if (progFill) progFill.style.width = `${pct}%`;
      if (progLabel) {
        progLabel.textContent = currentTitle
          ? `Checking ${doneCount} / ${candidates.length} · ${currentTitle}`
          : `Checking ${doneCount} / ${candidates.length} title(s)…`;
      }
    };
    updateProgressUi(0, candidates[0]?.work?.canonicalTitle || "");

    const dlPrefs = ctx.downloads?.getDownloadPrefs?.(profileId);
    const autoDownload = Boolean(dlPrefs?.autoDownloadNewChapters);
    const rawHttp = getRuntimeHttpFetch();
    let checked = 0;
    let processed = 0;
    let newChapters = 0;
    const autoDownloadQueue = [];
    const updatedTitles = [];
    const succeededWorkIds = [];
    const failures = [];
    let skippedByBreaker = 0;

    const processCandidate = async ({ work, binding, resolvedType }) => {
      if (chapterUpdateCancelled) return;
      const sourceKey = String(binding.pluginId || binding.sourceId || binding.provider || "source");
      if (!updateBreaker.canAttempt(sourceKey)) {
        skippedByBreaker += 1;
        failures.push({
          workId: work.workId,
          title: work.canonicalTitle,
          sourceKey,
          kind: "circuit_open",
          label: "Paused (Circuit Open)",
        });
        processed += 1;
        updateProgressUi(processed, work.canonicalTitle);
        return;
      }
      try {
        const { type: cfgType, baseUrl, authHeader } = getProviderRuntimeConfig(binding);
        const type = resolvedType || cfgType;
        let pluginRec = null;
        let chapters = [];
        if (type === "msync_creator") {
          const slugOrId = binding.slug || binding.seriesId || binding.mangaId || binding.url;
          if (!slugOrId) return;
          chapters = await ctx.creators.fetchCreatorChapters(slugOrId, binding.baseUrl || baseUrl);
        } else if (type === "android_apk") {
          const mangaUrl = binding.mangaId || binding.url;
          if (!mangaUrl || !binding.sourceId || !ctx.apkExt?.fetchApkChapters) return;
          chapters = await ctx.apkExt.fetchApkChapters(binding.sourceId, mangaUrl, work.canonicalTitle);
        } else if (type === "msync_plugin") {
          pluginRec = getInstalledPluginRecord(binding.pluginId);
          if (!pluginRec) return;
          const mangaId = binding.mangaId || binding.url;
          if (!mangaId) return;
          chapters = await new SourcePluginClient({
            bridge: state.bridge,
            httpFetch: getPluginFetchFor(pluginRec),
          }).chapters({
            bundle: pluginRec.bundle,
            allowNsfw: activeProfileAllowsNsfw(),
            mangaId,
          });
        } else if (type === "komga" && baseUrl) {
          const seriesId = binding.seriesId || binding.url;
          if (!seriesId) return;
          chapters = await new KomgaProvider({ baseUrl, authHeader, httpFetch: rawHttp }).listBooks(seriesId);
        } else if (type === "suwayomi" && baseUrl) {
          const mangaId =
            binding.mangaId ||
            (typeof binding.url === "string" && binding.url.match(/\/manga\/(\d+)/)?.[1]) ||
            null;
          if (!mangaId) return;
          chapters = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch: rawHttp }).listChapters(mangaId);
        } else {
          return;
        }
        updateBreaker.recordSuccess(sourceKey);
        checked += 1;

        let addedForWork = 0;
        const mSource = Number(binding.sourceId) || 0;
        const mUrl = String(binding.url || binding.mangaId || binding.seriesId || "");
        const now = Date.now();
        for (const ch of chapters.slice(0, 25)) {
          const chUrl = String(ch.url || ch.id || ch.bookId || ch.chapterIndex || "");
          const chName = String(ch.name || `Ch. ${ch.chapterNumber ?? "?"}`);
          const key = mUrl ? `${mSource}|${mUrl}|${chUrl || chName}` : `${work.canonicalTitle} — ${chName}`;
          if (progressMap[key]) continue;
          progressMap[key] = {
            page: 0,
            total: Number(ch.pageCount) || 0,
            read: Boolean(ch.read),
            bookmark: false,
            workId: work.workId,
            mangaUrl: mUrl,
            mangaSource: mSource,
            mangaTitle: work.canonicalTitle,
            manga: { source: mSource, url: mUrl },
            chapterUrl: chUrl,
            chapterName: chName,
            chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : undefined,
            updatedAt: now,
          };
          addedForWork += 1;
          newChapters += 1;
          if (autoDownload && !ch.read && autoDownloadQueue.length < 30) {
            autoDownloadQueue.push({
              providerType: type,
              baseUrl,
              authHeader,
              pluginBundle: pluginRec ? pluginRec.bundle : null,
              sourceId: type === "android_apk" ? String(binding.sourceId) : null,
              seriesTitle: work.canonicalTitle,
              chapter: ch,
            });
          }
        }
        if (addedForWork > 0) {
          updatedTitles.push({ title: work.canonicalTitle, count: addedForWork });
        }
        succeededWorkIds.push(work.workId);
      } catch (err) {
        const diag = updateBreaker.recordFailure(sourceKey, err);
        failures.push({
          workId: work.workId,
          title: work.canonicalTitle,
          sourceKey,
          kind: diag.kind,
          label: diag.tripped ? `${diag.label} · Breaker tripped` : diag.label,
        });
      } finally {
        processed += 1;
        updateProgressUi(processed, work.canonicalTitle);
      }
    };

    try {
      // Bounded concurrency (3 workers) speeds up large library checks without tripping source rate limits.
      const CONCURRENCY = 3;
      let cursor = 0;
      const worker = async () => {
        while (!chapterUpdateCancelled && cursor < candidates.length) {
          const idx = cursor;
          cursor += 1;
          await processCandidate(candidates[idx]);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()));
    } finally {
      chapterUpdateInFlight = false;
      if (progWrap) progWrap.hidden = true;
    }

    lastFailedUpdateWorkIds = failures.map((f) => f.workId);
    const updatedStreaks = updateWorkFailureStreaks(loadWorkFailureStreaks(), {
      succeededWorkIds,
      failedEntries: failures,
    });
    saveWorkFailureStreaks(updatedStreaks);
    renderDeadSourceAlerts();

    const diagBanner = $("home-update-diagnostics");
    const diagText = $("home-update-diagnostics-text");
    if (diagBanner && diagText) {
      if (failures.length > 0) {
        const countsByLabel = new Map();
        for (const f of failures) {
          countsByLabel.set(f.label, (countsByLabel.get(f.label) || 0) + 1);
        }
        const breakdown = Array.from(countsByLabel.entries())
          .map(([lbl, n]) => `${n} ${lbl}`)
          .join(" · ");
        diagText.textContent = `${failures.length} update check(s) failed (${breakdown})${
          skippedByBreaker > 0 ? ` · ${skippedByBreaker} paused` : ""
        }`;
        diagBanner.hidden = false;
      } else {
        diagBanner.hidden = true;
      }
    }

    const alertCfg = loadUpdateAlertsConfig();
    saveUpdateAlertsConfig({ ...alertCfg, lastCheckedAtMs: Date.now() });

    if (newChapters > 0) {
      saveProfileProgress(profileId, progressMap);
      if (state.activeView === "library") renderLibrary();
      else state.libraryDirty = true;
      ctx.renderHome?.();
      if (autoDownloadQueue.length > 0) {
        ctx.downloads?.enqueueBulkChapters?.(autoDownloadQueue);
      }
      const summary = `${newChapters} new chapter(s) across ${updatedTitles.length} title(s)${
        autoDownloadQueue.length > 0 ? ` · auto-downloading ${autoDownloadQueue.length}` : ""
      }`;
      triggerHaptic("confirm");
      showToast(summary);
      if (alertCfg.enabled) {
        const body = updatedTitles
          .slice(0, 3)
          .map((u) => `${u.title} (+${u.count})`)
          .join(", ");
        const sentNative = ctx.showNativeNotification?.(
          "updates",
          2001,
          "Komikumo · New Chapters Available",
          body,
        );
        if (
          !sentNative &&
          typeof Notification !== "undefined" &&
          Notification.permission === "granted"
        ) {
          try {
            new Notification("Komikumo · New Chapters Available", {
              body,
              icon: "./icon.svg",
            });
          } catch {
            // ignore notification error
          }
        }
      }
    } else if (!silent) {
      triggerHaptic(failures.length > 0 ? "reject" : "confirm");
      const skipSuffix = skippedCompletedCount > 0 ? ` · ${skippedCompletedCount} completed skipped` : "";
      showToast(
        chapterUpdateCancelled
          ? `Stopped after checking ${checked} title(s)`
          : failures.length > 0
            ? `Checked ${checked} title(s) · ${failures.length} failed`
            : `Checked ${checked} title(s) — up to date${skipSuffix}`,
      );
    }
    return { checked, newChapters, updatedTitles, failures, skippedCompletedCount };
  }

  async function retryFailedChapterUpdates() {
    if (!lastFailedUpdateWorkIds.length) {
      showToast("No failed updates to retry.");
      return;
    }
    return checkOnlineChapterUpdates({
      silent: false,
      maxWorks: Math.max(12, lastFailedUpdateWorkIds.length),
      onlyWorkIds: [...lastFailedUpdateWorkIds],
    });
  }

  async function bulkDownloadWorksUnread(selectedWorks = [], { maxPerWork = 5 } = {}) {
    if (!state.bridge || !Array.isArray(selectedWorks) || !selectedWorks.length) return 0;
    const profileId = getActiveProfile().profileId;
    const progressMap = loadProfileProgress(profileId);
    const rawHttp = getRuntimeHttpFetch();
    const toQueue = [];

    for (const work of selectedWorks.slice(0, 10)) {
      const binding = (work.sourceBindings || []).find(
        (b) =>
          b.provider === "msync_plugin" ||
          b.provider === "suwayomi" ||
          b.provider === "komga" ||
          b.provider === "msync_creator" ||
          b.provider === "android_apk",
      );
      if (!binding) continue;
      try {
        const { type, baseUrl, authHeader } = getProviderRuntimeConfig(binding);
        let pluginRec = null;
        let chapters = [];
        if (type === "msync_creator") {
          const slugOrId = binding.slug || binding.seriesId || binding.mangaId || binding.url;
          if (!slugOrId) continue;
          chapters = await ctx.creators.fetchCreatorChapters(slugOrId, binding.baseUrl || baseUrl);
        } else if (type === "android_apk" && binding.sourceId) {
          chapters = await ctx.apkExt.fetchApkChapters(binding.sourceId, binding.mangaId || binding.url, work.canonicalTitle);
        } else if (type === "msync_plugin") {
          pluginRec = getInstalledPluginRecord(binding.pluginId);
          if (!pluginRec) continue;
          chapters = await new SourcePluginClient({
            bridge: state.bridge,
            httpFetch: getPluginFetchFor(pluginRec),
          }).chapters({
            bundle: pluginRec.bundle,
            allowNsfw: activeProfileAllowsNsfw(),
            mangaId: binding.mangaId || binding.url,
          });
        } else if (type === "komga" && baseUrl) {
          chapters = await new KomgaProvider({ baseUrl, authHeader, httpFetch: rawHttp }).listBooks(binding.seriesId || binding.url);
        } else if (type === "suwayomi" && baseUrl) {
          const mangaId = binding.mangaId || (typeof binding.url === "string" && binding.url.match(/\/manga\/(\d+)/)?.[1]) || null;
          if (!mangaId) continue;
          chapters = await new SuwayomiProvider({ baseUrl, authHeader, httpFetch: rawHttp }).listChapters(mangaId);
        }
        const mSource = Number(binding.sourceId) || 0;
        const mUrl = String(binding.url || binding.mangaId || binding.seriesId || "");
        const unread = chapters.filter((ch) => {
          const chUrl = String(ch.url || ch.id || ch.bookId || ch.chapterIndex || "");
          const chName = String(ch.name || `Ch. ${ch.chapterNumber ?? "?"}`);
          const key = mUrl ? `${mSource}|${mUrl}|${chUrl || chName}` : `${work.canonicalTitle} — ${chName}`;
          const saved = progressMap[key];
          return !(saved?.read || ch.read);
        });
        for (const ch of unread.slice(0, maxPerWork)) {
          toQueue.push({
            providerType: type,
            baseUrl,
            authHeader,
            pluginBundle: pluginRec ? pluginRec.bundle : null,
            sourceId: type === "android_apk" ? String(binding.sourceId) : null,
            seriesTitle: work.canonicalTitle,
            chapter: ch,
          });
        }
      } catch {
        // skip unreachable source during bulk download
      }
    }

    if (toQueue.length > 0) {
      ctx.downloads?.enqueueBulkChapters?.(toQueue);
    } else {
      showToast("No unread online chapters found to download for selected titles.");
    }
    return toQueue.length;
  }

  function getInstalledPluginsList(profileId = getActiveProfile().profileId) {
    return loadProfileInstalledPlugins(profileId);
  }

  let activeAuthPluginRec = null;

  function syncPluginAuthFormFields(authType) {
    const t = String(authType || "webview_cookie");
    if ($("plugin-auth-cookie-wrap")) $("plugin-auth-cookie-wrap").hidden = t !== "webview_cookie";
    if ($("plugin-auth-bearer-wrap")) $("plugin-auth-bearer-wrap").hidden = t !== "bearer_token";
    if ($("plugin-auth-basic-wrap")) $("plugin-auth-basic-wrap").hidden = t !== "basic_auth";
  }

  function openPluginAuthModal(pluginRec) {
    const modal = $("modal-plugin-auth");
    if (!modal || !pluginRec?.manifest?.pluginId) return;
    activeAuthPluginRec = pluginRec;
    const m = pluginRec.manifest;
    const profileId = getActiveProfile().profileId;
    const existing = loadProfilePluginAuth(profileId)[m.pluginId] || null;
    const authCfg = pluginRec.authConfig || null;

    if ($("plugin-auth-title")) $("plugin-auth-title").textContent = `${m.name} · Source Login`;
    if ($("plugin-auth-subtitle")) {
      $("plugin-auth-subtitle").textContent = `Allowed hosts: ${(m.allowedHosts || []).join(", ") || "—"}`;
    }

    const loginUrl =
      authCfg?.loginUrl ||
      (typeof pluginRec.bundle?.baseUrl === "string" && pluginRec.bundle.baseUrl.startsWith("https://")
        ? pluginRec.bundle.baseUrl
        : null);
    const linkRow = $("plugin-auth-login-link-row");
    const linkEl = $("btn-plugin-auth-open-site");
    if (linkRow && linkEl) {
      if (loginUrl) {
        linkEl.href = loginUrl;
        linkRow.hidden = false;
      } else {
        linkRow.hidden = true;
      }
    }

    const activeType = existing?.type || authCfg?.type || "webview_cookie";
    if ($("plugin-auth-type")) $("plugin-auth-type").value = activeType;
    if ($("plugin-auth-cookie")) $("plugin-auth-cookie").value = existing?.cookie || "";
    if ($("plugin-auth-token")) $("plugin-auth-token").value = existing?.token || "";
    if ($("plugin-auth-header")) {
      $("plugin-auth-header").value = existing?.headerName || authCfg?.headerName || "";
    }
    if ($("plugin-auth-user")) $("plugin-auth-user").value = existing?.username || "";
    if ($("plugin-auth-pass")) $("plugin-auth-pass").value = existing?.password || "";
    if ($("btn-clear-plugin-auth")) $("btn-clear-plugin-auth").hidden = !existing;

    syncPluginAuthFormFields(activeType);
    modal.classList.add("open");
  }

  function bindPluginAuthEvents() {
    $("btn-close-plugin-auth")?.addEventListener("click", () => {
      $("modal-plugin-auth")?.classList.remove("open");
    });
    $("modal-plugin-auth")?.addEventListener("click", (ev) => {
      if (ev.target === $("modal-plugin-auth")) {
        $("modal-plugin-auth").classList.remove("open");
      }
    });
    $("plugin-auth-type")?.addEventListener("change", (ev) => {
      syncPluginAuthFormFields(ev.target.value);
    });
    $("btn-save-plugin-auth")?.addEventListener("click", () => {
      if (!activeAuthPluginRec?.manifest?.pluginId) return;
      const pluginId = activeAuthPluginRec.manifest.pluginId;
      const type = $("plugin-auth-type")?.value || "webview_cookie";
      const entry = {
        type,
        cookie: ($("plugin-auth-cookie")?.value || "").trim(),
        token: ($("plugin-auth-token")?.value || "").trim(),
        headerName: ($("plugin-auth-header")?.value || "").trim(),
        username: ($("plugin-auth-user")?.value || "").trim(),
        password: $("plugin-auth-pass")?.value || "",
        updatedAtMs: Date.now(),
      };
      const hasSecret =
        (type === "webview_cookie" && entry.cookie) ||
        (type === "bearer_token" && entry.token) ||
        (type === "basic_auth" && (entry.username || entry.password));
      if (!hasSecret) {
        showToast("Enter your session cookie, token, or credentials first.");
        return;
      }
      const profileId = getActiveProfile().profileId;
      const map = loadProfilePluginAuth(profileId);
      map[pluginId] = entry;
      saveProfilePluginAuth(profileId, map);
      $("modal-plugin-auth")?.classList.remove("open");
      renderPortablePluginsPanel();
      showToast(`Saved local login for "${activeAuthPluginRec.manifest.name}"`);
    });
    $("btn-clear-plugin-auth")?.addEventListener("click", () => {
      if (!activeAuthPluginRec?.manifest?.pluginId) return;
      const pluginId = activeAuthPluginRec.manifest.pluginId;
      const profileId = getActiveProfile().profileId;
      const map = loadProfilePluginAuth(profileId);
      delete map[pluginId];
      saveProfilePluginAuth(profileId, map);
      $("modal-plugin-auth")?.classList.remove("open");
      renderPortablePluginsPanel();
      showToast(`Signed out of "${activeAuthPluginRec.manifest.name}"`);
    });

    const smartToggleBtn = $("btn-home-smart-update-toggle");
    const syncSmartToggleUi = () => {
      if (!smartToggleBtn) return;
      const on = isSmartUpdateSkipCompletedEnabled();
      smartToggleBtn.classList.toggle("selected", on);
      smartToggleBtn.textContent = on ? "Smart: Skip Done" : "Check All";
    };
    syncSmartToggleUi();
    smartToggleBtn?.addEventListener("click", () => {
      const next = !isSmartUpdateSkipCompletedEnabled();
      setSmartUpdateSkipCompletedEnabled(next);
      syncSmartToggleUi();
      triggerHaptic("tick");
      showToast(next ? "Smart Update: skipping completed titles" : "Smart Update off: checking all titles");
    });

    const catSel = $("home-update-category-select");
    renderChapterUpdateCategoryFilter();
    catSel?.addEventListener("change", (ev) => {
      const val = String(ev.target.value || "all");
      setChapterUpdateCategoryFilter(val);
      triggerHaptic("tick");
    });

    const autoBtn = $("btn-home-auto-update-toggle");
    const syncAutoToggleUi = () => {
      if (!autoBtn) return;
      const hrs = getAutoChapterCheckIntervalHours();
      autoBtn.classList.toggle("selected", hrs > 0);
      autoBtn.textContent = hrs > 0 ? `Auto: ${hrs}h` : "Auto: Off";
    };
    syncAutoToggleUi();
    autoBtn?.addEventListener("click", () => {
      const cur = getAutoChapterCheckIntervalHours();
      const next = cur === 0 ? 12 : cur === 12 ? 24 : 0;
      setAutoChapterCheckIntervalHours(next);
      syncAutoToggleUi();
      triggerHaptic("tick");
      showToast(
        next > 0
          ? `Auto-check enabled: checks new chapters every ${next}h on open`
          : "Auto chapter check turned off",
      );
    });

    renderDeadSourceAlerts();

    $("btn-home-update-cancel")?.addEventListener("click", () => {
      chapterUpdateCancelled = true;
      triggerHaptic("tick");
      if ($("home-update-progress-label")) {
        $("home-update-progress-label").textContent = "Stopping…";
      }
    });
  }

  async function handleAddRepoDeepLink(indexUrl, signingKeyHex = null) {
    const cleanUrl = String(indexUrl || "").trim();
    if (!cleanUrl) return;
    switchView("sources");
    if ($("plugin-repo-url")) $("plugin-repo-url").value = cleanUrl;
    if ($("plugin-repo-key") && signingKeyHex) {
      $("plugin-repo-key").value = String(signingKeyHex).trim();
    }
    await addSignedPluginRepo();
  }

  return {
    syncProviderFormUi,
    hydrateProviderForm,
    hydrateRelayForm,
    saveRelayConfigFromForm,
    testCorsRelay,
    getProviderRuntimeConfig,
    resolvePageUrlsForReader,
    openOnlineChapter,
    loadWorkOnlineChapters,
    listSuwayomiSources,
    buildWorkFromProviderItem,
    searchProvider,
    activeProfileAllowsNsfw,
    getInstalledPluginRecord,
    renderPortablePluginsPanel,
    addSignedPluginRepo,
    refreshAllPluginRepos,
    installPluginFromRepoEntry,
    reconcileSyncedPortablePlugins,
    importLocalPluginBundleFile,
    buildWorkFromPluginItem,
    searchPortablePlugin,
    maybeAutoLoadBrowseFeed,
    checkOnlineChapterUpdates,
    retryFailedChapterUpdates,
    renderChapterUpdateCategoryFilter,
    renderDeadSourceAlerts,
    maybeRunScheduledChapterCheck,
    bulkDownloadWorksUnread,
    getInstalledPluginsList,
    getPluginFetchFor,
    openPluginAuthModal,
    bindPluginAuthEvents,
    handleAddRepoDeepLink,
  };
}
