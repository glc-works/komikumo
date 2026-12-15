import {
  SuwayomiProvider,
  KomgaProvider,
  SourcePluginClient,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  saveCbzForProfile,
  listCbzForProfile,
  loadCbzRecord,
  deleteCbzRecord,
} from "../cbzStore.mjs";
import { loadCorsRelayConfig, loadDownloadPrefs, saveDownloadPrefs } from "../store.mjs";
import {
  bytesToBase64,
  escapeHtml,
  getPluginHttpFetch,
  getRuntimeHttpFetch,
  guessImageMime,
  naturalCompare,
} from "./runtime.mjs";

function slugPart(str, maxLen = 40) {
  return String(str || "item")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen) || "item";
}

function shortHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6);
}

export function buildOfflineChapterFileName(seriesTitle, chapter) {
  const chKey = String(chapter?.id || chapter?.bookId || chapter?.url || chapter?.chapterIndex || chapter?.name || "0");
  const numPart =
    typeof chapter?.chapterNumber === "number" && Number.isFinite(chapter.chapterNumber)
      ? `ch-${String(chapter.chapterNumber).replace(/[^0-9.]+/g, "")}`
      : slugPart(chapter?.name || "chapter", 20);
  return `${slugPart(seriesTitle, 32)}__${numPart}__${shortHash(`${seriesTitle}|${chKey}`)}.cbz`;
}

export function guessExtensionFromContentType(contentType, url = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("png")) return "png";
  if (ct.includes("webp")) return "webp";
  if (ct.includes("avif")) return "avif";
  if (ct.includes("gif")) return "gif";
  if (ct.includes("jpeg") || ct.includes("jpg")) return "jpg";
  const extMatch = String(url).split("?")[0].match(/\.(png|webp|avif|gif|jpe?g)$/i);
  return extMatch ? extMatch[1].toLowerCase().replace("jpeg", "jpg") : "jpg";
}

