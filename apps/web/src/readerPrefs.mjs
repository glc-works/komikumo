/**
 * Pure reader UX preference helpers (color filter, night dim, margin crop, custom tap zones).
 * Stored strictly per profile so private vaults never leak settings.
 */

export const DEFAULT_READER_PREFS = {
  dimPercent: 0,
  tint: "none", // "none" | "sepia" | "warm" | "cool" | "grayscale" | "invert"
  autoCropMargins: false,
  tapZone: "default", // "default" | "l_shaped" | "kindle" | "edge" | "disabled"
  preloadNextChapter: true,
  volumeKeysTurnPages: false,
  skipFirstPageInSpread: true,
  autoDetectWebtoon: true,
  autoScrollSpeed: 42, // px/sec in webtoon mode (10..120)
  workModes: {},
};

const WEBTOON_GENRE_HINTS = new Set([
  "webtoon",
  "webtoons",
  "long strip",
  "long-strip",
  "web comic",
  "webcomic",
  "vertical",
  "scrolling",
  "manhwa",
  "manhua",
]);

export function hasWebtoonMetadataHint(tags) {
  if (!Array.isArray(tags) || !tags.length) return false;
  return tags.some((raw) => {
    const norm = String(raw || "").trim().toLowerCase();
    if (!norm) return false;
    return (
      WEBTOON_GENRE_HINTS.has(norm) ||
      norm.includes("webtoon") ||
      norm.includes("long strip") ||
      norm.includes("long-strip")
    );
  });
}

export function shouldAutoSwitchToWebtoon(sampledDimensions) {
  if (!Array.isArray(sampledDimensions) || !sampledDimensions.length) return false;
  let tallCount = 0;
  for (const pair of sampledDimensions) {
    const width = Number(pair?.width ?? pair?.[0]);
    const height = Number(pair?.height ?? pair?.[1]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) continue;
    const ratio = height / width;
    if (ratio >= 2.4) return true;
    if (ratio >= 1.85) {
      tallCount += 1;
      if (tallCount >= 2) return true;
    }
  }
  return false;
}

export function normalizeReaderPrefs(raw = {}) {
  const dim = Math.max(0, Math.min(75, Math.round(Number(raw?.dimPercent) || 0)));
  const validTints = new Set(["none", "sepia", "warm", "cool", "grayscale", "invert"]);
  const tint = validTints.has(raw?.tint) ? raw.tint : "none";
  const validZones = new Set(["default", "l_shaped", "kindle", "edge", "disabled"]);
  const tapZone = validZones.has(raw?.tapZone) ? raw.tapZone : "default";
  const speedNum = Number(raw?.autoScrollSpeed);
  const autoScrollSpeed = Number.isFinite(speedNum)
    ? Math.max(10, Math.min(120, Math.round(speedNum)))
    : 42;
  const workModes =
    raw?.workModes && typeof raw.workModes === "object" && !Array.isArray(raw.workModes)
      ? raw.workModes
      : {};
  return {
    dimPercent: dim,
    tint,
    autoCropMargins: Boolean(raw?.autoCropMargins),
    tapZone,
    preloadNextChapter: raw?.preloadNextChapter !== false,
    volumeKeysTurnPages: Boolean(raw?.volumeKeysTurnPages),
    skipFirstPageInSpread: raw?.skipFirstPageInSpread !== false,
    autoDetectWebtoon: raw?.autoDetectWebtoon !== false,
    autoScrollSpeed,
    workModes,
  };
}

/**
 * Computes which page indices render together in single or dual-page spread modes,
 * preserving manga/comic cover alignment when `skipFirstPageInSpread` is enabled.
 */
