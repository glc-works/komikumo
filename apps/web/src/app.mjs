import {
  ProfileSessionController,
  computeGridWindow,
} from "../../../packages/core-ts/src/index.mjs";
import { loadMsyncWasm, unwrapEnvelope } from "./wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
} from "./readerPrefs.mjs";
import {
  getOrCreateDeviceId,
  loadTheme,
  saveTheme,
  loadStartTab,
  saveStartTab,
  loadOnboardingSeen,
  saveOnboardingSeen,
  loadRegistry,
  saveRegistry,
  loadProfileLibrary,
  saveProfileLibrary,
  loadProfileProgress,
  saveProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  loadProfileRecentSearches,
  saveProfileRecentSearches,
  loadProfileInstalledPlugins,
  loadProfileCategories,
  loadProfileTracks,
  loadUpdateAlertsConfig,
  saveUpdateAlertsConfig,
  loadLanguage,
  saveLanguage,
  loadProviderConfig,
  saveProviderConfig,
  loadGridColumns,
  saveGridColumns,
  loadBiometricLockEnabled,
  saveBiometricLockEnabled,
} from "./store.mjs";
import { applyTranslationsToDocument, t } from "./i18n.mjs";
import {
  VIEW_TITLES,
  bindingKey,
  bytesToBase64,
  detectDeviceDownloadRecommendation,
  escapeHtml,
  getAndroidDistributionFlavor,
  getOnlineProviderBinding,
  isAndroidBiometricAvailable,
  isApkExtensionsSupported,
  isNativeAndroidRuntime,
  isNativeAppRuntime,
  requestAndroidBiometricAuth,
  sanitizeSafeImageUrl,
  setApkExtensionsOptedIn,
} from "./modules/runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./modules/coverLoader.mjs";
import { createReaderManager } from "./modules/readerManager.mjs";
import { createSyncManager } from "./modules/syncManager.mjs";
import { createPluginsManager } from "./modules/pluginsManager.mjs";
import { createDownloadManager } from "./modules/downloadManager.mjs";
import { createSocialManager } from "./modules/socialManager.mjs";
import { createTrackersManager } from "./modules/trackersManager.mjs";
import { createApkExtensionsManager } from "./modules/apkExtensionsManager.mjs";
import { createCreatorsManager } from "./modules/creatorsManager.mjs";
import { createBackupManager } from "./modules/backupManager.mjs";
import { createMigrationManager } from "./modules/migrationManager.mjs";

const initialStartTab = loadStartTab();

const VALID_THEMES = {
  charcoal: { meta: "#0f1116", light: false },
  amoled: { meta: "#000000", light: false },
  paper: { meta: "#f5f6f8", light: true },
  catppuccin: { meta: "#1e1e2e", light: false },
  nord: { meta: "#2e3440", light: false },
  tokyonight: { meta: "#1a1b26", light: false },
};

const state = {
  bridge: null,
  session: null,
  deviceId: getOrCreateDeviceId(),
  activeView: initialStartTab,
  previousView: initialStartTab,
  homeActivityTab: "updates",
  browseTab: "online",
  searchScope: "all",
  searchQuery: "",
  statusFilter: "all",
  selectedCategory: "",
  libraryLayout: "compact",
  gridColumns: loadGridColumns(),
  sortBy: "title",
  incognitoMode: false,
  selectedWorkId: null,
  selectionMode: false,
  selectedWorkIds: new Set(),
  selectedTags: new Set(),
  pendingTachibk: null,
  pinBuffer: "",
  detailWorkId: null,
  detailWork: null,
  anchorCatalog: null,
  reader: {
    title: "",
    mode: "webtoon",
    pageIndex: 0,
    urls: [],
    meta: null,
    looseFiles: null,
    chapterQueue: null,
    chapterQueueIndex: -1,
    preloadedNext: null,
    prefs: normalizeReaderPrefs(),
  },
};

const $ = (id) => document.getElementById(id);

function showToast(message) {
  const el = $("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => el.classList.remove("show"), 2800);
}

function applyTheme(theme) {
  const normalized = VALID_THEMES[theme] ? theme : "charcoal";
  const cfg = VALID_THEMES[normalized];
  if (normalized === "charcoal") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", normalized);
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", cfg.meta);
  }
  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.themePick === normalized));
  });
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setThemeMode?.(cfg.light);
  } catch {
    // ignore outside native Android
  }
  saveTheme(normalized);
}

function applyGridColumns(cols) {
  const n = Number(cols);
  state.gridColumns = Number.isFinite(n) && n >= 2 && n <= 8 ? Math.trunc(n) : 0;
  saveGridColumns(state.gridColumns);
  const grid = $("library-grid");
  if (grid) {
    if (state.gridColumns >= 2) {
      grid.classList.add("custom-cols");
      grid.style.setProperty("--lib-cols", String(state.gridColumns));
    } else {
      grid.classList.remove("custom-cols");
      grid.style.removeProperty("--lib-cols");
    }
  }
  if ($("library-cols-range")) {
    $("library-cols-range").value = String(state.gridColumns >= 2 ? state.gridColumns : 1);
  }
  if ($("library-cols-val")) {
    $("library-cols-val").textContent = state.gridColumns >= 2 ? `${state.gridColumns} cols` : "Auto";
  }
}

function setIncognitoMode(enabled) {
  state.incognitoMode = Boolean(enabled);
  if ($("btn-incognito-pill")) $("btn-incognito-pill").hidden = !state.incognitoMode;
  if ($("account-incognito-badge")) {
    $("account-incognito-badge").textContent = state.incognitoMode ? "On" : "Off";
  }
  try {
    if (state.incognitoMode) {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(true);
    } else if (!state.session?.getActiveProfile?.()?.isPrivate) {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(false);
    }
  } catch {
    // ignore outside native Android
  }
}

function getLocalizedViewTitle(viewId) {
  const lang = loadLanguage();
  const keyMap = {
    home: "navHome",
    library: "navLibrary",
    browse: "navBrowse",
    search: "navSearch",
  };
  return keyMap[viewId] ? t(keyMap[viewId], lang) : VIEW_TITLES[viewId] || "MSync";
}

function applyLanguage(lang) {
  const normalized = applyTranslationsToDocument(lang);
  saveLanguage(normalized);
  const titleEl = $("topbar-title");
  if (titleEl) titleEl.textContent = getLocalizedViewTitle(state.activeView);
}

function syncStartTabControls() {
  const startTab = loadStartTab();
  document.querySelectorAll("[data-start-tab]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.startTab === startTab));
  });
}

function setAccountSubPane(subPane = "main") {
  const lang = loadLanguage();
  const panes = {
    main: { el: $("account-pane-main"), title: t("accountTitle", lang) },
    sync: { el: $("account-pane-sync"), title: t("accountCloudSync", lang) },
    vault: { el: $("account-pane-vault"), title: t("accountProfiles", lang) },
    backup: { el: $("account-pane-backup"), title: t("accountBackup", lang) },
  };
  const target = panes[subPane] ? subPane : "main";
  for (const [key, cfg] of Object.entries(panes)) {
    if (cfg.el) cfg.el.hidden = key !== target;
  }
  const titleEl = $("account-sheet-title");
  if (titleEl) titleEl.textContent = panes[target].title;
  const backBtn = $("btn-account-back");
  if (backBtn) backBtn.hidden = target === "main";
  if (target === "sync") {
    void appCtx.sync?.renderDiagnosticsPanel?.();
  } else if (target === "backup") {
    void appCtx.backups?.renderAutoBackupPanel?.();
  } else if (target === "vault") {
    const bioAvailable = isAndroidBiometricAvailable();
    if ($("vault-biometric-card")) $("vault-biometric-card").hidden = !bioAvailable;
    if ($("biometric-lock-toggle")) $("biometric-lock-toggle").checked = loadBiometricLockEnabled();
  }
}

function openAccountSheet(subPane = "main") {
  renderStatusFooter();
  syncStartTabControls();
  setAccountSubPane(subPane);
  $("modal-account")?.classList.add("open");
}

function closeAccountSheet() {
  $("modal-account")?.classList.remove("open");
}

function openDownloadsModal() {
  const modal = $("modal-downloads");
  if (!modal) return;
  const rec = detectDeviceDownloadRecommendation();
  const targetPlatform =
    rec.os === "android"
      ? "android"
      : rec.os === "windows" || rec.os === "macos" || rec.os === "linux" || rec.os === "desktop"
        ? "desktop"
        : "web";
  modal.querySelectorAll("[data-download-platform]").forEach((row) => {
    const plat = row.dataset.downloadPlatform;
    const isRec = plat === targetPlatform;
    row.classList.toggle("active", isRec);
    const badge = row.querySelector("[data-rec-badge]");
    if (badge) badge.hidden = !isRec;
  });
  const noteEl = $("downloads-recommended-note");
  if (noteEl) {
    noteEl.innerHTML = `Detected <strong>${escapeHtml(rec.osLabel)}</strong> — ${escapeHtml(rec.note)} · <a href="./privacy.html" target="_blank" rel="noopener">Privacy Policy</a>`;
  }
  modal.classList.add("open");
}

