import {
  SourcePluginClient,
  matchChaptersForMigration,
} from "../../../../packages/core-ts/src/index.mjs";
import { loadProfileProgress, saveProfileProgress } from "../store.mjs";
import { escapeHtml } from "./runtime.mjs";

/**
 * Ranks already-installed Portable Plugins (`msync:<pluginId>`) and Android APK extensions
 * (`mihon:<sourceId>`) using opaque server `sourceAvailability` signals.
 * Never introduces uninstalled sources or external URLs.
 */
export function rankMigrationSources(installedPlugins, apkSources, sourceAvailability) {
  const plugins = Array.isArray(installedPlugins) ? [...installedPlugins] : [];
  const apks = Array.isArray(apkSources) ? [...apkSources] : [];
  const signals = Array.isArray(sourceAvailability) ? sourceAvailability : [];
  const matchedByKey = new Map();

  for (const sig of signals) {
    const key = String(sig?.sourceKey || "").trim();
    if (!/^(?:msync|mihon):[a-zA-Z0-9._-]{1,64}$/.test(key)) continue;
    const normKey = key.startsWith("msync:") ? key.toLowerCase() : key;
    const latestChapter =
      sig?.latestChapter != null && Number.isFinite(Number(sig.latestChapter))
        ? Number(sig.latestChapter)
        : null;
    const reportCount = Math.max(1, Number(sig?.reportCount) || 1);
    const prev = matchedByKey.get(normKey);
    if (
      !prev ||
      (latestChapter ?? -1) > (prev.latestChapter ?? -1) ||
      ((latestChapter ?? -1) === (prev.latestChapter ?? -1) && reportCount > prev.reportCount)
    ) {
      matchedByKey.set(normKey, { latestChapter, reportCount });
    }
  }

  const scoreFor = (key) => {
    const hit = matchedByKey.get(key);
    if (!hit) return null;
    return (hit.latestChapter ?? 0) * 10_000 + hit.reportCount;
  };

  const sortWithKey = (list, keyFn) =>
    list
      .map((item, idx) => ({ item, idx, score: scoreFor(keyFn(item)) }))
      .sort((a, b) => {
        if (a.score != null && b.score != null) {
          return b.score - a.score || a.idx - b.idx;
        }
        if (a.score != null) return -1;
        if (b.score != null) return 1;
        return a.idx - b.idx;
      })
      .map((x) => x.item);

  return {
    plugins: sortWithKey(plugins, (rec) => `msync:${String(rec?.pluginId || "").trim().toLowerCase()}`),
    apkSources: sortWithKey(apks, (src) => `mihon:${String(src?.sourceId || "").trim()}`),
    matchedByKey,
  };
}

/**
 * Mihon-parity Source Migration tool:
 * Searches installed Portable Plugins and enabled Android APK extensions for the same title,
 * prioritizing installed sources confirmed by opaque cloud availability signals,
 * previews matched chapters + chapter count delta via `matchChaptersForMigration`, and transfers
 * read progress, bookmarks, categories, and trackers in 1 click.
 */
