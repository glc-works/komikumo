/**
 * Profile-isolated local storage manager.
 * Guarantees strict namespace separation per `profileId` so libraries, reading progress,
 * and Sync v1 settings never leak across Standard, Private, or Stealth NSFW profiles.
 */
const REGISTRY_KEY = "msync.v1.registry";
const THEME_KEY = "msync.v1.theme";
const DEVICE_ID_KEY = "msync.v1.deviceId";

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export function getOrCreateDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    const rand = crypto.getRandomValues(new Uint8Array(6));
    const hex = Array.from(rand, (b) => b.toString(16).padStart(2, "0")).join("");
    id = `web-${hex}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

export function loadTheme() {
  return localStorage.getItem(THEME_KEY) || "charcoal";
}

export function saveTheme(theme) {
  localStorage.setItem(THEME_KEY, theme);
}

export function loadRegistry() {
  return readJson(REGISTRY_KEY, null);
}

export function saveRegistry(registry) {
  writeJson(REGISTRY_KEY, registry);
}

export function loadProfileLibrary(profileId) {
  return readJson(`msync.v1.profile.${profileId}.library`, []);
}

export function saveProfileLibrary(profileId, works) {
  writeJson(`msync.v1.profile.${profileId}.library`, works);
}

export function loadProfileProgress(profileId) {
  return readJson(`msync.v1.profile.${profileId}.progress`, {});
}

export function saveProfileProgress(profileId, progressMap) {
  writeJson(`msync.v1.profile.${profileId}.progress`, progressMap);
}

export function loadProfileWorkEvents(profileId) {
  return readJson(`msync.v1.profile.${profileId}.workEvents`, []);
}

export function saveProfileWorkEvents(profileId, events) {
  writeJson(`msync.v1.profile.${profileId}.workEvents`, events);
}

export function loadProfileReaderPrefs(profileId) {
  return readJson(`msync.v1.profile.${profileId}.readerPrefs`, {
    dimPercent: 0,
    tint: "none",
    autoCropMargins: false,
    tapZone: "default",
    preloadNextChapter: true,
  });
}

export function saveProfileReaderPrefs(profileId, prefs) {
  writeJson(`msync.v1.profile.${profileId}.readerPrefs`, prefs);
}

export function loadProfileSyncConfig(profileId) {
  return readJson(`msync.v1.profile.${profileId}.syncConfig`, {
    backend: "webdav",
    baseUrl: "",
    username: "",
    password: "",
    s3Region: "auto",
    s3Bucket: "",
    e2eSaltHex: "00112233445566778899aabbccddeeff",
    headSeq: 0,
  });
}

export function saveProfileSyncConfig(profileId, cfg) {
  writeJson(`msync.v1.profile.${profileId}.syncConfig`, cfg);
}

export function loadProviderConfig() {
  return readJson("msync.v1.providers", {
    type: "suwayomi",
    baseUrl: "http://127.0.0.1:4567",
    sourceId: "0",
    authHeader: "",
  });
}

export function saveProviderConfig(cfg) {
  writeJson("msync.v1.providers", cfg);
}

export function loadProfilePluginRepos(profileId) {
  return readJson(`msync.v1.profile.${profileId}.pluginRepos`, []);
}

export function saveProfilePluginRepos(profileId, repos) {
  writeJson(`msync.v1.profile.${profileId}.pluginRepos`, repos);
}

export function loadProfileInstalledPlugins(profileId) {
  return readJson(`msync.v1.profile.${profileId}.installedPlugins`, []);
}

export function saveProfileInstalledPlugins(profileId, plugins) {
  writeJson(`msync.v1.profile.${profileId}.installedPlugins`, plugins);
}

// Local device-only per-source credentials (cookie / bearer / basic). Never sent to msync-api.
export function loadProfilePluginAuth(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.pluginAuthLocal`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfilePluginAuth(profileId, authMap) {
  writeJson(`msync.v1.profile.${profileId}.pluginAuthLocal`, authMap || {});
}

