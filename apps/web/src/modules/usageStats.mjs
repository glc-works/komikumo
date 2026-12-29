/**
 * Anonymous usage stats for the web reader and the Android `full` edition of Komikumo Exp.
 *
 * Umami's own `script.js` is deliberately not used: it reports `location.href`, and this app's
 * URLs can carry titles, list slugs, repository links and OAuth codes. Only a fixed screen name
 * from `COUNTED_VIEWS` ever leaves the device.
 *
 * Counting is off unless the build carries a website ID (`UMAMI_WEBSITE_ID`): the web build gets it
 * from `scripts/build-web-pages.mjs`, Komikumo Exp `full` from its BuildConfig. The Android `store`
 * edition and Desktop have none, so they never send anything from here.
 *
 * The same permission check also switches Firebase on and off in Komikumo Exp `full`.
 */
import { isPrivateOrNsfwProfile } from "./sharedLists.mjs";

export const USAGE_STATS_ENDPOINT = "https://analytics.glcode.id/api/send";
export const USAGE_STATS_META_NAME = "komikumo-usage-stats";
export const COUNTED_VIEWS = new Set(["home", "library", "browse", "search", "reader"]);

const COUNTED_WEB_HOSTS = new Set(["app.komikumo.com", "msync-app.glcode.id", "komikumo-app.glcode.id"]);
/** Label only, so app counts stay apart from the website in Umami. Not a real address. */
const EXP_APP_HOSTNAME = "komikumo-exp.local";
const WEBSITE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseWebsiteId(raw) {
  const id = String(raw || "").trim();
  return WEBSITE_ID_PATTERN.test(id) ? id.toLowerCase() : "";
}

/** Returns where counts go, or null when this runtime must not count at all. */
export function resolveUsageStatsTarget({ doc, hostname, isNativeApp, nativeBridge } = {}) {
  if (isNativeApp && nativeBridge) {
    const nativeId = parseWebsiteId(nativeBridge.getUsageStatsWebsiteId?.());
    return nativeId ? { websiteId: nativeId, hostname: EXP_APP_HOSTNAME, urlPrefix: "/exp" } : null;
  }
  const host = String(hostname || "").toLowerCase();
  if (isNativeApp || !COUNTED_WEB_HOSTS.has(host)) return null;
  const websiteId = parseWebsiteId(doc?.querySelector?.(`meta[name="${USAGE_STATS_META_NAME}"]`)?.content);
  return websiteId ? { websiteId, hostname: host, urlPrefix: "/app" } : null;
}

/** Only a plain, visible, unprotected profile that blocks adult content may be counted. */
export function profileAllowsUsageStats(profile) {
  return Boolean(
    profile &&
      !profile.isHidden &&
      !profile.flagSecure &&
      profile.authPolicy === "NONE" &&
      profile.nsfwPolicy === "BLOCK" &&
      !isPrivateOrNsfwProfile(profile),
  );
}

export function browserAsksNotToTrack(nav) {
  return Boolean(nav && (nav.globalPrivacyControl === true || nav.doNotTrack === "1"));
}

export function buildUsageStatsPayload(target, viewId, language) {
  return {
    type: "event",
    payload: {
      website: target.websiteId,
      hostname: target.hostname,
      url: `${target.urlPrefix}/${viewId}`,
      language: String(language || "").slice(0, 16),
    },
  };
}

/**
 * @param {object} deps
 * @param {object|null} deps.target - from `resolveUsageStatsTarget`
 * @param {() => object|null} deps.getProfile - active profile, or null while it is still unknown
 * @param {() => boolean} deps.isIncognito
 * @param {() => boolean} deps.isEnabled - the user's own on/off choice
 * @param {object} [deps.nativeBridge] - Android bridge, when running inside Komikumo Exp
 */
export function createUsageStats({ target, getProfile, isIncognito, isEnabled, nav, fetchFn, nativeBridge }) {
  let lastView = "";
  const hasNativeTelemetry = nativeBridge?.isTelemetrySupported?.() === true;

  function isAllowed() {
    return Boolean(
      isEnabled() && !browserAsksNotToTrack(nav) && !isIncognito() && profileAllowsUsageStats(getProfile()),
    );
  }

  /** Tells the Android shell whether Firebase may collect. Waits until the profile is known. */
  function syncNativeTelemetry() {
    if (hasNativeTelemetry && getProfile()) nativeBridge.setTelemetryEnabled(isAllowed());
  }

  function countView(viewId) {
    if (!target || !isAllowed()) {
      lastView = "";
      return false;
    }
    if (!COUNTED_VIEWS.has(viewId) || viewId === lastView) return false;
    lastView = viewId;
    try {
      Promise.resolve(
        fetchFn(USAGE_STATS_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildUsageStatsPayload(target, viewId, nav?.language)),
          credentials: "omit",
          referrerPolicy: "no-referrer",
          keepalive: true,
        }),
      ).catch(() => {});
    } catch {
      // Counting must never affect reading.
    }
    return true;
  }

  return { isAvailable: Boolean(target) || hasNativeTelemetry, isAllowed, countView, syncNativeTelemetry };
}