export function createMigrationManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    activeProfileAllowsNsfw,
    getLibrary,
    setLibrary,
    getWorkProgressSummary,
    renderLibrary,
    renderHome,
    openWorkDetail,
  } = ctx;

  let activeWork = null;
  let searchSeq = 0;

  async function searchMigrationCandidates(work, query) {
    const results = [];
    const profileId = getActiveProfile().profileId;
    const rawPlugins = ctx.plugins?.getInstalledPluginsList?.(profileId) || [];
    const rawApkSources = ctx.apkExt?.getInstalledApkSources?.() || [];
    const allowNsfw = activeProfileAllowsNsfw();

    // Fetch opaque availability hints with a short timeout so offline migration never stalls.
    // The request names the title, so it follows the same answer as every other automatic lookup.
    let availability = [];
    if (work?.cloudWorkId && ctx.social?.mayLookUpAutomatically?.(work)) {
      const details = await Promise.race([
        ctx.social.fetchWorkDetails(work.cloudWorkId).catch(() => null),
        new Promise((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);
      if (Array.isArray(details?.sourceAvailability)) {
        availability = details.sourceAvailability;
      }
    }

    const { plugins: rankedPlugins, apkSources: rankedApks, matchedByKey } = rankMigrationSources(
      rawPlugins.filter((rec) => !rec?.manifest?.nsfw || allowNsfw),
      rawApkSources,
      availability,
    );

    // 1. Search installed Portable Plugins (up to 6 concurrently, confirmed sources first)
    const pluginJobs = rankedPlugins.slice(0, 6).map(async (rec) => {
      try {
        const client = new SourcePluginClient({
          bridge: state.bridge,
          httpFetch: ctx.plugins.getPluginFetchFor(rec),
        });
        const res = await client.search({
          bundle: rec.bundle,
          allowNsfw,
          query,
          page: 1,
        });
        const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
        const smartHint = matchedByKey.get(`msync:${String(rec.pluginId || "").trim().toLowerCase()}`) || null;
        for (const item of items.slice(0, 3)) {
          results.push({
            provider: "msync_plugin",
            sourceLabel: rec.manifest?.name || rec.pluginId,
            pluginId: rec.pluginId,
            pluginRecord: rec,
            mangaId: String(item.id || item.mangaId || item.url || ""),
            url: String(item.url || item.id || ""),
            title: String(item.title || work.canonicalTitle),
            coverUrl: item.coverUrl || item.thumbnailUrl || "",
            smartHint,
          });
        }
      } catch {
        // ignore individual source failures during migration search
      }
    });

    // 2. Search enabled Android APK extensions (Full flavor, up to 4, confirmed sources first)
    const apkJobs = rankedApks.slice(0, 4).map(async (src) => {
      try {
        const res = await ctx.apkExt.searchApkSource(src.sourceId, query, 1);
        const items = Array.isArray(res?.items) ? res.items : [];
        const smartHint = matchedByKey.get(`mihon:${String(src.sourceId || "").trim()}`) || null;
        for (const item of items.slice(0, 3)) {
          results.push({
            provider: "android_apk",
            sourceLabel: `${src.name} (APK)`,
            sourceId: Number(src.sourceId) || 0,
            sourceName: src.name,
            mangaId: String(item.url || ""),
            url: String(item.url || ""),
            title: String(item.title || work.canonicalTitle),
            coverUrl: item.thumbnailUrl || "",
            smartHint,
          });
        }
      } catch {
        // ignore individual APK source failures
      }
    });

    await Promise.allSettled([...pluginJobs, ...apkJobs]);
    // Keep confirmed smart matches at the top of the candidate list
    results.sort((a, b) => {
      const sa = a.smartHint ? (a.smartHint.latestChapter ?? 0) * 10_000 + a.smartHint.reportCount : -1;
      const sb = b.smartHint ? (b.smartHint.latestChapter ?? 0) * 10_000 + b.smartHint.reportCount : -1;
      return sb - sa;
    });
    return results;
  }

  async function fetchCandidateChapters(candidate) {
    if (candidate.provider === "msync_plugin" && candidate.pluginRecord) {
      const client = new SourcePluginClient({
        bridge: state.bridge,
        httpFetch: ctx.plugins.getPluginFetchFor(candidate.pluginRecord),
      });
      return client.chapters({
        bundle: candidate.pluginRecord.bundle,
        allowNsfw: activeProfileAllowsNsfw(),
        mangaId: candidate.mangaId || candidate.url,
      });
    }
    if (candidate.provider === "android_apk" && candidate.sourceId) {
      return ctx.apkExt.fetchApkChapters(candidate.sourceId, candidate.url, candidate.title);
    }
    return [];
  }

  async function executeMigration(work, candidate, chapters, matchReport, { silent = false } = {}) {
    const profileId = getActiveProfile().profileId;
    const works = [...getLibrary()];
    const idx = works.findIndex((w) => w.workId === work.workId);
    if (idx < 0) return;

    const newBinding =
      candidate.provider === "msync_plugin"
        ? {
            provider: "msync_plugin",
            pluginId: candidate.pluginId,
            mangaId: candidate.mangaId,
            url: candidate.url,
            sourceId: 0,
            sourceName: candidate.sourceLabel,
          }
        : {
            provider: "android_apk",
            sourceId: Number(candidate.sourceId) || 0,
            mangaId: candidate.url,
            url: candidate.url,
            sourceName: candidate.sourceName || candidate.sourceLabel,
          };

    const existingBindings = Array.isArray(works[idx].sourceBindings) ? works[idx].sourceBindings : [];
    const dedupedBindings = [
      newBinding,
      ...existingBindings.filter(
        (b) => !(b.provider === newBinding.provider && String(b.url || b.mangaId) === String(newBinding.url)),
      ),
    ];

    const updatedWork = {
      ...works[idx],
      coverUrl: candidate.coverUrl || works[idx].coverUrl,
      sourceBindings: dedupedBindings,
      updatedAtMs: Date.now(),
    };
    works[idx] = updatedWork;
    setLibrary(works);

    // Transfer matched read progress & bookmarks cleanly to the migrated source keys
    const progressMap = loadProfileProgress(profileId);
    const now = Date.now();
    const mSource = Number(newBinding.sourceId) || 0;
    const mUrl = String(newBinding.url || newBinding.mangaId || "");
    for (const entry of matchReport.matched) {
      if (!entry.read && !entry.bookmark && entry.page <= 0) continue;
      const ch = entry.target;
      const chUrl = String(ch.url || ch.id || ch.bookId || ch.chapterIndex || "");
      const chName = String(ch.name || `Ch. ${ch.chapterNumber ?? "?"}`);
      const key = mUrl ? `${mSource}|${mUrl}|${chUrl || chName}` : `${updatedWork.canonicalTitle} — ${chName}`;
      progressMap[key] = {
        page: entry.page,
        total: Number(ch.pageCount) || 0,
        read: entry.read,
        bookmark: entry.bookmark,
        workId: updatedWork.workId,
        mangaUrl: mUrl,
        mangaSource: mSource,
        mangaTitle: updatedWork.canonicalTitle,
        manga: { source: mSource, url: mUrl },
        chapterUrl: chUrl,
        chapterName: chName,
        chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : undefined,
        readAtMs: entry.read ? now : undefined,
        updatedAt: now,
      };
    }
    saveProfileProgress(profileId, progressMap);
    ctx.sync?.scheduleAutoPush?.("migrate_source");

    if (!silent) {
      $("modal-migrate-source")?.classList.remove("open");
      renderLibrary();
      if (state.activeView === "home") renderHome();
      openWorkDetail(updatedWork, { autoLoadChapters: true });
      showToast(
        `Migrated "${updatedWork.canonicalTitle}" to ${candidate.sourceLabel} (${matchReport.matchedReadCount} read transferred)`,
      );
    }
  }

  async function runSearch(query) {
    const seq = ++searchSeq;
    const statusEl = $("migrate-source-status");
    const listEl = $("migrate-source-list");
    if (!activeWork || !listEl) return;
    if (statusEl) {
      statusEl.textContent = `Searching installed sources for "${query}"…`;
      statusEl.hidden = false;
    }
    listEl.innerHTML = "";

    const candidates = await searchMigrationCandidates(activeWork, query);
    if (seq !== searchSeq) return;

    if (!candidates.length) {
      if (statusEl) {
        statusEl.textContent =
          "No matches found in installed plugins or APK extensions. Install another source in Browse first, or tweak the search query.";
      }
      return;
    }

    if (statusEl) {
      statusEl.textContent = `Found ${candidates.length} candidate(s) — tap Preview to match chapters & progress before migrating.`;
    }
    const profileId = getActiveProfile().profileId;
    const rawProgress = loadProfileProgress(profileId);
    const oldSummary = getWorkProgressSummary(activeWork, rawProgress);

    for (const cand of candidates) {
      const row = document.createElement("div");
      row.className = "profile-item";
      row.style.flexDirection = "column";
      row.style.alignItems = "stretch";
      row.style.gap = "8px";
      const smartBadgeHtml = cand.smartHint
        ? `<span class="tag-badge" style="background:rgba(16,185,129,0.16);color:#34d399;border-color:rgba(16,185,129,0.3);">★ ${
            cand.smartHint.latestChapter != null ? `Ch. ${escapeHtml(String(cand.smartHint.latestChapter))}` : "Confirmed"
          }</span>`
        : "";
      row.innerHTML = `
        <div class="row-between" style="gap:10px;">
          <div style="min-width:0; flex:1;">
            <div style="font-weight:600; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(cand.title)}</div>
            <div class="row" style="gap:6px; margin-top:3px; flex-wrap:wrap;">
              <span class="tag-badge accent">${escapeHtml(cand.sourceLabel)}</span>
              ${smartBadgeHtml}
            </div>
          </div>
          <button class="btn btn-sm btn-primary" type="button" data-preview>Preview Match</button>
        </div>
        <div class="muted" data-match-box style="font-size:12px;" hidden></div>
      `;
      const previewBtn = row.querySelector("[data-preview]");
      const matchBox = row.querySelector("[data-match-box]");
      previewBtn?.addEventListener("click", async () => {
        previewBtn.disabled = true;
        previewBtn.textContent = "Checking…";
        try {
          const newChapters = await fetchCandidateChapters(cand);
          const report = matchChaptersForMigration(oldSummary.chapters || [], newChapters);
          const deltaLabel =
            report.chapterDelta > 0
              ? `+${report.chapterDelta} newer ch.`
              : report.chapterDelta < 0
                ? `${report.chapterDelta} ch. diff`
                : "same latest ch.";
          matchBox.hidden = false;
          matchBox.innerHTML = `
            <div class="row-between" style="gap:8px; flex-wrap:wrap; padding-top:6px; border-top:1px solid var(--hairline);">
              <span><strong>${report.newCount}</strong> chapters (${escapeHtml(deltaLabel)}) · <strong>${report.matchedReadCount}</strong> read &amp; <strong>${report.matchedBookmarkCount}</strong> bookmarks will transfer</span>
              <button class="btn btn-sm btn-primary" type="button" data-confirm-migrate>Migrate Now</button>
            </div>
          `;
          matchBox.querySelector("[data-confirm-migrate]")?.addEventListener("click", () => {
            void executeMigration(activeWork, cand, newChapters, report);
          });
          previewBtn.textContent = "Matched";
        } catch (err) {
          matchBox.hidden = false;
          matchBox.textContent = `Could not inspect chapters: ${err.message}`;
          previewBtn.disabled = false;
          previewBtn.textContent = "Retry";
        }
      });
      listEl.appendChild(row);
    }
  }

  function openMigrateSourceModal(work) {
    if (!work) return;
    activeWork = work;
    const modal = $("modal-migrate-source");
    if (!modal) return;
    if ($("migrate-source-title")) {
      $("migrate-source-title").textContent = `Migrate · ${work.canonicalTitle}`;
    }
    const queryInput = $("migrate-source-query");
    if (queryInput) queryInput.value = work.canonicalTitle || "";
    modal.classList.add("open");
    void runSearch(work.canonicalTitle || "");
  }

  function wireMigrationEvents() {
    $("btn-close-migrate-source")?.addEventListener("click", () => {
      $("modal-migrate-source")?.classList.remove("open");
    });
    $("btn-migrate-source-search")?.addEventListener("click", () => {
      const q = ($("migrate-source-query")?.value || "").trim();
      if (q) void runSearch(q);
    });
    $("migrate-source-query")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const q = ($("migrate-source-query")?.value || "").trim();
        if (q) void runSearch(q);
      }
    });
  }

  return {
    openMigrateSourceModal,
    searchMigrationCandidates,
    wireMigrationEvents,
    executeMigration,
  };
}