function switchView(rawViewId) {
  // Backward-compatible aliases so existing sync/reader/migrate callers keep working seamlessly.
  if (rawViewId === "vault") {
    openAccountSheet("sync");
    return;
  }
  if (rawViewId === "migrate") {
    openAccountSheet("backup");
    return;
  }
  const viewId = rawViewId === "sources" ? "browse" : rawViewId;
  if (viewId === "reader") {
    if (state.activeView !== "reader") {
      state.previousView = state.activeView;
    }
    document.body.classList.add("immersive-reader");
    setNativeKeepScreenOn(true);
    setNativeVolumeKeysEnabled(Boolean(state.reader?.prefs?.volumeKeysTurnPages));
  } else {
    document.body.classList.remove("immersive-reader");
    document.body.classList.remove("reader-chrome-hidden");
    setNativeKeepScreenOn(false);
    setNativeImmersiveMode(false);
    setNativeVolumeKeysEnabled(false);
  }

  state.activeView = viewId;
  if (viewId !== "library" && state.selectionMode) {
    state.selectionMode = false;
    state.selectedWorkIds.clear();
  }
  if ($("library-bulk-bar")) {
    $("library-bulk-bar").hidden = !(state.selectionMode && viewId === "library");
  }
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewId}`));
  const activeViewEl = $(`view-${viewId}`);
  if (activeViewEl) {
    requestAnimationFrame(() => observeLazyCovers(activeViewEl));
  }
  document.querySelectorAll("[data-view]").forEach((btn) => {
    if (btn.dataset.view === viewId) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  });

  const titleEl = $("topbar-title");
  if (titleEl) titleEl.textContent = getLocalizedViewTitle(viewId);
  const tools = $("library-topbar-tools");
  if (tools) tools.hidden = viewId !== "library";

  renderTopbarSubtitle();
  if (viewId === "home") renderHome();
  else if (viewId === "search") renderSearchView();
  else if (viewId === "browse") {
    renderBrowseSummary();
    if (typeof appCtx !== "undefined") appCtx?.plugins?.maybeAutoLoadBrowseFeed?.();
  }
}

function getActiveProfile() {
  return state.session ? state.session.activeProfile : { profileId: "default", displayName: "Main", authPolicy: "NONE" };
}

function getLibrary() {
  return loadProfileLibrary(getActiveProfile().profileId);
}

function setLibrary(works) {
  saveProfileLibrary(getActiveProfile().profileId, works);
  appCtx?.sync?.scheduleAutoPush?.("library");
}

function setProgress(profileId, progressMap) {
  saveProfileProgress(profileId, progressMap);
  appCtx?.sync?.scheduleAutoPush?.("progress");
}

function renderTopbarSubtitle() {
  const el = $("topbar-subtitle");
  if (!el) return;
  let text = "";
  if (state.activeView === "library") {
    const count = getLibrary().length;
    text = count > 0 ? String(count) : "";
  } else if (state.activeView === "reader" && state.reader.urls.length) {
    text = `${state.reader.pageIndex + 1} / ${state.reader.urls.length}`;
  }
  el.textContent = text;
  el.hidden = !text;
}

function isSyncConfiguredForProfile(profileId) {
  const syncCfg = loadProfileSyncConfig(profileId);
  return Boolean(
    ((syncCfg?.backend === "glc_drive" || syncCfg?.backend === "glc") &&
      (syncCfg.glcAccessToken || syncCfg.password || syncCfg.baseUrl)) ||
      (syncCfg?.backend === "webdav" && syncCfg.baseUrl) ||
      (syncCfg?.backend === "s3" && (syncCfg.s3Bucket || syncCfg.baseUrl)),
  );
}

function renderProfileHeader() {
  const active = getActiveProfile();
  const ns = state.session ? `${state.session.activeSyncDevicesPrefix}/` : "devices/";
  const isConfigured = isSyncConfiguredForProfile(active.profileId);
  const syncCfg = loadProfileSyncConfig(active.profileId);
  const initial = (active.displayName || "M").trim().charAt(0).toUpperCase() || "M";
  if ($("active-profile-name")) $("active-profile-name").textContent = active.displayName;
  if ($("active-profile-ns")) {
    $("active-profile-ns").textContent = isConfigured
      ? syncCfg.glcAccountEmail || "Cloud Sync"
      : "Offline";
  }
  if ($("sync-namespace-display")) $("sync-namespace-display").textContent = ns;
  if ($("btn-quick-lock")) $("btn-quick-lock").hidden = active.profileId === "default" || active.authPolicy === "NONE";
  if ($("topbar-avatar-initial")) $("topbar-avatar-initial").textContent = initial;
  if ($("rail-avatar-initial")) $("rail-avatar-initial").textContent = initial;
  if ($("account-avatar-initial")) $("account-avatar-initial").textContent = initial;
  if ($("account-profile-name")) $("account-profile-name").textContent = active.displayName;
  renderStatusFooter();
}

function renderStatusFooter() {
  const active = getActiveProfile();
  const syncCfg = loadProfileSyncConfig(active.profileId);
  const backendMap = {
    glc_drive: "GLC Sync",
    glc: "GLC Sync",
    webdav: "WebDAV",
    s3: "S3 / R2",
    none: "Offline",
  };
  const isConfigured = isSyncConfiguredForProfile(active.profileId);
  const backendLabel = isConfigured ? backendMap[syncCfg.backend] || "Cloud Sync" : "Offline";
  const autoState = typeof appCtx !== "undefined" ? appCtx?.sync?.getAutoSyncState?.() : null;
  const syncPhaseLabel =
    autoState?.phase === "syncing"
      ? " · Syncing…"
      : autoState?.phase === "pending"
        ? " · Saving…"
        : "";

  const syncText = $("status-bar-sync");
  if (syncText) {
    syncText.textContent = isConfigured
      ? `${syncCfg.glcAccountEmail ? `${syncCfg.glcAccountEmail} · ` : ""}${backendLabel}${syncPhaseLabel}`
      : `${backendLabel} · ${active.displayName}`;
  }
  const syncDot = $("topbar-sync-dot");
  if (syncDot) {
    syncDot.classList.toggle("configured", isConfigured);
    syncDot.classList.toggle("error", autoState?.phase === "error");
  }
  const syncBtn = $("btn-topbar-sync");
  if (syncBtn) {
    syncBtn.classList.toggle("syncing", autoState?.phase === "syncing");
    syncBtn.setAttribute(
      "aria-label",
      autoState?.phase === "syncing" ? "Syncing library…" : "Sync now",
    );
  }
  const accSub = $("account-sync-subtitle");
  if (accSub) {
    accSub.textContent =
      isConfigured && syncCfg.glcAccountEmail
        ? `${syncCfg.glcAccountEmail}${syncPhaseLabel}`
        : isConfigured
          ? `${backendLabel}${syncPhaseLabel}`
          : "Offline";
  }
  const accSyncBadge = $("account-sync-badge");
  if (accSyncBadge) accSyncBadge.textContent = isConfigured ? backendLabel : "Offline";
  const accSignInBtn = $("btn-account-glc-signin");
  if (accSignInBtn) accSignInBtn.hidden = isConfigured;
  const accProfilesBadge = $("account-profiles-badge");
  if (accProfilesBadge && state.session) {
    const visibleCount = (state.session.visibleProfiles || []).length;
    accProfilesBadge.textContent = String(visibleCount);
  }

  const dot = $("footer-sync-dot");
  if (dot) {
    dot.classList.toggle("ready", Boolean(state.bridge));
  }
  const titlesEl = $("status-bar-titles");
  if (titlesEl) {
    const count = getLibrary().length;
    titlesEl.textContent = `${count} ${count === 1 ? "title" : "titles"}`;
  }
  const coreEl = $("status-bar-core");
  const accCoreEl = $("account-core-version");
  if (state.bridge?.coreInfo) {
    try {
      const info = unwrapEnvelope(state.bridge.coreInfo());
      if (info?.version) {
        const label = `msync-core v${info.version}`;
        if (coreEl) coreEl.textContent = label;
        if (accCoreEl) accCoreEl.textContent = label;
      }
    } catch {
      // keep default label
    }
  }
}

function getWorkProgressSummary(work, progressMap) {
  const bindingUrls = new Set((work.sourceBindings || []).map((b) => String(b.url || "")).filter(Boolean));
  const titlePrefix = String(work.canonicalTitle || "").toLowerCase();

  const rawEntries = Array.isArray(progressMap)
    ? progressMap
    : Object.entries(progressMap || {}).map(([key, val]) =>
        typeof val === "object" && val !== null
          ? { key, ...val }
          : { key, page: Number(val) || 0, read: false },
      );

  const entries = rawEntries.filter((p) => {
    if (p.workId && p.workId === work.workId) return true;
    const entryMangaUrl = p.mangaUrl || p.manga?.url;
    if (entryMangaUrl && bindingUrls.has(String(entryMangaUrl))) return true;
    if (titlePrefix && p.key && String(p.key).toLowerCase().startsWith(`${titlePrefix} — `)) return true;
    return false;
  });

  const sorted = [...entries].sort((a, b) => {
    const na = Number(a.chapterNumber ?? a.chapter ?? 0);
    const nb = Number(b.chapterNumber ?? b.chapter ?? 0);
    return nb - na;
  });

  const readCount = sorted.filter((c) => Boolean(c.read)).length;
  const declaredTotal = Number(work.totalChapters || 0);
  const totalCount = Math.max(declaredTotal, sorted.length);
  const unreadCount = Math.max(0, totalCount - readCount);
  const latestNum = sorted.length > 0 ? Number(sorted[0].chapterNumber ?? sorted[0].chapter ?? 0) : 0;

  let status = "unread";
  if (totalCount > 0 && readCount >= totalCount) {
    status = "completed";
  } else if (readCount > 0 || sorted.some((c) => Number(c.lastPageRead ?? c.page ?? 0) > 0)) {
    status = "reading";
  } else if (String(work.readingStatus || "").toLowerCase() === "completed") {
    status = "completed";
  } else if (String(work.readingStatus || "").toLowerCase() === "reading") {
    status = "reading";
  }

  return {
    chapters: sorted,
    readCount,
    totalCount,
    unreadCount,
    latestNum,
    status,
    percent: totalCount > 0 ? Math.min(100, Math.round((readCount / totalCount) * 100)) : 0,
  };
}

function renderLibraryInspector(work, progressMap) {
  const workspace = $("library-workspace");
  const panel = $("library-inspector");
  if (!workspace || !panel) return;

  if (!work) {
    panel.hidden = true;
    workspace.classList.remove("has-inspector");
    return;
  }

  panel.hidden = false;
  workspace.classList.add("has-inspector");

  const coverEl = $("inspector-cover");
  const safeCover = sanitizeSafeImageUrl(work.coverUrl);
  coverEl.dataset.coverHost = "1";
  coverEl.classList.toggle("is-loading", Boolean(safeCover));
  coverEl.classList.remove("cover-loaded", "cover-failed");
  coverEl.innerHTML = buildCoverInnerHtml({
    coverUrl: safeCover,
    title: work.canonicalTitle,
    compactFallback: true,
    eager: true,
  });
  observeLazyCovers(coverEl);

  $("inspector-title").textContent = work.canonicalTitle;
  $("inspector-author").textContent = work.author || work.artist || `${(work.sourceBindings || []).length} source(s)`;
  $("inspector-profile-chip").textContent = getActiveProfile().displayName;

  const tagsEl = $("inspector-tags");
  tagsEl.innerHTML = "";
  for (const tag of (work.canonicalTags || []).slice(0, 4)) {
    const span = document.createElement("span");
    span.className = "tag-badge";
    span.textContent = String(tag).replace(/_/g, " ");
    tagsEl.appendChild(span);
  }

  const summary = getWorkProgressSummary(work, progressMap);
  $("inspector-progress-fill").style.width = `${summary.percent}%`;
  $("inspector-progress-label").textContent =
    summary.totalCount > 0
      ? `${summary.percent}% Completed · ${summary.readCount} of ${summary.totalCount} chapters`
      : "No chapters tracked yet";

  const chListEl = $("inspector-chapters");
  chListEl.innerHTML = "";
  if (summary.chapters.length > 0) {
    for (const ch of summary.chapters.slice(0, 6)) {
      const row = document.createElement("div");
      row.className = "inspector-ch-row";
      const chNum = ch.chapterNumber ?? ch.chapter ?? "?";
      const chName = ch.chapterName || ch.key || `Ch. ${chNum}`;
      const pagePos = Number(ch.lastPageRead ?? ch.page ?? 0);
      const stateText = ch.read ? "Read" : pagePos > 0 ? `Page ${pagePos}` : "Unread";
      row.innerHTML = `
        <div style="min-width:0;">
          <strong>${escapeHtml(chName)}</strong>
          <small>Ch. ${escapeHtml(String(chNum))} · ${escapeHtml(stateText)}</small>
        </div>
        <span class="inspector-ch-dot ${ch.read ? "read" : "unread"}"></span>
      `;
      chListEl.appendChild(row);
    }
  } else {
    const row = document.createElement("div");
    row.className = "inspector-ch-row";
    row.innerHTML = `<div><strong>Ready to read</strong><small>Open full details to load online chapters or mark progress</small></div><span class="inspector-ch-dot"></span>`;
    chListEl.appendChild(row);
  }

  const nextNum = summary.readCount > 0 ? summary.readCount + 1 : 1;
  const markBtn = $("btn-inspector-mark-next");
  if (markBtn) {
    markBtn.textContent = `Mark Ch. ${nextNum} Read`;
  }
}

function markNextChapterReadForWork(workId) {
  const works = getLibrary();
  const work = works.find((w) => w.workId === workId);
  if (!work) return;

  const profileId = getActiveProfile().profileId;
  const rawProgress = loadProfileProgress(profileId);
  const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};
  const summary = getWorkProgressSummary(work, progressMap);
  const firstUnread = [...summary.chapters].reverse().find((c) => !c.read);
  const nextCh = firstUnread
    ? Number(firstUnread.chapterNumber ?? firstUnread.chapter ?? summary.readCount + 1)
    : summary.readCount + 1;
  const firstBinding = (work.sourceBindings || [])[0] || {};
  const key = firstUnread?.key || `${work.canonicalTitle} — Ch. ${nextCh}`;
  const existing = typeof progressMap[key] === "object" && progressMap[key] ? progressMap[key] : {};
  progressMap[key] = {
    ...existing,
    workId: work.workId,
    mangaUrl: existing.mangaUrl || firstBinding.url || work.workId,
    chapterNumber: nextCh,
    chapterName: existing.chapterName || `Ch. ${nextCh}`,
    page: existing.page || 0,
    total: existing.total || 0,
    read: true,
    readAtMs: Date.now(),
    updatedAt: Date.now(),
  };
  setProgress(profileId, progressMap);
  appCtx.trackers?.autoSyncChapterProgress?.(work.workId, nextCh);
  renderLibrary();
  if (state.activeView === "home") renderHome();
  if ($("modal-work-detail")?.classList.contains("open") && state.detailWorkId === workId) {
    openWorkDetail(work, { autoLoadChapters: false });
  }
  showToast(`Marked ${work.canonicalTitle} Ch. ${nextCh} as read`);
}

function markNextChapterReadForSelected() {
  if (state.selectedWorkId) markNextChapterReadForWork(state.selectedWorkId);
}

function buildTagCatalog(works) {
  const catalog = {};
  for (const work of works) {
    for (const rawTag of work.canonicalTags || []) {
      const id = String(rawTag).toLowerCase();
      if (!catalog[id]) {
        catalog[id] = {
          id,
          displayName: id.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          aliases: [],
          workCount: 0,
        };
      }
      catalog[id].workCount += 1;
    }
  }
  return catalog;
}

function renderLibrary() {
  const works = getLibrary();
  const progressList = loadProfileProgress(getActiveProfile().profileId);
  const q = state.searchQuery.trim();
  const catalog = buildTagCatalog(works);

  // Use Rust WASM canonicalizer & recommender when available
  let canonicalQueryTag = null;
  let recommended = Object.values(catalog)
    .sort((a, b) => b.workCount - a.workCount)
    .slice(0, 14);

  if (state.bridge) {
    if (q) {
      try {
        const res = unwrapEnvelope(state.bridge.canonicalizeTag(q));
        if (res?.id) canonicalQueryTag = res.id;
      } catch {
        // ignore
      }
    }
    if (Object.keys(catalog).length > 0) {
      try {
        const rec = unwrapEnvelope(
          state.bridge.recommendTags(
            JSON.stringify({
              catalog,
              query: q || null,
              selectedIds: Array.from(state.selectedTags),
              limit: 14,
            }),
          ),
        );
        if (Array.isArray(rec) && rec.length > 0) {
          recommended = rec;
        }
      } catch {
        // fallback to local sort
      }
    }
  }

  // Render Tag Chips inside the Filter & Display sheet (never cluttering the main Library canvas)
  const rail = $("library-tag-rail");
  const sheetTagsSection = $("sheet-tags-section");
  const allChipIds = new Set([...state.selectedTags, ...recommended.map((t) => t.id)]);
  if (rail) {
    rail.innerHTML = "";
    for (const tagId of allChipIds) {
      const item = catalog[tagId] || { id: tagId, displayName: tagId, workCount: 0 };
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `chip${state.selectedTags.has(tagId) ? " selected" : ""}`;
      chip.innerHTML = `<span>${escapeHtml(item.displayName)}</span><span class="chip-badge">${item.workCount}</span>`;
      chip.addEventListener("click", () => {
        if (state.selectedTags.has(tagId)) state.selectedTags.delete(tagId);
        else state.selectedTags.add(tagId);
        renderLibrary();
      });
      rail.appendChild(chip);
    }
    if (state.selectedTags.size > 0) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "chip";
      clearBtn.textContent = "Clear tags";
      clearBtn.addEventListener("click", () => {
        state.selectedTags.clear();
        renderLibrary();
      });
      rail.appendChild(clearBtn);
    }
  }
  if (sheetTagsSection) {
    sheetTagsSection.hidden = allChipIds.size === 0;
  }

  // Render synced Categories inside the Filter & Display sheet
  const catRail = $("library-category-rail");
  const sheetCatsSection = $("sheet-categories-section");
  const savedCats = loadProfileCategories(getActiveProfile().profileId);
  const catCounts = new Map();
  for (const c of savedCats) {
    if (c?.name) catCounts.set(String(c.name), 0);
  }
  for (const w of works) {
    for (const c of w.categories || []) {
      const name = String(c || "").trim();
      if (name) catCounts.set(name, (catCounts.get(name) || 0) + 1);
    }
  }
  const orderedCatNames = [
    ...savedCats.map((c) => String(c.name)).filter((n) => catCounts.has(n)),
    ...Array.from(catCounts.keys()).filter((n) => !savedCats.some((c) => String(c.name) === n)),
  ];
  if (state.selectedCategory && !catCounts.has(state.selectedCategory)) {
    state.selectedCategory = "";
  }
  if (catRail) {
    catRail.innerHTML = "";
    for (const catName of orderedCatNames) {
      const count = catCounts.get(catName) || 0;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `chip${state.selectedCategory === catName ? " selected" : ""}`;
      chip.innerHTML = `<span>${escapeHtml(catName)}</span><span class="chip-badge">${count}</span>`;
      chip.addEventListener("click", () => {
        state.selectedCategory = state.selectedCategory === catName ? "" : catName;
        renderLibrary();
      });
      catRail.appendChild(chip);
    }
  }
  if (sheetCatsSection) {
    sheetCatsSection.hidden = orderedCatNames.length === 0;
  }

  // Render subtle active filter bar ONLY when category, tags, or custom sort are active
  const activeBar = $("library-active-filters");
  if (activeBar) {
    activeBar.innerHTML = "";
    const hasCustomSort = state.sortBy !== "title";
    const hasActiveChips = Boolean(state.selectedCategory) || state.selectedTags.size > 0 || hasCustomSort;
    activeBar.hidden = !hasActiveChips;
    if (state.selectedCategory) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip selected";
      chip.textContent = `Category: ${state.selectedCategory} ×`;
      chip.addEventListener("click", () => {
        state.selectedCategory = "";
        renderLibrary();
      });
      activeBar.appendChild(chip);
    }
    if (hasCustomSort) {
      const sortLabel = state.sortBy === "unread" ? "Sort: Unread" : "Sort: Recent";
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip selected";
      chip.textContent = `${sortLabel} ×`;
      chip.addEventListener("click", () => {
        state.sortBy = "title";
        syncFilterSheetControls();
        renderLibrary();
      });
      activeBar.appendChild(chip);
    }
    for (const tagId of state.selectedTags) {
      const item = catalog[tagId] || { displayName: tagId };
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip selected";
      chip.textContent = `${item.displayName} ×`;
      chip.addEventListener("click", () => {
        state.selectedTags.delete(tagId);
        renderLibrary();
      });
      activeBar.appendChild(chip);
    }
  }

  const filterDot = $("filter-active-dot");
  if (filterDot) {
    filterDot.hidden =
      !state.selectedCategory &&
      state.selectedTags.size === 0 &&
      state.sortBy === "title" &&
      state.libraryLayout === "compact";
  }

  // Render canonical duplicate merge suggestions (WorkMatcher SUGGEST_MERGE)
  renderMergeSuggestionsBanner(works);

  // Compute summaries & category tab counts
  const lowerQ = q.toLowerCase();
  const summaries = new Map();
  const statusCounts = { all: works.length, reading: 0, unread: 0, completed: 0 };
  for (const w of works) {
    const summary = getWorkProgressSummary(w, progressList);
    summaries.set(w.workId, summary);
    if (summary.status in statusCounts) statusCounts[summary.status] += 1;
  }

  document.querySelectorAll("[data-tab-count]").forEach((el) => {
    const key = el.dataset.tabCount;
    const n = statusCounts[key] || 0;
    el.textContent = n > 0 ? String(n) : "";
  });

  // Filter works by status, category, tags, and search query
  const filtered = works.filter((w) => {
    const summary = summaries.get(w.workId);
    if (state.statusFilter !== "all" && summary.status !== state.statusFilter) {
      return false;
    }
    if (state.selectedCategory) {
      const cats = Array.isArray(w.categories) ? w.categories : [];
      if (!cats.includes(state.selectedCategory)) return false;
    }
    const tags = (w.canonicalTags || []).map((t) => String(t).toLowerCase());
    for (const reqTag of state.selectedTags) {
      if (!tags.includes(reqTag)) return false;
    }
    if (!lowerQ) return true;
    const titleMatch = (w.canonicalTitle || "").toLowerCase().includes(lowerQ);
    const authorMatch = (w.author || "").toLowerCase().includes(lowerQ);
    const tagMatch = tags.some((t) => t.includes(lowerQ) || (canonicalQueryTag && t === canonicalQueryTag));
    return titleMatch || authorMatch || tagMatch;
  });

  // Sort works
  if (state.sortBy === "unread") {
    filtered.sort((a, b) => {
      const ua = summaries.get(a.workId)?.unreadCount || 0;
      const ub = summaries.get(b.workId)?.unreadCount || 0;
      return ub - ua || String(a.canonicalTitle || "").localeCompare(String(b.canonicalTitle || ""));
    });
  } else if (state.sortBy === "recent") {
    filtered.sort((a, b) => {
      const ta = Number(summaries.get(a.workId)?.chapters?.[0]?.updatedAt || 0);
      const tb = Number(summaries.get(b.workId)?.chapters?.[0]?.updatedAt || 0);
      return tb - ta || String(a.canonicalTitle || "").localeCompare(String(b.canonicalTitle || ""));
    });
  } else {
    filtered.sort((a, b) => String(a.canonicalTitle || "").localeCompare(String(b.canonicalTitle || "")));
  }

  const filterCountEl = $("library-filter-count");
  if (filterCountEl) {
    filterCountEl.textContent =
      filtered.length === works.length
        ? `${works.length} ${works.length === 1 ? "title" : "titles"}`
        : `${filtered.length} / ${works.length}`;
  }

  if (filtered.length > 0 && !filtered.some((w) => w.workId === state.selectedWorkId)) {
    state.selectedWorkId = filtered[0].workId;
  } else if (filtered.length === 0) {
    state.selectedWorkId = null;
  }

  const grid = $("library-grid");
  const empty = $("library-empty");
  grid.classList.toggle("compact-grid", state.libraryLayout === "compact");
  grid.classList.toggle("list-mode", state.libraryLayout === "list");
  if (state.gridColumns >= 2) {
    grid.classList.add("custom-cols");
    grid.style.setProperty("--lib-cols", String(state.gridColumns));
  } else {
    grid.classList.remove("custom-cols");
    grid.style.removeProperty("--lib-cols");
  }
  if (renderLibrary._sentinelObserver) {
    renderLibrary._sentinelObserver.disconnect();
    renderLibrary._sentinelObserver = null;
  }
  grid.innerHTML = "";
  empty.hidden = works.length > 0;

  const isCompactScreen = window.matchMedia("(max-width: 1120px)").matches;

  const buildWorkCard = (work) => {
    const summary = summaries.get(work.workId) || getWorkProgressSummary(work, progressList);
    const isBulkChecked = state.selectionMode && state.selectedWorkIds.has(work.workId);
    const card = document.createElement("button");
    card.type = "button";
    card.className = `work-card${work.workId === state.selectedWorkId && !state.selectionMode ? " selected" : ""}${isBulkChecked ? " bulk-selected" : ""}`;
    card.setAttribute("aria-selected", String(isBulkChecked || work.workId === state.selectedWorkId));
    const bindingsCount = (work.sourceBindings || []).length;
    const safeCoverUrl = sanitizeSafeImageUrl(work.coverUrl);
    const coverHtml = buildCoverInnerHtml({
      coverUrl: safeCoverUrl,
      title: work.canonicalTitle,
      kicker: (work.canonicalTags || [])[0] || "MSync",
      footer: `${bindingsCount} ${bindingsCount === 1 ? "source" : "sources"}`,
    });
    const topBadge =
      summary.unreadCount > 0
        ? `<span class="work-unread-badge">${summary.unreadCount}</span>`
        : summary.status === "completed"
          ? `<span class="work-done-badge" title="Completed">✓</span>`
          : "";
    const selectBadge = state.selectionMode
      ? `<span class="work-select-check${isBulkChecked ? " checked" : ""}" aria-hidden="true">${isBulkChecked ? "✓" : ""}</span>`
      : "";
    const subLine =
      summary.latestNum > 0
        ? `Ch. ${summary.latestNum} · ${summary.status.charAt(0).toUpperCase() + summary.status.slice(1)}`
        : work.author || (work.canonicalTags || []).slice(0, 3).join(" · ") || work.workId;
    card.innerHTML = `
      <div class="work-cover${safeCoverUrl ? " is-loading" : ""}" data-cover-host>
        ${coverHtml}
        ${topBadge}
        ${selectBadge}
        ${bindingsCount > 1 ? `<span class="work-badge">${bindingsCount} merged</span>` : ""}
        ${safeCoverUrl ? `<div class="work-cover-overlay"><div class="work-overlay-title">${escapeHtml(work.canonicalTitle)}</div></div>` : ""}
      </div>
      <div class="work-meta-below" style="min-width:0; flex:1;">
        <div class="work-title">${escapeHtml(work.canonicalTitle)}</div>
        <div class="work-sub">${escapeHtml(subLine)}</div>
      </div>
    `;
    let longPressTimer = null;
    let longPressed = false;
    const startLongPress = () => {
      if (state.selectionMode) return;
      longPressed = false;
      longPressTimer = setTimeout(() => {
        longPressed = true;
        state.selectionMode = true;
        state.selectedWorkIds.add(work.workId);
        renderLibrary();
      }, 450);
    };
    const cancelLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };
    card.addEventListener("touchstart", startLongPress, { passive: true });
    card.addEventListener("touchend", cancelLongPress, { passive: true });
    card.addEventListener("touchmove", cancelLongPress, { passive: true });
    card.addEventListener("touchcancel", cancelLongPress, { passive: true });
    card.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      state.selectionMode = true;
      state.selectedWorkIds.add(work.workId);
      renderLibrary();
    });
    card.addEventListener("click", () => {
      if (longPressed) {
        longPressed = false;
        return;
      }
      if (state.selectionMode) {
        if (state.selectedWorkIds.has(work.workId)) state.selectedWorkIds.delete(work.workId);
        else state.selectedWorkIds.add(work.workId);
        renderLibrary();
        return;
      }
      state.selectedWorkId = work.workId;
      if (isCompactScreen) {
        openWorkDetail(work, { autoLoadChapters: true });
      } else {
        renderLibrary();
      }
    });
    card.addEventListener("dblclick", () => {
      if (!state.selectionMode) openWorkDetail(work, { autoLoadChapters: true });
    });
    return card;
  };

  if (works.length > 0 && filtered.length === 0) {
    grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching titles</h3><p>Try switching category tabs, clearing filters, or searching with an EN/ID/romaji synonym.</p></div>`;
  } else if (filtered.length > 0) {
    let renderedCount = 0;
    let sentinelEl = null;

    const appendNextBatch = () => {
      const win = computeGridWindow({
        totalItems: filtered.length,
        renderedCount,
        batchSize: 96,
      });
      if (win.end <= win.start) return;
      const frag = document.createDocumentFragment();
      for (let i = win.start; i < win.end; i += 1) {
        frag.appendChild(buildWorkCard(filtered[i]));
      }
      renderedCount = win.end;
      if (sentinelEl) {
        grid.insertBefore(frag, sentinelEl);
      } else {
        grid.appendChild(frag);
      }
      observeLazyCovers(grid);

      if (win.hasMore) {
        if (!sentinelEl) {
          sentinelEl = document.createElement("div");
          sentinelEl.className = "grid-window-sentinel";
          const loadMoreBtn = document.createElement("button");
          loadMoreBtn.type = "button";
          loadMoreBtn.className = "btn btn-sm";
          loadMoreBtn.addEventListener("click", appendNextBatch);
          sentinelEl.appendChild(loadMoreBtn);
          grid.appendChild(sentinelEl);
          if (typeof IntersectionObserver !== "undefined") {
            const io = new IntersectionObserver(
              (entries) => {
                if (entries.some((e) => e.isIntersecting)) {
                  appendNextBatch();
                }
              },
              { rootMargin: "420px 0px" },
            );
            io.observe(sentinelEl);
            renderLibrary._sentinelObserver = io;
          }
        }
        const btn = sentinelEl.querySelector("button");
        if (btn) btn.textContent = `Showing ${renderedCount} / ${filtered.length} · Load more`;
      } else if (sentinelEl) {
        renderLibrary._sentinelObserver?.disconnect();
        renderLibrary._sentinelObserver = null;
        sentinelEl.remove();
        sentinelEl = null;
      }
    };

    appendNextBatch();
  }

  const bulkBar = $("library-bulk-bar");
  const selectBtn = $("btn-toggle-select");
  if (selectBtn) {
    selectBtn.classList.toggle("active", Boolean(state.selectionMode));
    selectBtn.setAttribute("aria-pressed", String(Boolean(state.selectionMode)));
  }
  if (bulkBar) {
    const showBulk = Boolean(state.selectionMode) && state.activeView === "library";
    bulkBar.hidden = !showBulk;
    if ($("bulk-selected-count")) {
      $("bulk-selected-count").textContent = `${state.selectedWorkIds.size} selected`;
    }
  }

  const selectedWork = filtered.find((w) => w.workId === state.selectedWorkId) || null;
  renderLibraryInspector(selectedWork, progressList);
  renderTopbarSubtitle();
  renderStatusFooter();
}

