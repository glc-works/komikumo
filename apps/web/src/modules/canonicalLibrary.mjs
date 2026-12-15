import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
} from "../store.mjs";
import { bindingKey, escapeHtml, sanitizeSafeImageUrl } from "./runtime.mjs";

/**
 * Pure progress summary calculation for a canonical work against a profile's progress map.
 */
export function getWorkProgressSummary(work, progressMap) {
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

export function toCanonicalWorkPayload(w) {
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

export function mergeWorksIntoPrimary(primary, incoming) {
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

/**
 * Controller for canonical work matching, enrichment, reversible merge/split, and chapter progress updates.
 */
export function createCanonicalLibraryController(ctx) {
  const { state, $, showToast, getActiveProfile, getLibrary, setLibrary, setProgress } = ctx;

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
    ctx.trackers?.autoSyncChapterProgress?.(work.workId, nextCh);
    ctx.renderLibrary();
    if (state.activeView === "home") ctx.renderHome();
    if ($("modal-work-detail")?.classList.contains("open") && state.detailWorkId === workId) {
      ctx.openWorkDetail(work, { autoLoadChapters: false });
    }
    showToast(`Marked ${work.canonicalTitle} Ch. ${nextCh} as read`);
  }

  function markNextChapterReadForSelected() {
    if (state.selectedWorkId) markNextChapterReadForWork(state.selectedWorkId);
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
      ctx.renderLibrary();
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

  function recordWorkSyncEvent(ev) {
    const profileId = getActiveProfile().profileId;
    const events = loadProfileWorkEvents(profileId);
    events.push({
      ...ev,
      timestamp: ev.timestamp || Date.now(),
    });
    saveProfileWorkEvents(profileId, events.slice(-200));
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
        ctx.renderLibrary();
        showToast(`Merged "${duplicate.canonicalTitle}" into "${primary.canonicalTitle}" (reversible)`);
      });
      banner.appendChild(row);
    }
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
      ctx.renderLibrary();
      ctx.openWorkDetail(updatedPrimary);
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
      ctx.renderLibrary();
      ctx.openWorkDetail(updatedPrimary);
      showToast(`Split source binding into "${splitWork.canonicalTitle}"`);
    }
  }

  return {
    getWorkProgressSummary,
    toCanonicalWorkPayload,
    mergeWorksIntoPrimary,
    markNextChapterReadForWork,
    markNextChapterReadForSelected,
    enrichActiveLibraryFromCatalog,
    upsertWorkWithCanonicalMatch,
    findSuggestedDuplicatePairs,
    renderMergeSuggestionsBanner,
    recordWorkSyncEvent,
    splitMergedWork,
  };
}