export function createDownloadManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    activeProfileAllowsNsfw,
    loadReaderChapter,
    revokeReaderUrls,
    renderOfflineCbzList,
    onQueueUpdated,
    showNativeNotification,
    updateNativeDownloadProgress,
    requestNativeNotificationPermission,
  } = ctx;

  const queue = [];
  const offlineByProfile = new Map();
  let paused = false;
  let workerRunning = false;
  let seq = 0;

  function getProfileId() {
    return getActiveProfile().profileId;
  }

  function getOfflineSet(profileId = getProfileId()) {
    let set = offlineByProfile.get(profileId);
    if (!set) {
      set = new Set();
      offlineByProfile.set(profileId, set);
    }
    return set;
  }

  async function refreshOfflineIndex(profileId = getProfileId()) {
    try {
      const records = await listCbzForProfile(profileId);
      const set = new Set(records.map((r) => r.fileName));
      offlineByProfile.set(profileId, set);
      updateDownloadUi();
      return set;
    } catch {
      return getOfflineSet(profileId);
    }
  }

  function isChapterDownloaded(seriesTitle, chapter, profileId = getProfileId()) {
    const fileName = buildOfflineChapterFileName(seriesTitle, chapter);
    return getOfflineSet(profileId).has(fileName);
  }

  function getChapterDownloadState(seriesTitle, chapter, profileId = getProfileId()) {
    const fileName = buildOfflineChapterFileName(seriesTitle, chapter);
    const activeItem = queue.find(
      (q) =>
        q.profileId === profileId &&
        q.fileName === fileName &&
        (q.status === "queued" || q.status === "downloading" || q.status === "error"),
    );
    return {
      fileName,
      downloaded: getOfflineSet(profileId).has(fileName),
      item: activeItem || null,
    };
  }

  async function openOfflineChapterIfAvailable(
    seriesTitle,
    chapter,
    { chapterQueue = null, chapterQueueIndex = -1 } = {},
  ) {
    if (!state.bridge) return false;
    const profileId = getProfileId();
    const fileName = buildOfflineChapterFileName(seriesTitle, chapter);
    if (!getOfflineSet(profileId).has(fileName)) return false;

    const recordId = `${profileId}::${fileName}`;
    try {
      const rec = await loadCbzRecord(recordId);
      if (!rec?.bytes) {
        getOfflineSet(profileId).delete(fileName);
        return false;
      }
      const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes);
      const inspected = unwrapEnvelope(state.bridge.inspectCbzBytes(bytes));
      const pages = Array.isArray(inspected?.pages)
        ? [...inspected.pages].sort(naturalCompare)
        : [];
      if (!pages.length) return false;

      const urls = [];
      for (const pageName of pages) {
        const entryBytes = state.bridge.readCbzEntryBytes(bytes, pageName);
        const blob = new Blob([entryBytes], { type: guessImageMime(pageName) });
        urls.push(URL.createObjectURL(blob));
      }

      revokeReaderUrls();
      $("modal-work-detail")?.classList.remove("open");
      const readerTitle = `${seriesTitle} — ${chapter.name}`;
      loadReaderChapter(
        readerTitle,
        urls,
        {
          seriesTitle,
          chapterTitle: chapter.name,
          chapterNumber: chapter.chapterNumber,
          offlineFileName: fileName,
        },
        { looseFiles: null, chapterQueue, chapterQueueIndex },
      );
      showToast(`Opened offline: ${chapter.name}`);
      return true;
    } catch {
      return false;
    }
  }

  async function deleteDownloadedChapter(seriesTitle, chapter, profileId = getProfileId()) {
    const fileName = buildOfflineChapterFileName(seriesTitle, chapter);
    const id = `${profileId}::${fileName}`;
    await deleteCbzRecord(id);
    getOfflineSet(profileId).delete(fileName);
    await renderOfflineCbzList?.();
    updateDownloadUi();
    onQueueUpdated?.();
    showToast(`Deleted offline copy of "${chapter.name}"`);
  }

  function enqueueChapter({
    providerType,
    baseUrl,
    authHeader,
    pluginBundle = null,
    sourceId = null,
    seriesTitle,
    chapter,
  }) {
    const profileId = getProfileId();
    const fileName = buildOfflineChapterFileName(seriesTitle, chapter);
    if (getOfflineSet(profileId).has(fileName)) {
      return { enqueued: false, reason: "already_offline" };
    }
    const existing = queue.find(
      (q) =>
        q.profileId === profileId &&
        q.fileName === fileName &&
        (q.status === "queued" || q.status === "downloading"),
    );
    if (existing) {
      return { enqueued: false, reason: "already_queued" };
    }

    requestNativeNotificationPermission?.();

    const item = {
      id: `dl_${++seq}_${Date.now().toString(36)}`,
      profileId,
      fileName,
      providerType,
      baseUrl,
      authHeader,
      pluginBundle,
      sourceId: sourceId || chapter?.sourceId || null,
      seriesTitle,
      chapter,
      status: "queued",
      completedPages: 0,
      totalPages: Number(chapter?.pageCount) || 0,
      error: null,
      addedAtMs: Date.now(),
    };
    queue.push(item);
    paused = false;
    updateDownloadUi();
    onQueueUpdated?.();
    void processQueue();
    return { enqueued: true, item };
  }

  function enqueueBulkChapters(items) {
    let added = 0;
    for (const item of items) {
      const res = enqueueChapter(item);
      if (res.enqueued) added += 1;
    }
    if (added > 0) {
      showToast(`Queued ${added} chapter(s) for offline download`);
    } else {
      showToast("All selected chapters are already downloaded or queued");
    }
    return added;
  }

  function pauseQueue() {
    paused = true;
    updateNativeDownloadProgress?.(false, "", "", 0, 0);
    updateDownloadUi();
    onQueueUpdated?.();
  }

  function resumeQueue() {
    paused = false;
    updateDownloadUi();
    onQueueUpdated?.();
    void processQueue();
  }

  function cancelItem(id) {
    const item = queue.find((q) => q.id === id);
    if (!item) return;
    if (item.status === "queued" || item.status === "downloading") {
      item.status = "canceled";
    } else {
      const idx = queue.indexOf(item);
      if (idx >= 0) queue.splice(idx, 1);
    }
    updateDownloadUi();
    onQueueUpdated?.();
  }

  function retryItem(id) {
    const item = queue.find((q) => q.id === id);
    if (!item) return;
    item.status = "queued";
    item.error = null;
    item.completedPages = 0;
    paused = false;
    updateDownloadUi();
    onQueueUpdated?.();
    void processQueue();
  }

  function cancelAll() {
    for (const item of queue) {
      if (item.status === "queued" || item.status === "downloading") {
        item.status = "canceled";
      }
    }
    paused = false;
    updateNativeDownloadProgress?.(false, "", "", 0, 0);
    updateDownloadUi();
    onQueueUpdated?.();
  }

  function clearCompleted() {
    for (let i = queue.length - 1; i >= 0; i--) {
      const st = queue[i].status;
      if (st === "done" || st === "canceled" || st === "error") {
        queue.splice(i, 1);
      }
    }
    updateDownloadUi();
    onQueueUpdated?.();
  }

  function getSummary() {
    const active = queue.find((q) => q.status === "downloading") || null;
    const queuedCount = queue.filter((q) => q.status === "queued").length;
    const doneCount = queue.filter((q) => q.status === "done").length;
    const errorCount = queue.filter((q) => q.status === "error").length;
    const offlineCount = getOfflineSet().size;
    return { active, queuedCount, doneCount, errorCount, offlineCount, paused };
  }

  async function downloadSingleItem(item) {
    if (!state.bridge) throw new Error("Reader engine not ready");
    const httpFetch =
      item.providerType === "msync_plugin"
        ? getPluginHttpFetch(loadCorsRelayConfig())
        : getRuntimeHttpFetch();

    const effectiveSourceId = item.sourceId || item.chapter?.sourceId;
    const pageInfo =
      item.providerType === "msync_creator"
        ? await ctx.creators.fetchCreatorPages(item.chapter.chapterId || item.chapter.id || item.chapter.url, item.baseUrl)
        : item.providerType === "android_apk"
          ? await ctx.apkExt.fetchApkPages(effectiveSourceId, item.chapter.url || item.chapter.id, item.chapter.name)
          : item.providerType === "msync_plugin"
            ? await new SourcePluginClient({ bridge: state.bridge, httpFetch }).pages({
                bundle: item.pluginBundle,
                allowNsfw: activeProfileAllowsNsfw(),
                chapterId: item.chapter.id || item.chapter.url,
              })
            : item.providerType === "komga"
              ? await new KomgaProvider({
                  baseUrl: item.baseUrl,
                  authHeader: item.authHeader,
                  httpFetch,
                }).listBookPages(item.chapter.bookId)
              : await new SuwayomiProvider({
                  baseUrl: item.baseUrl,
                  authHeader: item.authHeader,
                  httpFetch,
                }).listChapterPages(item.chapter.mangaId, item.chapter.chapterIndex);

    const pageUrls = Array.isArray(pageInfo?.pageUrls) ? pageInfo.pageUrls : [];
    if (!pageUrls.length) throw new Error("Source returned 0 pages");

    item.totalPages = pageUrls.length;
    item.completedPages = 0;
    const pluginHeaders =
      item.providerType === "msync_plugin" && item.pluginBundle?.headers
        ? item.pluginBundle.headers
        : null;

    const notifyProgress = () => {
      const remaining = queue.filter((q) => q.status === "queued").length;
      const body =
        remaining > 0
          ? `${item.chapter.name} (${item.completedPages}/${item.totalPages}) · +${remaining} queued`
          : `${item.chapter.name} (${item.completedPages}/${item.totalPages} pages)`;
      updateNativeDownloadProgress?.(
        true,
        `Downloading ${item.seriesTitle}`,
        body,
        item.completedPages,
        item.totalPages,
      );
      updateDownloadUi();
      onQueueUpdated?.();
    };
    notifyProgress();

    const pagesPayload = new Array(pageUrls.length);
    const concurrency = 3;
    let cursor = 0;

    async function worker() {
      while (cursor < pageUrls.length) {
        if (item.status === "canceled") return;
        while (paused && item.status !== "canceled") {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (item.status === "canceled") return;
        const idx = cursor++;
        let blob;
        if (item.providerType === "android_apk") {
          blob = await ctx.apkExt.fetchApkImageBlob(effectiveSourceId, pageUrls[idx]);
        } else {
          const headers = { ...(pluginHeaders || {}) };
          if (item.authHeader) headers.Authorization = item.authHeader;
          const resp = await httpFetch(pageUrls[idx], { method: "GET", headers });
          if (!resp.ok) {
            throw new Error(`Page ${idx + 1} failed: HTTP ${resp.status}`);
          }
          blob = await resp.blob();
        }
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const ext = guessExtensionFromContentType(blob.type, pageUrls[idx]);
        const padName = `${String(idx + 1).padStart(4, "0")}.${ext}`;
        pagesPayload[idx] = {
          name: padName,
          base64: bytesToBase64(bytes),
        };
        item.completedPages += 1;
        notifyProgress();
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, pageUrls.length) }, () => worker()),
    );

    if (item.status === "canceled") return;

    const meta = {
      seriesTitle: item.seriesTitle,
      chapterTitle: item.chapter.name,
      chapterNumber: item.chapter.chapterNumber ?? null,
    };
    const cbzBytes = state.bridge.packCbzBytes(JSON.stringify(pagesPayload), JSON.stringify(meta));
    await saveCbzForProfile(item.profileId, {
      title: `${item.seriesTitle} — ${item.chapter.name}`,
      fileName: item.fileName,
      pageCount: pagesPayload.length,
      meta,
      bytes: cbzBytes,
    });
    getOfflineSet(item.profileId).add(item.fileName);
    item.status = "done";
    await renderOfflineCbzList?.();
  }

  async function processQueue() {
    if (workerRunning) return;
    workerRunning = true;
    let finishedInBatch = 0;
    let failedInBatch = 0;
    let lastSeries = "";

    try {
      while (!paused) {
        const next = queue.find((q) => q.status === "queued");
        if (!next) break;
        next.status = "downloading";
        lastSeries = next.seriesTitle;
        updateDownloadUi();
        onQueueUpdated?.();

        try {
          await downloadSingleItem(next);
          if (next.status === "done") finishedInBatch += 1;
        } catch (err) {
          if (next.status !== "canceled") {
            next.status = "error";
            next.error = err?.message || "Download failed";
            failedInBatch += 1;
          }
        }
        updateDownloadUi();
        onQueueUpdated?.();
      }
    } finally {
      workerRunning = false;
      const stillPending = queue.some((q) => q.status === "queued" || q.status === "downloading");
      if (!stillPending || paused) {
        updateNativeDownloadProgress?.(false, "", "", 0, 0);
      }
      if (!stillPending && (finishedInBatch > 0 || failedInBatch > 0)) {
        const msg =
          failedInBatch > 0
            ? `${finishedInBatch} downloaded, ${failedInBatch} failed`
            : `${finishedInBatch} chapter(s) saved for offline reading`;
        showToast(msg);
        showNativeNotification?.(
          "downloads",
          2002,
          finishedInBatch > 0 ? `Downloaded ${lastSeries || "Chapters"}` : "Download Finished",
          msg,
        );
      }
      updateDownloadUi();
      onQueueUpdated?.();
    }
  }

  function updateDownloadUi() {
    const summary = getSummary();
    const bar = $("download-status-bar");
    const hasActivity = Boolean(summary.active) || summary.queuedCount > 0;
    if (bar) {
      bar.hidden = !hasActivity;
      if (hasActivity) {
        const item = summary.active || queue.find((q) => q.status === "queued");
        const titleEl = $("dl-bar-title");
        const metaEl = $("dl-bar-meta");
        const fillEl = $("dl-bar-fill");
        const pauseBtn = $("btn-dl-bar-pause");
        const pct =
          item && item.totalPages > 0
            ? Math.min(100, Math.round((item.completedPages / item.totalPages) * 100))
            : 0;
        if (titleEl) {
          titleEl.textContent = summary.paused
            ? `Paused · ${item?.seriesTitle || "Downloads"}`
            : `${item?.seriesTitle || "Downloading"} · ${item?.chapter?.name || ""}`;
        }
        if (metaEl) {
          const pagesText =
            item && item.totalPages > 0 ? `${item.completedPages}/${item.totalPages}` : "Starting…";
          metaEl.textContent =
            summary.queuedCount > 0 ? `${pagesText} · +${summary.queuedCount} queued` : pagesText;
        }
        if (fillEl) fillEl.style.width = `${pct}%`;
        if (pauseBtn) pauseBtn.textContent = summary.paused ? "Resume" : "Pause";
      }
    }

    const badge = $("account-downloads-badge");
    if (badge) {
      const count = (summary.active ? 1 : 0) + summary.queuedCount;
      badge.textContent = count > 0 ? `${count} active` : `${summary.offlineCount} offline`;
    }

    renderQueueModal();
  }

  function renderQueueModal() {
    const listEl = $("download-queue-list");
    if (!listEl) return;
    const summaryEl = $("download-queue-summary");
    const summary = getSummary();
    if (summaryEl) {
      summaryEl.textContent = `${summary.offlineCount} chapter(s) saved offline · ${
        (summary.active ? 1 : 0) + summary.queuedCount
      } in queue`;
    }
    const pauseBtn = $("btn-dl-queue-pause");
    if (pauseBtn) {
      pauseBtn.textContent = summary.paused ? "Resume All" : "Pause All";
      pauseBtn.hidden = !summary.active && summary.queuedCount === 0;
    }

    listEl.innerHTML = "";
    if (!queue.length) {
      listEl.innerHTML = `<div class="muted" style="font-size:13px;">No active chapter downloads. Open any online title and tap <strong>Download</strong> on a chapter to read offline.</div>`;
      return;
    }

    for (const item of [...queue].reverse()) {
      const row = document.createElement("div");
      row.className = "profile-item";
      const pct =
        item.totalPages > 0
          ? Math.min(100, Math.round((item.completedPages / item.totalPages) * 100))
          : 0;
      const statusLabel =
        item.status === "downloading"
          ? `Downloading ${item.completedPages}/${item.totalPages || "?"} (${pct}%)`
          : item.status === "queued"
            ? "Queued"
            : item.status === "done"
              ? `Saved offline (${item.totalPages} pages)`
              : item.status === "canceled"
                ? "Canceled"
                : `Failed: ${item.error || "Unknown error"}`;

      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(item.seriesTitle)} — ${escapeHtml(item.chapter.name)}</div>
          <div class="muted" style="font-size:12px;">${escapeHtml(statusLabel)}</div>
        </div>
        <div class="row" style="gap:6px;">
          ${
            item.status === "error" || item.status === "canceled"
              ? `<button class="btn btn-sm" data-dl-retry="${escapeHtml(item.id)}" type="button">Retry</button>`
              : ""
          }
          ${
            item.status === "queued" || item.status === "downloading"
              ? `<button class="btn btn-sm btn-ghost" data-dl-cancel="${escapeHtml(item.id)}" type="button">Cancel</button>`
              : ""
          }
        </div>
      `;
      row.querySelector("[data-dl-retry]")?.addEventListener("click", () => retryItem(item.id));
      row.querySelector("[data-dl-cancel]")?.addEventListener("click", () => cancelItem(item.id));
      listEl.appendChild(row);
    }
  }

  async function deleteDownloadedChapterByFileName(
    fileName,
    { profileId = getProfileId(), silent = false } = {},
  ) {
    if (!fileName || !getOfflineSet(profileId).has(fileName)) return false;
    const id = `${profileId}::${fileName}`;
    await deleteCbzRecord(id).catch(() => {});
    getOfflineSet(profileId).delete(fileName);
    await renderOfflineCbzList?.();
    updateDownloadUi();
    onQueueUpdated?.();
    if (!silent) showToast("Removed read offline chapter");
    return true;
  }

  function getDownloadPrefs(profileId = getProfileId()) {
    return loadDownloadPrefs(profileId);
  }

  function hydrateDownloadPrefs() {
    const prefs = loadDownloadPrefs(getProfileId());
    if ($("dl-auto-new-chapters")) $("dl-auto-new-chapters").checked = prefs.autoDownloadNewChapters;
    if ($("dl-auto-delete-read")) $("dl-auto-delete-read").checked = prefs.autoDeleteReadDownloads;
  }

  function wireDownloadPrefEvents() {
    $("dl-auto-new-chapters")?.addEventListener("change", (ev) => {
      const profileId = getProfileId();
      const prev = loadDownloadPrefs(profileId);
      saveDownloadPrefs(profileId, { ...prev, autoDownloadNewChapters: Boolean(ev.target.checked) });
      showToast(ev.target.checked ? "Auto-download new chapters enabled" : "Auto-download new chapters disabled");
    });
    $("dl-auto-delete-read")?.addEventListener("change", (ev) => {
      const profileId = getProfileId();
      const prev = loadDownloadPrefs(profileId);
      saveDownloadPrefs(profileId, { ...prev, autoDeleteReadDownloads: Boolean(ev.target.checked) });
      showToast(ev.target.checked ? "Auto-delete read downloads enabled" : "Auto-delete read downloads disabled");
    });
    hydrateDownloadPrefs();
  }

  return {
    refreshOfflineIndex,
    isChapterDownloaded,
    getChapterDownloadState,
    openOfflineChapterIfAvailable,
    deleteDownloadedChapter,
    deleteDownloadedChapterByFileName,
    getDownloadPrefs,
    hydrateDownloadPrefs,
    wireDownloadPrefEvents,
    enqueueChapter,
    enqueueBulkChapters,
    pauseQueue,
    resumeQueue,
    cancelItem,
    retryItem,
    cancelAll,
    clearCompleted,
    getSummary,
    updateDownloadUi,
  };
}