/* ---------- CANONICAL WORK MATCHER (AUTO-LINK, SUGGEST MERGE, REVERSIBLE SPLIT) ---------- */

function toCanonicalWorkPayload(w) {
  const bindings = (w.sourceBindings || []).map((b) => ({
    sourceId: Number.isFinite(Number(b.sourceId)) ? Math.trunc(Number(b.sourceId)) : 0,
    url: String(b.url || ""),
    ...(b.lang ? { lang: String(b.lang) } : {}),
  }));
  return {
    workId: String(w.workId),
    titles: {
      canonical: String(w.canonicalTitle || ""),
      localized: w.localizedTitles || {},
      alt: Array.isArray(w.altTitles) ? w.altTitles : [],
    },
    properties: {
      ...(w.originFormat ? { originFormat: w.originFormat } : {}),
      ...(w.originalLanguage ? { originalLanguage: w.originalLanguage } : {}),
      ...(w.publicationStatus ? { publicationStatus: w.publicationStatus } : {}),
      ...(w.demographic ? { demographic: w.demographic } : {}),
      ...(w.contentRating ? { contentRating: w.contentRating } : {}),
      ...(w.releaseYear ? { releaseYear: Number(w.releaseYear) } : {}),
      authors: w.author ? [String(w.author)] : [],
      artists: w.artist ? [String(w.artist)] : [],
    },
    canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
    externalIds: w.externalIds || {},
    sourceBindings: bindings,
    provenance: w.provenance || "SOURCE_RAW",
  };
}

