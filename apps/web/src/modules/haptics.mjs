const HAPTICS_ENABLED_KEY = "msync.v1.hapticsEnabled";
const MIN_TICK_INTERVAL_MS = 28;
let lastHapticAtMs = 0;

export function isHapticsEnabled() {
  try {
    if (typeof localStorage === "undefined") return true;
    const raw = localStorage.getItem(HAPTICS_ENABLED_KEY);
    if (raw === null) return true;
    return raw !== "false" && raw !== "0";
  } catch {
    return true;
  }
}

export function setHapticsEnabled(enabled) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(HAPTICS_ENABLED_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage errors
  }
}

/**
 * Fires subtle, context-appropriate native Android HapticFeedbackConstants (or a light web fallback).
 * Kinds: "tick" | "light" | "long_press" | "threshold" | "confirm" | "reject".
 */
export function triggerHaptic(kind = "light") {
  if (!isHapticsEnabled()) return false;
  const now = Date.now();
  if (kind === "tick" && now - lastHapticAtMs < MIN_TICK_INTERVAL_MS) {
    return false;
  }
  lastHapticAtMs = now;

  try {
    const bridge = typeof window !== "undefined" ? window.__MSYNC_ANDROID_BRIDGE__ : null;
    if (bridge && typeof bridge.haptic === "function") {
      bridge.haptic(String(kind || "light"));
      return true;
    }
  } catch {
    // ignore bridge errors
  }

  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      const pattern =
        kind === "confirm"
          ? [10, 28, 12]
          : kind === "reject"
            ? [18, 36, 18]
            : kind === "long_press"
              ? 18
              : kind === "threshold"
                ? 10
                : 6;
      navigator.vibrate(pattern);
      return true;
    }
  } catch {
    // ignore unsupported browsers
  }
  return false;
}