export function loadProfilePluginRepoTombstones(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.pluginRepoTombstones`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfilePluginRepoTombstones(profileId, tombstones) {
  writeJson(`msync.v1.profile.${profileId}.pluginRepoTombstones`, tombstones || {});
}

export function loadProfileInstalledPluginTombstones(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.installedPluginTombstones`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileInstalledPluginTombstones(profileId, tombstones) {
  writeJson(`msync.v1.profile.${profileId}.installedPluginTombstones`, tombstones || {});
}

export function loadProfileSyncedExtensionStores(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.syncedExtensionStores`, []);
  return Array.isArray(list) ? list : [];
}

export function saveProfileSyncedExtensionStores(profileId, stores) {
  writeJson(`msync.v1.profile.${profileId}.syncedExtensionStores`, Array.isArray(stores) ? stores : []);
}

export function loadProfileCategories(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.categories`, []);
  return Array.isArray(list) ? list : [];
}

export function saveProfileCategories(profileId, categories) {
  writeJson(`msync.v1.profile.${profileId}.categories`, Array.isArray(categories) ? categories : []);
}

export function loadProfileTracks(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.tracks`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileTracks(profileId, tracks) {
  writeJson(`msync.v1.profile.${profileId}.tracks`, tracks && typeof tracks === "object" ? tracks : {});
}

export function loadProfileTrackerAuth(profileId) {
  const map = readJson(`msync.v1.profile.${profileId}.trackerAuthLocal`, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function saveProfileTrackerAuth(profileId, authMap) {
  writeJson(`msync.v1.profile.${profileId}.trackerAuthLocal`, authMap && typeof authMap === "object" ? authMap : {});
}

export function loadCorsRelayConfig() {
  const cfg = readJson("msync.v1.corsRelay", { enabled: false, url: "", token: "", updatedAtMs: 0 });
  return {
    enabled: Boolean(cfg?.enabled),
    url: String(cfg?.url || "").trim(),
    token: String(cfg?.token || "").trim(),
    updatedAtMs: Number(cfg?.updatedAtMs) || 0,
  };
}

export function saveCorsRelayConfig(cfg) {
  writeJson("msync.v1.corsRelay", {
    enabled: Boolean(cfg?.enabled),
    url: String(cfg?.url || "").trim(),
    token: String(cfg?.token || "").trim(),
    updatedAtMs: Number(cfg?.updatedAtMs) || Date.now(),
  });
}

export function loadUpdateAlertsConfig() {
  const cfg = readJson("msync.v1.updateAlerts", { enabled: false, lastCheckedAtMs: 0 });
  return {
    enabled: Boolean(cfg?.enabled),
    lastCheckedAtMs: Number(cfg?.lastCheckedAtMs) || 0,
  };
}

export function saveUpdateAlertsConfig(cfg) {
  writeJson("msync.v1.updateAlerts", {
    enabled: Boolean(cfg?.enabled),
    lastCheckedAtMs: Number(cfg?.lastCheckedAtMs) || 0,
  });
}

const START_TAB_KEY = "msync.v1.startTab";

export function loadStartTab() {
  const saved = localStorage.getItem(START_TAB_KEY);
  return saved === "library" ? "library" : "home";
}

export function saveStartTab(tab) {
  localStorage.setItem(START_TAB_KEY, tab === "library" ? "library" : "home");
}

export function loadProfileRecentSearches(profileId) {
  const list = readJson(`msync.v1.profile.${profileId}.recentSearches`, []);
  return Array.isArray(list) ? list.slice(0, 6) : [];
}

export function saveProfileRecentSearches(profileId, list) {
  writeJson(`msync.v1.profile.${profileId}.recentSearches`, Array.isArray(list) ? list.slice(0, 6) : []);
}

const ONBOARDING_SEEN_KEY = "msync.v1.onboardingSeen";

export function loadOnboardingSeen() {
  return localStorage.getItem(ONBOARDING_SEEN_KEY) === "1";
}

export function saveOnboardingSeen(seen = true) {
  if (seen) localStorage.setItem(ONBOARDING_SEEN_KEY, "1");
  else localStorage.removeItem(ONBOARDING_SEEN_KEY);
}

const LANG_KEY = "msync.v1.lang";

export function loadLanguage() {
  const saved = localStorage.getItem(LANG_KEY);
  if (saved === "id" || saved === "en") return saved;
  const navLang = typeof navigator !== "undefined" ? String(navigator.language || "").toLowerCase() : "";
  return navLang.startsWith("id") || navLang.startsWith("in") ? "id" : "en";
}

export function saveLanguage(lang) {
  localStorage.setItem(LANG_KEY, lang === "id" ? "id" : "en");
}

export function loadDownloadPrefs(profileId) {
  const cfg = readJson(`msync.v1.profile.${profileId}.downloadPrefs`, {
    autoDownloadNewChapters: false,
    autoDeleteReadDownloads: false,
  });
  return {
    autoDownloadNewChapters: Boolean(cfg?.autoDownloadNewChapters),
    autoDeleteReadDownloads: Boolean(cfg?.autoDeleteReadDownloads),
  };
}

export function saveDownloadPrefs(profileId, prefs) {
  writeJson(`msync.v1.profile.${profileId}.downloadPrefs`, {
    autoDownloadNewChapters: Boolean(prefs?.autoDownloadNewChapters),
    autoDeleteReadDownloads: Boolean(prefs?.autoDeleteReadDownloads),
  });
}

export function loadAutoBackupConfig(profileId) {
  const cfg = readJson(`msync.v1.profile.${profileId}.autoBackup`, {
    interval: "daily", // "off" | "daily" | "weekly"
    maxKeep: 5,
    lastBackupAtMs: 0,
  });
  const validIntervals = new Set(["off", "daily", "weekly"]);
  return {
    interval: validIntervals.has(cfg?.interval) ? cfg.interval : "daily",
    maxKeep: Math.max(1, Math.min(10, Number(cfg?.maxKeep) || 5)),
    lastBackupAtMs: Number(cfg?.lastBackupAtMs) || 0,
  };
}

export function saveAutoBackupConfig(profileId, cfg) {
  const validIntervals = new Set(["off", "daily", "weekly"]);
  writeJson(`msync.v1.profile.${profileId}.autoBackup`, {
    interval: validIntervals.has(cfg?.interval) ? cfg.interval : "daily",
    maxKeep: Math.max(1, Math.min(10, Number(cfg?.maxKeep) || 5)),
    lastBackupAtMs: Number(cfg?.lastBackupAtMs) || 0,
  });
}

const GRID_COLUMNS_KEY = "msync.v1.gridColumns";

export function loadGridColumns() {
  const n = Number(localStorage.getItem(GRID_COLUMNS_KEY));
  return Number.isFinite(n) && n >= 2 && n <= 8 ? Math.trunc(n) : 0; // 0 = Auto
}

export function saveGridColumns(cols) {
  const n = Number(cols);
  if (Number.isFinite(n) && n >= 2 && n <= 8) {
    localStorage.setItem(GRID_COLUMNS_KEY, String(Math.trunc(n)));
  } else {
    localStorage.removeItem(GRID_COLUMNS_KEY);
  }
}

const BIOMETRIC_LOCK_KEY = "msync.v1.biometricLock";

export function loadBiometricLockEnabled() {
  return localStorage.getItem(BIOMETRIC_LOCK_KEY) === "1";
}

export function saveBiometricLockEnabled(enabled) {
  if (enabled) localStorage.setItem(BIOMETRIC_LOCK_KEY, "1");
  else localStorage.removeItem(BIOMETRIC_LOCK_KEY);
}