function enrichActiveLibraryFromCatalog(catalogSnapshot) {
  if (!state.bridge) {
    showToast("Rust WASM is still loading…");
    return;
  }
  const works = getLibrary();
  const statusEl = $("catalog-enrich-status");
  if (!works.length) {
    if (statusEl) {
      statusEl.textContent = "Active profile library is empty — add or import titles first.";
      statusEl.hidden = false;
    }
    showToast("Active profile library is empty.");
    return;
  }
  try {
    const res = unwrapEnvelope(
      state.bridge.enrichWorksFromCatalog(
        JSON.stringify({
          works: works.map(toCanonicalWorkPayload),
          catalog: catalogSnapshot,
        }),
      ),
    );
    const enrichedById = new Map((res.works || []).map((cw) => [cw.workId, cw]));
    const updated = works.map((orig) => {
      const cw = enrichedById.get(orig.workId);
      if (!cw) return orig;
      return {
        ...orig,
        canonicalTitle: cw.titles?.canonical || orig.canonicalTitle,
        localizedTitles: cw.titles?.localized || orig.localizedTitles,
        altTitles: Array.isArray(cw.titles?.alt) ? cw.titles.alt : orig.altTitles,
        author: (cw.properties?.authors || [])[0] || orig.author || null,
        artist: (cw.properties?.artists || [])[0] || orig.artist || null,
        originFormat: cw.properties?.originFormat || orig.originFormat,
        originalLanguage: cw.properties?.originalLanguage || orig.originalLanguage,
        publicationStatus: cw.properties?.publicationStatus || orig.publicationStatus,
        demographic: cw.properties?.demographic || orig.demographic,
        contentRating: cw.properties?.contentRating || orig.contentRating,
        releaseYear: cw.properties?.releaseYear || orig.releaseYear,
        canonicalTags: Array.isArray(cw.canonicalTags) ? cw.canonicalTags : orig.canonicalTags,
        externalIds: cw.externalIds || orig.externalIds || {},
        provenance: cw.provenance || orig.provenance || "SOURCE_RAW",
      };
    });
    setLibrary(updated);
    renderLibrary();
    const totalEntries = Array.isArray(catalogSnapshot?.entries) ? catalogSnapshot.entries.length : 0;
    const msg = `Enriched ${res.enrichedCount} of ${works.length} title(s) locally from ${totalEntries} curated anchors.`;
    if (statusEl) {
      statusEl.textContent = msg;
      statusEl.hidden = false;
    }
    showToast(msg);
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Catalog enrichment failed: ${err.message}`;
      statusEl.hidden = false;
    }
    showToast(`Catalog enrichment failed: ${err.message}`);
  }
}

function mergeWorksIntoPrimary(primary, incoming) {
  const existingBindings = Array.isArray(primary.sourceBindings) ? primary.sourceBindings : [];
  const seenKeys = new Set(existingBindings.map(bindingKey));
  const mergedBindings = [...existingBindings];
  for (const b of incoming.sourceBindings || []) {
    const key = bindingKey(b);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      mergedBindings.push(b);
    }
  }

  const mergedIds = { ...(incoming.externalIds || {}), ...(primary.externalIds || {}) };
  for (const [k, v] of Object.entries(incoming.externalIds || {})) {
    if ((mergedIds[k] === undefined || mergedIds[k] === null || mergedIds[k] === "") && v !== undefined && v !== null && v !== "") {
      mergedIds[k] = v;
    }
  }

  const absorbedSnapshot = {
    workId: incoming.workId,
    canonicalTitle: incoming.canonicalTitle,
    author: incoming.author || null,
    artist: incoming.artist || null,
    coverUrl: incoming.coverUrl || null,
    canonicalTags: [...(incoming.canonicalTags || [])],
    externalIds: { ...(incoming.externalIds || {}) },
    sourceBindings: [...(incoming.sourceBindings || [])],
    mergedAtMs: Date.now(),
  };

  return {
    ...primary,
    author: primary.author || incoming.author || null,
    artist: primary.artist || incoming.artist || null,
    coverUrl: sanitizeSafeImageUrl(primary.coverUrl) || sanitizeSafeImageUrl(incoming.coverUrl) || null,
    canonicalTags: Array.from(new Set([...(primary.canonicalTags || []), ...(incoming.canonicalTags || [])])),
    externalIds: mergedIds,
    sourceBindings: mergedBindings,
    mergedFrom: [...(primary.mergedFrom || []), absorbedSnapshot],
  };
}

function upsertWorkWithCanonicalMatch(works, candidate) {
  const next = [...works];
  if (state.bridge && next.length > 0) {
    try {
      const firstBinding = (candidate.sourceBindings || [])[0];
      const candidateBinding =
        firstBinding && firstBinding.url && firstBinding.url !== "local"
          ? {
              sourceId: Number.isFinite(Number(firstBinding.sourceId)) ? Math.trunc(Number(firstBinding.sourceId)) : 0,
              url: String(firstBinding.url),
            }
          : null;
      const decision = unwrapEnvelope(
        state.bridge.matchCanonicalWork(
          JSON.stringify({
            existing: next.map(toCanonicalWorkPayload),
            candidateTitle: candidate.canonicalTitle || "",
            candidateAuthor: candidate.author || null,
            candidateIds: candidate.externalIds || {},
            candidateBinding,
          }),
        ),
      );
      if (decision.decision === "AUTO_LINK" && decision.workId) {
        const idx = next.findIndex((w) => w.workId === decision.workId);
        if (idx >= 0) {
          next[idx] = mergeWorksIntoPrimary(next[idx], candidate);
          return { works: next, action: "linked", target: next[idx] };
        }
      }
      if (decision.decision === "SUGGEST_MERGE" && decision.workId) {
        next.unshift(candidate);
        return { works: next, action: "suggested", target: candidate, suggestedWorkId: decision.workId };
      }
    } catch {
      // Fallback to direct insert if WASM match fails
    }
  }
  next.unshift(candidate);
  return { works: next, action: "added", target: candidate };
}

function findSuggestedDuplicatePairs(works) {
  if (!state.bridge || works.length < 2 || works.length > 200) return [];
  const payloads = works.map(toCanonicalWorkPayload);
  const pairs = [];
  const used = new Set();

  for (let i = 1; i < works.length; i++) {
    if (used.has(works[i].workId)) continue;
    const candidate = works[i];
    const prior = payloads.slice(0, i);
    try {
      const res = unwrapEnvelope(
        state.bridge.matchCanonicalWork(
          JSON.stringify({
            existing: prior,
            candidateTitle: candidate.canonicalTitle || "",
            candidateAuthor: candidate.author || null,
            candidateIds: candidate.externalIds || {},
            candidateBinding: null,
          }),
        ),
      );
      if ((res.decision === "SUGGEST_MERGE" || res.decision === "AUTO_LINK") && res.workId && !used.has(res.workId)) {
        const primary = works.find((w) => w.workId === res.workId);
        if (primary) {
          used.add(primary.workId);
          used.add(candidate.workId);
          pairs.push({ primary, duplicate: candidate, reason: res.decision });
        }
      }
    } catch {
      // ignore individual match failure
    }
  }
  return pairs;
}

function renderMergeSuggestionsBanner(works) {
  const banner = $("library-merge-banner");
  if (!banner) return;
  const pairs = findSuggestedDuplicatePairs(works);
  if (!pairs.length) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }

  banner.hidden = false;
  banner.innerHTML = `
    <div class="row-between">
      <div>
        <strong style="font-size:13.5px;">Possible Duplicate Works Detected (${pairs.length})</strong>
        <div class="muted" style="font-size:12.5px;">Matched via Rust <code>WorkMatcher</code>. Merges are reversible anytime in Work Detail.</div>
      </div>
    </div>
  `;

  for (const { primary, duplicate } of pairs.slice(0, 4)) {
    const row = document.createElement("div");
    row.className = "row-between";
    row.style.gap = "10px";
    row.style.paddingTop = "6px";
    row.innerHTML = `
      <span style="font-size:13px;">
        <strong>${escapeHtml(primary.canonicalTitle)}</strong>
        <span class="muted">↔</span>
        <strong>${escapeHtml(duplicate.canonicalTitle)}</strong>
        ${primary.author ? `<span class="muted">(${escapeHtml(primary.author)})</span>` : ""}
      </span>
      <button class="btn btn-primary btn-sm" data-merge-pair="1">Merge Works</button>
    `;
    row.querySelector("[data-merge-pair]").addEventListener("click", () => {
      const current = getLibrary();
      const pIdx = current.findIndex((w) => w.workId === primary.workId);
      const dIdx = current.findIndex((w) => w.workId === duplicate.workId);
      if (pIdx < 0 || dIdx < 0) return;
      const mergedPrimary = mergeWorksIntoPrimary(current[pIdx], current[dIdx]);
      const updated = current
        .map((w, idx) => (idx === pIdx ? mergedPrimary : w))
        .filter((_, idx) => idx !== dIdx);
      recordWorkSyncEvent({
        type: "WORK_MERGE",
        primaryWorkId: primary.workId,
        absorbedWorkId: duplicate.workId,
      });
      setLibrary(updated);
      renderLibrary();
      showToast(`Merged "${duplicate.canonicalTitle}" into "${primary.canonicalTitle}" (reversible)`);
    });
    banner.appendChild(row);
  }
}

function recordWorkSyncEvent(ev) {
  const profileId = getActiveProfile().profileId;
  const events = loadProfileWorkEvents(profileId);
  events.push({
    ...ev,
    timestamp: ev.timestamp || Date.now(),
  });
  saveProfileWorkEvents(profileId, events.slice(-200));
}

function splitMergedWork(workId) {
  const works = getLibrary();
  const idx = works.findIndex((w) => w.workId === workId);
  if (idx < 0) return;
  const work = works[idx];

  if (Array.isArray(work.mergedFrom) && work.mergedFrom.length > 0) {
    const remainingHistory = work.mergedFrom.slice(0, -1);
    const restored = work.mergedFrom[work.mergedFrom.length - 1];
    const restoredKeys = new Set((restored.sourceBindings || []).map(bindingKey));
    const keptBindings = (work.sourceBindings || []).filter((b) => !restoredKeys.has(bindingKey(b)));
    const updatedPrimary = {
      ...work,
      sourceBindings: keptBindings.length > 0 ? keptBindings : work.sourceBindings,
      mergedFrom: remainingHistory,
    };
    const restoredWorkId = restored.workId || `msw_split_${Date.now().toString(36)}`;
    const nextWorks = [...works];
    nextWorks[idx] = updatedPrimary;
    nextWorks.splice(idx + 1, 0, {
      workId: restoredWorkId,
      canonicalTitle: restored.canonicalTitle || work.canonicalTitle,
      author: restored.author || work.author || null,
      artist: restored.artist || null,
      coverUrl: restored.coverUrl || work.coverUrl || null,
      canonicalTags: restored.canonicalTags || [],
      externalIds: restored.externalIds || {},
      sourceBindings: restored.sourceBindings || [],
    });
    const moved = (restored.sourceBindings || [])[0] || { sourceId: 0, url: `/work/${restoredWorkId}` };
    recordWorkSyncEvent({
      type: "WORK_SPLIT",
      primaryWorkId: work.workId,
      absorbedWorkId: restoredWorkId,
      splitWorkId: restoredWorkId,
      splitTitle: restored.canonicalTitle || work.canonicalTitle,
      manga: { source: Number(moved.sourceId) || 0, url: String(moved.url || `/work/${restoredWorkId}`) },
    });
    setLibrary(nextWorks);
    renderLibrary();
    openWorkDetail(updatedPrimary);
    showToast(`Split "${restored.canonicalTitle}" back into its own work`);
    return;
  }

  if (Array.isArray(work.sourceBindings) && work.sourceBindings.length > 1) {
    const movedBinding = work.sourceBindings[work.sourceBindings.length - 1];
    const updatedPrimary = {
      ...work,
      sourceBindings: work.sourceBindings.slice(0, -1),
    };
    const splitWork = {
      workId: `msw_split_${Date.now().toString(36)}`,
      canonicalTitle: `${work.canonicalTitle} (${movedBinding.provider || `Source ${movedBinding.sourceId}`})`,
      author: work.author || null,
      coverUrl: work.coverUrl || null,
      canonicalTags: [...(work.canonicalTags || [])],
      externalIds: {},
      sourceBindings: [movedBinding],
    };
    recordWorkSyncEvent({
      type: "WORK_SPLIT",
      primaryWorkId: work.workId,
      splitWorkId: splitWork.workId,
      splitTitle: splitWork.canonicalTitle,
      manga: { source: Number(movedBinding.sourceId) || 0, url: String(movedBinding.url || `/work/${splitWork.workId}`) },
    });
    const nextWorks = [...works];
    nextWorks[idx] = updatedPrimary;
    nextWorks.splice(idx + 1, 0, splitWork);
    setLibrary(nextWorks);
    renderLibrary();
    openWorkDetail(updatedPrimary);
    showToast(`Split source binding into "${splitWork.canonicalTitle}"`);
  }
}


function formatRelativeDay(tsMs) {
  if (!tsMs) return "Earlier";
  const d = new Date(tsMs);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startToday - startDay) / 86400000);
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

async function loadAnchorCatalogOnce() {
  if (state.anchorCatalog) return state.anchorCatalog;
  try {
    const res = await fetch("./catalog/anchor-snapshot.json");
    if (res.ok) {
      const json = await res.json();
      state.anchorCatalog = Array.isArray(json?.entries) ? json.entries : [];
      if (state.activeView === "home") renderHome();
    }
  } catch {
    state.anchorCatalog = [];
  }
  return state.anchorCatalog || [];
}

function renderHome() {
  const onboarding = $("home-onboarding");
  const dashboard = $("home-dashboard");
  if (!onboarding || !dashboard) return;

  const works = getLibrary();
  const profileId = getActiveProfile().profileId;
  const rawProgress = loadProfileProgress(profileId);
  const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};

  if (works.length === 0) {
    onboarding.hidden = false;
    dashboard.hidden = true;
    return;
  }

  onboarding.hidden = true;
  dashboard.hidden = false;

  const summaries = new Map();
  let totalCompleted = 0;
  let totalUnreadChapters = 0;
  for (const w of works) {
    const s = getWorkProgressSummary(w, progressMap);
    summaries.set(w.workId, s);
    if (s.status === "completed") totalCompleted += 1;
    totalUnreadChapters += s.unreadCount;
  }

  // 1. Continue Reading Hero Card (pick most recently read / active reading work)
  const continueWork =
    [...works]
      .sort((a, b) => {
        const sa = summaries.get(a.workId);
        const sb = summaries.get(b.workId);
        const ta = Math.max(0, ...sa.chapters.map((c) => Number(c.readAtMs || c.updatedAt || 0)));
        const tb = Math.max(0, ...sb.chapters.map((c) => Number(c.readAtMs || c.updatedAt || 0)));
        if (tb !== ta) return tb - ta;
        const ra = sa.status === "reading" ? 1 : 0;
        const rb = sb.status === "reading" ? 1 : 0;
        if (rb !== ra) return rb - ra;
        return sb.unreadCount - sa.unreadCount;
      })[0] || works[0];

  const continueCard = $("home-continue-card");
  if (continueCard && continueWork) {
    const cs = summaries.get(continueWork.workId);
    const safeCover = sanitizeSafeImageUrl(continueWork.coverUrl);
    const nextUnread = [...cs.chapters].reverse().find((c) => !c.read);
    const latestChapter = nextUnread || cs.chapters[0];
    const chLabel = latestChapter
      ? `${latestChapter.chapterName || `Ch. ${latestChapter.chapterNumber ?? "?"}`}${
          Number(latestChapter.page || 0) > 0 ? ` · Page ${latestChapter.page}` : ""
        }`
      : `${cs.readCount} / ${cs.totalCount} chapters`;
    const statusLine =
      cs.unreadCount > 0 ? `${chLabel} · ${cs.unreadCount} unread` : `${chLabel} · Up to date`;
    continueCard.innerHTML = `
      <div class="continue-bg" id="home-continue-bg" aria-hidden="true"></div>
      <div class="continue-cover${safeCover ? " is-loading" : ""}" data-cover-host>
        ${buildCoverInnerHtml({
          coverUrl: safeCover,
          title: continueWork.canonicalTitle,
          compactFallback: true,
          eager: true,
          bgTargetId: "home-continue-bg",
        })}
      </div>
      <div class="continue-body">
        <span class="continue-kicker">${cs.status === "completed" ? "Recently Finished" : "Jump Back In"}</span>
        <div class="continue-title">${escapeHtml(continueWork.canonicalTitle)}</div>
        <div class="continue-meta">${escapeHtml(statusLine)}</div>
        <div class="inspector-progress-bar" style="max-width:280px;">
          <div class="inspector-progress-fill" style="width:${cs.percent}%"></div>
        </div>
        <div class="continue-actions">
          <button class="btn btn-primary btn-sm" id="btn-continue-resume" type="button">Resume</button>
          <button class="btn btn-sm" id="btn-continue-mark" type="button">${
            nextUnread ? `Mark ${escapeHtml(nextUnread.chapterName || "Next")} Read` : "Details"
          }</button>
        </div>
      </div>
    `;
    continueCard.querySelector("#btn-continue-resume")?.addEventListener("click", () => {
      openWorkDetail(continueWork, { autoLoadChapters: true });
    });
    continueCard.querySelector("#btn-continue-mark")?.addEventListener("click", () => {
      if (nextUnread) markNextChapterReadForWork(continueWork.workId);
      else openWorkDetail(continueWork, { autoLoadChapters: true });
    });
  }

  // 2. Updates | History Activity Lists
  const updatesItems = works
    .map((w) => {
      const s = summaries.get(w.workId);
      const latestTs = Math.max(0, ...s.chapters.map((c) => Number(c.updatedAt || c.readAtMs || 0)));
      const nextUnread = [...s.chapters].reverse().find((c) => !c.read) || s.chapters[0];
      return { work: w, summary: s, latestTs, nextUnread };
    })
    .filter((x) => x.summary.unreadCount > 0)
    .sort((a, b) => b.latestTs - a.latestTs || b.summary.unreadCount - a.summary.unreadCount);

  const historyItems = Object.entries(progressMap)
    .filter(([, val]) => val && typeof val === "object")
    .map(([key, val]) => {
      const entryMangaUrl = val.mangaUrl || val.manga?.url || "";
      const work =
        works.find((w) => w.workId === val.workId) ||
        works.find((w) => (w.sourceBindings || []).some((b) => b.url && b.url === entryMangaUrl)) ||
        works.find((w) => key.toLowerCase().startsWith(`${String(w.canonicalTitle || "").toLowerCase()} — `));
      return {
        key,
        work,
        title: work?.canonicalTitle || val.mangaTitle || key.split(" — ")[0] || "Unknown Title",
        chapter: val.chapterName || (val.chapterNumber ? `Ch. ${val.chapterNumber}` : "Chapter"),
        page: Number(val.page || val.lastPageRead || 0),
        read: Boolean(val.read),
        ts: Number(val.readAtMs || val.updatedAt || 0),
      };
    })
    .sort((a, b) => b.ts - a.ts);

  // Deduplicate history to most recent entry per title so list stays crisp & readable
  const dedupedHistory = [];
  const seenHistoryTitles = new Set();
  for (const item of historyItems) {
    const idKey = item.work?.workId || item.title.toLowerCase();
    if (seenHistoryTitles.has(idKey)) continue;
    seenHistoryTitles.add(idKey);
    dedupedHistory.push(item);
  }

  if ($("home-updates-count")) $("home-updates-count").textContent = updatesItems.length ? String(updatesItems.length) : "";
  if ($("home-history-count")) $("home-history-count").textContent = dedupedHistory.length ? String(dedupedHistory.length) : "";

  const updatesEl = $("home-updates-list");
  const historyEl = $("home-history-list");
  const clearHistBtn = $("btn-home-clear-history");
  const checkUpdatesBtn = $("btn-home-check-updates");
  if (updatesEl) updatesEl.hidden = state.homeActivityTab !== "updates";
  if (historyEl) historyEl.hidden = state.homeActivityTab !== "history";
  if (clearHistBtn) clearHistBtn.hidden = state.homeActivityTab !== "history" || dedupedHistory.length === 0;
  if (checkUpdatesBtn) checkUpdatesBtn.hidden = state.homeActivityTab !== "updates";

  if (updatesEl) {
    updatesEl.innerHTML = "";
    if (updatesItems.length === 0) {
      updatesEl.innerHTML = `<div class="muted" style="font-size:13px; padding:12px 4px;">You're all caught up — zero unread chapters across your shelf.</div>`;
    } else {
      let lastBucket = "";
      for (const item of updatesItems.slice(0, 6)) {
        const bucket = formatRelativeDay(item.latestTs);
        if (bucket !== lastBucket) {
          const lbl = document.createElement("div");
          lbl.className = "activity-date-label";
          lbl.textContent = bucket;
          updatesEl.appendChild(lbl);
          lastBucket = bucket;
        }
        const safeCover = sanitizeSafeImageUrl(item.work.coverUrl);
        const row = document.createElement("div");
        row.className = "activity-row";
        const chName = item.nextUnread?.chapterName || `Ch. ${item.summary.latestNum || 1}`;
        row.innerHTML = `
          <div class="activity-thumb${safeCover ? " is-loading" : ""}" data-cover-host>
            <span class="activity-thumb-initials">${escapeHtml(item.work.canonicalTitle.slice(0, 2))}</span>
            ${safeCover ? `<img class="cover-img" data-cover-src="${escapeHtml(safeCover)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ""}
          </div>
          <div class="activity-info">
            <div class="activity-title">${escapeHtml(item.work.canonicalTitle)}</div>
            <div class="activity-sub">${escapeHtml(chName)} · ${item.summary.unreadCount} unread</div>
          </div>
          <div class="activity-actions">
            <span class="tag-badge accent">${item.summary.unreadCount}</span>
            <button class="btn btn-sm" data-act="mark" type="button" title="Mark next chapter read">✓</button>
          </div>
        `;
        row.querySelector(".activity-info").addEventListener("click", () => openWorkDetail(item.work, { autoLoadChapters: true }));
        row.querySelector(".activity-thumb").addEventListener("click", () => openWorkDetail(item.work, { autoLoadChapters: true }));
        row.querySelector('[data-act="mark"]').addEventListener("click", () => markNextChapterReadForWork(item.work.workId));
        updatesEl.appendChild(row);
      }
    }
  }

  if (historyEl) {
    historyEl.innerHTML = "";
    if (dedupedHistory.length === 0) {
      historyEl.innerHTML = `<div class="muted" style="font-size:13px; padding:12px 4px;">No reading history yet. Open a title or sync from Android Mihon Sync.</div>`;
    } else {
      let lastBucket = "";
      for (const item of dedupedHistory.slice(0, 8)) {
        const bucket = formatRelativeDay(item.ts);
        if (bucket !== lastBucket) {
          const lbl = document.createElement("div");
          lbl.className = "activity-date-label";
          lbl.textContent = bucket;
          historyEl.appendChild(lbl);
          lastBucket = bucket;
        }
        const safeCover = sanitizeSafeImageUrl(item.work?.coverUrl);
        const subText = item.read
          ? `${item.chapter} · Read`
          : item.page > 0
            ? `${item.chapter} · Page ${item.page}`
            : item.chapter;
        const row = document.createElement("div");
        row.className = "activity-row";
        row.innerHTML = `
          <div class="activity-thumb${safeCover ? " is-loading" : ""}" data-cover-host>
            <span class="activity-thumb-initials">${escapeHtml(item.title.slice(0, 2))}</span>
            ${safeCover ? `<img class="cover-img" data-cover-src="${escapeHtml(safeCover)}" alt="" decoding="async" referrerpolicy="no-referrer" />` : ""}
          </div>
          <div class="activity-info">
            <div class="activity-title">${escapeHtml(item.title)}</div>
            <div class="activity-sub">${escapeHtml(subText)}</div>
          </div>
          <div class="activity-actions">
            <button class="btn btn-sm" data-act="resume" type="button">Resume</button>
            <button class="btn btn-sm btn-ghost" data-act="del" type="button" aria-label="Remove history entry">×</button>
          </div>
        `;
        const openTarget = () => {
          if (item.work) openWorkDetail(item.work, { autoLoadChapters: true });
          else switchView("reader");
        };
        row.querySelector(".activity-info").addEventListener("click", openTarget);
        row.querySelector('[data-act="resume"]').addEventListener("click", openTarget);
        row.querySelector('[data-act="del"]').addEventListener("click", () => {
          const nextMap = { ...progressMap };
          delete nextMap[item.key];
          setProgress(profileId, nextMap);
          renderHome();
          renderLibrary();
        });
        historyEl.appendChild(row);
      }
    }
  }

  // 3. For You: Apple Books-style Stacked Cover Collections from User's Top Genres
  const catalog = buildTagCatalog(works);
  const topGenres = Object.values(catalog)
    .sort((a, b) => b.workCount - a.workCount)
    .slice(0, 4);

  const collectionsEl = $("home-collections-grid");
  if (collectionsEl) {
    collectionsEl.innerHTML = "";
    for (const genre of topGenres) {
      const matchingWorks = works.filter((w) =>
        (w.canonicalTags || []).map((t) => String(t).toLowerCase()).includes(genre.id),
      );
      const covers = matchingWorks
        .map((w) => sanitizeSafeImageUrl(w.coverUrl))
        .filter(Boolean)
        .slice(0, 3);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "collection-card";
      card.innerHTML = `
        <div class="collection-meta">
          <div class="collection-title">${escapeHtml(genre.displayName)}</div>
          <div class="collection-count">${genre.workCount} ${genre.workCount === 1 ? "title" : "titles"} in shelf</div>
        </div>
        <div class="collection-stack">
          ${covers.map((u) => `<img class="cover-img collection-cover" data-cover-src="${escapeHtml(u)}" alt="" decoding="async" referrerpolicy="no-referrer" />`).join("")}
        </div>
      `;
      card.addEventListener("click", () => {
        state.selectedTags.clear();
        state.selectedTags.add(genre.id);
        state.statusFilter = "all";
        document.querySelectorAll(".lib-tab[data-status]").forEach((b) => {
          b.setAttribute("aria-selected", String(b.dataset.status === "all"));
        });
        renderLibrary();
        switchView("library");
      });
      collectionsEl.appendChild(card);
    }
  }
  observeLazyCovers(dashboard);

  // 4. For You: Picked For You (Shelf near-completion + offline anchor catalog taste matches)
  const picksWrap = $("home-picks-wrap");
  const picksRail = $("home-picks-rail");
  if (picksWrap && picksRail) {
    const picks = [];
    const almostDone = works
      .filter((w) => {
        const s = summaries.get(w.workId);
        return s.status === "reading" && s.unreadCount > 0 && w.workId !== continueWork?.workId;
      })
      .sort((a, b) => summaries.get(a.workId).unreadCount - summaries.get(b.workId).unreadCount)
      .slice(0, 2);
    for (const w of almostDone) {
      const s = summaries.get(w.workId);
      picks.push({
        kicker: `${s.unreadCount} ch left`,
        title: w.canonicalTitle,
        sub: w.author || "In your library",
        onClick: () => openWorkDetail(w, { autoLoadChapters: true }),
      });
    }

    const topTagIds = new Set(topGenres.map((g) => g.id));
    const existingTitles = new Set(works.map((w) => String(w.canonicalTitle || "").toLowerCase()));
    if (!state.anchorCatalog) {
      loadAnchorCatalogOnce();
    } else {
      const curated = state.anchorCatalog
        .filter((e) => !existingTitles.has(String(e.titles?.canonical || "").toLowerCase()))
        .map((e) => {
          const tags = (e.canonicalTags || []).map((t) => String(t).toLowerCase());
          const score = tags.filter((t) => topTagIds.has(t)).length;
          return { entry: e, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 4);
      for (const { entry } of curated) {
        const title = entry.titles?.canonical || "Recommended";
        const tagsStr = (entry.canonicalTags || []).slice(0, 2).join(" · ");
        picks.push({
          kicker: `Because you read ${topGenres[0]?.displayName || "manga"}`,
          title,
          sub: `${tagsStr} · Search in sources ›`,
          onClick: () => {
            state.searchQuery = title;
            state.searchScope = "online";
            if ($("global-search-input")) $("global-search-input").value = title;
            switchView("search");
          },
        });
      }
    }

    picksWrap.hidden = picks.length === 0;
    picksRail.innerHTML = "";
    for (const p of picks) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pick-card";
      btn.innerHTML = `
        <span class="pick-kicker">${escapeHtml(p.kicker)}</span>
        <span class="pick-title">${escapeHtml(p.title)}</span>
        <span class="pick-sub">${escapeHtml(p.sub)}</span>
      `;
      btn.addEventListener("click", p.onClick);
      picksRail.appendChild(btn);
    }
  }

  // 5. Reading Pulse Mini-Stats
  const pulseEl = $("home-pulse-strip");
  if (pulseEl) {
    const topGenreName = topGenres[0]?.displayName || "—";
    pulseEl.innerHTML = `
      <div class="pulse-stat"><strong>${works.length}</strong><span>Titles</span></div>
      <div class="pulse-stat"><strong>${totalCompleted}</strong><span>Completed</span></div>
      <div class="pulse-stat"><strong>${totalUnreadChapters}</strong><span>Unread Ch.</span></div>
      <div class="pulse-stat"><strong>${escapeHtml(topGenreName)}</strong><span>Top Genre</span></div>
    `;
  }
}

function renderBrowseSummary() {
  const cfg = loadProviderConfig();
  const statusEl = $("browse-server-status");
  if (statusEl) {
    statusEl.textContent = cfg?.baseUrl
      ? `${cfg.type === "komga" ? "Komga" : "Suwayomi"} · ${cfg.baseUrl}`
      : "Not configured — click Configure to connect Suwayomi or Komga";
  }
  const paneOnline = $("browse-pane-online");
  const paneLocal = $("browse-pane-local");
  if (paneOnline) paneOnline.hidden = state.browseTab !== "online";
  if (paneLocal) paneLocal.hidden = state.browseTab !== "local";
}

function renderSearchView() {
  const input = $("global-search-input");
  const clearBtn = $("btn-clear-global-search");
  const exploreEl = $("search-explore");
  const resultsWrap = $("search-results-wrap");
  const libSection = $("search-library-section");
  const onlineSection = $("search-online-section");
  if (!input || !exploreEl || !resultsWrap) return;

  const q = state.searchQuery.trim();
  if (input.value !== state.searchQuery) input.value = state.searchQuery;
  if (clearBtn) clearBtn.hidden = !q;

  document.querySelectorAll("[data-search-scope]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.searchScope === state.searchScope));
  });

  const works = getLibrary();
  const profileId = getActiveProfile().profileId;
  const progressList = loadProfileProgress(profileId);
  const catalog = buildTagCatalog(works);

  // Recent searches (profile-isolated)
  const recents = loadProfileRecentSearches(profileId);
  const recentWrap = $("search-recent-wrap");
  const recentList = $("search-recent-list");
  if (recentWrap && recentList) {
    recentWrap.hidden = recents.length === 0;
    recentList.innerHTML = "";
    for (const term of recents) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.textContent = term;
      chip.addEventListener("click", () => {
        state.searchQuery = term;
        renderSearchView();
      });
      recentList.appendChild(chip);
    }
  }

  // Genre chips in dedicated Search view
  const tagRail = $("search-tag-rail");
  if (tagRail) {
    tagRail.innerHTML = "";
    const topTags = Object.values(catalog)
      .sort((a, b) => b.workCount - a.workCount)
      .slice(0, 16);
    if (topTags.length === 0) {
      tagRail.innerHTML = `<span class="muted" style="font-size:13px;">Import titles or add tags to explore your shelf by genre.</span>`;
    } else {
      for (const item of topTags) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.innerHTML = `<span>${escapeHtml(item.displayName)}</span><span class="chip-badge">${item.workCount}</span>`;
        chip.addEventListener("click", () => {
          state.searchQuery = item.displayName;
          renderSearchView();
        });
        tagRail.appendChild(chip);
      }
    }
  }

  if (!q) {
    exploreEl.hidden = false;
    resultsWrap.hidden = true;
    return;
  }

  exploreEl.hidden = true;
  resultsWrap.hidden = false;
  if (libSection) libSection.hidden = state.searchScope === "online";
  if (onlineSection) onlineSection.hidden = state.searchScope === "library";

  // Match Library using Rust WASM canonical tag synonym matching
  let canonicalQueryTag = null;
  if (state.bridge) {
    try {
      const res = unwrapEnvelope(state.bridge.canonicalizeTag(q));
      if (res?.id) canonicalQueryTag = res.id;
    } catch {
      // ignore
    }
  }
  const lowerQ = q.toLowerCase();
  const matches = works.filter((w) => {
    const tags = (w.canonicalTags || []).map((t) => String(t).toLowerCase());
    return (
      (w.canonicalTitle || "").toLowerCase().includes(lowerQ) ||
      (w.author || "").toLowerCase().includes(lowerQ) ||
      tags.some((t) => t.includes(lowerQ) || (canonicalQueryTag && t === canonicalQueryTag))
    );
  });

  if ($("search-library-count")) {
    $("search-library-count").textContent = `${matches.length} ${matches.length === 1 ? "match" : "matches"}`;
  }

  const grid = $("search-library-results");
  if (grid) {
    grid.innerHTML = "";
    if (matches.length === 0) {
      grid.innerHTML = `<div class="muted" style="grid-column:1/-1; font-size:13.5px; padding:8px 2px;">No matching titles in your library for "${escapeHtml(q)}".</div>`;
    } else {
      const frag = document.createDocumentFragment();
      for (const work of matches) {
        const summary = getWorkProgressSummary(work, progressList);
        const safeCover = sanitizeSafeImageUrl(work.coverUrl);
        const card = document.createElement("button");
        card.type = "button";
        card.className = "work-card";
        const topBadge =
          summary.unreadCount > 0
            ? `<span class="work-unread-badge">${summary.unreadCount}</span>`
            : summary.status === "completed"
              ? `<span class="work-done-badge">✓</span>`
              : "";
        card.innerHTML = `
          <div class="work-cover${safeCover ? " is-loading" : ""}" data-cover-host>
            ${buildCoverInnerHtml({ coverUrl: safeCover, title: work.canonicalTitle })}
            ${topBadge}
            ${safeCover ? `<div class="work-cover-overlay"><div class="work-overlay-title">${escapeHtml(work.canonicalTitle)}</div></div>` : ""}
          </div>
        `;
        card.addEventListener("click", () => openWorkDetail(work, { autoLoadChapters: true }));
        frag.appendChild(card);
      }
      grid.appendChild(frag);
      observeLazyCovers(grid);
    }
  }

  const installed = loadProfileInstalledPlugins(profileId);
  const provCfg = loadProviderConfig();
  const hint = $("search-online-hint");
  if (hint) {
    if (installed.length > 0) {
      hint.textContent = `Ready to search "${q}" using installed portable plugin (${installed[0].name || installed[0].id}).`;
    } else if (provCfg?.baseUrl) {
      hint.textContent = `Ready to search "${q}" on ${provCfg.type === "komga" ? "Komga" : "Suwayomi"} (${provCfg.baseUrl}).`;
    } else {
      hint.textContent = "No online source connected yet — add a BYOR plugin repo or Suwayomi/Komga server under Browse.";
    }
  }
}

async function triggerQuickSync() {
  const active = getActiveProfile();
  if (!isSyncConfiguredForProfile(active.profileId)) {
    openAccountSheet("sync");
    showToast("Configure GLC Drive, WebDAV, or S3 to sync across devices");
    return;
  }
  const btn = $("btn-topbar-sync");
  btn?.classList.add("syncing");
  try {
    await pullSyncPeers();
    await pushSyncSnapshot();
    renderLibrary();
    if (state.activeView === "home") renderHome();
  } finally {
    btn?.classList.remove("syncing");
  }
}

function openWorkDetail(work, { autoLoadChapters = false } = {}) {
  state.detailWorkId = work.workId;
  state.detailWork = work;

  const detailSheet = $("modal-work-detail")?.querySelector(".detail-modal");
  if (detailSheet) detailSheet.scrollTop = 0;

  const safeCover = sanitizeSafeImageUrl(work.coverUrl);
  const heroBg = $("detail-hero-bg");
  if (heroBg) {
    heroBg.style.backgroundImage = "none";
  }
  const coverEl = $("detail-cover");
  if (coverEl) {
    coverEl.dataset.coverHost = "1";
    coverEl.classList.toggle("is-loading", Boolean(safeCover));
    coverEl.classList.remove("cover-loaded", "cover-failed");
    coverEl.innerHTML = buildCoverInnerHtml({
      coverUrl: safeCover,
      title: work.canonicalTitle,
      compactFallback: true,
      eager: true,
      bgTargetId: "detail-hero-bg",
    });
    observeLazyCovers(coverEl);
  }

  $("detail-title").textContent = work.canonicalTitle;
  if ($("detail-author")) {
    $("detail-author").textContent = work.author || work.artist || `${(work.sourceBindings || []).length} source(s)`;
  }
  if ($("detail-work-id")) $("detail-work-id").textContent = `Work ID: ${work.workId}`;
  if ($("detail-tech-wrap")) $("detail-tech-wrap").hidden = true;
  if ($("detail-dropdown")) $("detail-dropdown").hidden = true;

  const profileId = getActiveProfile().profileId;
  const rawProgress = loadProfileProgress(profileId);
  const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};
  const summary = getWorkProgressSummary(work, progressMap);

  if ($("detail-progress-text")) {
    $("detail-progress-text").textContent =
      summary.totalCount > 0
        ? `${summary.percent}% Completed · ${summary.readCount} of ${summary.totalCount} chapters`
        : "No chapters tracked yet";
  }

  const nextUnread = [...summary.chapters].reverse().find((c) => !c.read);
  const readBtn = $("btn-detail-open-reader");
  if (readBtn) {
    readBtn.textContent = nextUnread
      ? `Continue ${nextUnread.chapterName || `Ch. ${nextUnread.chapterNumber}`}`
      : "Open Reader";
  }
  const markBtn = $("btn-detail-mark-next");
  if (markBtn) {
    const nextNum = nextUnread
      ? Number(nextUnread.chapterNumber ?? nextUnread.chapter ?? summary.readCount + 1)
      : summary.readCount + 1;
    markBtn.textContent = `Mark Ch. ${nextNum} Read`;
  }

  const ext = $("detail-external-ids");
  ext.innerHTML = "";
  const ids = work.externalIds || {};
  for (const [k, v] of Object.entries(ids)) {
    if (v !== null && v !== undefined && v !== "") {
      const b = document.createElement("span");
      b.className = "tag-badge sage";
      b.textContent = `${k.toUpperCase()}: ${v}`;
      ext.appendChild(b);
    }
  }

  const tagsEl = $("detail-tags");
  tagsEl.innerHTML = "";
  for (const c of work.categories || []) {
    const b = document.createElement("span");
    b.className = "tag-badge accent";
    b.textContent = String(c);
    tagsEl.appendChild(b);
  }
  for (const t of work.canonicalTags || []) {
    const b = document.createElement("span");
    b.className = "tag-badge";
    b.textContent = String(t).replace(/_/g, " ");
    tagsEl.appendChild(b);
  }

  appCtx.trackers?.renderWorkTrackersPanel?.(work);

  $("detail-bindings").textContent = JSON.stringify(work.sourceBindings || [], null, 2);

  const inLibrary = getLibrary().some((w) => w.workId === work.workId);
  $("btn-detail-delete").hidden = !inLibrary;

  const canSplit =
    inLibrary &&
    ((Array.isArray(work.mergedFrom) && work.mergedFrom.length > 0) ||
      (Array.isArray(work.sourceBindings) && work.sourceBindings.length > 1));
  $("btn-detail-split").hidden = !canSplit;

  const onlineBinding = getOnlineProviderBinding(work);
  const loadBtn = $("btn-detail-load-chapters");
  if (loadBtn) loadBtn.hidden = !onlineBinding;
  if ($("btn-detail-download-unread")) $("btn-detail-download-unread").hidden = true;

  if ($("detail-cors-banner")) $("detail-cors-banner").hidden = true;

  const androidApkBinding = !onlineBinding
    ? (work.sourceBindings || []).find((b) => Number(b?.sourceId) > 0 && !b?.provider) || null
    : null;
  const apkNotice = $("detail-apk-notice");
  if (apkNotice) {
    apkNotice.hidden = !androidApkBinding;
    if (androidApkBinding) {
      const rec = detectDeviceDownloadRecommendation();
      const noticeTitle = $("detail-apk-notice-title");
      const noticeText = $("detail-apk-notice-text");
      const nativeCta = $("btn-detail-native-cta");
      const enableApkBtn = $("btn-detail-enable-apk");
      const supportsApk = isApkExtensionsSupported();
      if (noticeTitle) {
        noticeTitle.textContent = supportsApk ? "Enable Android APK Mode" : "Best read in the native app";
      }
      if (noticeText) {
        if (supportsApk) {
          noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}. Enable APK Mode to install or reuse this extension directly inside MSync Android Full.`;
        } else if (rec.os === "android") {
          noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}. Read it natively in MSync Android Full (APK Mode) or Mihon Sync — your progress stays synced automatically.`;
        } else if (rec.os === "ios") {
          noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}, which Safari on iOS cannot run directly. Continue reading on Android or MSync Desktop.`;
        } else {
          noticeText.textContent = `This title uses Android extension #${androidApkBinding.sourceId}, which browsers cannot run directly. Read on Android or install ${rec.appName} for unrestricted reading.`;
        }
      }
      if (enableApkBtn) {
        enableApkBtn.hidden = !supportsApk;
      }
      if (nativeCta) {
        const needsMihonSync = rec.os === "android" || rec.isNativeApp;
        nativeCta.hidden = supportsApk;
        nativeCta.textContent = needsMihonSync ? "Get Mihon Sync" : rec.ctaLabel;
        nativeCta.href = needsMihonSync ? "https://msync.glcode.id/download" : rec.downloadUrl;
      }
      const findWebBtn = $("btn-detail-find-web");
      if (findWebBtn) {
        findWebBtn.hidden = loadProfileInstalledPlugins(profileId).length === 0;
      }
    }
  }

  const chaptersWrap = $("detail-chapters-wrap");
  const chaptersList = $("detail-chapters-list");
  const chaptersStatus = $("detail-chapters-status");
  chaptersList.innerHTML = "";
  chaptersStatus.hidden = true;
  chaptersWrap.hidden = !onlineBinding && !androidApkBinding && summary.chapters.length === 0;

  // Always show local/synced chapters cleanly with 1-tap Read/Unread toggle!
  if (summary.chapters.length > 0) {
    for (const ch of summary.chapters.slice(0, 20)) {
      const row = document.createElement("div");
      row.className = "profile-item";
      const chNum = ch.chapterNumber ?? ch.chapter ?? "?";
      const chName = ch.chapterName || ch.key || `Ch. ${chNum}`;
      const pagePos = Number(ch.lastPageRead ?? ch.page ?? 0);
      const stateText = ch.read ? "Read" : pagePos > 0 ? `Page ${pagePos}` : "Unread";
      row.innerHTML = `
        <div style="min-width:0;">
          <div style="font-weight:600; font-size:13.5px;">${escapeHtml(chName)}</div>
          <div class="muted" style="font-size:12px;">Ch. ${escapeHtml(String(chNum))} · ${escapeHtml(stateText)}</div>
        </div>
        <button class="btn btn-sm ${ch.read ? "btn-ghost" : ""}" type="button">${ch.read ? "✓ Read" : "Mark Read"}</button>
      `;
      row.querySelector("button").addEventListener("click", () => {
        if (!ch.key) return;
        const nextMap = { ...progressMap };
        const prev = typeof nextMap[ch.key] === "object" && nextMap[ch.key] ? nextMap[ch.key] : {};
        const now = Date.now();
        nextMap[ch.key] = { ...prev, read: !ch.read, readAtMs: !ch.read ? now : prev.readAtMs, updatedAt: now };
        setProgress(profileId, nextMap);
        renderLibrary();
        if (state.activeView === "home") renderHome();
        openWorkDetail(work, { autoLoadChapters: false });
      });
      chaptersList.appendChild(row);
    }
  }

  $("modal-work-detail").classList.add("open");
  if (typeof social !== "undefined") {
    social.loadWorkSocialPanel(work).catch(() => {});
  }
  if (onlineBinding && autoLoadChapters) {
    loadWorkOnlineChapters(work, onlineBinding);
  }
}