export function computeSpreadSlice({
  totalPages = 0,
  pageIndex = 0,
  mode = "rtl",
  skipFirstPageInSpread = true,
} = {}) {
  const total = Math.max(0, Math.trunc(Number(totalPages) || 0));
  if (total === 0) return { indices: [], nextIndex: 0, prevIndex: 0, isLastSpread: true };
  const idx = Math.max(0, Math.min(total - 1, Math.trunc(Number(pageIndex) || 0)));
  const isSpread = mode === "double" || mode === "double_ltr";
  if (!isSpread) {
    return {
      indices: [idx],
      nextIndex: Math.min(total - 1, idx + 1),
      prevIndex: Math.max(0, idx - 1),
      isLastSpread: idx >= total - 1,
    };
  }

  // Solo cover page on index 0 when cover offset is active
  if (skipFirstPageInSpread && idx === 0) {
    return {
      indices: [0],
      nextIndex: Math.min(total - 1, 1),
      prevIndex: 0,
      isLastSpread: total <= 1,
    };
  }

  // Align spread start so pages stay consistently paired ([1,2], [3,4]... or [0,1], [2,3]...)
  const alignedStart = skipFirstPageInSpread
    ? idx % 2 === 1
      ? idx
      : Math.max(1, idx - 1)
    : idx % 2 === 0
      ? idx
      : idx - 1;
  const second = alignedStart + 1 < total ? alignedStart + 1 : null;
  const ordered =
    second !== null
      ? mode === "double"
        ? [second, alignedStart] // RTL: right page is first, left page is next
        : [alignedStart, second] // LTR: left page is first, right page is next
      : [alignedStart];

  const lastShown = second !== null ? second : alignedStart;
  const prevIndex = skipFirstPageInSpread && alignedStart <= 1 ? 0 : Math.max(0, alignedStart - 2);
  const nextIndex = Math.min(total - 1, lastShown + 1);
  return {
    indices: ordered,
    nextIndex,
    prevIndex,
    isLastSpread: lastShown >= total - 1,
  };
}

/**
 * Resolves a normalized click/tap coordinate (`relX` and `relY` in `[0, 1]`) into a
 * `"next" | "prev" | "none"` navigation command according to the active tap-zone preset
 * and reading direction (`"ltr"` / `"double_ltr"` vs `"rtl"` / `"double"`).
 */
export function resolveTapAction({ tapZone = "default", mode = "rtl", relX = 0.5, relY = 0.5 }) {
  if (tapZone === "disabled") return "none";
  const isLtr = mode === "ltr" || mode === "double_ltr";

  if (tapZone === "edge") {
    if (relX < 0.28) return isLtr ? "prev" : "next";
    if (relX > 0.72) return isLtr ? "next" : "prev";
    return "none";
  }

  if (tapZone === "kindle") {
    if (relX < 0.25) return "prev";
    return "next";
  }

  if (tapZone === "l_shaped") {
    if (relY < 0.25) return "prev";
    if (relY > 0.75) return "next";
    if (relX < 0.35) return isLtr ? "prev" : "next";
    if (relX > 0.65) return isLtr ? "next" : "prev";
    return "none";
  }

  const clickedLeft = relX < 0.5;
  return (isLtr ? !clickedLeft : clickedLeft) ? "next" : "prev";
}

export function computeReaderOverlayStyle(prefs) {
  const p = normalizeReaderPrefs(prefs);
  const alpha = p.dimPercent / 100;
  const cssFilter =
    p.tint === "grayscale"
      ? "grayscale(1)"
      : p.tint === "invert"
        ? "invert(1) hue-rotate(180deg)"
        : "none";
  const tintKey = p.tint === "grayscale" || p.tint === "invert" ? "none" : p.tint;
  const tintMap = {
    none: alpha > 0 ? `rgba(0, 0, 0, ${alpha.toFixed(2)})` : "transparent",
    sepia: `rgba(112, 66, 20, ${Math.min(0.65, 0.16 + alpha * 0.65).toFixed(2)})`,
    warm: `rgba(255, 168, 76, ${Math.min(0.55, 0.12 + alpha * 0.55).toFixed(2)})`,
    cool: `rgba(30, 58, 110, ${Math.min(0.55, 0.12 + alpha * 0.55).toFixed(2)})`,
  };
  return {
    background: tintMap[tintKey] || "transparent",
    mixBlendMode: tintKey === "none" ? "normal" : "multiply",
    visible: p.dimPercent > 0 || tintKey !== "none",
    cssFilter,
  };
}
