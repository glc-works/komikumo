import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
} from "../store.mjs";
import { bindingKey, escapeHtml, sanitizeSafeImageUrl } from "./runtime.mjs";

const progressIndexCache = new WeakMap();

/**
 * Builds an O(P) lookup index over a profile's progress map so summarizing
 * all W works takes O(P + W) instead of O(W * P).
 */
export function buildProgressIndex(progressMap) {
  const byWorkId = new Map();
  const byMangaUrl = new Map();
  const byTitlePrefix = new Map();

  const pushTo = (map, key, entry) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
    }
    bucket.push(entry);
  };

  const addEntry = (entry) => {
    if (!entry) return;
    if (entry.workId) {
      pushTo(byWorkId, entry.workId, entry);
    }
    const entryMangaUrl = entry.mangaUrl || entry.manga?.url;
    if (entryMangaUrl) {
      pushTo(byMangaUrl, String(entryMangaUrl), entry);
    }
    if (entry.key) {
      const keyStr = String(entry.key);
      const dashIdx = keyStr.indexOf(" — ");
      if (dashIdx > 0) {
        pushTo(byTitlePrefix, keyStr.slice(0, dashIdx).toLowerCase(), entry);
      }
    }
  };

  if (Array.isArray(progressMap)) {
    for (let i = 0; i < progressMap.length; i += 1) {
      addEntry(progressMap[i]);
    }
  } else if (progressMap && typeof progressMap === "object") {
    for (const key in progressMap) {
      if (!Object.prototype.hasOwnProperty.call(progressMap, key)) continue;
      const val = progressMap[key];
      const entry =
        typeof val === "object" && val !== null
          ? { key, ...val }
          : { key, page: Number(val) || 0, read: false };
      addEntry(entry);
    }
  }

  return { byWorkId, byMangaUrl, byTitlePrefix };
}

export function getOrBuildProgressIndex(progressMap) {
  if (!progressMap || typeof progressMap !== "object") {
    return buildProgressIndex(null);
  }
  let cached = progressIndexCache.get(progressMap);
  if (!cached) {
    cached = buildProgressIndex(progressMap);
    progressIndexCache.set(progressMap, cached);
  }
  return cached;
}

/**
 * Pure progress summary calculation for a canonical work against a profile's progress map.
 */