/* ---------- MIGRATE (.tachibk) + NORMALIZER LAB ---------- */
async function handleTachibkFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return handleTachibkBytes(bytes);
}

async function handleTachibkBytes(bytes) {
  if (!state.bridge) {
    showToast("Rust WASM is still loading…");
    return;
  }
  try {
    const data = unwrapEnvelope(state.bridge.importTachibkBytes(bytes, state.deviceId, Date.now()));
    const coverByWorkId = new Map();
    const coverByUrl = new Map();
    for (const op of data.syncOps || []) {
      const thumb = op?.mangaMeta?.thumbnailUrl;
      if (!thumb) continue;
      if (op.mangaMeta.workId && !coverByWorkId.has(op.mangaMeta.workId)) {
        coverByWorkId.set(op.mangaMeta.workId, thumb);
      }
      if (op.manga?.url && !coverByUrl.has(op.manga.url)) {
        coverByUrl.set(op.manga.url, thumb);
      }
    }
    const normalizedWorks = (data.works || []).map((w) => {
      const bindings = Array.isArray(w.sourceBindings) ? w.sourceBindings : [];
      const bindingCover = bindings.map((b) => coverByUrl.get(b.url)).find(Boolean) || null;
      return {
        workId: w.workId,
        canonicalTitle: w.titles?.canonical || w.canonicalTitle || "Untitled",
        author: (w.properties?.authors || [])[0] || w.author || null,
        artist: (w.properties?.artists || [])[0] || w.artist || null,
        coverUrl: w.coverUrl || coverByWorkId.get(w.workId) || bindingCover || null,
        canonicalTags: Array.isArray(w.canonicalTags) ? w.canonicalTags : [],
        externalIds: w.externalIds || {},
        sourceBindings: bindings,
      };
    });
    state.pendingTachibk = { ...data, works: normalizedWorks };
    $("tachibk-summary-text").textContent =
      `${normalizedWorks.length} Canonical Works (${data.importedMangaCount} manga entries merged, ${data.importedChapterProgressCount} chapters, ${data.importedHistoryCount} history)`;
    $("tachibk-preview-json").textContent = JSON.stringify(
      normalizedWorks.slice(0, 5).map((w) => ({
        workId: w.workId,
        title: w.canonicalTitle,
        externalIds: w.externalIds,
        sources: w.sourceBindings.length,
        tags: w.canonicalTags,
      })),
      null,
      2,
    );
    $("tachibk-result").hidden = false;
    showToast(`Decoded ${file.name} in Rust WASM!`);
  } catch (err) {
    showToast(`Failed to decode .tachibk: ${err.message}`);
  }
}

function updateNormalizerLab() {
  if (!state.bridge) return;
  try {
    const tagRes = unwrapEnvelope(state.bridge.canonicalizeTag($("input-norm-tag").value));
    $("out-norm-tag").textContent = JSON.stringify(tagRes, null, 2);
  } catch (err) {
    $("out-norm-tag").textContent = err.message;
  }
  try {
    const chRes = unwrapEnvelope(state.bridge.parseChapterNumber($("input-norm-chapter").value));
    $("out-norm-chapter").textContent = JSON.stringify(chRes, null, 2);
  } catch (err) {
    $("out-norm-chapter").textContent = err.message;
  }
}

/* ---------- MULTI-PROFILE VAULT & STEALTH PIN ---------- */
function renderVault() {
  if (!state.session) return;
  const list = $("vault-profile-list");
  list.innerHTML = "";
  const active = state.session.activeProfile;
  const visible = state.session.visibleProfiles;

  const copyProfileId = async (profileId) => {
    try {
      await navigator.clipboard.writeText(profileId);
      showToast(`Copied Sync ID: ${profileId}`);
    } catch {
      prompt("Copy Sync Namespace ID:", profileId);
    }
  };

  for (const prof of visible) {
    const isActive = prof.profileId === active.profileId;
    const item = document.createElement("div");
    item.className = `profile-item${isActive ? " active" : ""}`;
    const lockBadge = prof.authPolicy === "NONE" ? "Open" : "PIN Locked";
    const e2eBadge = prof.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : "";
    const idRow =
      prof.profileId !== "default"
        ? `<div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(prof.profileId)}</div>`
        : "";
    item.innerHTML = `
      <div>
        <div style="font-weight:600;">${escapeHtml(prof.displayName)}</div>
        <div class="row" style="margin-top:4px; gap:6px;">
          <span class="tag-badge">${lockBadge}</span>
          <span class="tag-badge">${escapeHtml(prof.nsfwPolicy)}</span>
          ${e2eBadge}
        </div>
        ${idRow}
      </div>
      <div class="row" style="gap:6px;">
        ${prof.profileId !== "default" ? `<button class="btn btn-sm btn-ghost" data-copy-id="${escapeHtml(prof.profileId)}">Copy ID</button>` : ""}
        ${
          isActive
            ? `<span class="tag-badge accent">Active</span>`
            : `<button class="btn btn-sm" data-switch-prof="1">${prof.authPolicy === "NONE" ? "Switch" : "Unlock"}</button>`
        }
      </div>
    `;
    const copyBtn = item.querySelector("[data-copy-id]");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => copyProfileId(prof.profileId));
    }
    const switchBtn = item.querySelector("[data-switch-prof]");
    if (switchBtn) {
      switchBtn.addEventListener("click", () => {
        if (prof.authPolicy === "NONE") {
          state.session.switchToOpenProfile(prof.profileId);
          saveRegistry(state.session.registry);
          onActiveProfileChanged();
          showToast(`Switched to ${prof.displayName}`);
        } else {
          openPinModal();
        }
      });
    }
    list.appendChild(item);
  }

  // If currently inside a stealth hidden profile, show an ephemeral banner with Copy ID & Lock buttons
  if (active.isHidden) {
    const stealthCard = document.createElement("div");
    stealthCard.className = "profile-item active";
    stealthCard.innerHTML = `
      <div>
        <div style="font-weight:600;">${escapeHtml(active.displayName)} (Stealth Session)</div>
        <div class="row" style="margin-top:4px; gap:6px;">
          <span class="tag-badge accent">Hidden Vault</span>
          <span class="tag-badge amber">Auto-locks on tab switch</span>
          ${active.e2eEncryptedSync ? `<span class="tag-badge amber">E2E .mse2</span>` : ""}
        </div>
        <div class="mono" style="font-size:11.5px; color:var(--ink-faint); margin-top:4px;">ID: ${escapeHtml(active.profileId)}</div>
      </div>
      <div class="row" style="gap:6px;">
        <button class="btn btn-sm btn-ghost" data-copy-stealth="1">Copy ID</button>
        <button class="btn btn-sm" id="btn-lock-stealth-inline">Lock Now</button>
      </div>
    `;
    stealthCard.querySelector("[data-copy-stealth]").addEventListener("click", () => copyProfileId(active.profileId));
    stealthCard.querySelector("#btn-lock-stealth-inline").addEventListener("click", lockToSafeProfile);
    list.prepend(stealthCard);
  }
}

function onActiveProfileChanged() {
  state.searchQuery = "";
  state.selectedCategory = "";
  state.selectionMode = false;
  state.selectedWorkIds.clear();
  if ($("global-search-input")) $("global-search-input").value = "";
  resetReaderOnProfileSwitch();
  hydrateReaderPrefs();
  renderProfileHeader();
  renderLibrary();
  renderHome();
  renderSearchView();
  renderBrowseSummary();
  renderVault();
  hydrateSyncForm();
  renderOfflineCbzShelf();
  renderPortablePluginsPanel();
  if (typeof downloads !== "undefined") downloads.refreshOfflineIndex();
  if (typeof trackers !== "undefined") trackers.renderTrackerIntegrationsPanel();
}

function lockToSafeProfile() {
  if (!state.session) return;
  if (state.session.onAppBackground()) {
    saveRegistry(state.session.registry);
    document.body.classList.remove("privacy-shield");
    onActiveProfileChanged();
    showToast("Vault locked — returned to Main profile");
  }
}

