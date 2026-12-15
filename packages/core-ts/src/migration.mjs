/**
 * Pure domain helpers for Mihon-parity chapter operations:
 * - Missing-chapter gap detection for reader transition cards
 * - Cross-source chapter matching for Source Migration
 * - Chapter filtering & sorting
 * - Windowed/virtualized library grid chunk calculations
 */

/**
 * Detects missing chapter numbers between `currentNumber` and `nextNumber`.
 * Returns `null` when numbers are unavailable, consecutive, or fractional extras.
 */
export function detectMissingChapters(currentNumber, nextNumber) {
  if (currentNumber == null || nextNumber == null || currentNumber === "" || nextNumber === "") {
    return null;
  }
  const cur = Number(currentNumber);
  const nxt = Number(nextNumber);
  if (!Number.isFinite(cur) || !Number.isFinite(nxt)) return null;
  if (cur < 0 || nxt < 0) return null;
  const curFloor = Math.floor(cur);
  const nxtFloor = Math.floor(nxt);
  const diff = nxtFloor - curFloor;
  if (diff <= 1) return null;
  const missingCount = diff - 1;
  return {
    missingCount,
    from: cur,
    to: nxt,
    firstMissing: curFloor + 1,
    lastMissing: nxtFloor - 1,
  };
}

function normalizeChapterTitle(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\b(?:ch(?:apter)?|bab|ep(?:isode)?|vol(?:ume)?\.?\s*\d+)\b/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeChapterNumberKey(num) {
  if (num == null || num === "") return null;
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return null;
  return String(Math.round(n * 1000) / 1000);
}

/**
 * Matches old synced/local chapters against candidate chapters from a new source
 * during Source Migration, preserving read state, last page, and bookmarks.
 */
export function matchChaptersForMigration(oldChapters = [], newChapters = []) {
  const oldByNum = new Map();
  const oldByTitle = new Map();
  let highestReadNumber = -1;

  for (const ch of oldChapters || []) {
    if (!ch || typeof ch !== "object") continue;
    const numKey = normalizeChapterNumberKey(ch.chapterNumber ?? ch.chapter);
    if (numKey !== null) {
      const existing = oldByNum.get(numKey);
      if (!existing || (ch.read && !existing.read) || (Number(ch.updatedAt) || 0) > (Number(existing.updatedAt) || 0)) {
        oldByNum.set(numKey, ch);
      }
      if (ch.read) {
        const n = Number(numKey);
        if (n > highestReadNumber) highestReadNumber = n;
      }
    }
    const normTitle = normalizeChapterTitle(ch.chapterName || ch.name);
    if (normTitle && !oldByTitle.has(normTitle)) {
      oldByTitle.set(normTitle, ch);
    }
  }

  const matched = [];
  let matchedReadCount = 0;
  let matchedBookmarkCount = 0;

  for (const target of newChapters || []) {
    if (!target || typeof target !== "object") continue;
    const numKey = normalizeChapterNumberKey(target.chapterNumber);
    const normTitle = normalizeChapterTitle(target.name || target.chapterName);
    const directOld =
      (numKey !== null ? oldByNum.get(numKey) : null) ||
      (normTitle ? oldByTitle.get(normTitle) : null) ||
      null;

    const targetNum = numKey !== null ? Number(numKey) : null;
    const inferredRead = !directOld && targetNum !== null && highestReadNumber >= 0 && targetNum <= highestReadNumber;
    const read = Boolean(directOld?.read || inferredRead);
    const bookmark = Boolean(directOld?.bookmark);
    const page = directOld ? Number(directOld.page ?? directOld.lastPageRead ?? 0) || 0 : 0;

    if (read) matchedReadCount += 1;
    if (bookmark) matchedBookmarkCount += 1;

    matched.push({
      target,
      matchedBy: directOld
        ? numKey !== null && oldByNum.get(numKey) === directOld
          ? "chapter_number"
          : "title"
        : inferredRead
          ? "highest_read_watermark"
          : "none",
      read,
      bookmark,
      page,
    });
  }

  const oldMax = oldChapters.reduce((acc, c) => {
    const n = Number(c?.chapterNumber ?? c?.chapter);
    return Number.isFinite(n) && n > acc ? n : acc;
  }, 0);
  const newMax = newChapters.reduce((acc, c) => {
    const n = Number(c?.chapterNumber);
    return Number.isFinite(n) && n > acc ? n : acc;
  }, 0);

  return {
    matched,
    oldCount: oldChapters.length,
    newCount: newChapters.length,
    matchedReadCount,
    matchedBookmarkCount,
    highestReadNumber: highestReadNumber >= 0 ? highestReadNumber : null,
    chapterDelta: Math.round((newMax - oldMax) * 100) / 100,
  };
}

/**
 * Filters and sorts chapter entries for Work Detail.
 * `filter`: "all" | "unread" | "read" | "downloaded" | "bookmarked"
 * `sort`: "desc" | "asc"
 */
export function filterAndSortChapters(chapters = [], { filter = "all", sort = "desc" } = {}) {
  const list = Array.isArray(chapters) ? [...chapters] : [];
  const filtered = list.filter((entry) => {
    if (filter === "unread") return !entry.read;
    if (filter === "read") return Boolean(entry.read);
    if (filter === "downloaded") return Boolean(entry.downloaded);
    if (filter === "bookmarked") return Boolean(entry.bookmark);
    return true;
  });

  filtered.sort((a, b) => {
    const na = Number(a.chapterNumber);
    const nb = Number(b.chapterNumber);
    const aHas = Number.isFinite(na);
    const bHas = Number.isFinite(nb);
    if (aHas && bHas && na !== nb) {
      return sort === "asc" ? na - nb : nb - na;
    }
    const ia = Number(a.originalIndex ?? 0);
    const ib = Number(b.originalIndex ?? 0);
    return sort === "asc" ? ib - ia : ia - ib;
  });

  return filtered;
}

/**
 * Computes progressive render window sizes for large libraries (500–2,000+ titles)
 * without freezing the WebView / browser main thread.
 */
export function computeGridWindow({ totalItems = 0, renderedCount = 0, batchSize = 96 } = {}) {
  const total = Math.max(0, Math.trunc(Number(totalItems) || 0));
  const step = Math.max(12, Math.trunc(Number(batchSize) || 96));
  const current = Math.max(0, Math.trunc(Number(renderedCount) || 0));
  const nextEnd = Math.min(total, current === 0 ? step : current + step);
  return {
    start: current,
    end: nextEnd,
    remaining: Math.max(0, total - nextEnd),
    hasMore: nextEnd < total,
  };
}