export function getWorkProgressSummary(work, progressMap, explicitIndex = null) {
  const idx = explicitIndex || getOrBuildProgressIndex(progressMap);
  const titlePrefix = String(work.canonicalTitle || "").toLowerCase();

  let entries = null;
  let seen = null;
  const collect = (bucket) => {
    if (!bucket || bucket.length === 0) return;
    if (entries === null) {
      // Fast common case: only one bucket matches (zero Set allocation).
      entries = bucket;
      return;
    }
    if (seen === null) {
      seen = new Set(entries);
      entries = entries.slice();
    }
    for (let i = 0; i < bucket.length; i += 1) {
      const item = bucket[i];
      if (!seen.has(item)) {
        seen.add(item);
        entries.push(item);
      }
    }
  };

  if (work.workId) {
    collect(idx.byWorkId.get(work.workId));
  }
  const bindings = work.sourceBindings;
  if (Array.isArray(bindings)) {
    for (let i = 0; i < bindings.length; i += 1) {
      const url = bindings[i]?.url;
      if (url) collect(idx.byMangaUrl.get(String(url)));
    }
  }
  if (titlePrefix) {
    collect(idx.byTitlePrefix.get(titlePrefix));
  }

  const sorted =
    entries && entries.length > 1
      ? entries.slice().sort((a, b) => {
          const na = Number(a.chapterNumber ?? a.chapter ?? 0);
          const nb = Number(b.chapterNumber ?? b.chapter ?? 0);
          return nb - na;
        })
      : entries
        ? entries.slice()
        : [];

  let readCount = 0;
  let hasInProgressPage = false;
  for (let i = 0; i < sorted.length; i += 1) {
    const c = sorted[i];
    if (c.read) {
      readCount += 1;
    } else if (!hasInProgressPage && Number(c.lastPageRead ?? c.page ?? 0) > 0) {
      hasInProgressPage = true;
    }
  }

  const declaredTotal = Number(work.totalChapters || 0);
  const totalCount = Math.max(declaredTotal, sorted.length);
  const unreadCount = Math.max(0, totalCount - readCount);
  const latestNum = sorted.length > 0 ? Number(sorted[0].chapterNumber ?? sorted[0].chapter ?? 0) : 0;

  let status = "unread";
  if (totalCount > 0 && readCount >= totalCount) {
    status = "completed";
  } else if (readCount > 0 || hasInProgressPage) {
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
    const bindingSource =
      existing.mangaSource ?? existing.manga?.source ?? firstBinding.sourceId ?? "0";
    const resolvedSource =
      typeof bindingSource === "string" && /^\d{1,19}$/.test(bindingSource.trim())
        ? bindingSource.trim()
        : Number.isFinite(Number(bindingSource)) && Number(bindingSource) >= 0
          ? String(Math.trunc(Number(bindingSource)))
          : "0";
    const resolvedUrl = existing.mangaUrl || existing.manga?.url || firstBinding.url || work.workId;
    progressMap[key] = {
      ...existing,
      workId: work.workId,
      mangaSource: resolvedSource,
      mangaUrl: resolvedUrl,
      manga: existing.manga || { source: resolvedSource, url: resolvedUrl },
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

  let cachedDupSig = "";
  let cachedDupPairs = [];
  let pendingDupTimer = null;

  function computeLibrarySignature(works) {
    if (!Array.isArray(works) || works.length === 0) return "";
    let sig = String(works.length);
    for (let i = 0; i < works.length; i += 1) {
      sig += `|${works[i].workId || ""}:${works[i].canonicalTitle || ""}`;
    }
    return sig;
  }

  function findSuggestedDuplicatePairs(works) {
    if (!state.bridge || !Array.isArray(works) || works.length < 2 || works.length > 200) return [];
    const sig = computeLibrarySignature(works);
    if (sig === cachedDupSig) return cachedDupPairs;

    // Fast O(W) candidate pre-filter: only invoke WASM matcher when a work shares a normalized
    // title token (len >= 3) or an external ID with an earlier work.
    const seenTokens = new Map();
    const seenExtIds = new Map();
    const byId = new Map(works.map((w) => [w.workId, w]));
    const payloadCache = new Map();
    const getPayload = (w) => {
      let p = payloadCache.get(w.workId);
      if (!p) {
        p = toCanonicalWorkPayload(w);
        payloadCache.set(w.workId, p);
      }
      return p;
    };
    const extractTokens = (title) =>
      String(title || "")
        .toLowerCase()
        .split(/[^a-z0-9\p{L}]+/u)
        .filter((t) => t.length >= 3);
    const extractExtKeys = (ext) => {
      if (!ext || typeof ext !== "object") return [];
      const keys = [];
      for (const k in ext) {
        const v = ext[k];
        if (v !== null && v !== undefined && v !== "") keys.push(`${k}:${v}`);
      }
      return keys;
    };

    const pairs = [];
    const used = new Set();

    for (let i = 0; i < works.length; i += 1) {
      const candidate = works[i];
      const tokens = extractTokens(candidate.canonicalTitle);
      const extKeys = extractExtKeys(candidate.externalIds);

      if (i > 0 && !used.has(candidate.workId)) {
        const neighborSet = new Set();
        for (const ek of extKeys) {
          const prevList = seenExtIds.get(ek);
          if (prevList) {
            for (const pw of prevList) {
              if (!used.has(pw.workId)) neighborSet.add(pw);
            }
          }
        }
        for (const tok of tokens) {
          const prevList = seenTokens.get(tok);
          if (prevList && prevList.length <= 25) {
            for (const pw of prevList) {
              if (!used.has(pw.workId)) neighborSet.add(pw);
            }
          }
        }
        if (neighborSet.size > 0) {
          const prior = Array.from(neighborSet).map(getPayload);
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
              const primary = byId.get(res.workId);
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
      }

      for (const ek of extKeys) {
        let bucket = seenExtIds.get(ek);
        if (!bucket) {
          bucket = [];
          seenExtIds.set(ek, bucket);
        }
        bucket.push(candidate);
      }
      for (const tok of tokens) {
        let bucket = seenTokens.get(tok);
        if (!bucket) {
          bucket = [];
          seenTokens.set(tok, bucket);
        }
        bucket.push(candidate);
      }
    }

    cachedDupSig = sig;
    cachedDupPairs = pairs;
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

  function paintMergeSuggestionsBanner(banner, pairs) {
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

  function renderMergeSuggestionsBanner(works) {
    const banner = $("library-merge-banner");
    if (!banner) return;
    if (!state.bridge || !Array.isArray(works) || works.length < 2 || works.length > 200) {
      banner.hidden = true;
      banner.innerHTML = "";
      return;
    }
    const sig = computeLibrarySignature(works);
    if (sig === cachedDupSig) {
      paintMergeSuggestionsBanner(banner, cachedDupPairs);
      return;
    }
    if (pendingDupTimer) clearTimeout(pendingDupTimer);
    const snapshot = works.slice();
    pendingDupTimer = setTimeout(() => {
      pendingDupTimer = null;
      const pairs = findSuggestedDuplicatePairs(snapshot);
      const targetBanner = $("library-merge-banner");
      if (targetBanner) paintMergeSuggestionsBanner(targetBanner, pairs);
    }, 120);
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