function openPinModal() {
  state.pinBuffer = "";
  $("pin-error").textContent = "";
  renderPinDots();
  $("modal-pin").classList.add("open");
}

function renderPinDots() {
  const wrap = $("pin-dots");
  const len = Math.max(4, state.pinBuffer.length);
  wrap.innerHTML = "";
  for (let i = 0; i < len; i++) {
    const dot = document.createElement("span");
    dot.className = `pin-dot${i < state.pinBuffer.length ? " filled" : ""}`;
    wrap.appendChild(dot);
  }
}

function submitPinUnlock() {
  if (!state.session || state.pinBuffer.length < 4) {
    $("pin-error").textContent = "Enter at least 4 digits.";
    return;
  }
  try {
    const unlocked = state.session.unlockByPin(state.pinBuffer);
    if (unlocked) {
      saveRegistry(state.session.registry);
      $("modal-pin").classList.remove("open");
      state.pinBuffer = "";
      onActiveProfileChanged();
      showToast(`Unlocked profile: ${unlocked.displayName}`);
    } else {
      state.pinBuffer = "";
      renderPinDots();
      $("pin-error").textContent = "Invalid PIN.";
    }
  } catch (err) {
    $("pin-error").textContent = err.message;
  }
}



function showNativeNotification(channel, id, title, body) {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.showNotification === "function") {
      window.__MSYNC_ANDROID_BRIDGE__.showNotification(
        String(channel || "updates"),
        Number(id) || 2001,
        String(title || "MSync"),
        String(body || ""),
      );
      return true;
    }
  } catch {
    // ignore outside native Android
  }
  return false;
}

function updateNativeDownloadProgress(active, title, body, progress, max) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.updateDownloadProgress?.(
      Boolean(active),
      String(title || ""),
      String(body || ""),
      Number(progress) || 0,
      Number(max) || 0,
    );
  } catch {
    // ignore outside native Android
  }
}

function requestNativeNotificationPermission() {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.requestNotificationPermission === "function") {
      window.__MSYNC_ANDROID_BRIDGE__.requestNotificationPermission();
      return true;
    }
  } catch {
    // ignore outside native Android
  }
  return false;
}

function setNativeKeepScreenOn(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setKeepScreenOn?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

function setNativeImmersiveMode(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setImmersiveMode?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

function setNativeVolumeKeysEnabled(enabled) {
  try {
    window.__MSYNC_ANDROID_BRIDGE__?.setVolumeKeysEnabled?.(Boolean(enabled));
  } catch {
    // ignore outside native Android
  }
}

let pendingUpdateInfo = null;
function checkNativeAppUpdate({ silent = false } = {}) {
  try {
    if (typeof window.__MSYNC_ANDROID_BRIDGE__?.checkAppUpdate !== "function") {
      if (!silent) showToast("App update checker is available in MSync Android.");
      return;
    }
    if (!silent) showToast("Checking for MSync Android updates…");
    window.__MSYNC_ANDROID_UPDATE_RESULT__ = (jsonStr) => {
      try {
        const res = JSON.parse(jsonStr);
        const badge = $("account-update-badge");
        if (res?.hasUpdate && res?.latestTag) {
          pendingUpdateInfo = res;
          if (badge) {
            badge.textContent = res.latestTag;
            badge.className = "tag-badge accent";
            badge.hidden = false;
          }
          showToast(`Update available: ${res.latestTag}`);
          if (!silent && res.downloadUrl) {
            if (
              window.confirm(
                `MSync Android ${res.latestTag} is available (current: v${res.currentVersion}). Download APK now?`,
              )
            ) {
              window.__MSYNC_ANDROID_BRIDGE__?.openExternalUrl?.(res.downloadUrl);
            }
          }
        } else {
          if (badge) {
            badge.textContent = res?.currentVersion ? `v${res.currentVersion}` : "Up to date";
            badge.className = "tag-badge";
            badge.hidden = false;
          }
          if (!silent) showToast(`MSync Android v${res?.currentVersion || ""} is up to date`);
        }
      } catch {
        if (!silent) showToast("Could not check for app updates right now.");
      }
    };
    window.__MSYNC_ANDROID_BRIDGE__.checkAppUpdate(Boolean(silent));
  } catch {
    if (!silent) showToast("Could not check for app updates right now.");
  }
}

const appCtx = {
  state,
  $,
  showToast,
  getActiveProfile,
  getLibrary,
  setLibrary,
  getWorkProgressSummary,
  renderLibrary,
  renderHome,
  renderStatusFooter,
  renderTopbarSubtitle,
  switchView,
  toCanonicalWorkPayload,
  mergeWorksIntoPrimary,
  upsertWorkWithCanonicalMatch,
  openWorkDetail,
  handleTachibkBytes,
  getAndroidDistributionFlavor,
  showNativeNotification,
  updateNativeDownloadProgress,
  requestNativeNotificationPermission,
  setNativeImmersiveMode,
  setNativeVolumeKeysEnabled,
};

const reader = createReaderManager(appCtx);
const sync = createSyncManager(appCtx);
const plugins = createPluginsManager(appCtx);
const apkExt = createApkExtensionsManager(appCtx);
appCtx.apkExt = apkExt;
const creators = createCreatorsManager(appCtx);
appCtx.creators = creators;
const downloads = createDownloadManager({
  ...appCtx,
  activeProfileAllowsNsfw: () => plugins.activeProfileAllowsNsfw(),
  loadReaderChapter: (...args) => reader.loadReaderChapter(...args),
  revokeReaderUrls: (...args) => reader.revokeReaderUrls(...args),
  renderOfflineCbzList: (...args) => reader.renderOfflineCbzShelf(...args),
  onQueueUpdated: () => state.refreshDetailChapterDownloads?.(),
});
const social = createSocialManager({
  ...appCtx,
  startGlcOAuthSignIn: (...args) => sync.startGlcOAuthSignIn(...args),
});
const trackers = createTrackersManager(appCtx);
const backups = createBackupManager(appCtx);
const migration = createMigrationManager({
  ...appCtx,
  activeProfileAllowsNsfw: () => plugins.activeProfileAllowsNsfw(),
});
appCtx.reader = reader;
appCtx.sync = sync;
appCtx.plugins = plugins;
appCtx.downloads = downloads;
appCtx.social = social;
appCtx.trackers = trackers;
appCtx.backups = backups;
appCtx.migration = migration;

const {
  openCbzBytes,
  openCbzFile,
  resetReaderOnProfileSwitch,
  renderOfflineCbzShelf,
  openLooseFolderFiles,
  packLooseFolderToCbz,
  hydrateReaderPrefs,
  saveAndApplyReaderPrefs,
  openQueuedChapter,
  persistReaderProgress,
  renderReaderStage,
  stepReader,
} = reader;

const {
  startGlcOAuthSignIn,
  handleGlcOAuthCallbackOnBoot,
  signOutAndRevokeGlcOAuth,
  updateSyncBackendFields,
  hydrateSyncForm,
  readSyncForm,
  runSyncDryRun,
  pushSyncSnapshot,
  pullSyncPeers,
  startLiveSyncPolling,
} = sync;

const {
  hydrateProviderForm,
  saveRelayConfigFromForm,
  testCorsRelay,
  loadWorkOnlineChapters,
  listSuwayomiSources,
  searchProvider,
  renderPortablePluginsPanel,
  addSignedPluginRepo,
  refreshAllPluginRepos,
  importLocalPluginBundleFile,
  searchPortablePlugin,
  checkOnlineChapterUpdates,
} = plugins;

function syncFilterSheetControls() {
  document.querySelectorAll(".sheet-seg-btn[data-layout]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.layout === state.libraryLayout));
  });
  document.querySelectorAll(".sheet-seg-btn[data-sort]").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.sort === state.sortBy));
  });
  if ($("library-cols-range")) {
    $("library-cols-range").value = String(state.gridColumns >= 2 ? state.gridColumns : 1);
  }
  if ($("library-cols-val")) {
    $("library-cols-val").textContent = state.gridColumns >= 2 ? `${state.gridColumns} cols` : "Auto";
  }
}

