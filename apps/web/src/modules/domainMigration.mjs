/**
 * Smart Origin Migration helpers for transitioning web browser PWA users
 * from legacy `msync-app.glcode.id` to `https://app.komikumo.com/` without
 * losing local `localStorage` library, progress, categories, profiles, or plugins.
 *
 * Native Komikumo Exp Android WebView (`isNativeAndroid`) and Tauri Desktop
 * (`isNativeTauri`) are excluded because they serve bundled assets locally.
 */

export const PRIMARY_WEB_ORIGIN = "https://app.komikumo.com";
export const LEGACY_WEB_HOSTS = new Set(["msync-app.glcode.id", "komikumo-app.glcode.id"]);
export const MIGRATION_SNAPSHOT_FORMAT = "komikumo-origin-migration-v1";
export const MIGRATION_DISMISS_KEY = "komikumo.originMigrationDismissed";

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passphrase|oauth|credential|private|seed|session|auth)/i;
const SENSITIVE_JSON_FIELDS = new Set([
  "accessToken",
  "refreshToken",
  "idToken",
  "token",
  "password",
  "passphrase",
  "secret",
  "secretAccessKey",
  "accessKeyId",
  "sessionToken",
  "codeVerifier",
  "clientSecret",
]);

function safeStorageKeys(storage) {
  if (!storage || typeof storage.length !== "number" || typeof storage.key !== "function") {
    return [];
  }
  const keys = [];
  for (let i = 0; i < storage.length; i += 1) {
    const k = storage.key(i);
    if (typeof k === "string" && k.startsWith("msync.v1.")) {
      keys.push(k);
    }
  }
  return keys;
}

function stripSensitiveJsonFields(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveJsonFields(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_JSON_FIELDS.has(k)) continue;
      out[k] = stripSensitiveJsonFields(v);
    }
    return out;
  }
  return value;
}

/**
 * Inspects browser runtime + localStorage to decide whether to show the
 * legacy-origin migration banner (on `msync-app.glcode.id`) or the 1-click
 * import banner (on `app.komikumo.com/?migrate=1`).
 */
export function getOriginMigrationState({
  hostname = "",
  search = "",
  isNativeAndroid = false,
  isNativeTauri = false,
  storage = null,
  dismissed = false,
} = {}) {
  const host = String(hostname || "").toLowerCase();
  const isBrowserWeb = !isNativeAndroid && !isNativeTauri;
  const params = new URLSearchParams(String(search || ""));
  const isImportPrompt = isBrowserWeb && !LEGACY_WEB_HOSTS.has(host) && params.get("migrate") === "1";

  if (!isBrowserWeb) {
    return {
      mode: "none",
      hasLocalData: false,
      hasCloudSync: false,
      targetUrl: `${PRIMARY_WEB_ORIGIN}/`,
    };
  }

  if (isImportPrompt) {
    return {
      mode: "import",
      hasLocalData: false,
      hasCloudSync: false,
      targetUrl: `${PRIMARY_WEB_ORIGIN}/`,
    };
  }

  if (dismissed || !LEGACY_WEB_HOSTS.has(host)) {
    return {
      mode: "none",
      hasLocalData: false,
      hasCloudSync: false,
      targetUrl: `${PRIMARY_WEB_ORIGIN}/`,
    };
  }

  const keys = safeStorageKeys(storage);
  let hasLocalData = false;
  let hasCloudSync = false;

  for (const k of keys) {
    const raw = storage.getItem(k);
    if (!raw) continue;
    if (k.includes(".library.") || k.includes(".progress.") || k.includes(".portable")) {
      if (raw !== "[]" && raw !== "{}" && raw !== "null") {
        hasLocalData = true;
      }
    }
    if (k.includes(".syncConfig.") || k.includes(".sync.")) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && (parsed.baseUrl || parsed.endpoint || parsed.backend)) {
          hasCloudSync = true;
          hasLocalData = true;
        }
      } catch {
        // ignore malformed entry
      }
    }
  }

  return {
    mode: "legacy_banner",
    hasLocalData,
    hasCloudSync,
    targetUrl: hasLocalData ? `${PRIMARY_WEB_ORIGIN}/?migrate=1` : `${PRIMARY_WEB_ORIGIN}/`,
  };
}

/**
 * Exports all non-secret `msync.v1.*` localStorage keys into a portable JSON
 * migration envelope so users on `msync-app.glcode.id` can carry their local
 * library, reading progress, categories, profiles, and plugins to `app.komikumo.com`.
 */
export function buildMigrationSnapshot(storage, sourceOrigin = "https://msync-app.glcode.id") {
  const entries = {};
  for (const key of safeStorageKeys(storage)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    const raw = storage.getItem(key);
    if (typeof raw !== "string") continue;
    try {
      const parsed = JSON.parse(raw);
      entries[key] = JSON.stringify(stripSensitiveJsonFields(parsed));
    } catch {
      entries[key] = raw;
    }
  }
  return {
    format: MIGRATION_SNAPSHOT_FORMAT,
    sourceOrigin: String(sourceOrigin || ""),
    exportedAt: new Date().toISOString(),
    entries,
  };
}

/**
 * Validates and restores a `komikumo-origin-migration-v1` JSON snapshot into
 * `localStorage`, strictly allowlisting `msync.v1.*` non-secret keys.
 */
export function restoreMigrationSnapshot(rawJson, storage) {
  const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== "object" || parsed.format !== MIGRATION_SNAPSHOT_FORMAT) {
    throw new Error("Invalid Komikumo migration snapshot format.");
  }
  if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
    throw new Error("Migration snapshot is missing entries.");
  }
  let restoredKeys = 0;
  for (const [key, value] of Object.entries(parsed.entries)) {
    if (typeof key !== "string" || !key.startsWith("msync.v1.") || SENSITIVE_KEY_PATTERN.test(key)) {
      continue;
    }
    if (typeof value !== "string") continue;
    storage.setItem(key, value);
    restoredKeys += 1;
  }
  return { restoredKeys, sourceOrigin: String(parsed.sourceOrigin || "") };
}
