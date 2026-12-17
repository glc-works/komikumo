/**
 * Per-profile Saved Searches and Custom Source Groups persistence & filtering.
 */

const SAVED_SEARCHES_PREFIX = "msync.v1.savedSearches.";
const SOURCE_GROUPS_PREFIX = "msync.v1.sourceGroups.";
const MAX_SAVED_SEARCHES = 24;
const MAX_SOURCE_GROUPS = 20;

function safeReadJson(key, fallback) {
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key, value) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSavedSearches(profileId) {
  const list = safeReadJson(`${SAVED_SEARCHES_PREFIX}${profileId}`, []);
  return Array.isArray(list) ? list.filter((x) => x && typeof x.query === "string" && x.query.trim()) : [];
}

export function saveSavedSearch(profileId, { query, scope = "all", label = "" }) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return loadSavedSearches(profileId);
  const cleanScope = scope === "library" || scope === "online" ? scope : "all";
  const cleanLabel = String(label || cleanQuery).trim().slice(0, 48);
  const id = `${cleanScope}:${cleanQuery.toLowerCase()}`;
  const prev = loadSavedSearches(profileId).filter((x) => x.id !== id);
  const next = [{ id, query: cleanQuery, scope: cleanScope, label: cleanLabel, savedAtMs: Date.now() }, ...prev].slice(
    0,
    MAX_SAVED_SEARCHES,
  );
  safeWriteJson(`${SAVED_SEARCHES_PREFIX}${profileId}`, next);
  return next;
}

export function deleteSavedSearch(profileId, id) {
  const next = loadSavedSearches(profileId).filter((x) => x.id !== id);
  safeWriteJson(`${SAVED_SEARCHES_PREFIX}${profileId}`, next);
  return next;
}

export function loadSourceGroups(profileId) {
  const list = safeReadJson(`${SOURCE_GROUPS_PREFIX}${profileId}`, []);
  return Array.isArray(list) ? list.filter((g) => g && typeof g.name === "string" && Array.isArray(g.sourceIds)) : [];
}

export function saveSourceGroup(profileId, { name, sourceIds }) {
  const cleanName = String(name || "").trim().slice(0, 40);
  const cleanIds = Array.from(
    new Set(
      (Array.isArray(sourceIds) ? sourceIds : [])
        .map((s) => String(s || "").trim())
        .filter(Boolean),
    ),
  );
  if (!cleanName || cleanIds.length === 0) return loadSourceGroups(profileId);
  const id = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `group-${Date.now()}`;
  const prev = loadSourceGroups(profileId).filter((g) => g.id !== id);
  const next = [{ id, name: cleanName, sourceIds: cleanIds, updatedAtMs: Date.now() }, ...prev].slice(
    0,
    MAX_SOURCE_GROUPS,
  );
  safeWriteJson(`${SOURCE_GROUPS_PREFIX}${profileId}`, next);
  return next;
}

export function deleteSourceGroup(profileId, groupId) {
  const next = loadSourceGroups(profileId).filter((g) => g.id !== groupId);
  safeWriteJson(`${SOURCE_GROUPS_PREFIX}${profileId}`, next);
  return next;
}

export function filterPluginsBySourceGroup(plugins, group) {
  if (!group || !Array.isArray(group.sourceIds) || group.sourceIds.length === 0) {
    return Array.isArray(plugins) ? plugins : [];
  }
  const allow = new Set(group.sourceIds.map((s) => String(s).toLowerCase()));
  return (Array.isArray(plugins) ? plugins : []).filter((rec) => {
    const pid = String(rec?.pluginId || rec?.id || "").toLowerCase();
    const sid = String(rec?.sourceId || "").toLowerCase();
    return allow.has(pid) || allow.has(`msync:${pid}`) || (sid && (allow.has(sid) || allow.has(`mihon:${sid}`)));
  });
}