/* ---------- EVENT WIRING ---------- */
function bindEvents() {
  document.querySelectorAll("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
  });

  // Topbar Sync Ring & Account Sheet (Apple Books-style)
  $("btn-topbar-sync")?.addEventListener("click", triggerQuickSync);
  $("btn-topbar-account")?.addEventListener("click", () => openAccountSheet("main"));
  $("btn-open-account-rail")?.addEventListener("click", () => openAccountSheet("main"));
  $("btn-close-account")?.addEventListener("click", closeAccountSheet);
  $("btn-account-back")?.addEventListener("click", () => setAccountSubPane("main"));
  $("modal-account")?.addEventListener("click", (ev) => {
    if (ev.target === $("modal-account")) closeAccountSheet();
  });
  document.querySelectorAll("[data-account-sub]").forEach((btn) => {
    btn.addEventListener("click", () => setAccountSubPane(btn.dataset.accountSub));
  });

  // Preferences inside Account Sheet: Start Screen, Theme (6 presets), Incognito, Diagnostics, Biometric
  document.querySelectorAll("[data-start-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.startTab === "library" ? "library" : "home";
      saveStartTab(next);
      syncStartTabControls();
      showToast(`Default start screen set to ${next === "home" ? "Home" : "Library"}`);
    });
  });

  document.querySelectorAll("[data-theme-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.themePick || "charcoal");
    });
  });

  $("btn-toggle-incognito")?.addEventListener("click", () => {
    setIncognitoMode(!state.incognitoMode);
    showToast(
      state.incognitoMode
        ? "Incognito Mode ON — reading history & auto-sync paused"
        : "Incognito Mode OFF",
    );
  });
  $("btn-incognito-pill")?.addEventListener("click", () => {
    setIncognitoMode(false);
    showToast("Incognito Mode OFF");
  });

  $("library-cols-range")?.addEventListener("input", (ev) => {
    const val = Number(ev.target.value);
    applyGridColumns(val <= 1 ? 0 : val);
  });

  $("btn-refresh-sync-diagnostics")?.addEventListener("click", () => {
    void sync.renderDiagnosticsPanel();
    showToast("Diagnostics refreshed");
  });
  $("btn-copy-sync-diagnostics")?.addEventListener("click", async () => {
    const text = await sync.buildDiagnosticsText();
    if ($("sync-diagnostics-text")) $("sync-diagnostics-text").textContent = text;
    try {
      await navigator.clipboard.writeText(text);
      showToast("Sync diagnostics copied");
    } catch {
      showToast("Diagnostics refreshed — select text to copy");
    }
  });

  $("biometric-lock-toggle")?.addEventListener("change", async (ev) => {
    const wantsEnable = Boolean(ev.target.checked);
    if (wantsEnable) {
      const res = await requestAndroidBiometricAuth("Enable Biometric Lock", "Verify to lock MSync with biometrics");
      if (!res.ok) {
        ev.target.checked = false;
        showToast(res.message || "Biometric verification cancelled");
        return;
      }
    }
    saveBiometricLockEnabled(wantsEnable);
    showToast(wantsEnable ? "Biometric App Lock enabled" : "Biometric App Lock disabled");
  });

  $("btn-pin-biometric")?.addEventListener("click", async () => {
    const res = await requestAndroidBiometricAuth("Unlock MSync", "Use fingerprint, face, or device PIN");
    if (res.ok) {
      $("modal-pin")?.classList.remove("open");
      document.body.classList.remove("privacy-shield");
      showToast("Unlocked via biometrics");
    } else if (res.message) {
      showToast(res.message);
    }
  });

  downloads.wireDownloadPrefEvents();
  backups.wireBackupEvents();
  migration.wireMigrationEvents();

  document.querySelectorAll("[data-lang-pick]").forEach((btn) => {
    btn.addEventListener("click", () => {
      applyLanguage(btn.dataset.langPick === "id" ? "id" : "en");
      showToast(btn.dataset.langPick === "id" ? "Bahasa diubah ke Indonesia" : "Language set to English");
    });
  });

  // Home Hub controls (Onboarding, Updates | History switcher, Clear history)
  $("btn-home-setup-sync")?.addEventListener("click", () => openAccountSheet("sync"));
  $("btn-home-import-tachibk")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-home-open-browse")?.addEventListener("click", () => switchView("browse"));
  $("btn-home-goto-library")?.addEventListener("click", () => switchView("library"));

  document.querySelectorAll("[data-home-activity]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.homeActivityTab = btn.dataset.homeActivity === "history" ? "history" : "updates";
      document.querySelectorAll("[data-home-activity]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderHome();
    });
  });

  $("btn-home-check-updates")?.addEventListener("click", async () => {
    const btn = $("btn-home-check-updates");
    if (btn) btn.disabled = true;
    try {
      await checkOnlineChapterUpdates({ silent: false });
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $("btn-home-clear-history")?.addEventListener("click", () => {
    const profileId = getActiveProfile().profileId;
    setProgress(profileId, {});
    renderHome();
    renderLibrary();
    showToast("Cleared reading history for active profile");
  });

  // Browse 2-tab & collapsible source setup drawers
  document.querySelectorAll("[data-browse-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.browseTab = btn.dataset.browseTab === "local" ? "local" : "online";
      document.querySelectorAll("[data-browse-tab]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderBrowseSummary();
    });
  });
  const openAddSourceDrawer = () => {
    const el = $("drawer-plugin-setup");
    if (el) {
      el.hidden = false;
      $("plugin-repo-url")?.focus();
    }
  };
  $("btn-toggle-plugin-setup")?.addEventListener("click", () => {
    const el = $("drawer-plugin-setup");
    if (el) el.hidden = !el.hidden;
  });
  $("btn-browse-empty-add")?.addEventListener("click", openAddSourceDrawer);
  $("btn-close-plugin-setup")?.addEventListener("click", () => {
    if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = true;
  });
  document.querySelectorAll("[data-plugin-feed]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.pluginFeed === "latest" ? "latest" : "popular";
      document.querySelectorAll("[data-plugin-feed]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      if ($("plugin-search-query")) $("plugin-search-query").value = "";
      searchPortablePlugin({ mode });
    });
  });
  $("plugin-active-select")?.addEventListener("change", () => {
    const activeFeed = document.querySelector("[data-plugin-feed][aria-pressed='true']")?.dataset.pluginFeed || "popular";
    searchPortablePlugin({ mode: activeFeed, silent: true });
  });
  const toggleServerDrawer = () => {
    const details = $("browse-advanced-details");
    if (details) details.open = true;
    const el = $("drawer-server-setup");
    if (el) el.hidden = !el.hidden;
  };
  $("btn-toggle-server-setup")?.addEventListener("click", toggleServerDrawer);
  $("btn-browse-edit-server")?.addEventListener("click", toggleServerDrawer);
  $("btn-close-server-setup")?.addEventListener("click", () => {
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = true;
  });
  $("btn-browser-limit-devices")?.addEventListener("click", openDownloadsModal);
  $("btn-browser-limit-advanced")?.addEventListener("click", () => {
    const details = $("browse-advanced-details");
    if (details) {
      details.open = true;
      details.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    }
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = false;
  });

  const browseLocalDrop = $("browse-local-dropzone");
  browseLocalDrop?.addEventListener("dragover", (e) => {
    e.preventDefault();
    browseLocalDrop.classList.add("dragover");
  });
  browseLocalDrop?.addEventListener("dragleave", () => browseLocalDrop.classList.remove("dragover"));
  browseLocalDrop?.addEventListener("drop", (e) => {
    e.preventDefault();
    browseLocalDrop.classList.remove("dragover");
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length === 1 && /\.(cbz|zip)$/i.test(files[0].name)) openCbzFile(files[0]);
    else openLooseFolderFiles(files);
  });

  // Dedicated Universal Search tab
  const globalSearchInput = $("global-search-input");
  const recordSearchTerm = (term) => {
    const clean = term.trim();
    if (!clean || clean.length < 2) return;
    const pid = getActiveProfile().profileId;
    const prev = loadProfileRecentSearches(pid).filter((t) => t.toLowerCase() !== clean.toLowerCase());
    saveProfileRecentSearches(pid, [clean, ...prev].slice(0, 6));
  };
  globalSearchInput?.addEventListener("input", (ev) => {
    state.searchQuery = ev.target.value;
    renderSearchView();
  });
  globalSearchInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      recordSearchTerm(globalSearchInput.value);
      renderSearchView();
    }
  });
  $("btn-clear-global-search")?.addEventListener("click", () => {
    state.searchQuery = "";
    if (globalSearchInput) globalSearchInput.value = "";
    renderSearchView();
    globalSearchInput?.focus();
  });
  $("btn-clear-recent-searches")?.addEventListener("click", () => {
    saveProfileRecentSearches(getActiveProfile().profileId, []);
    renderSearchView();
  });
  document.querySelectorAll("[data-search-scope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.searchScope = btn.dataset.searchScope || "all";
      renderSearchView();
    });
  });
  $("btn-search-run-online")?.addEventListener("click", () => {
    const q = state.searchQuery.trim();
    if (!q) return;
    recordSearchTerm(q);
    const pid = getActiveProfile().profileId;
    const installed = loadProfileInstalledPlugins(pid);
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    if (installed.length > 0 && $("plugin-search-query")) {
      $("plugin-search-query").value = q;
      searchPortablePlugin();
    } else if (loadProviderConfig()?.baseUrl && $("prov-query")) {
      $("prov-query").value = q;
      searchProvider();
    } else {
      if ($("drawer-plugin-setup")) $("drawer-plugin-setup").hidden = false;
      showToast("Add a BYOR plugin repo or connect Suwayomi/Komga first");
    }
  });

  // Immersive Reader back & display settings toggle
  $("btn-reader-back")?.addEventListener("click", () => {
    switchView(state.previousView && state.previousView !== "reader" ? state.previousView : loadStartTab());
  });
  $("btn-toggle-reader-prefs")?.addEventListener("click", () => {
    const bar = $("reader-prefs-bar");
    const btn = $("btn-toggle-reader-prefs");
    if (!bar || !btn) return;
    bar.hidden = !bar.hidden;
    btn.setAttribute("aria-expanded", String(!bar.hidden));
  });

  // Global keyboard shortcuts (1-4 tabs, / -> Search, Escape -> close sheets/reader)
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      $("modal-library-filter")?.classList.remove("open");
      $("modal-work-detail")?.classList.remove("open");
      $("modal-account")?.classList.remove("open");
      $("modal-downloads")?.classList.remove("open");
      $("modal-pin")?.classList.remove("open");
      $("modal-create-profile")?.classList.remove("open");
      if ($("detail-dropdown")) $("detail-dropdown").hidden = true;
      return;
    }
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (ev.key === "/") {
      ev.preventDefault();
      switchView("search");
      $("global-search-input")?.focus();
    } else if (state.activeView !== "reader" && !document.querySelector(".backdrop.open")) {
      if (ev.key === "1") switchView("home");
      else if (ev.key === "2") switchView("library");
      else if (ev.key === "3") switchView("browse");
      else if (ev.key === "4") switchView("search");
    }
  });

  // Mihon-style Filter, Sort & Display sheet
  const filterModal = $("modal-library-filter");
  $("btn-toggle-filter")?.addEventListener("click", () => {
    syncFilterSheetControls();
    filterModal?.classList.add("open");
  });
  $("btn-close-filter-sheet")?.addEventListener("click", () => filterModal?.classList.remove("open"));
  filterModal?.addEventListener("click", (ev) => {
    if (ev.target === filterModal) filterModal.classList.remove("open");
  });
  $("btn-reset-library-filters")?.addEventListener("click", () => {
    state.selectedTags.clear();
    state.sortBy = "title";
    state.libraryLayout = "compact";
    syncFilterSheetControls();
    renderLibrary();
  });

  document.querySelectorAll(".lib-tab[data-status]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.statusFilter = btn.dataset.status || "all";
      document.querySelectorAll(".lib-tab[data-status]").forEach((b) => {
        b.setAttribute("aria-selected", String(b === btn));
      });
      renderLibrary();
    });
  });

  document.querySelectorAll(".sheet-seg-btn[data-layout]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.layout;
      state.libraryLayout = next === "list" || next === "comfortable" ? next : "compact";
      syncFilterSheetControls();
      renderLibrary();
    });
  });

  document.querySelectorAll(".sheet-seg-btn[data-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.sort;
      state.sortBy = next === "unread" || next === "recent" ? next : "title";
      syncFilterSheetControls();
      renderLibrary();
    });
  });

  const openSelectedWorkDetail = () => {
    const work = getLibrary().find((w) => w.workId === state.selectedWorkId);
    if (work) openWorkDetail(work, { autoLoadChapters: true });
  };
  $("btn-inspector-full")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-read")?.addEventListener("click", openSelectedWorkDetail);
  $("btn-inspector-mark-next")?.addEventListener("click", markNextChapterReadForSelected);
  $("btn-status-sync")?.addEventListener("click", () => openAccountSheet("main"));

  $("btn-goto-migrate")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-empty-migrate")?.addEventListener("click", () => openAccountSheet("backup"));
  $("btn-empty-reader")?.addEventListener("click", () => {
    state.browseTab = "local";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "local"));
    });
    switchView("browse");
  });

  const exportActiveProfileTachibk = () => {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const works = getLibrary();
    if (!works.length) {
      showToast("Active profile library is empty — nothing to export.");
      return;
    }
    try {
      const bytes = state.bridge.exportTachibkBytes(JSON.stringify(works), Date.now());
      const safeName = getActiveProfile().displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "profile";
      const dateStr = new Date().toISOString().slice(0, 10);
      const filename = `msync-${safeName}-${dateStr}.tachibk`;
      if (typeof window.__MSYNC_ANDROID_BRIDGE__?.saveExportFile === "function") {
        window.__MSYNC_ANDROID_BRIDGE__.saveExportFile(
          filename,
          "application/gzip",
          bytesToBase64(bytes),
        );
        showToast(`Choose where to save ${filename} (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
        return;
      }
      const blob = new Blob([bytes], { type: "application/gzip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`Exported ${works.length} titles to .tachibk (${(bytes.byteLength / 1024).toFixed(1)} KB)`);
    } catch (err) {
      showToast(`Export failed: ${err.message}`);
    }
  };
  $("btn-export-tachibk").addEventListener("click", exportActiveProfileTachibk);
  $("btn-migrate-export").addEventListener("click", exportActiveProfileTachibk);

  $("btn-add-manual-work").addEventListener("click", () => {
    const title = prompt("Manga / Manhwa title:");
    if (!title || !title.trim()) return;
    const rawTags = (prompt("Tags (comma-separated, e.g. aksi, komedi, isekai):") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const canonicalTags = rawTags.map((t) => {
      try {
        return state.bridge ? unwrapEnvelope(state.bridge.canonicalizeTag(t)).id : t.toLowerCase();
      } catch {
        return t.toLowerCase();
      }
    });
    const candidate = {
      workId: `msw_${Date.now().toString(36)}`,
      canonicalTitle: title.trim(),
      canonicalTags: Array.from(new Set(canonicalTags)),
      externalIds: {},
      sourceBindings: [{ provider: "manual", url: "local" }],
    };
    const res = upsertWorkWithCanonicalMatch(getLibrary(), candidate);
    setLibrary(res.works);
    renderLibrary();
    showToast(
      res.action === "suggested"
        ? `Added "${title.trim()}" — possible duplicate detected`
        : `Added "${title.trim()}"`,
    );
  });

  // Reader events
  $("input-cbz-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) openCbzFile(ev.target.files[0]);
    ev.target.value = "";
  });
  $("input-folder-files").addEventListener("change", (ev) => {
    if (ev.target.files?.length) openLooseFolderFiles(ev.target.files);
    ev.target.value = "";
  });
  $("btn-reader-pack-cbz").addEventListener("click", packLooseFolderToCbz);
  $("reader-mode").addEventListener("change", (ev) => {
    state.reader.mode = ev.target.value;
    renderReaderStage();
  });
  $("btn-reader-prev").addEventListener("click", () => stepReader(-1));
  $("btn-reader-next").addEventListener("click", () => stepReader(1));
  $("reader-range").addEventListener("input", (ev) => {
    state.reader.pageIndex = Number(ev.target.value);
    persistReaderProgress();
    renderReaderStage();
  });
  $("btn-reader-fullscreen").addEventListener("click", () => {
    const stage = $("reader-stage");
    if (document.fullscreenElement) document.exitFullscreen();
    else stage.requestFullscreen?.();
  });

  const readerStage = $("reader-stage");
  readerStage.addEventListener("dragover", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.add("dragover");
  });
  readerStage.addEventListener("dragleave", () => $("cbz-dropzone")?.classList.remove("dragover"));
  readerStage.addEventListener("drop", (e) => {
    e.preventDefault();
    $("cbz-dropzone")?.classList.remove("dragover");
    const files = e.dataTransfer?.files;
    if (!files?.length) return;
    if (files.length === 1 && /\.(cbz|zip)$/i.test(files[0].name)) {
      openCbzFile(files[0]);
    } else {
      openLooseFolderFiles(files);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (state.activeView !== "reader" || !state.reader.urls.length) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (e.key === "ArrowRight") stepReader(state.reader.mode === "ltr" ? 1 : -1);
    else if (e.key === "ArrowLeft") stepReader(state.reader.mode === "ltr" ? -1 : 1);
    else if (e.key === " ") {
      e.preventDefault();
      stepReader(1);
    } else if (e.key.toLowerCase() === "f") {
      $("btn-reader-fullscreen").click();
    }
  });

  // Migrate events
  $("input-tachibk-file").addEventListener("change", (ev) => {
    if (ev.target.files?.[0]) handleTachibkFile(ev.target.files[0]);
    ev.target.value = "";
  });
  const tDrop = $("tachibk-dropzone");
  tDrop.addEventListener("dragover", (e) => {
    e.preventDefault();
    tDrop.classList.add("dragover");
  });
  tDrop.addEventListener("dragleave", () => tDrop.classList.remove("dragover"));
  tDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    tDrop.classList.remove("dragover");
    if (e.dataTransfer?.files?.[0]) handleTachibkFile(e.dataTransfer.files[0]);
  });

  $("btn-commit-tachibk").addEventListener("click", () => {
    if (!state.pendingTachibk) return;
    const profileId = getActiveProfile().profileId;
    let current = getLibrary();
    const existingIds = new Set(current.map((w) => w.workId));
    let added = 0;
    let linked = 0;
    for (const work of state.pendingTachibk.works) {
      if (existingIds.has(work.workId)) continue;
      const res = upsertWorkWithCanonicalMatch(current, work);
      current = res.works;
      if (res.action === "linked") {
        linked += 1;
      } else {
        existingIds.add(work.workId);
        added += 1;
      }
    }
    setLibrary(current);

    // Hydrate imported backupChapters & backupHistory into active profile progress store
    // (preserving newer local progress) so Sync v1 push propagates full reading history.
    const progressMap = loadProfileProgress(profileId);
    let chaptersImported = 0;
    let historyImported = 0;
    for (const op of state.pendingTachibk.syncOps || []) {
      const chName = op.chapter?.name || op.chapter?.url;
      if (!chName) continue;
      const mangaTitle = op.mangaMeta?.title || "";
      const progressKey = mangaTitle && !chName.includes(mangaTitle) ? `${mangaTitle} — ${chName}` : chName;
      const prev = progressMap[progressKey];
      const prevTs = typeof prev === "number" ? 0 : Number(prev?.updatedAt) || 0;
      const opTs = Number(op.readAtMs ?? op.timestamp) || 0;

      if (op.type === "CHAPTER_PROGRESS") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : {}),
            page: Number(op.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(op.read),
            bookmark: Boolean(op.bookmark),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            chapterNumber:
              typeof op.chapter?.chapterNumber === "number" ? op.chapter.chapterNumber : prev?.chapterNumber,
            updatedAt: opTs || Date.now(),
          };
          chaptersImported += 1;
        }
      } else if (op.type === "HISTORY_UPSERT") {
        if (!prev || opTs >= prevTs) {
          progressMap[progressKey] = {
            ...(typeof prev === "object" && prev ? prev : { page: 0, total: 0, read: false }),
            manga: op.manga || prev?.manga || null,
            mangaTitle: mangaTitle || prev?.mangaTitle || "",
            chapterUrl: op.chapter?.url || prev?.chapterUrl || null,
            chapterName: chName,
            readAtMs: Number(op.readAtMs) || opTs || Date.now(),
            readDurationMs: Number(op.readDurationMs) || prev?.readDurationMs || 0,
            updatedAt: Math.max(prevTs, opTs || Date.now()),
          };
          historyImported += 1;
        }
      }
    }
    if (chaptersImported > 0 || historyImported > 0) {
      setProgress(profileId, progressMap);
    }

    state.pendingTachibk = null;
    $("tachibk-result").hidden = true;
    closeAccountSheet();
    renderLibrary();
    renderHome();
    switchView(loadStartTab());
    const progressSuffix =
      chaptersImported > 0 || historyImported > 0
        ? `, ${chaptersImported} chapter progress, ${historyImported} history`
        : "";
    showToast(
      linked > 0
        ? `Imported ${added} new + auto-linked ${linked} work(s)${progressSuffix}`
        : `Imported ${added} canonical work(s)${progressSuffix} into ${getActiveProfile().displayName}`,
    );
  });

  $("input-norm-tag")?.addEventListener("input", updateNormalizerLab);
  $("input-norm-chapter")?.addEventListener("input", updateNormalizerLab);

  $("btn-enrich-builtin-catalog")?.addEventListener("click", async () => {
    try {
      const res = await fetch("./catalog/anchor-snapshot.json");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const snapshot = await res.json();
      enrichActiveLibraryFromCatalog(snapshot);
    } catch (err) {
      showToast(`Failed to load built-in anchor snapshot: ${err.message}`);
    }
  });

  $("input-custom-catalog")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const snapshot = JSON.parse(await file.text());
      enrichActiveLibraryFromCatalog(snapshot);
    } catch (err) {
      showToast(`Invalid catalog snapshot JSON: ${err.message}`);
    }
  });

  // Provider events
  $("prov-type")?.addEventListener("change", () => {
    const isSuwayomi = $("prov-type").value === "suwayomi";
    $("prov-source-wrap").hidden = !isSuwayomi;
    $("btn-prov-list-sources").hidden = !isSuwayomi;
    if (!isSuwayomi) $("prov-sources-list").hidden = true;
  });
  $("btn-prov-save")?.addEventListener("click", () => {
    saveProviderConfig({
      type: $("prov-type").value,
      baseUrl: $("prov-url").value.trim(),
      sourceId: $("prov-source-id").value.trim(),
      authHeader: $("prov-auth").value.trim(),
      updatedAtMs: Date.now(),
    });
    sync.scheduleAutoPush("provider_config");
    renderBrowseSummary();
    if ($("drawer-server-setup")) $("drawer-server-setup").hidden = true;
    showToast("Provider configuration saved");
  });
  $("btn-relay-save")?.addEventListener("click", () => {
    saveRelayConfigFromForm();
  });
  $("btn-relay-test")?.addEventListener("click", async () => {
    const btn = $("btn-relay-test");
    if (btn) btn.disabled = true;
    try {
      await testCorsRelay();
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $("btn-prov-search")?.addEventListener("click", searchProvider);
  $("btn-prov-list-sources")?.addEventListener("click", listSuwayomiSources);

  // Portable Non-APK Source Plugins (BYOR) events
  $("btn-plugin-add-repo")?.addEventListener("click", addSignedPluginRepo);
  $("btn-plugin-refresh-repos")?.addEventListener("click", refreshAllPluginRepos);
  $("btn-plugin-search")?.addEventListener("click", searchPortablePlugin);
  $("plugin-search-query")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      searchPortablePlugin();
    }
  });
  $("input-local-plugin-bundle")?.addEventListener("change", async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (file) await importLocalPluginBundleFile(file);
  });

  // Profile & Stealth PIN events
  $("btn-open-downloads")?.addEventListener("click", () => {
    closeAccountSheet();
    openDownloadsModal();
  });
  $("btn-close-downloads")?.addEventListener("click", () => $("modal-downloads")?.classList.remove("open"));
  $("modal-downloads")?.addEventListener("click", (ev) => {
    if (ev.target === $("modal-downloads")) $("modal-downloads").classList.remove("open");
  });
  $("btn-open-pin-pad")?.addEventListener("click", openPinModal);
  $("btn-pin-topbar")?.addEventListener("click", () => {
    closeAccountSheet();
    openPinModal();
  });
  $("btn-vault-pin-pad")?.addEventListener("click", () => {
    closeAccountSheet();
    openPinModal();
  });
  $("btn-close-pin")?.addEventListener("click", () => $("modal-pin").classList.remove("open"));
  $("btn-quick-lock")?.addEventListener("click", lockToSafeProfile);

  $("pin-grid")?.addEventListener("click", (ev) => {
    const digit = ev.target.closest("[data-digit]")?.dataset.digit;
    if (digit !== undefined && state.pinBuffer.length < 12) {
      state.pinBuffer += digit;
      $("pin-error").textContent = "";
      renderPinDots();
    }
  });
  $("pin-clear")?.addEventListener("click", () => {
    state.pinBuffer = "";
    $("pin-error").textContent = "";
    renderPinDots();
  });
  $("pin-submit")?.addEventListener("click", submitPinUnlock);

  $("btn-open-create-profile")?.addEventListener("click", () => {
    $("create-profile-error").hidden = true;
    $("new-prof-name").value = "";
    $("new-prof-id").value = "";
    $("new-prof-pin").value = "";
    $("modal-create-profile").classList.add("open");
  });
  $("btn-close-create-profile")?.addEventListener("click", () =>
    $("modal-create-profile").classList.remove("open"),
  );
  $("btn-submit-create-profile")?.addEventListener("click", () => {
    if (!state.session) return;
    const displayName = $("new-prof-name").value.trim();
    const customProfileId = $("new-prof-id").value.trim();
    const pin = $("new-prof-pin").value.trim();
    const nsfwPolicy = $("new-prof-nsfw").value;
    const isHidden = $("new-prof-hidden").checked;
    const e2eEncryptedSync = $("new-prof-e2e").checked;

    if (!displayName) {
      $("create-profile-error").textContent = "Display name is required.";
      $("create-profile-error").hidden = false;
      return;
    }
    if (isHidden && pin.length < 4) {
      $("create-profile-error").textContent = "Stealth hidden profiles require a PIN (min 4 digits).";
      $("create-profile-error").hidden = false;
      return;
    }

    try {
      const createdId = state.session.addProfile({
        displayName,
        ...(customProfileId ? { profileId: customProfileId } : {}),
        pin: pin || null,
        allowNsfw: nsfwPolicy !== "BLOCK",
        isHidden,
        flagSecure: Boolean(pin || isHidden),
        autoLockSeconds: pin || isHidden ? 60 : 0,
        e2eEncryptedSync,
      });
      saveRegistry(state.session.registry);
      $("modal-create-profile").classList.remove("open");
      renderVault();
      renderStatusFooter();
      showToast(
        isHidden
          ? `Stealth profile created (ID: ${createdId})`
          : `Created profile "${displayName}" (${createdId})`,
      );
    } catch (err) {
      $("create-profile-error").textContent = err.message;
      $("create-profile-error").hidden = false;
    }
  });

  // Editorial Manga Detail sheet
  const detailModal = $("modal-work-detail");
  $("btn-close-detail")?.addEventListener("click", () => detailModal?.classList.remove("open"));
  detailModal?.addEventListener("click", (ev) => {
    if (ev.target === detailModal) detailModal.classList.remove("open");
  });
  $("btn-detail-more")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const dd = $("detail-dropdown");
    if (!dd) return;
    dd.hidden = !dd.hidden;
    $("btn-detail-more")?.setAttribute("aria-expanded", String(!dd.hidden));
  });
  $("btn-detail-toggle-tech")?.addEventListener("click", () => {
    const wrap = $("detail-tech-wrap");
    if (wrap) wrap.hidden = !wrap.hidden;
    if ($("detail-dropdown")) $("detail-dropdown").hidden = true;
  });
  $("btn-detail-mark-next")?.addEventListener("click", () => {
    if (state.detailWorkId) markNextChapterReadForWork(state.detailWorkId);
  });
  $("btn-detail-open-reader")?.addEventListener("click", () => {
    detailModal?.classList.remove("open");
    switchView("reader");
  });
  $("btn-detail-load-chapters")?.addEventListener("click", () => {
    const work = getLibrary().find((w) => w.workId === state.detailWorkId) || state.detailWork;
    if (!work) return;
    const binding = getOnlineProviderBinding(work);
    if (binding) loadWorkOnlineChapters(work, binding);
  });
  $("btn-detail-enable-apk")?.addEventListener("click", () => {
    setApkExtensionsOptedIn(true);
    apkExt.renderPanelVisibility();
    void apkExt.refreshInstalled(false);
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    showToast("APK Mode enabled — install or open your Android extensions below");
    requestAnimationFrame(() => {
      $("apk-ext-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  });
  $("btn-detail-open-browse")?.addEventListener("click", () => {
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
  });
  $("btn-detail-find-web")?.addEventListener("click", () => {
    const title = state.detailWork?.canonicalTitle || "";
    detailModal?.classList.remove("open");
    state.browseTab = "online";
    document.querySelectorAll("[data-browse-tab]").forEach((b) => {
      b.setAttribute("aria-selected", String(b.dataset.browseTab === "online"));
    });
    switchView("browse");
    if (title && $("plugin-search-query")) {
      $("plugin-search-query").value = title;
      searchPortablePlugin({ mode: "search" });
    }
  });
  const openDevicesFromDetail = () => {
    detailModal?.classList.remove("open");
    openDownloadsModal();
  };
  $("btn-detail-all-devices")?.addEventListener("click", openDevicesFromDetail);
  $("btn-detail-cors-devices")?.addEventListener("click", openDevicesFromDetail);
  $("btn-detail-migrate-source")?.addEventListener("click", () => {
    if (!state.detailWork) return;
    if ($("detail-dropdown")) $("detail-dropdown").hidden = true;
    migration.openMigrateSourceModal(state.detailWork);
  });
  $("btn-detail-split")?.addEventListener("click", () => {
    if (!state.detailWorkId) return;
    if ($("detail-dropdown")) $("detail-dropdown").hidden = true;
    splitMergedWork(state.detailWorkId);
  });
  $("btn-detail-delete")?.addEventListener("click", () => {
    if (!state.detailWorkId) return;
    setLibrary(getLibrary().filter((w) => w.workId !== state.detailWorkId));
    detailModal?.classList.remove("open");
    renderLibrary();
    renderHome();
    showToast("Removed title from active profile");
  });

  // Privacy curtain & auto-lock on tab switch
  const setNativePrivacyMode = (enabled) => {
    try {
      window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(Boolean(enabled));
    } catch {
      // ignore outside native Android
    }
  };
  $("btn-toggle-privacy-shield")?.addEventListener("click", () => {
    closeAccountSheet();
    document.body.classList.add("privacy-shield");
    setNativePrivacyMode(true);
  });
  $("btn-dismiss-curtain")?.addEventListener("click", async () => {
    if (loadBiometricLockEnabled() && isAndroidBiometricAvailable()) {
      const res = await requestAndroidBiometricAuth("Unlock MSync", "Verify your identity to resume");
      if (!res.ok) {
        showToast(res.message || "Authentication required");
        return;
      }
    }
    document.body.classList.remove("privacy-shield");
    setNativePrivacyMode(Boolean(state.session?.activeProfile?.flagSecure || state.incognitoMode));
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state.session) {
      const locked = state.session.onAppBackground();
      if (locked) {
        saveRegistry(state.session.registry);
        onActiveProfileChanged();
      }
    }
  });

  // Reader ergonomics & chapter queue events
  $("reader-dim")?.addEventListener("input", (ev) => {
    saveAndApplyReaderPrefs({ dimPercent: Number(ev.target.value) });
  });
  $("reader-tint")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tint: ev.target.value });
  });
  $("reader-tap-zone")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ tapZone: ev.target.value });
  });
  $("reader-spread-offset")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ skipFirstPageInSpread: Boolean(ev.target.checked) });
  });
  $("reader-crop")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ autoCropMargins: Boolean(ev.target.checked) });
  });
  $("reader-preload")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ preloadNextChapter: Boolean(ev.target.checked) });
  });
  $("reader-volume-keys")?.addEventListener("change", (ev) => {
    saveAndApplyReaderPrefs({ volumeKeysTurnPages: Boolean(ev.target.checked) });
  });
  $("btn-reader-prev-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex - 1);
  });
  $("btn-reader-next-ch")?.addEventListener("click", () => {
    openQueuedChapter(state.reader.chapterQueueIndex + 1);
  });

  // Library multi-select bulk actions
  const exitSelectionMode = () => {
    state.selectionMode = false;
    state.selectedWorkIds.clear();
    renderLibrary();
  };
  $("btn-toggle-select")?.addEventListener("click", () => {
    state.selectionMode = !state.selectionMode;
    if (!state.selectionMode) state.selectedWorkIds.clear();
    renderLibrary();
  });
  $("btn-bulk-cancel")?.addEventListener("click", exitSelectionMode);
  $("btn-bulk-select-all")?.addEventListener("click", () => {
    const works = getLibrary();
    if (state.selectedWorkIds.size >= works.length) {
      state.selectedWorkIds.clear();
    } else {
      for (const w of works) state.selectedWorkIds.add(w.workId);
    }
    renderLibrary();
  });
  $("btn-bulk-download")?.addEventListener("click", async () => {
    const ids = new Set(state.selectedWorkIds);
    const selected = getLibrary().filter((w) => ids.has(w.workId));
    if (!selected.length) return;
    showToast(`Checking unread chapters for ${selected.length} title(s)…`);
    await plugins.bulkDownloadWorksUnread(selected);
    exitSelectionMode();
  });
  $("btn-bulk-category")?.addEventListener("click", () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    const catName = window.prompt(`Assign category to ${ids.length} selected title(s):`, "");
    const clean = String(catName || "").trim();
    if (!clean) return;
    const idSet = new Set(ids);
    const now = Date.now();
    const updated = getLibrary().map((w) => {
      if (!idSet.has(w.workId)) return w;
      const cats = Array.from(new Set([...(w.categories || []), clean]));
      return { ...w, categories: cats, categoriesUpdatedTs: now };
    });
    setLibrary(updated);
    exitSelectionMode();
    showToast(`Assigned "${clean}" to ${ids.length} title(s)`);
  });
  $("btn-bulk-mark-read")?.addEventListener("click", () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    for (const id of ids) {
      markNextChapterReadForWork(id);
    }
    exitSelectionMode();
    showToast(`Marked next chapter read on ${ids.length} title(s)`);
  });
  $("btn-bulk-delete")?.addEventListener("click", () => {
    const ids = Array.from(state.selectedWorkIds);
    if (!ids.length) return;
    if (!window.confirm(`Remove ${ids.length} selected title(s) from this profile?`)) return;
    const idSet = new Set(ids);
    setLibrary(getLibrary().filter((w) => !idSet.has(w.workId)));
    exitSelectionMode();
    renderHome();
    showToast(`Removed ${ids.length} title(s)`);
  });

  // Native-feeling swipe-to-dismiss gesture for all bottom sheets
  document.querySelectorAll(".backdrop.backdrop-sheet").forEach((backdrop) => {
    const sheet = backdrop.querySelector(".modal");
    if (!sheet) return;
    let startY = 0;
    let startTs = 0;
    let dragging = false;
    let currentDy = 0;

    sheet.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length !== 1 || !backdrop.classList.contains("open")) return;
        const onHandle = Boolean(ev.target.closest(".sheet-handle, .detail-hero, .account-header"));
        if (!onHandle && sheet.scrollTop > 2) return;
        startY = ev.touches[0].clientY;
        startTs = Date.now();
        dragging = true;
        currentDy = 0;
      },
      { passive: true },
    );

    sheet.addEventListener(
      "touchmove",
      (ev) => {
        if (!dragging || ev.touches.length !== 1) return;
        const dy = ev.touches[0].clientY - startY;
        if (dy <= 0 || sheet.scrollTop > 2) {
          if (currentDy > 0) {
            currentDy = 0;
            sheet.style.transform = "";
            backdrop.style.opacity = "";
          }
          return;
        }
        if (dy > 8) {
          ev.preventDefault();
          currentDy = dy;
          sheet.style.transition = "none";
          sheet.style.transform = `translateY(${dy.toFixed(1)}px)`;
          backdrop.style.opacity = String(Math.max(0.25, 1 - dy / 420));
        }
      },
      { passive: false },
    );

    const endDrag = () => {
      if (!dragging) return;
      dragging = false;
      const elapsed = Math.max(1, Date.now() - startTs);
      const velocity = currentDy / elapsed;
      sheet.style.transition = "";
      backdrop.style.opacity = "";
      if (currentDy >= 96 || (currentDy >= 36 && velocity > 0.55)) {
        backdrop.classList.remove("open");
        setTimeout(() => {
          sheet.style.transform = "";
        }, 280);
      } else {
        sheet.style.transform = "";
      }
      currentDy = 0;
    };
    sheet.addEventListener("touchend", endDrag, { passive: true });
    sheet.addEventListener("touchcancel", endDrag, { passive: true });
  });

  trackers.bindEvents();

  // Download Queue & floating status bar events
  const dlQueueModal = $("modal-download-queue");
  const openDownloadQueueModal = () => {
    closeAccountSheet();
    downloads.updateDownloadUi();
    dlQueueModal?.classList.add("open");
  };
  $("btn-open-download-queue")?.addEventListener("click", openDownloadQueueModal);
  $("btn-dl-bar-open")?.addEventListener("click", openDownloadQueueModal);
  $("btn-close-download-queue")?.addEventListener("click", () => dlQueueModal?.classList.remove("open"));
  dlQueueModal?.addEventListener("click", (ev) => {
    if (ev.target === dlQueueModal) dlQueueModal.classList.remove("open");
  });
  const toggleDownloadPause = () => {
    if (downloads.getSummary().paused) downloads.resumeQueue();
    else downloads.pauseQueue();
  };
  $("btn-dl-bar-pause")?.addEventListener("click", toggleDownloadPause);
  $("btn-dl-queue-pause")?.addEventListener("click", toggleDownloadPause);
  $("btn-dl-queue-clear")?.addEventListener("click", () => downloads.clearCompleted());
  $("btn-dl-queue-cancel-all")?.addEventListener("click", () => downloads.cancelAll());

  // Native Android in-app update checker row
  const appUpdateBtn = $("btn-check-app-update");
  if (appUpdateBtn && isNativeAndroidRuntime()) {
    appUpdateBtn.hidden = false;
    appUpdateBtn.addEventListener("click", () => {
      if (pendingUpdateInfo?.hasUpdate && pendingUpdateInfo.downloadUrl) {
        window.__MSYNC_ANDROID_BRIDGE__?.openExternalUrl?.(pendingUpdateInfo.downloadUrl);
        return;
      }
      checkNativeAppUpdate({ silent: false });
    });
  }

  // Sync & GLC Drive OAuth2 / PKCE events
  $("sync-backend")?.addEventListener("change", updateSyncBackendFields);
  $("btn-glc-oauth-signin")?.addEventListener("click", () => startGlcOAuthSignIn());
  $("btn-glc-oauth-switch")?.addEventListener("click", () => startGlcOAuthSignIn({ prompt: "login" }));
  $("btn-sync-quick-switch")?.addEventListener("click", () => startGlcOAuthSignIn({ prompt: "login" }));
  $("btn-sync-quick-signout")?.addEventListener("click", signOutAndRevokeGlcOAuth);
  $("btn-sync-quick-pull")?.addEventListener("click", triggerQuickSync);
  $("btn-sync-quick-push")?.addEventListener("click", pushSyncSnapshot);
  $("btn-account-glc-signin")?.addEventListener("click", () => {
    saveOnboardingSeen(true);
    closeAccountSheet();
    startGlcOAuthSignIn();
  });
  $("btn-glc-oauth-signout")?.addEventListener("click", signOutAndRevokeGlcOAuth);
  $("btn-sync-save")?.addEventListener("click", () => {
    saveProfileSyncConfig(getActiveProfile().profileId, readSyncForm());
    renderStatusFooter();
    showToast("Sync settings saved for active profile");
  });
  $("btn-sync-dryrun")?.addEventListener("click", runSyncDryRun);
  $("btn-sync-pull")?.addEventListener("click", () => pullSyncPeers());
  $("btn-sync-push")?.addEventListener("click", () => pushSyncSnapshot());

  // Opt-in chapter update alerts toggle (Android native POST_NOTIFICATIONS or browser Notification API)
  const alertsToggle = $("sync-update-alerts-toggle");
  if (alertsToggle) {
    alertsToggle.checked = loadUpdateAlertsConfig().enabled;
    alertsToggle.addEventListener("change", async () => {
      const enabled = Boolean(alertsToggle.checked);
      const prev = loadUpdateAlertsConfig();
      if (enabled) {
        if (isNativeAndroidRuntime()) {
          requestNativeNotificationPermission();
        } else if (typeof Notification !== "undefined" && Notification.permission === "default") {
          try {
            const perm = await Notification.requestPermission();
            if (perm !== "granted") {
              alertsToggle.checked = false;
              saveUpdateAlertsConfig({ ...prev, enabled: false });
              showToast("Browser notification permission was not granted");
              return;
            }
          } catch {
            // keep enabled for in-app toast fallback
          }
        }
      }
      saveUpdateAlertsConfig({ ...prev, enabled });
      showToast(enabled ? "Chapter update alerts enabled" : "Chapter update alerts disabled");
    });
  }

  // Flush pending local changes when backgrounding/closing and pull updates when returning or reconnecting
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      sync.flushPendingAutoPush();
    } else if (document.visibilityState === "visible") {
      sync.maybeAutoPullOnResume();
    }
  });
  window.addEventListener("online", () => {
    sync.maybeAutoPullOnResume({ force: true });
  });
  window.addEventListener("pagehide", () => {
    sync.flushPendingAutoPush();
  });

  // First-Run Welcome Onboarding sheet
  const onboardModal = $("modal-onboarding");
  const dismissOnboarding = () => {
    saveOnboardingSeen(true);
    onboardModal?.classList.remove("open");
  };
  $("btn-onboard-glc-signin")?.addEventListener("click", () => {
    dismissOnboarding();
    startGlcOAuthSignIn();
  });
  $("btn-onboard-glc-signup")?.addEventListener("click", () => {
    saveOnboardingSeen(true);
  });
  $("btn-onboard-byos")?.addEventListener("click", () => {
    dismissOnboarding();
    openAccountSheet("sync");
    if ($("sync-advanced-details")) $("sync-advanced-details").open = true;
  });
  $("btn-onboard-tachibk")?.addEventListener("click", () => {
    dismissOnboarding();
    openAccountSheet("backup");
  });
  $("btn-onboard-skip")?.addEventListener("click", dismissOnboarding);
  onboardModal?.addEventListener("click", (ev) => {
    if (ev.target === onboardModal) dismissOnboarding();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && onboardModal?.classList.contains("open")) {
      dismissOnboarding();
    }
  });

  social.bindSocialEvents();
  plugins.bindPluginAuthEvents();
  apkExt.bindEvents();
  creators.bindEvents();

  // Native Android volume-key reader handler
  window.__MSYNC_ANDROID_VOLUME__ = (direction) => reader.handleVolumeKey(direction);

  // Native Android back gesture / hardware back handler (returns true if consumed in-app)
  window.__MSYNC_ANDROID_BACK__ = () => {
    if (document.body.classList.contains("privacy-shield")) {
      document.body.classList.remove("privacy-shield");
      setNativePrivacyMode(Boolean(state.session?.activeProfile?.flagSecure));
      return true;
    }
    const openModals = [
      "modal-onboarding",
      "modal-chapter-comments",
      "modal-download-queue",
      "modal-downloads",
      "modal-work-detail",
      "modal-profile",
      "modal-pin",
      "modal-account",
      "modal-reader-display",
    ];
    for (const id of openModals) {
      const el = $(id);
      if (el?.classList.contains("open")) {
        if (id === "modal-onboarding") dismissOnboarding();
        else if (id === "modal-account") closeAccountSheet();
        else el.classList.remove("open");
        return true;
      }
    }
    const pluginDrawer = $("drawer-plugin-setup");
    if (pluginDrawer && !pluginDrawer.hidden) {
      pluginDrawer.hidden = true;
      return true;
    }
    if (state.activeView === "reader") {
      document.body.classList.remove("reader-chrome-hidden");
      setNativeImmersiveMode(false);
      switchView(state.previousView && state.previousView !== "reader" ? state.previousView : "library");
      return true;
    }
    const startTab = loadStartTab();
    if (state.activeView !== startTab) {
      switchView(startTab);
      return true;
    }
    return false;
  };
}

function maybeShowFirstRunOnboarding() {
  if (loadOnboardingSeen()) return;
  if (getLibrary().length > 0) return;
  if (isSyncConfiguredForProfile(getActiveProfile().profileId)) return;
  if (new URLSearchParams(window.location.search).has("code")) return;
  $("modal-onboarding")?.classList.add("open");
}

/* ---------- BOOTSTRAP ---------- */
async function boot() {
  applyTheme(loadTheme());
  applyLanguage(loadLanguage());
  applyGridColumns(state.gridColumns);
  syncStartTabControls();
  hydrateProviderForm();
  bindEvents();
  switchView(loadStartTab());
  loadAnchorCatalogOnce();

  if (isAndroidBiometricAvailable()) {
    if ($("btn-pin-biometric")) $("btn-pin-biometric").hidden = false;
    if (loadBiometricLockEnabled()) {
      document.body.classList.add("privacy-shield");
      requestAndroidBiometricAuth("Unlock MSync", "Use fingerprint, face, or device PIN").then((res) => {
        if (res.ok) document.body.classList.remove("privacy-shield");
      });
    }
  }

  if ("serviceWorker" in navigator && !isNativeAppRuntime()) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  try {
    state.bridge = await loadMsyncWasm();
    state.coreVersion = (() => {
      try {
        return unwrapEnvelope(state.bridge.version()) || "0.5.1";
      } catch {
        return "0.5.1";
      }
    })();
    state.session = new ProfileSessionController(
      state.bridge,
      loadRegistry(),
      (privacyEnabled) => {
        if (!privacyEnabled) document.body.classList.remove("privacy-shield");
        try {
          window.__MSYNC_ANDROID_BRIDGE__?.setPrivacyMode?.(Boolean(privacyEnabled));
        } catch {
          // ignore outside native Android
        }
      },
    );
    $("wasm-dot")?.classList.add("ready");
    if ($("wasm-label")) $("wasm-label").textContent = "Engine ready";
    onActiveProfileChanged();
    renderStatusFooter();
    updateNormalizerLab();
    const handledOAuth = await handleGlcOAuthCallbackOnBoot();
    await creators.handleCreatorDeepLinkOnBoot();
    try {
      const params = new URLSearchParams(window.location.search);
      const searchQ = params.get("q")?.trim();
      const addRepoUrl = params.get("addRepo")?.trim();
      const addRepoKey = params.get("key")?.trim() || null;
      if (addRepoUrl) {
        await plugins.handleAddRepoDeepLink(addRepoUrl, addRepoKey);
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("addRepo");
        cleanUrl.searchParams.delete("key");
        window.history.replaceState({}, "", cleanUrl.toString());
      } else if (searchQ) {
        state.searchQuery = searchQ;
        state.searchScope = "online";
        if ($("global-search-input")) $("global-search-input").value = searchQ;
        switchView("search");
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("q");
        window.history.replaceState({}, "", cleanUrl.toString());
      }
    } catch {
      // ignore invalid URL search params
    }
    maybeShowFirstRunOnboarding();
    startLiveSyncPolling();
    if (!handledOAuth && isSyncConfiguredForProfile(getActiveProfile().profileId)) {
      pullSyncPeers({ silent: true }).catch(() => {});
    }
    const alertCfg = loadUpdateAlertsConfig();
    if (alertCfg.enabled && Date.now() - alertCfg.lastCheckedAtMs > 30 * 60_000) {
      checkOnlineChapterUpdates({ silent: true }).catch(() => {});
    }
    backups.maybeRunScheduledBackup().catch(() => {});
    if (isNativeAndroidRuntime()) {
      checkNativeAppUpdate({ silent: true });
    }
  } catch (err) {
    $("wasm-dot")?.classList.add("error");
    if ($("wasm-label")) $("wasm-label").textContent = "Engine error";
    showToast(`Failed to initialize reader engine: ${err.message}`);
  }
}

boot();



