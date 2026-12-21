import { computeGridWindow } from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import { loadProfileCategories, peekProfileProgress } from "../store.mjs";
import { escapeHtml, sanitizeSafeImageUrl } from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";
import { getOrBuildProgressIndex, getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { triggerHaptic } from "./haptics.mjs";

export function buildTagCatalog(works) {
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

/**
 * Renders the Library shelf (status tabs, category/tag rails, windowed cover grid,
 * multi-select bulk bar, and desktop right-hand inspector).
 */
export function createLibraryView(ctx) {
  const { state, $, getActiveProfile, getLibrary } = ctx;
  let sentinelObserver = null;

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

  function renderLibrary() {
    const works = getLibrary();
    const progressList = peekProfileProgress(getActiveProfile().profileId);
    const q = state.searchQuery.trim();
    const catalog = buildTagCatalog(works);

    let canonicalQueryTag = null;
    let recommended = Object.values(catalog)
      .sort((a, b) => b.workCount - a.workCount)
      .slice(0, 14);

    if (state.bridge && (q || state.selectedTags.size > 0)) {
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
        const badge = typeof ctx.getCategoryListBadge === "function" ? ctx.getCategoryListBadge(catName) : null;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `chip${state.selectedCategory === catName ? " selected" : ""}`;
        const followerPill =
          badge && (badge.isFollowed || badge.followerCount > 0)
            ? `<span class="chip-badge" title="${escapeHtml(`${badge.followerCount} followers`)}">${badge.isFollowed ? "★ " : ""}${badge.followerCount}</span>`
            : "";
        chip.innerHTML = `<span>${escapeHtml(catName)}</span><span class="chip-badge">${count}</span>${followerPill}`;
        if (badge?.isFollowed) {
          chip.title = `Following @${badge.ownerHandle} · ${badge.followerCount} followers (auto-updates)`;
        } else if (badge?.isOwner && badge.followerCount > 0) {
          chip.title = `Shared List (${badge.visibility}) · ${badge.followerCount} followers`;
        }
        chip.addEventListener("click", () => {
          state.selectedCategory = state.selectedCategory === catName ? "" : catName;
          renderLibrary();
        });
        catRail.appendChild(chip);
      }
      if (typeof ctx.importSharedList === "function") {
        const importBtn = document.createElement("button");
        importBtn.type = "button";
        importBtn.className = "chip";
        importBtn.textContent = "+ Follow / Import List…";
        importBtn.addEventListener("click", () => {
          const input = window.prompt(
            "Paste a Komikumo List link (https://msync.glcode.id/l/...) or slug to follow & load:",
            "",
          );
          if (input && input.trim()) {
            void ctx.importSharedList(input.trim(), { follow: true });
          }
        });
        catRail.appendChild(importBtn);
      }
    }
    if (sheetCatsSection) {
      sheetCatsSection.hidden =
        orderedCatNames.length === 0 && typeof ctx.importSharedList !== "function";
    }

    const activeBar = $("library-active-filters");
    if (activeBar) {
      activeBar.innerHTML = "";
      const hasCustomSort = state.sortBy !== "title";
      const hasActiveChips = Boolean(state.selectedCategory) || state.selectedTags.size > 0 || hasCustomSort;
      activeBar.hidden = !hasActiveChips;
      if (state.selectedCategory) {
        const activeBadge =
          typeof ctx.getCategoryListBadge === "function"
            ? ctx.getCategoryListBadge(state.selectedCategory)
            : null;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip selected";
        chip.textContent = `Category: ${state.selectedCategory} ×`;
        chip.addEventListener("click", () => {
          state.selectedCategory = "";
          renderLibrary();
        });
        activeBar.appendChild(chip);

        if (activeBadge?.isFollowed) {
          const infoChip = document.createElement("span");
          infoChip.className = "chip";
          infoChip.textContent = `Following @${activeBadge.ownerHandle} · ${activeBadge.followerCount} ${activeBadge.followerCount === 1 ? "follower" : "followers"}`;
          activeBar.appendChild(infoChip);

          if (typeof ctx.syncFollowedLists === "function") {
            const syncBtn = document.createElement("button");
            syncBtn.type = "button";
            syncBtn.className = "chip";
            syncBtn.textContent = "↻ Sync List";
            syncBtn.addEventListener("click", () => {
              void ctx.syncFollowedLists({ force: true, silent: false });
            });
            activeBar.appendChild(syncBtn);
          }

          if (typeof ctx.unfollowCategoryList === "function") {
            const unfollowBtn = document.createElement("button");
            unfollowBtn.type = "button";
            unfollowBtn.className = "chip";
            unfollowBtn.textContent = "Unfollow";
            unfollowBtn.addEventListener("click", () => {
              void ctx.unfollowCategoryList(state.selectedCategory);
            });
            activeBar.appendChild(unfollowBtn);
          }
        } else if (typeof ctx.shareCategoryAsList === "function") {
          const shareBtn = document.createElement("button");
          shareBtn.type = "button";
          shareBtn.className = "chip";
          const followerSuffix =
            activeBadge && activeBadge.followerCount > 0
              ? ` · ${activeBadge.followerCount} ${activeBadge.followerCount === 1 ? "follower" : "followers"}`
              : "";
          shareBtn.textContent = `Share List ↗${followerSuffix}`;
          shareBtn.addEventListener("click", () => {
            void ctx.shareCategoryAsList(state.selectedCategory);
          });
          activeBar.appendChild(shareBtn);
        }
      }
      if (hasCustomSort) {
        const sortLabel = state.sortBy === "unread" ? "Sort: Unread" : "Sort: Recent";
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip selected";
        chip.textContent = `${sortLabel} ×`;
        chip.addEventListener("click", () => {
          state.sortBy = "title";
          ctx.syncFilterSheetControls?.();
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

    ctx.canonical?.renderMergeSuggestionsBanner?.(works);

    const lowerQ = q.toLowerCase();
    const progressIdx = getOrBuildProgressIndex(progressList);
    const summaries = new Map();
    const statusCounts = { all: works.length, reading: 0, unread: 0, completed: 0 };
    for (const w of works) {
      const summary = getWorkProgressSummary(w, progressList, progressIdx);
      summaries.set(w.workId, summary);
      if (summary.status in statusCounts) statusCounts[summary.status] += 1;
    }

    document.querySelectorAll("[data-tab-count]").forEach((el) => {
      const key = el.dataset.tabCount;
      const n = statusCounts[key] || 0;
      el.textContent = n > 0 ? String(n) : "";
    });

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
    if (sentinelObserver) {
      sentinelObserver.disconnect();
      sentinelObserver = null;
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
        kicker: (work.canonicalTags || [])[0] || "Komikumo",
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
          triggerHaptic("long_press");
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
        triggerHaptic("long_press");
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
          triggerHaptic("tick");
          const isNowSelected = !state.selectedWorkIds.has(work.workId);
          if (isNowSelected) state.selectedWorkIds.add(work.workId);
          else state.selectedWorkIds.delete(work.workId);
          card.classList.toggle("bulk-selected", isNowSelected);
          card.setAttribute("aria-selected", String(isNowSelected));
          const checkBadge = card.querySelector(".work-select-check");
          if (checkBadge) {
            checkBadge.classList.toggle("checked", isNowSelected);
            checkBadge.textContent = isNowSelected ? "✓" : "";
          }
          if ($("bulk-selected-count")) {
            $("bulk-selected-count").textContent = `${state.selectedWorkIds.size} selected`;
          }
          return;
        }
        state.selectedWorkId = work.workId;
        if (isCompactScreen) {
          ctx.openWorkDetail(work, { autoLoadChapters: true });
        } else {
          renderLibrary();
        }
      });
      card.addEventListener("dblclick", () => {
        if (!state.selectionMode) ctx.openWorkDetail(work, { autoLoadChapters: true });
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
          batchSize: 36,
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
              sentinelObserver = io;
            }
          }
          const btn = sentinelEl.querySelector("button");
          if (btn) btn.textContent = `Showing ${renderedCount} / ${filtered.length} · Load more`;
        } else if (sentinelEl) {
          sentinelObserver?.disconnect();
          sentinelObserver = null;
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
    ctx.sourceAssistant?.renderMissingBanners?.();
    ctx.renderTopbarSubtitle();
    ctx.renderStatusFooter();
  }

  return {
    renderLibrary,
    renderLibraryInspector,
  };
}
