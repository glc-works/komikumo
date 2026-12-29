/**
 * Pure helpers for GLC Shareable Lists (Categories-as-Lists) in MSync.
 * - Converts local profile categories + normalized `cloudWorkId`s into
 *   `/v1/me/lists/sync-categories` payloads (auto-skipping Hidden/NSFW profiles
 *   unless the user explicitly opts in to share).
 * - Converts a fetched `/v1/lists/:slug` detail response into zero-source
 *   Catalog-only library entries (or attaches the category to existing library
 *   works without touching their installed source bindings or reading progress).
 */

export const DEFAULT_HUB_ORIGIN = "https://komikumo.com";

export function isPrivateOrNsfwProfile(profile) {
  return Boolean(
    profile?.isHidden ||
      profile?.isStealth ||
      profile?.isVault ||
      profile?.nsfw ||
      profile?.kind === "vault" ||
      profile?.kind === "stealth",
  );
}

export function normalizeListKey(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function normalizeWorkTitleKey(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}]+/gu, " ")
    .trim();
}

export function buildSourceCategoryKey(profile, categoryName) {
  const profilePart = normalizeListKey(profile?.profileId || "default") || "default";
  const catPart = normalizeListKey(categoryName) || "category";
  return `${profilePart}:${catPart}`.slice(0, 160);
}

