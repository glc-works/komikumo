import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileInstalledPlugins,
  loadProfileRecentSearches,
  loadProviderConfig,
  peekProfileProgress,
} from "../store.mjs";
import { escapeHtml, sanitizeSafeImageUrl } from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";
import { getOrBuildProgressIndex, getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { buildTagCatalog } from "./libraryView.mjs";
import {
  deleteSavedSearch,
  deleteSourceGroup,
  filterPluginsBySourceGroup,
  loadSavedSearches,
  loadSourceGroups,
} from "./searchGroups.mjs";

const historyCacheByProgress = new WeakMap();

export function formatRelativeDay(tsMs) {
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

function getLatestChapterTs(chapters, preferReadAt = true) {
  let maxTs = 0;
  if (!Array.isArray(chapters)) return 0;
  for (let i = 0; i < chapters.length; i += 1) {
    const c = chapters[i];
    const ts = preferReadAt ? Number(c.readAtMs || c.updatedAt || 0) : Number(c.updatedAt || c.readAtMs || 0);
    if (ts > maxTs) maxTs = ts;
  }
  return maxTs;
}

/**
 * Computes deduplicated latest reading history items in O(W + P) time instead of O(P * W).
 */
export function buildDedupedHistoryItems(works, progressMap) {
  if (progressMap && typeof progressMap === "object" && !Array.isArray(progressMap)) {
    const cached = historyCacheByProgress.get(progressMap);
    if (cached && cached.works === works) {
      return cached.items;
    }
  }
  const workById = new Map();
  const workByUrl = new Map();
  const workByLowerTitle = new Map();

  for (let i = 0; i < works.length; i += 1) {
    const w = works[i];
    if (w.workId) workById.set(w.workId, w);
    const bindings = w.sourceBindings;
    if (Array.isArray(bindings)) {
      for (let j = 0; j < bindings.length; j += 1) {
        const u = bindings[j]?.url;
        if (u && !workByUrl.has(u)) workByUrl.set(u, w);
      }
    }
    const lowerTitle = String(w.canonicalTitle || "").toLowerCase();
    if (lowerTitle && !workByLowerTitle.has(lowerTitle)) {
      workByLowerTitle.set(lowerTitle, w);
    }
  }

  const latestByGroup = new Map();
  for (const key in progressMap) {
    if (!Object.prototype.hasOwnProperty.call(progressMap, key)) continue;
    const val = progressMap[key];
    if (!val || typeof val !== "object") continue;

    const ts = Number(val.readAtMs || val.updatedAt || 0);
    let work = (val.workId && workById.get(val.workId)) || null;
    if (!work) {
      const entryMangaUrl = val.mangaUrl || val.manga?.url || "";
      if (entryMangaUrl) work = workByUrl.get(entryMangaUrl) || null;
    }
    if (!work) {
      const dashIdx = key.indexOf(" — ");
      if (dashIdx > 0) {
        work = workByLowerTitle.get(key.slice(0, dashIdx).toLowerCase()) || null;
      }
    }

    const title = work?.canonicalTitle || val.mangaTitle || key.split(" — ")[0] || "Unknown Title";
    const idKey = work?.workId || title.toLowerCase();
    const prev = latestByGroup.get(idKey);
    if (prev && prev.ts >= ts) continue;

    latestByGroup.set(idKey, {
      key,
      work,
      title,
      chapter: val.chapterName || (val.chapterNumber ? `Ch. ${val.chapterNumber}` : "Chapter"),
      page: Number(val.page || val.lastPageRead || 0),
      read: Boolean(val.read),
      ts,
    });
  }

  const items = Array.from(latestByGroup.values()).sort((a, b) => b.ts - a.ts);
  if (progressMap && typeof progressMap === "object" && !Array.isArray(progressMap)) {
    historyCacheByProgress.set(progressMap, { works, items });
  }
  return items;
}

/**
 * Renders Home dashboard (Continue Reading, Updates/History, Genre Collections, Picked For You),
 * Browse summary header, and global Search view.
 */
export function createHomeSearchView(ctx) {
  const { state, $, getActiveProfile, getLibrary, setProgress, switchView } = ctx;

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
    const syncLoading = $("home-sync-loading");
    const syncLoadingMsg = $("home-sync-loading-msg");
    const dashboard = $("home-dashboard");
    if (!onboarding || !dashboard) return;

    const works = getLibrary();
    const profileId = getActiveProfile().profileId;
    const rawProgress = peekProfileProgress(profileId);
    const progressMap = rawProgress && !Array.isArray(rawProgress) ? rawProgress : {};

    if (works.length === 0) {
      const syncingMsg = String(state.syncLoadingMessage || "").trim();
      if (syncLoading && syncingMsg) {
        if (syncLoadingMsg) syncLoadingMsg.textContent = syncingMsg;
        syncLoading.hidden = false;
        onboarding.hidden = true;
        dashboard.hidden = true;
        return;
      }
      if (syncLoading) syncLoading.hidden = true;
      onboarding.hidden = false;
      dashboard.hidden = true;
      return;
    }

    if (syncLoading) syncLoading.hidden = true;
    onboarding.hidden = true;
    dashboard.hidden = false;

    const progressIdx = getOrBuildProgressIndex(progressMap);
    const summaries = new Map();
    const latestReadTsByWork = new Map();
    let totalCompleted = 0;
    let totalUnreadChapters = 0;
    for (let i = 0; i < works.length; i += 1) {
      const w = works[i];
      const s = getWorkProgressSummary(w, progressMap, progressIdx);
      summaries.set(w.workId, s);
      latestReadTsByWork.set(w.workId, getLatestChapterTs(s.chapters, true));
      if (s.status === "completed") totalCompleted += 1;
      totalUnreadChapters += s.unreadCount;
    }

    let continueWork = works[0];
    let bestScoreTs = -1;
    let bestReading = -1;
    let bestUnread = -1;
    for (let i = 0; i < works.length; i += 1) {
      const w = works[i];
      const s = summaries.get(w.workId);
      const ts = latestReadTsByWork.get(w.workId) || 0;
      const readingFlag = s.status === "reading" ? 1 : 0;
      const unread = s.unreadCount;
      if (
        ts > bestScoreTs ||
        (ts === bestScoreTs && readingFlag > bestReading) ||
        (ts === bestScoreTs && readingFlag === bestReading && unread > bestUnread)
      ) {
        bestScoreTs = ts;
        bestReading = readingFlag;
        bestUnread = unread;
        continueWork = w;
      }
    }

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
        ctx.openWorkDetail(continueWork, { autoLoadChapters: true });
      });
      continueCard.querySelector("#btn-continue-mark")?.addEventListener("click", () => {
        if (nextUnread) ctx.canonical?.markNextChapterReadForWork?.(continueWork.workId);
        else ctx.openWorkDetail(continueWork, { autoLoadChapters: true });
      });
    }

    const updatesItems = [];
    for (let i = 0; i < works.length; i += 1) {
      const w = works[i];
      const s = summaries.get(w.workId);
      if (s.unreadCount <= 0) continue;
      const latestTs = getLatestChapterTs(s.chapters, false);
      let nextUnread = s.chapters[0];
      for (let j = s.chapters.length - 1; j >= 0; j -= 1) {
        if (!s.chapters[j].read) {
          nextUnread = s.chapters[j];
          break;
        }
      }
      updatesItems.push({ work: w, summary: s, latestTs, nextUnread });
    }
    updatesItems.sort((a, b) => b.latestTs - a.latestTs || b.summary.unreadCount - a.summary.unreadCount);

    const dedupedHistory = buildDedupedHistoryItems(works, progressMap);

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
          row.querySelector(".activity-info").addEventListener("click", () => ctx.openWorkDetail(item.work, { autoLoadChapters: true }));
          row.querySelector(".activity-thumb").addEventListener("click", () => ctx.openWorkDetail(item.work, { autoLoadChapters: true }));
          row.querySelector('[data-act="mark"]').addEventListener("click", () => ctx.canonical?.markNextChapterReadForWork?.(item.work.workId));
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
            if (item.work) ctx.openWorkDetail(item.work, { autoLoadChapters: true });
            else switchView("reader");
          };
          row.querySelector(".activity-info").addEventListener("click", openTarget);
          row.querySelector('[data-act="resume"]').addEventListener("click", openTarget);
          row.querySelector('[data-act="del"]').addEventListener("click", () => {
            const nextMap = { ...progressMap };
            delete nextMap[item.key];
            setProgress(profileId, nextMap);
            renderHome();
            ctx.renderLibrary();
          });
          historyEl.appendChild(row);
        }
      }
    }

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
          ctx.renderLibrary();
          switchView("library");
        });
        collectionsEl.appendChild(card);
      }
    }
    observeLazyCovers(dashboard);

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
          onClick: () => ctx.openWorkDetail(w, { autoLoadChapters: true }),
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
    ctx.sourceAssistant?.renderMissingBanners?.();
  }

  function renderBrowseSummary() {
    const cfg = loadProviderConfig();
    const hasConfiguredServer = Boolean(cfg?.baseUrl && cfg.baseUrl !== "http://127.0.0.1:4567");
    const statusEl = $("browse-server-status");
    if (statusEl) {
      statusEl.textContent = hasConfiguredServer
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
    const saveSearchBtn = $("btn-save-current-search");
    if (saveSearchBtn) saveSearchBtn.hidden = !q;

    document.querySelectorAll("[data-search-scope]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.searchScope === state.searchScope));
    });

    const works = getLibrary();
    const profileId = getActiveProfile().profileId;
    const sourceGroups = loadSourceGroups(profileId);

    if (!q) {
      exploreEl.hidden = false;
      resultsWrap.hidden = true;

      const catalog = buildTagCatalog(works);
      const savedSearches = loadSavedSearches(profileId);
      const savedWrap = $("search-saved-wrap");
      const savedList = $("search-saved-list");
      if (savedWrap && savedList) {
        savedWrap.hidden = savedSearches.length === 0;
        savedList.innerHTML = "";
        for (const item of savedSearches) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "chip";
          chip.innerHTML = `<span>★ ${escapeHtml(item.label)}</span><span class="chip-badge" data-del-saved aria-label="Remove">×</span>`;
          chip.addEventListener("click", (ev) => {
            if (ev.target?.closest?.("[data-del-saved]")) {
              ev.stopPropagation();
              deleteSavedSearch(profileId, item.id);
              renderSearchView();
              return;
            }
            state.searchScope = item.scope || "all";
            state.searchQuery = item.query;
            renderSearchView();
          });
          savedList.appendChild(chip);
        }
      }

      const groupsList = $("search-groups-list");
      if (groupsList) {
        groupsList.innerHTML = "";
        const allChip = document.createElement("button");
        allChip.type = "button";
        allChip.className = "chip";
        allChip.setAttribute("aria-pressed", String(!state.activeSourceGroupId));
        allChip.textContent = "All Sources";
        allChip.addEventListener("click", () => {
          state.activeSourceGroupId = null;
          renderSearchView();
        });
        groupsList.appendChild(allChip);

        for (const grp of sourceGroups) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "chip";
          chip.setAttribute("aria-pressed", String(state.activeSourceGroupId === grp.id));
          chip.innerHTML = `<span>${escapeHtml(grp.name)} (${grp.sourceIds.length})</span><span class="chip-badge" data-del-grp aria-label="Delete group">×</span>`;
          chip.addEventListener("click", (ev) => {
            if (ev.target?.closest?.("[data-del-grp]")) {
              ev.stopPropagation();
              if (state.activeSourceGroupId === grp.id) state.activeSourceGroupId = null;
              deleteSourceGroup(profileId, grp.id);
              renderSearchView();
              return;
            }
            state.activeSourceGroupId = state.activeSourceGroupId === grp.id ? null : grp.id;
            renderSearchView();
          });
          groupsList.appendChild(chip);
        }
      }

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
      return;
    }

    const progressList = peekProfileProgress(profileId);

    exploreEl.hidden = true;
    resultsWrap.hidden = false;
    if (libSection) libSection.hidden = state.searchScope === "online";
    if (onlineSection) onlineSection.hidden = state.searchScope === "library";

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
          card.addEventListener("click", () => ctx.openWorkDetail(work, { autoLoadChapters: true }));
          frag.appendChild(card);
        }
        grid.appendChild(frag);
        observeLazyCovers(grid);
      }
    }

    const allInstalled = loadProfileInstalledPlugins(profileId);
    const activeGroup = state.activeSourceGroupId
      ? sourceGroups.find((g) => g.id === state.activeSourceGroupId) || null
      : null;
    const installed = activeGroup ? filterPluginsBySourceGroup(allInstalled, activeGroup) : allInstalled;
    const apkSources = ctx.apkExt?.getInstalledApkSources?.() || [];
    const provCfg = loadProviderConfig();
    const hasConfiguredServer = Boolean(provCfg?.baseUrl && provCfg.baseUrl !== "http://127.0.0.1:4567");
    const hint = $("search-online-hint");
    const onlineBtn = $("btn-search-run-online");
    if (hint) {
      if (installed.length > 0) {
        const groupNote = activeGroup ? ` [Group: ${activeGroup.name}]` : "";
        hint.textContent = `Ready to search "${q}" using installed portable plugin (${installed[0].name || installed[0].id})${groupNote}.`;
        if (onlineBtn) onlineBtn.textContent = "Search Connected Source";
      } else if (activeGroup) {
        hint.textContent = `No installed plugins match source group "${activeGroup.name}". Select "All Sources" or add plugins.`;
        if (onlineBtn) onlineBtn.textContent = "Open Browse";
      } else if (apkSources.length > 0) {
        hint.textContent = `Ready to search "${q}" using installed Android extension (${apkSources[0].name || apkSources[0].sourceId}).`;
        if (onlineBtn) onlineBtn.textContent = "Search Extension";
      } else if (hasConfiguredServer) {
        hint.textContent = `Ready to search "${q}" on ${provCfg.type === "komga" ? "Komga" : "Suwayomi"} (${provCfg.baseUrl}).`;
        if (onlineBtn) onlineBtn.textContent = "Search Connected Source";
      } else {
        hint.textContent = "No online source connected yet — add a BYOR plugin repo, Android extension, or Suwayomi/Komga server under Browse.";
        if (onlineBtn) onlineBtn.textContent = "Add Source in Browse";
      }
    }
  }

  return {
    loadAnchorCatalogOnce,
    renderHome,
    renderBrowseSummary,
    renderSearchView,
  };
}
