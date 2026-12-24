import {
  SuwayomiProvider,
  KomgaProvider,
  SourcePluginClient,
  detectMissingChapters,
  extractPdfComicPages,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  normalizeReaderPrefs,
  resolveTapAction,
  computeReaderOverlayStyle,
  computeSpreadSlice,
  hasWebtoonMetadataHint,
  shouldAutoSwitchToWebtoon,
} from "../readerPrefs.mjs";
import {
  loadProfileProgress,
  saveProfileProgress,
  loadProfileReaderPrefs,
  saveProfileReaderPrefs,
} from "../store.mjs";
import { triggerHaptic } from "./haptics.mjs";
import {
  saveCbzForProfile,
  listCbzForProfile,
  loadCbzRecord,
  deleteCbzRecord,
} from "../cbzStore.mjs";
import {
  bytesToBase64,
  escapeHtml,
  getRuntimeHttpFetch,
  guessImageMime,
  naturalCompare,
} from "./runtime.mjs";

export function createReaderManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    renderTopbarSubtitle,
    switchView,
    toCanonicalWorkPayload,
  } = ctx;
  const openOnlineChapter = (...args) => ctx.plugins.openOnlineChapter(...args);
  const activeProfileAllowsNsfw = (...args) => ctx.plugins.activeProfileAllowsNsfw(...args);
  const resolvePageUrlsForReader = (...args) => ctx.plugins.resolvePageUrlsForReader(...args);
  const getProviderRuntimeConfig = (...args) => ctx.plugins.getProviderRuntimeConfig(...args);

  function revokeReaderUrls() {
    for (const url of state.reader.urls) {
      if (typeof url === "string" && url.startsWith("blob:")) {
        URL.revokeObjectURL(url);
      }
    }
    state.reader.urls = [];
  }

  async function openPdfBytes(bytes, fileName, { persist = true } = {}) {
    const pages = extractPdfComicPages(bytes);
    if (!pages.length) {
      throw new Error("No embedded comic page images found in this PDF file.");
    }
    revokeReaderUrls();
    const urls = pages.map((p) => URL.createObjectURL(new Blob([p.bytes], { type: p.mime })));
    const title = String(fileName || "Comic.pdf").replace(/\.pdf$/i, "");
    loadReaderChapter(title, urls, { seriesTitle: title, chapterTitle: title }, { looseFiles: null });
    const MAX_IDB_PERSIST_PDF_BYTES = 50 * 1024 * 1024;
    if (persist && bytes.byteLength <= MAX_IDB_PERSIST_PDF_BYTES) {
      saveCbzForProfile(getActiveProfile().profileId, {
        title,
        fileName,
        pageCount: urls.length,
        meta: { seriesTitle: title, chapterTitle: title },
        bytes,
      })
        .then(() => renderOfflineCbzShelf())
        .catch(() => {});
    }
    const cacheNote = persist && bytes.byteLength > MAX_IDB_PERSIST_PDF_BYTES ? " · opened in memory (>50 MB)" : "";
    showToast(`Opened PDF ${fileName} (${urls.length} pages${cacheNote})`);
  }

  async function openCbzBytes(bytes, fileName, { persist = true } = {}) {
    if (String(fileName || "").toLowerCase().endsWith(".pdf")) {
      await openPdfBytes(bytes, fileName, { persist });
      return;
    }
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const info = unwrapEnvelope(state.bridge.inspectCbzBytes(bytes));
    revokeReaderUrls();

    const urls = info.pages.map((entryName) => {
      const pageBytes = state.bridge.readCbzEntryBytes(bytes, entryName);
      const blob = new Blob([pageBytes], { type: guessImageMime(entryName) });
      return URL.createObjectURL(blob);
    });

    const title = info.meta?.seriesTitle
      ? `${info.meta.seriesTitle} — ${info.meta.chapterTitle || fileName}`
      : fileName;
    loadReaderChapter(title, urls, info.meta || null, { looseFiles: null });

    if (persist) {
      saveCbzForProfile(getActiveProfile().profileId, {
        title,
        fileName,
        pageCount: urls.length,
        meta: info.meta || null,
        bytes,
      })
        .then(() => renderOfflineCbzShelf())
        .catch(() => {});
    }
    showToast(`Opened ${fileName} (${urls.length} pages via Rust WASM)`);
  }

  async function openCbzFile(file) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await openCbzBytes(bytes, file.name, { persist: true });
    } catch (err) {
      showToast(`File error: ${err.message}`);
    }
  }

  function resetReaderOnProfileSwitch() {
    revokeReaderUrls();
    state.reader = {
      title: "",
      mode: $("reader-mode")?.value || "webtoon",
      pageIndex: 0,
      urls: [],
      meta: null,
      looseFiles: null,
    };
    if ($("reader-title")) $("reader-title").textContent = "No chapter loaded";
    if ($("reader-scrubber")) $("reader-scrubber").hidden = true;
    if ($("btn-reader-pack-cbz")) $("btn-reader-pack-cbz").hidden = true;
    if ($("reader-stage")) {
      $("reader-stage").innerHTML = `
        <div class="dropzone" id="cbz-dropzone" style="margin:24px; max-width:540px;">
          <div class="dropzone-title">Drop a .cbz, .pdf archive or loose chapter images here</div>
          <div class="dropzone-sub">Parsed 100% locally with natural page sorting (<code>2.jpg</code> before <code>10.jpg</code>), <code>ComicInfo.xml</code>, <code>msync.json</code>, and PDF comic pages.</div>
        </div>`;
    }
  }

  async function renderOfflineCbzShelf() {
    const listEl = $("offline-cbz-list");
    if (!listEl) return;
    try {
      const profileId = getActiveProfile().profileId;
      const records = await listCbzForProfile(profileId);
      listEl.innerHTML = "";
      if (!records.length) {
        listEl.innerHTML = `<div class="muted" style="font-size:13px;">No offline .cbz or .pdf chapters cached in this profile yet.</div>`;
        return;
      }
      const works = getLibrary();
      const pairedByPath = new Map();
      if (state.bridge && works.length > 0) {
        try {
          const candidates = records.map((rec) => ({
            path: String(rec.id),
            seriesFolder: rec.meta?.seriesTitle || null,
            chapterFolder: rec.meta?.chapterTitle || rec.fileName.replace(/\.(cbz|zip)$/i, ""),
            meta: rec.meta || null,
          }));
          const paired = unwrapEnvelope(
            state.bridge.pairDownloads(
              JSON.stringify({
                candidates,
                works: works.map(toCanonicalWorkPayload),
              }),
            ),
          );
          for (const p of paired || []) {
            if (p.workId) pairedByPath.set(p.path, p);
          }
        } catch {
          // ignore pairing error
        }
      }
      for (const rec of records) {
        const mb = (rec.sizeBytes / (1024 * 1024)).toFixed(1);
        const paired = pairedByPath.get(String(rec.id));
        const pairedBadge = paired
          ? `<span class="tag-badge sage">Paired · ${escapeHtml(paired.matchedWorkTitle || paired.workId)}${
              typeof paired.chapterNumber === "number"
                ? ` · Ch. ${paired.chapterNumber}`
                : paired.isExtra
                  ? " · Extra"
                  : ""
            }</span>`
          : "";
        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div>
            <div style="font-weight:600;">${escapeHtml(rec.title)}</div>
            <div class="row" style="margin-top:4px; gap:6px; flex-wrap:wrap;">
              <span class="tag-badge">${rec.pageCount} pages</span>
              <span class="tag-badge">${mb} MB</span>
              ${pairedBadge}
            </div>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-sm" data-open>Read</button>
            <button class="btn btn-sm" data-delete>Remove</button>
          </div>
        `;
        row.querySelector("[data-open]").addEventListener("click", async () => {
          const full = await loadCbzRecord(rec.id);
          if (full?.bytes) {
            await openCbzBytes(full.bytes, full.fileName, { persist: false });
          }
        });
        row.querySelector("[data-delete]").addEventListener("click", async () => {
          await deleteCbzRecord(rec.id);
          renderOfflineCbzShelf();
          showToast(`Removed cached "${rec.title}"`);
        });
        listEl.appendChild(row);
      }
    } catch {
      listEl.innerHTML = `<div class="muted" style="font-size:13px;">Offline IndexedDB cache unavailable in this browser context.</div>`;
    }
  }


  function openLooseFolderFiles(fileList) {
    const imageFiles = Array.from(fileList)
      .filter((f) => /\.(jpe?g|png|webp|avif|gif|bmp)$/i.test(f.name))
      .sort((a, b) => naturalCompare(a.name, b.name));
    if (imageFiles.length === 0) {
      showToast("No image pages found in selected folder.");
      return;
    }
    revokeReaderUrls();
    const urls = imageFiles.map((f) => URL.createObjectURL(f));
    const folderName = imageFiles[0].webkitRelativePath?.split("/")[0] || "Local Folder Chapter";
    loadReaderChapter(folderName, urls, null, { looseFiles: imageFiles });
    showToast(`Opened ${folderName} (${urls.length} loose pages)`);
  }

  async function packLooseFolderToCbz() {
    if (!state.bridge) {
      showToast("Rust WASM is still loading…");
      return;
    }
    const files = state.reader.looseFiles;
    if (!Array.isArray(files) || files.length === 0) {
      showToast("Open a loose image folder first to pack into .cbz.");
      return;
    }
    const btn = $("btn-reader-pack-cbz");
    btn.disabled = true;
    const origLabel = btn.textContent;
    btn.textContent = "Packing…";
    try {
      const pages = [];
      for (const file of files) {
        const buf = new Uint8Array(await file.arrayBuffer());
        pages.push({ name: file.name, dataBase64: bytesToBase64(buf) });
      }
      const folderName = state.reader.title || "chapter";
      let chapterNumber = null;
      try {
        const parsed = unwrapEnvelope(state.bridge.parseChapterNumber(folderName));
        if (typeof parsed?.number === "number" && Number.isFinite(parsed.number)) {
          chapterNumber = parsed.number;
        }
      } catch {
        // optional
      }
      const meta = {
        seriesTitle: folderName,
        chapterTitle: folderName,
        ...(chapterNumber !== null ? { chapterNumber } : {}),
        canonicalTags: [],
      };
      const cbzBytes = state.bridge.packCbzBytes(JSON.stringify(pages), JSON.stringify(meta));
      const safeFileName = `${folderName.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "chapter"}.cbz`;

      await saveCbzForProfile(getActiveProfile().profileId, {
        title: folderName,
        fileName: safeFileName,
        pageCount: pages.length,
        meta,
        bytes: cbzBytes,
      }).catch(() => {});
      renderOfflineCbzShelf();

      const blob = new Blob([cbzBytes], { type: "application/vnd.comicbook+zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = safeFileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast(`Packed ${pages.length} pages into ${safeFileName} (with ComicInfo.xml + msync.json)`);
    } catch (err) {
      showToast(`Pack to .cbz failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  function hydrateReaderPrefs() {
    const prefs = normalizeReaderPrefs(loadProfileReaderPrefs(getActiveProfile().profileId));
    state.reader.prefs = prefs;
    if ($("reader-dim")) $("reader-dim").value = String(prefs.dimPercent);
    if ($("reader-dim-val")) $("reader-dim-val").textContent = `${prefs.dimPercent}%`;
    if ($("reader-autoscroll-speed")) $("reader-autoscroll-speed").value = String(prefs.autoScrollSpeed);
    if ($("reader-autoscroll-speed-val")) $("reader-autoscroll-speed-val").textContent = String(prefs.autoScrollSpeed);
    if ($("reader-tint")) $("reader-tint").value = prefs.tint;
    if ($("reader-tap-zone")) $("reader-tap-zone").value = prefs.tapZone;
    if ($("reader-auto-webtoon")) $("reader-auto-webtoon").checked = prefs.autoDetectWebtoon !== false;
    if ($("reader-crop")) $("reader-crop").checked = prefs.autoCropMargins;
    if ($("reader-preload")) $("reader-preload").checked = prefs.preloadNextChapter;
    if ($("reader-volume-keys")) $("reader-volume-keys").checked = Boolean(prefs.volumeKeysTurnPages);
    if ($("reader-spread-offset")) $("reader-spread-offset").checked = prefs.skipFirstPageInSpread !== false;
    ctx.setNativeVolumeKeysEnabled?.(state.activeView === "reader" && Boolean(prefs.volumeKeysTurnPages));
    applyReaderVisualPrefs();
  }

  function saveAndApplyReaderPrefs(partial) {
    const next = normalizeReaderPrefs({ ...state.reader.prefs, ...partial });
    state.reader.prefs = next;
    saveProfileReaderPrefs(getActiveProfile().profileId, next);
    if ($("reader-dim-val")) $("reader-dim-val").textContent = `${next.dimPercent}%`;
    if ($("reader-autoscroll-speed-val")) $("reader-autoscroll-speed-val").textContent = String(next.autoScrollSpeed);
    ctx.setNativeVolumeKeysEnabled?.(state.activeView === "reader" && Boolean(next.volumeKeysTurnPages));
    applyReaderVisualPrefs();
    if ("skipFirstPageInSpread" in partial && (state.reader.mode === "double" || state.reader.mode === "double_ltr")) {
      renderReaderStage();
    }
  }

  function applyReaderVisualPrefs() {
    const stage = $("reader-stage");
    if (!stage) return;
    const prefs = state.reader.prefs || normalizeReaderPrefs();
    stage.classList.toggle("reader-crop-margins", Boolean(prefs.autoCropMargins));

    const style = computeReaderOverlayStyle(prefs);
    stage.style.setProperty("--reader-img-filter", style.cssFilter || "none");
    let overlay = stage.querySelector(".reader-color-overlay");
    if (style.visible) {
      if (!overlay) {
        overlay = document.createElement("div");
        overlay.className = "reader-color-overlay";
        stage.appendChild(overlay);
      }
      overlay.style.background = style.background;
      overlay.style.mixBlendMode = style.mixBlendMode;
    } else if (overlay) {
      overlay.remove();
    }
  }

  function attachReaderZoomController(stage, contentEl) {
    let scale = 1;
    let tx = 0;
    let ty = 0;
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let panStartX = 0;
    let panStartY = 0;
    let panBaseX = 0;
    let panBaseY = 0;
    let isPanning = false;
    let lastTapMs = 0;
    let suppressNextClick = false;

    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "reader-zoom-pill";
    pill.hidden = true;
    pill.textContent = "1.0× · Reset";
    stage.appendChild(pill);

    const clampPan = () => {
      if (scale <= 1.01) {
        tx = 0;
        ty = 0;
        return;
      }
      const maxX = Math.max(0, (contentEl.clientWidth * (scale - 1)) / 2 + 40);
      const maxY = Math.max(0, (contentEl.clientHeight * (scale - 1)) / 2 + 80);
      tx = Math.max(-maxX, Math.min(maxX, tx));
      ty = Math.max(-maxY, Math.min(maxY, ty));
    };

    const applyTransform = (animate = false) => {
      clampPan();
      contentEl.style.transition = animate ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)" : "none";
      contentEl.style.transform =
        scale > 1.01 ? `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(3)})` : "none";
      stage.classList.toggle("is-zoomed", scale > 1.01);
      pill.hidden = scale <= 1.02;
      if (!pill.hidden) {
        pill.textContent = `${scale.toFixed(1)}× · Reset`;
      }
    };

    const resetZoom = () => {
      scale = 1;
      tx = 0;
      ty = 0;
      applyTransform(true);
    };

    pill.addEventListener("click", (ev) => {
      ev.stopPropagation();
      resetZoom();
    });

    const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

    contentEl.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length === 2) {
          pinchStartDist = touchDist(ev.touches[0], ev.touches[1]);
          pinchStartScale = scale;
          isPanning = false;
          suppressNextClick = true;
        } else if (ev.touches.length === 1) {
          const now = Date.now();
          if (now - lastTapMs < 290) {
            lastTapMs = 0;
            suppressNextClick = true;
            if (scale > 1.1) {
              resetZoom();
            } else {
              const rect = contentEl.getBoundingClientRect();
              const cx = ev.touches[0].clientX - (rect.left + rect.width / 2);
              const cy = ev.touches[0].clientY - (rect.top + rect.height / 2);
              scale = 2.2;
              tx = -cx * 0.7;
              ty = -cy * 0.7;
              applyTransform(true);
            }
            return;
          }
          lastTapMs = now;
          if (scale > 1.02) {
            isPanning = true;
            panStartX = ev.touches[0].clientX;
            panStartY = ev.touches[0].clientY;
            panBaseX = tx;
            panBaseY = ty;
          }
        }
      },
      { passive: true },
    );

    contentEl.addEventListener(
      "touchmove",
      (ev) => {
        if (ev.touches.length === 2 && pinchStartDist > 0) {
          ev.preventDefault();
          const ratio = touchDist(ev.touches[0], ev.touches[1]) / pinchStartDist;
          scale = Math.max(1, Math.min(3.5, pinchStartScale * ratio));
          suppressNextClick = true;
          applyTransform(false);
        } else if (ev.touches.length === 1 && isPanning && scale > 1.02) {
          ev.preventDefault();
          tx = panBaseX + (ev.touches[0].clientX - panStartX);
          ty = panBaseY + (ev.touches[0].clientY - panStartY);
          suppressNextClick = true;
          applyTransform(false);
        }
      },
      { passive: false },
    );

    contentEl.addEventListener(
      "touchend",
      () => {
        pinchStartDist = 0;
        isPanning = false;
        if (scale < 1.05) {
          resetZoom();
        }
      },
      { passive: true },
    );

    contentEl.addEventListener("dblclick", (ev) => {
      if (ev.target.closest("button, a, .reader-next-chapter-card")) return;
      ev.preventDefault();
      suppressNextClick = true;
      if (scale > 1.1) {
        resetZoom();
      } else {
        const rect = contentEl.getBoundingClientRect();
        const cx = ev.clientX - (rect.left + rect.width / 2);
        const cy = ev.clientY - (rect.top + rect.height / 2);
        scale = 2.1;
        tx = -cx * 0.65;
        ty = -cy * 0.65;
        applyTransform(true);
      }
    });

    contentEl.addEventListener(
      "wheel",
      (ev) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        const delta = ev.deltaY < 0 ? 0.25 : -0.25;
        scale = Math.max(1, Math.min(3.5, scale + delta));
        applyTransform(false);
      },
      { passive: false },
    );

    return {
      isZoomed: () => scale > 1.05,
      consumeSuppressedClick: () => {
        if (suppressNextClick) {
          suppressNextClick = false;
          return true;
        }
        return false;
      },
      resetZoom,
    };
  }

  function updateChapterQueueButtons() {
    const q = state.reader.chapterQueue;
    const idx = state.reader.chapterQueueIndex;
    const hasQueue = Array.isArray(q) && q.length > 1 && idx >= 0;
    if ($("btn-reader-prev-ch")) {
      $("btn-reader-prev-ch").hidden = !hasQueue;
      $("btn-reader-prev-ch").disabled = !hasQueue || idx <= 0;
    }
    if ($("btn-reader-next-ch")) {
      $("btn-reader-next-ch").hidden = !hasQueue;
      $("btn-reader-next-ch").disabled = !hasQueue || idx >= q.length - 1;
    }
  }

  function maybePreloadNextChapter() {
    const prefs = state.reader.prefs || normalizeReaderPrefs();
    if (!prefs.preloadNextChapter) return;
    const q = state.reader.chapterQueue;
    const nextIdx = state.reader.chapterQueueIndex + 1;
    if (!Array.isArray(q) || nextIdx < 0 || nextIdx >= q.length) return;
    if (state.reader.preloadedNext?.index === nextIdx) return;
    const remainingPages = state.reader.urls.length - 1 - state.reader.pageIndex;
    if (remainingPages > 3 && state.reader.mode !== "webtoon") return;

    const nextItem = q[nextIdx];
    state.reader.preloadedNext = { index: nextIdx, pending: true, urls: null };
    if (nextItem.kind === "online") {
      const baseHttpFetch = getRuntimeHttpFetch();
      let fetchPages = null;
      if (nextItem.providerType === "msync_plugin" && nextItem.pluginBundle && state.bridge) {
        const pluginFetch = ctx.plugins?.getPluginFetchFor?.(nextItem.pluginBundle) || baseHttpFetch;
        fetchPages = new SourcePluginClient({ bridge: state.bridge, httpFetch: pluginFetch }).pages({
          bundle: nextItem.pluginBundle,
          allowNsfw: activeProfileAllowsNsfw(),
          chapterId: nextItem.chapter.id || nextItem.chapter.url,
        });
      } else if (nextItem.providerType === "komga" && nextItem.baseUrl) {
        fetchPages = new KomgaProvider({
          baseUrl: nextItem.baseUrl,
          authHeader: nextItem.authHeader,
          httpFetch: baseHttpFetch,
        }).listBookPages(nextItem.chapter.bookId);
      } else if (nextItem.providerType === "suwayomi" && nextItem.baseUrl) {
        fetchPages = new SuwayomiProvider({
          baseUrl: nextItem.baseUrl,
          authHeader: nextItem.authHeader,
          httpFetch: baseHttpFetch,
        }).listChapterPages(nextItem.chapter.mangaId, nextItem.chapter.chapterIndex);
      } else {
        // android_apk & msync_creator resolve pages on demand; don't fall through to SuwayomiProvider.
        state.reader.preloadedNext = null;
        return;
      }
      fetchPages
        .then((info) => {
          if (!nextItem.authHeader && nextItem.providerType !== "msync_plugin") {
            for (const u of (info.pageUrls || []).slice(0, 4)) {
              const img = new Image();
              img.src = u;
            }
          }
          state.reader.preloadedNext = { index: nextIdx, pending: false, pageInfo: info };
        })
        .catch(() => {
          state.reader.preloadedNext = null;
        });
    }
  }

  async function openQueuedChapter(targetIndex) {
    const q = state.reader.chapterQueue;
    if (!Array.isArray(q) || targetIndex < 0 || targetIndex >= q.length) return;
    const item = q[targetIndex];
    if (item.kind === "online") {
      await openOnlineChapter({
        providerType: item.providerType,
        baseUrl: item.baseUrl,
        authHeader: item.authHeader,
        pluginBundle: item.pluginBundle || null,
        seriesTitle: item.seriesTitle,
        chapter: item.chapter,
        chapterQueue: q,
        chapterQueueIndex: targetIndex,
      });
    }
  }

  let autoScrollRaf = null;
  let autoScrollLastTs = 0;
  let autoScrollPagedTimer = null;
  let autoScrollActive = false;

  function updateAutoScrollButtonUi() {
    const btn = $("btn-reader-autoscroll");
    if (!btn) return;
    btn.setAttribute("aria-pressed", autoScrollActive ? "true" : "false");
    btn.classList.toggle("btn-primary", autoScrollActive);
    btn.classList.toggle("btn-ghost", !autoScrollActive);
    const labelSpan = btn.querySelector("[data-i18n]");
    const label = labelSpan ? labelSpan.textContent : "Auto-Scroll";
    if (btn.firstChild && btn.firstChild.nodeType === 3) {
      btn.firstChild.textContent = autoScrollActive ? "⏸ " : "▶ ";
    } else if (!labelSpan) {
      btn.textContent = `${autoScrollActive ? "⏸" : "▶"} ${label}`;
    }
  }

  function stopAutoScroll({ silent = true } = {}) {
    if (autoScrollRaf != null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(autoScrollRaf);
    }
    autoScrollRaf = null;
    autoScrollLastTs = 0;
    if (autoScrollPagedTimer != null) {
      clearInterval(autoScrollPagedTimer);
      autoScrollPagedTimer = null;
    }
    const wasActive = autoScrollActive;
    autoScrollActive = false;
    updateAutoScrollButtonUi();
    if (!silent && wasActive) {
      showToast("Auto-Scroll paused");
    }
  }

  function startAutoScroll() {
    if (state.activeView !== "reader" || !state.reader.urls?.length) return;
    stopAutoScroll({ silent: true });
    autoScrollActive = true;
    updateAutoScrollButtonUi();

    if (state.reader.mode === "webtoon") {
      const tick = (ts) => {
        if (!autoScrollActive || state.activeView !== "reader" || state.reader.mode !== "webtoon") {
          stopAutoScroll({ silent: true });
          return;
        }
        if (autoScrollLastTs > 0) {
          const dtSec = Math.min(0.1, (ts - autoScrollLastTs) / 1000);
          const speed = state.reader.prefs?.autoScrollSpeed || 42;
          const stage = $("reader-stage");
          const scrollEl =
            stage && stage.scrollHeight > stage.clientHeight + 20
              ? stage
              : document.scrollingElement || document.documentElement;
          if (scrollEl) {
            const atBottom =
              scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 4;
            if (atBottom) {
              stopAutoScroll({ silent: true });
              return;
            }
            scrollEl.scrollTop += speed * dtSec;
          }
        }
        autoScrollLastTs = ts;
        autoScrollRaf = requestAnimationFrame(tick);
      };
      autoScrollRaf = requestAnimationFrame(tick);
    } else {
      const speed = state.reader.prefs?.autoScrollSpeed || 42;
      const intervalMs = Math.max(1800, Math.round(9000 - (speed / 120) * 6800));
      autoScrollPagedTimer = setInterval(() => {
        if (!autoScrollActive || state.activeView !== "reader") {
          stopAutoScroll({ silent: true });
          return;
        }
        if (state.reader.showingTransition === "next") {
          stopAutoScroll({ silent: true });
          return;
        }
        stepReader(1);
      }, intervalMs);
    }
  }

  function toggleAutoScroll() {
    if (autoScrollActive) {
      stopAutoScroll({ silent: false });
    } else {
      startAutoScroll();
    }
  }

  function resolveCurrentWorkKey(meta, title) {
    const raw = meta?.workId || meta?.seriesTitle || state.detailWorkId || title || "";
    return String(raw).trim().toLowerCase();
  }

  function setUserReadingMode(mode) {
    stopAutoScroll({ silent: true });
    state.reader.mode = mode;
    if ($("reader-mode")) $("reader-mode").value = mode;
    const workKey = resolveCurrentWorkKey(state.reader.meta, state.reader.title);
    if (workKey) {
      const prevModes = state.reader.prefs?.workModes || {};
      const nextModes = { ...prevModes, [workKey]: mode };
      const entries = Object.entries(nextModes);
      const capped = entries.length > 400 ? Object.fromEntries(entries.slice(-400)) : nextModes;
      saveAndApplyReaderPrefs({ workModes: capped });
    }
    renderReaderStage();
  }

  function loadReaderChapter(title, urls, meta, { looseFiles = null, chapterQueue = null, chapterQueueIndex = -1 } = {}) {
    stopAutoScroll({ silent: true });
    const profileId = getActiveProfile().profileId;
    const progress = loadProfileProgress(profileId);
    const savedEntry = progress[title];
    const rawSaved = typeof savedEntry === "number" ? savedEntry : Number(savedEntry?.page) || 0;
    const savedIdx = Math.max(0, Math.min(rawSaved, Math.max(0, urls.length - 1)));
    const prefs = normalizeReaderPrefs(loadProfileReaderPrefs(profileId));

    const workKey = resolveCurrentWorkKey(meta, title);
    const manualMode = workKey ? prefs.workModes?.[workKey] : null;
    let resolvedMode = manualMode || $("reader-mode")?.value || "webtoon";
    let autoSwitchedMeta = false;

    if (!manualMode && prefs.autoDetectWebtoon && resolvedMode !== "webtoon") {
      const activeWork = getLibrary().find(
        (w) =>
          (meta?.workId && w.workId === meta.workId) ||
          (state.detailWorkId && w.workId === state.detailWorkId),
      );
      const genreHints = [
        ...(Array.isArray(activeWork?.canonicalTags) ? activeWork.canonicalTags : []),
        ...(Array.isArray(meta?.genres) ? meta.genres : []),
      ];
      if (hasWebtoonMetadataHint(genreHints)) {
        resolvedMode = "webtoon";
        autoSwitchedMeta = true;
      }
    }

    if ($("reader-mode")) $("reader-mode").value = resolvedMode;

    state.reader = {
      title,
      mode: resolvedMode,
      pageIndex: savedIdx,
      showingTransition: null, // null | "next" | "prev"
      urls,
      meta,
      looseFiles,
      chapterQueue,
      chapterQueueIndex,
      preloadedNext: null,
      prefs,
      hasManualMode: Boolean(manualMode),
      sampledDims: [],
      autoWebtoonTriggered: autoSwitchedMeta,
    };
    $("reader-title").textContent = title;
    $("reader-scrubber").hidden = false;
    $("btn-reader-pack-cbz").hidden = !(Array.isArray(looseFiles) && looseFiles.length > 0);
    $("reader-range").max = String(Math.max(0, urls.length - 1));
    $("reader-range").value = String(savedIdx);
    if (meta?.workId) {
      $("reader-meta-badge").textContent = `msync.json · ${meta.workId}`;
      $("reader-meta-badge").hidden = false;
    } else {
      $("reader-meta-badge").hidden = true;
    }
    document.body.classList.remove("reader-chrome-hidden");
    updateChapterQueueButtons();
    renderReaderStage();
    maybePreloadNextChapter();
    switchView("reader");
    if (autoSwitchedMeta) {
      showToast("Auto-switched to Webtoon mode");
    }
  }

  function persistReaderProgress() {
    if (!state.reader.title) return;
    if (state.incognitoMode) return;
    const profileId = getActiveProfile().profileId;
    const progress = loadProfileProgress(profileId);
    const prev = progress[state.reader.title] && typeof progress[state.reader.title] === "object"
      ? progress[state.reader.title]
      : {};
    const now = Date.now();
    const isRead = state.reader.urls.length > 0 && state.reader.pageIndex + 1 >= state.reader.urls.length;
    const chNum =
      typeof state.reader.meta?.chapterNumber === "number"
        ? state.reader.meta.chapterNumber
        : prev.chapterNumber;
    progress[state.reader.title] = {
      ...prev,
      page: state.reader.pageIndex,
      total: state.reader.urls.length,
      read: isRead,
      mangaTitle: state.reader.meta?.seriesTitle || prev.mangaTitle,
      chapterName: state.reader.meta?.chapterTitle || prev.chapterName || state.reader.title,
      chapterNumber: chNum,
      readAtMs: now,
      updatedAt: now,
    };
    saveProfileProgress(profileId, progress);
    ctx.sync?.scheduleAutoPush?.("reader");
    if (isRead && !prev.read) {
      if (typeof chNum === "number" && Number.isFinite(chNum) && chNum > 0) {
        const workId = state.reader.meta?.workId || prev.workId || state.detailWorkId;
        if (workId) {
          ctx.trackers?.autoSyncChapterProgress?.(workId, chNum);
        }
      }
      const dlPrefs = ctx.downloads?.getDownloadPrefs?.(profileId);
      const offlineFile = state.reader.meta?.offlineFileName;
      if (dlPrefs?.autoDeleteReadDownloads && offlineFile) {
        void ctx.downloads?.deleteDownloadedChapterByFileName?.(offlineFile, {
          profileId,
          silent: true,
        });
      }
    }
  }

  function buildTransitionCard(direction = "next") {
    const q = state.reader.chapterQueue;
    const idx = state.reader.chapterQueueIndex;
    const targetIdx = direction === "prev" ? idx - 1 : idx + 1;
    const targetItem = Array.isArray(q) && targetIdx >= 0 && targetIdx < q.length ? q[targetIdx] : null;
    const chapterLabel = state.reader.meta?.chapterTitle || state.reader.title || "Chapter";
    const curNum = state.reader.meta?.chapterNumber;
    const tgtNum = targetItem?.chapter?.chapterNumber;
    const gap =
      direction === "next" && targetItem
        ? detectMissingChapters(curNum, tgtNum)
        : direction === "prev" && targetItem
          ? detectMissingChapters(tgtNum, curNum)
          : null;
    const gapHtml = gap
      ? `<div class="reader-gap-warning">⚠ ${gap.missingCount} missing ${gap.missingCount === 1 ? "chapter" : "chapters"} (Ch. ${escapeHtml(String(gap.from))} → Ch. ${escapeHtml(String(gap.to))})</div>`
      : "";
    const card = document.createElement("div");
    card.className = "reader-next-chapter-card";
    if (direction === "prev" && targetItem) {
      card.innerHTML = `
        <span class="reader-next-chapter-kicker">Previous Chapter</span>
        <div class="reader-next-chapter-title">${escapeHtml(targetItem.chapter?.name || "Previous Chapter")}</div>
        ${gapHtml}
        <div class="row" style="gap:8px; justify-content:center; flex-wrap:wrap;">
          <button class="btn btn-primary" data-reader-go-target="1" type="button">← Open Previous</button>
          <button class="btn btn-ghost btn-sm" data-reader-return-pages="1" type="button">Stay Here</button>
        </div>
      `;
    } else if (targetItem) {
      card.innerHTML = `
        <span class="reader-next-chapter-kicker">Finished · ${escapeHtml(chapterLabel)}</span>
        <div class="reader-next-chapter-title">${escapeHtml(targetItem.chapter?.name || "Next Chapter")}</div>
        ${gapHtml}
        <div class="row" style="gap:8px; justify-content:center; flex-wrap:wrap;">
          <button class="btn btn-primary" data-reader-go-target="1" type="button" style="min-width:180px;">Next Chapter →</button>
          <button class="btn btn-ghost btn-sm" data-reader-return-pages="1" type="button">Back to Page</button>
          <button class="btn btn-ghost btn-sm" data-reader-back-end="1" type="button">Exit Reader</button>
        </div>
      `;
    } else {
      card.innerHTML = `
        <span class="reader-next-chapter-kicker">Finished · ${escapeHtml(chapterLabel)}</span>
        <div class="reader-next-chapter-title">You're all caught up!</div>
        <div class="row" style="gap:8px; justify-content:center; flex-wrap:wrap;">
          <button class="btn btn-primary" data-reader-back-end="1" type="button" style="min-width:170px;">Back to Library</button>
          <button class="btn btn-ghost btn-sm" data-reader-return-pages="1" type="button">Back to Page</button>
        </div>
      `;
    }
    card.querySelector("[data-reader-go-target]")?.addEventListener("click", () => {
      if (direction === "next") {
        state.reader.pageIndex = Math.max(0, state.reader.urls.length - 1);
        persistReaderProgress();
      }
      state.reader.showingTransition = null;
      openQueuedChapter(targetIdx);
    });
    card.querySelector("[data-reader-return-pages]")?.addEventListener("click", () => {
      state.reader.showingTransition = null;
      renderReaderStage();
    });
    card.querySelector("[data-reader-back-end]")?.addEventListener("click", () => {
      stopAutoScroll({ silent: true });
      state.reader.pageIndex = Math.max(0, state.reader.urls.length - 1);
      state.reader.showingTransition = null;
      persistReaderProgress();
      document.body.classList.remove("reader-chrome-hidden");
      ctx.setNativeImmersiveMode?.(false);
      switchView(state.previousView && state.previousView !== "reader" ? state.previousView : "home");
    });
    return card;
  }

  function renderReaderStage() {
    const stage = $("reader-stage");
    const { urls, mode, pageIndex, showingTransition } = state.reader;
    if (!urls.length) return;

    const skipFirst = state.reader.prefs?.skipFirstPageInSpread !== false;
    const spread = computeSpreadSlice({
      totalPages: urls.length,
      pageIndex,
      mode,
      skipFirstPageInSpread: skipFirst,
    });
    const isSpread = mode === "double" || mode === "double_ltr";
    const pageBadge =
      isSpread && spread.indices.length === 2
        ? `${Math.min(...spread.indices) + 1}–${Math.max(...spread.indices) + 1} / ${urls.length}`
        : `${pageIndex + 1} / ${urls.length}`;

    $("reader-page-indicator").textContent = pageBadge;
    $("reader-range").value = String(pageIndex);
    $("btn-reader-prev").disabled = mode === "webtoon" || (pageIndex <= 0 && !showingTransition);
    $("btn-reader-next").disabled = mode === "webtoon" || showingTransition === "next";
    renderTopbarSubtitle();

    stage.innerHTML = "";
    stage.classList.remove("is-zoomed");

    if (mode !== "webtoon" && showingTransition) {
      const wrap = document.createElement("div");
      wrap.className = "reader-transition-wrap";
      wrap.appendChild(buildTransitionCard(showingTransition));
      stage.appendChild(wrap);
      applyReaderVisualPrefs();
      return;
    }

    if (mode === "webtoon") {
      const strip = document.createElement("div");
      strip.className = "reader-pages-webtoon";
      urls.forEach((u, i) => {
        const img = document.createElement("img");
        img.referrerPolicy = "no-referrer";
        img.src = u;
        img.alt = `Page ${i + 1}`;
        img.loading = i < 3 ? "eager" : "lazy";
        strip.appendChild(img);
      });

      const zoomCtrl = attachReaderZoomController(stage, strip);

      strip.addEventListener("click", (ev) => {
        if (ev.target.closest("button, a, .reader-next-chapter-card")) return;
        if (zoomCtrl.consumeSuppressedClick()) return;
        const hidden = document.body.classList.toggle("reader-chrome-hidden");
        ctx.setNativeImmersiveMode?.(hidden);
      });

      strip.appendChild(buildTransitionCard("next"));
      stage.appendChild(strip);
    } else {
      const container = document.createElement("div");
      container.className = `reader-pages-paged${isSpread ? " double" : ""}`;
      for (const idx of spread.indices) {
        const img = document.createElement("img");
        img.referrerPolicy = "no-referrer";
        img.src = urls[idx];
        img.alt = `Page ${idx + 1}`;
        if (
          state.reader.prefs?.autoDetectWebtoon &&
          !state.reader.hasManualMode &&
          !state.reader.autoWebtoonTriggered
        ) {
          img.addEventListener("load", () => {
            if (state.reader.mode === "webtoon" || state.reader.hasManualMode || state.reader.autoWebtoonTriggered) {
              return;
            }
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              if (!Array.isArray(state.reader.sampledDims)) state.reader.sampledDims = [];
              state.reader.sampledDims.push([img.naturalWidth, img.naturalHeight]);
              if (shouldAutoSwitchToWebtoon(state.reader.sampledDims)) {
                state.reader.autoWebtoonTriggered = true;
                state.reader.mode = "webtoon";
                if ($("reader-mode")) $("reader-mode").value = "webtoon";
                renderReaderStage();
                showToast("Auto-switched to Webtoon mode");
              }
            }
          });
        }
        container.appendChild(img);
      }

      const zoomCtrl = attachReaderZoomController(stage, container);

      container.addEventListener("click", (ev) => {
        if (zoomCtrl.consumeSuppressedClick() || zoomCtrl.isZoomed()) return;
        const rect = container.getBoundingClientRect();
        const relX = rect.width > 0 ? (ev.clientX - rect.left) / rect.width : 0.5;
        const relY = rect.height > 0 ? (ev.clientY - rect.top) / rect.height : 0.5;
        const action = resolveTapAction({
          tapZone: state.reader.prefs?.tapZone || "default",
          mode,
          relX,
          relY,
        });
        if (action === "next") stepReader(1);
        else if (action === "prev") stepReader(-1);
        else {
          const hidden = document.body.classList.toggle("reader-chrome-hidden");
          ctx.setNativeImmersiveMode?.(hidden);
        }
      });
      stage.appendChild(container);
    }
    applyReaderVisualPrefs();
  }

  function stepReader(delta) {
    const { urls, mode, pageIndex, showingTransition } = state.reader;
    if (!urls.length) return;
    if (showingTransition === "next" && delta < 0) {
      triggerHaptic("tick");
      state.reader.showingTransition = null;
      renderReaderStage();
      return;
    }
    if (showingTransition === "prev" && delta > 0) {
      triggerHaptic("tick");
      state.reader.showingTransition = null;
      renderReaderStage();
      return;
    }
    const skipFirst = state.reader.prefs?.skipFirstPageInSpread !== false;
    const spread = computeSpreadSlice({
      totalPages: urls.length,
      pageIndex,
      mode,
      skipFirstPageInSpread: skipFirst,
    });
    if (delta > 0 && spread.isLastSpread) {
      triggerHaptic("threshold");
      state.reader.pageIndex = urls.length - 1;
      persistReaderProgress();
      state.reader.showingTransition = "next";
      renderReaderStage();
      return;
    }
    if (delta < 0 && pageIndex <= 0) {
      const hasPrevCh = Array.isArray(state.reader.chapterQueue) && state.reader.chapterQueueIndex > 0;
      if (hasPrevCh) {
        triggerHaptic("threshold");
        state.reader.showingTransition = "prev";
        renderReaderStage();
      } else {
        triggerHaptic("reject");
      }
      return;
    }
    const next = delta > 0 ? spread.nextIndex : spread.prevIndex;
    if (next !== pageIndex) {
      triggerHaptic("tick");
      state.reader.pageIndex = next;
      state.reader.showingTransition = null;
      persistReaderProgress();
      renderReaderStage();
      maybePreloadNextChapter();
    }
  }

  function handleVolumeKey(direction) {
    if (state.activeView !== "reader") return false;
    if (!state.reader.prefs?.volumeKeysTurnPages) return false;
    const delta = direction === "up" ? -1 : 1;
    if (state.reader.mode === "webtoon") {
      const stage = $("reader-stage");
      const scrollEl =
        stage && stage.scrollHeight > stage.clientHeight + 20 ? stage : document.scrollingElement || window;
      const amount = Math.round((window.innerHeight || 640) * 0.78) * delta;
      if (scrollEl && typeof scrollEl.scrollBy === "function") {
        scrollEl.scrollBy({ top: amount, behavior: "smooth" });
      }
      return true;
    }
    stepReader(delta);
    return true;
  }

  return {
    revokeReaderUrls,
    openCbzBytes,
    openCbzFile,
    resetReaderOnProfileSwitch,
    renderOfflineCbzShelf,
    openLooseFolderFiles,
    packLooseFolderToCbz,
    hydrateReaderPrefs,
    saveAndApplyReaderPrefs,
    applyReaderVisualPrefs,
    updateChapterQueueButtons,
    maybePreloadNextChapter,
    openQueuedChapter,
    loadReaderChapter,
    persistReaderProgress,
    renderReaderStage,
    stepReader,
    handleVolumeKey,
    setUserReadingMode,
    toggleAutoScroll,
    stopAutoScroll,
  };
}