export function parseSharedListSlug(rawInput) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) return null;

  // Match https://msync.glcode.id/l/<slug>, /lists/<slug>, komikumo://list/<slug>, msync://list/<slug>, or ?importList=<slug>
  try {
    if (/^https?:\/\//i.test(trimmed) || /^(?:msync|komikumo):\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      const qSlug = parsed.searchParams.get("importList")?.trim();
      if (qSlug) return qSlug;
      const path = parsed.pathname.replace(/\/+$/, "");
      const m = path.match(/^\/(?:l|lists|list)\/([^/]+)$/);
      if (m) return decodeURIComponent(m[1]);
      if ((parsed.protocol === "msync:" || parsed.protocol === "komikumo:") && parsed.hostname === "list" && path.length > 1) {
        return decodeURIComponent(path.slice(1));
      }
      return null;
    }
  } catch {
    // fall through to path / bare slug parsing
  }

  const pathMatch = trimmed.replace(/\/+$/, "").match(/^\/?(?:l|lists)\/([^/?#]+)$/);
  if (pathMatch) {
    return decodeURIComponent(pathMatch[1]);
  }
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,100}$/.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function buildCategorySyncPayloads(
  works,
  categories,
  profile,
  {
    includePrivateProfile = false,
    onlyCategoryName = null,
    visibility = null,
    isNsfw = null,
    description = null,
  } = {},
) {
  const isPrivateProfile = isPrivateOrNsfwProfile(profile);
  if (isPrivateProfile && !includePrivateProfile) {
    return [];
  }

  const safeWorks = Array.isArray(works) ? works : [];
  const catNames = new Set();
  for (const c of Array.isArray(categories) ? categories : []) {
    const name = String(typeof c === "string" ? c : c?.name || "").trim();
    if (name) catNames.add(name);
  }
  for (const w of safeWorks) {
    for (const c of Array.isArray(w?.categories) ? w.categories : []) {
      const name = String(c || "").trim();
      if (name) catNames.add(name);
    }
  }

  const targetFilter = onlyCategoryName ? String(onlyCategoryName).trim().toLowerCase() : null;
  const out = [];

  for (const name of catNames) {
    if (targetFilter && name.toLowerCase() !== targetFilter) continue;
    const workIds = [];
    const seenIds = new Set();
    let hasNsfwWork = false;
    for (const w of safeWorks) {
      const wCats = Array.isArray(w?.categories) ? w.categories : [];
      if (!wCats.some((c) => String(c || "").trim().toLowerCase() === name.toLowerCase())) {
        continue;
      }
      if (w?.isNsfw || w?.nsfw) hasNsfwWork = true;
      const cid = String(w?.cloudWorkId || "").trim();
      if (cid && !seenIds.has(cid)) {
        seenIds.add(cid);
        workIds.push(cid);
      }
    }
    if (!targetFilter && workIds.length === 0) continue;

    const entry = {
      sourceCategoryKey: buildSourceCategoryKey(profile, name),
      title: name,
      workIds,
    };
    if (visibility) entry.visibility = visibility;
    if (description != null) entry.description = String(description);
    if (typeof isNsfw === "boolean") {
      entry.isNsfw = isNsfw;
    } else if (isPrivateProfile || hasNsfwWork) {
      entry.isNsfw = true;
    }
    out.push(entry);
  }
  return out;
}

function resolveCoverUrl(rawCover, apiBase) {
  const s = String(rawCover || "").trim();
  if (!s) return "";
  if (s.startsWith("https://") || s.startsWith("http://")) return s;
  if (s.startsWith("/")) {
    return `${String(apiBase || "").replace(/\/+$/, "")}${s}`;
  }
  return s;
}

/**
 * Merges items from a fetched `/v1/lists/:slug` detail response into an existing
 * MSync profile library. Existing titles keep their source bindings & progress
 * and simply gain the list's category; new titles are added as zero-source
 * Catalog-only entries (`sourceBindings: []`, full cover & metadata).
 */
export function mergeSharedListIntoLibrary(listDetail, existingWorks, apiBase) {
  const listTitle = String(listDetail?.list?.title || "").trim() || "Shared List";
  const items = Array.isArray(listDetail?.items) ? listDetail.items : [];
  const nextWorks = Array.isArray(existingWorks) ? existingWorks.map((w) => ({ ...w })) : [];
  const now = Date.now();

  let addedCount = 0;
  let updatedCount = 0;

  for (const entry of items) {
    const w = entry?.work;
    if (!w || !w.workId || !w.canonicalTitle) continue;

    const normTitle = normalizeWorkTitleKey(w.canonicalTitle);
    const ext = w.externalIds || {};
    const existingIdx = nextWorks.findIndex((local) => {
      if (local.cloudWorkId && local.cloudWorkId === w.workId) return true;
      const le = local.externalIds || {};
      if (ext.anilist && le.anilist && Number(ext.anilist) === Number(le.anilist)) return true;
      if (ext.mal && le.mal && Number(ext.mal) === Number(le.mal)) return true;
      if (ext.mangadex && le.mangadex && String(ext.mangadex) === String(le.mangadex)) return true;
      return normalizeWorkTitleKey(local.canonicalTitle || local.title) === normTitle;
    });

    if (existingIdx >= 0) {
      const cur = nextWorks[existingIdx];
      const prevCats = Array.isArray(cur.categories) ? cur.categories : [];
      const hasCat = prevCats.some((c) => String(c).trim().toLowerCase() === listTitle.toLowerCase());
      const nextCats = hasCat ? prevCats : [...prevCats, listTitle];
      nextWorks[existingIdx] = {
        ...cur,
        cloudWorkId: cur.cloudWorkId || w.workId,
        categories: nextCats,
        categoriesUpdatedTs: hasCat ? cur.categoriesUpdatedTs : now,
      };
      if (!hasCat) updatedCount += 1;
      continue;
    }

    const workId = `catalog:${w.workId}`;
    nextWorks.unshift({
      workId,
      cloudWorkId: w.workId,
      canonicalTitle: w.canonicalTitle,
      author: w.author || "",
      synopsis: w.synopsis || "",
      status: w.status || "unknown",
      releaseYear: w.releaseYear ?? null,
      coverUrl: resolveCoverUrl(w.coverUrl, apiBase),
      canonicalTags: Array.isArray(w.tags) ? w.tags.slice(0, 16) : [],
      externalIds: w.externalIds || {},
      sourceBindings: [],
      categories: [listTitle],
      categoriesUpdatedTs: now,
      isNsfw: Boolean(listDetail?.list?.isNsfw),
      inLibrary: true,
      addedAtMs: now,
      importedFromListSlug: listDetail?.list?.slug || null,
    });
    addedCount += 1;
  }

  return {
    works: nextWorks,
    categoryName: listTitle,
    addedCount,
    updatedCount,
  };
}

export function normalizeFollowedListRecord(listSummary, categoryName, profileId) {
  const slug = String(listSummary?.slug || "").trim();
  const listId = String(listSummary?.listId || "").trim();
  const cleanProfileId = String(profileId || "default").trim() || "default";
  const cleanCat = String(categoryName || listSummary?.title || "").trim() || "Shared List";
  if (!slug && !listId) return null;
  return {
    listId,
    slug,
    title: String(listSummary?.title || cleanCat).trim() || cleanCat,
    categoryName: cleanCat,
    profileId: cleanProfileId,
    ownerHandle: String(listSummary?.ownerHandle || "reader").trim() || "reader",
    visibility: String(listSummary?.visibility || "unlisted"),
    followerCount: Math.max(0, Number(listSummary?.followerCount || 0) || 0),
    itemCount: Math.max(0, Number(listSummary?.itemCount || 0) || 0),
    isNsfw: Boolean(listSummary?.isNsfw),
    lastSyncedUpdatedAtMs: Math.max(0, Number(listSummary?.updatedAtMs || 0) || 0),
  };
}

export function upsertFollowedListRecord(records, incoming) {
  const safe = Array.isArray(records) ? records.filter(Boolean) : [];
  if (!incoming || (!incoming.slug && !incoming.listId)) return safe;
  const idx = safe.findIndex(
    (r) =>
      r.profileId === incoming.profileId &&
      ((incoming.listId && r.listId === incoming.listId) ||
        (incoming.slug && r.slug === incoming.slug) ||
        r.categoryName.toLowerCase() === incoming.categoryName.toLowerCase()),
  );
  if (idx >= 0) {
    const next = [...safe];
    next[idx] = { ...safe[idx], ...incoming };
    return next;
  }
  return [...safe, incoming];
}

export function removeFollowedListRecord(records, profileId, categoryNameOrSlug) {
  const safe = Array.isArray(records) ? records.filter(Boolean) : [];
  const target = String(categoryNameOrSlug || "").trim().toLowerCase();
  const pid = String(profileId || "default").trim() || "default";
  if (!target) return safe;
  return safe.filter(
    (r) =>
      !(
        r.profileId === pid &&
        (r.categoryName.toLowerCase() === target ||
          r.slug.toLowerCase() === target ||
          r.listId.toLowerCase() === target)
      ),
  );
}

/**
 * Selects cloud-followed lists that should be refreshed locally for the given profile:
 * - Already bound lists whose cloud `updatedAtMs` advanced (or force=true)
 * - Newly followed non-NSFW lists (e.g. followed from msync.glcode.id) when on a standard profile
 */
export function selectFollowedListsNeedingRefresh(
  cloudFollowingLists,
  localFollowedRecords,
  profile,
  { force = false } = {},
) {
  const following = Array.isArray(cloudFollowingLists) ? cloudFollowingLists : [];
  const local = Array.isArray(localFollowedRecords) ? localFollowedRecords : [];
  const profileId = String(profile?.profileId || "default").trim() || "default";
  const isPriv = isPrivateOrNsfwProfile(profile);

  const boundByIdOrSlug = new Map();
  for (const r of local) {
    if (r?.profileId !== profileId) continue;
    if (r.listId) boundByIdOrSlug.set(`id:${r.listId}`, r);
    if (r.slug) boundByIdOrSlug.set(`slug:${r.slug}`, r);
  }

  const out = [];
  for (const cloudList of following) {
    if (!cloudList?.slug) continue;
    const bound =
      (cloudList.listId && boundByIdOrSlug.get(`id:${cloudList.listId}`)) ||
      boundByIdOrSlug.get(`slug:${cloudList.slug}`) ||
      null;

    if (bound) {
      const cloudUpdated = Number(cloudList.updatedAtMs || 0) || 0;
      const localUpdated = Number(bound.lastSyncedUpdatedAtMs || 0) || 0;
      if (force || cloudUpdated > localUpdated || cloudUpdated === 0) {
        out.push({ cloudList, bound });
      }
    } else if (!isPriv && !cloudList.isNsfw) {
      // Automatically pull newly followed safe lists into the standard profile
      out.push({ cloudList, bound: null });
    }
  }
  return out;
}

export function buildCategoryListBadgeMap(ownedLists, followedRecords, profile) {
  const map = new Map();
  const profileId = String(profile?.profileId || "default").trim() || "default";
  const prefix = `${normalizeListKey(profileId) || "default"}:`;

  for (const list of Array.isArray(ownedLists) ? ownedLists : []) {
    if (!list?.title) continue;
    const key = String(list.sourceCategoryKey || "");
    if (key && !key.startsWith(prefix)) continue;
    const catKey = String(list.title).trim().toLowerCase();
    if (!catKey) continue;
    map.set(catKey, {
      isFollowed: false,
      isOwner: true,
      listId: list.listId || "",
      slug: list.slug || "",
      ownerHandle: list.ownerHandle || "",
      visibility: list.visibility || "private",
      followerCount: Math.max(0, Number(list.followerCount || 0) || 0),
      itemCount: Math.max(0, Number(list.itemCount || 0) || 0),
    });
  }

  for (const rec of Array.isArray(followedRecords) ? followedRecords : []) {
    if (!rec || rec.profileId !== profileId || !rec.categoryName) continue;
    const catKey = String(rec.categoryName).trim().toLowerCase();
    if (!catKey) continue;
    map.set(catKey, {
      isFollowed: true,
      isOwner: false,
      listId: rec.listId || "",
      slug: rec.slug || "",
      ownerHandle: rec.ownerHandle || "reader",
      visibility: rec.visibility || "public",
      followerCount: Math.max(0, Number(rec.followerCount || 0) || 0),
      itemCount: Math.max(0, Number(rec.itemCount || 0) || 0),
    });
  }

  return map;
}
