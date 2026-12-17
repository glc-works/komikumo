/**
 * Pure cross-device Reading Stats & Wrapped analytics engine for MSync.
 * Computes total chapters read, library breakdown, active reading streak,
 * 7-day daily chapter chart, top tags/genres, top authors, and a shareable Wrapped card.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDayKey(epochMs) {
  const d = new Date(epochMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shortDayLabel(epochMs) {
  const d = new Date(epochMs);
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
}

export function computeReadingStats(works = [], progressMap = {}, nowMs = Date.now()) {
  const list = Array.isArray(works) ? works : [];
  const entries = progressMap && typeof progressMap === "object" ? Object.values(progressMap) : [];

  let totalChaptersRead = 0;
  let totalPagesRead = 0;
  const chaptersByDay = new Map();
  const readWorks = new Set();

  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const isRead = Boolean(item.read);
    const page = Number(item.page) || 0;
    const total = Number(item.total) || 0;
    if (isRead) {
      totalChaptersRead += 1;
      totalPagesRead += total > 0 ? total : Math.max(page, 1);
      if (item.workId) readWorks.add(String(item.workId));
      const ts = Number(item.readAtMs || item.updatedAt || 0);
      if (Number.isFinite(ts) && ts > 0) {
        const key = utcDayKey(ts);
        chaptersByDay.set(key, (chaptersByDay.get(key) || 0) + 1);
      }
    } else if (page > 0) {
      totalPagesRead += page;
      if (item.workId) readWorks.add(String(item.workId));
    }
  }

  let completedCount = 0;
  let readingCount = 0;
  let unreadCount = 0;
  const tagCounts = new Map();
  const authorCounts = new Map();

  for (const work of list) {
    if (!work) continue;
    const status = String(work.publicationStatus || work.status || "").trim().toLowerCase();
    const hasProgress = readWorks.has(String(work.workId || ""));
    if (status === "completed" && hasProgress) {
      completedCount += 1;
    } else if (hasProgress) {
      readingCount += 1;
    } else {
      unreadCount += 1;
    }

    const tags = Array.isArray(work.canonicalTags) ? work.canonicalTags : [];
    for (const rawTag of tags) {
      const slug = String(rawTag || "").trim().toLowerCase();
      if (!slug || slug.length > 32) continue;
      tagCounts.set(slug, (tagCounts.get(slug) || 0) + (hasProgress ? 2 : 1));
    }

    const author = String(work.author || "").trim();
    if (author && author.toLowerCase() !== "unknown") {
      authorCounts.set(author, (authorCounts.get(author) || 0) + (hasProgress ? 2 : 1));
    }
  }

  // Compute last-7-days chart buckets
  const daily7 = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const ts = nowMs - offset * DAY_MS;
    const key = utcDayKey(ts);
    daily7.push({
      dateIso: key,
      label: shortDayLabel(ts),
      count: chaptersByDay.get(key) || 0,
    });
  }

  // Compute current reading streak (counting back from today or yesterday)
  let currentStreakDays = 0;
  const todayKey = utcDayKey(nowMs);
  const startOffset = chaptersByDay.has(todayKey) ? 0 : 1;
  for (let offset = startOffset; offset < 365; offset += 1) {
    const key = utcDayKey(nowMs - offset * DAY_MS);
    if ((chaptersByDay.get(key) || 0) > 0) {
      currentStreakDays += 1;
    } else {
      break;
    }
  }

  // Compute longest streak from sorted active day keys
  const sortedDays = Array.from(chaptersByDay.keys()).sort();
  let longestStreakDays = 0;
  let run = 0;
  let prevEpoch = null;
  for (const key of sortedDays) {
    const epoch = Date.parse(`${key}T00:00:00Z`);
    if (prevEpoch != null && Math.round((epoch - prevEpoch) / DAY_MS) === 1) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longestStreakDays) longestStreakDays = run;
    prevEpoch = epoch;
  }

  const topTags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([tag, score]) => ({ tag, score }));

  const topAuthors = Array.from(authorCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([author, score]) => ({ author, score }));

  return {
    totalWorks: list.length,
    completedCount,
    readingCount,
    unreadCount,
    totalChaptersRead,
    totalPagesRead,
    currentStreakDays,
    longestStreakDays,
    chaptersLast7Days: daily7.reduce((sum, d) => sum + d.count, 0),
    daily7,
    topTags,
    topAuthors,
  };
}

export function formatReadingWrappedText(stats, profileName = "") {
  const s = stats || computeReadingStats([], {});
  const header = profileName
    ? `📚 Reading Wrapped · MSync (${profileName})`
    : "📚 Reading Wrapped · MSync";
  const lines = [
    header,
    `• Library: ${s.totalWorks} titles (${s.readingCount} reading · ${s.completedCount} completed)`,
    `• Chapters read: ${s.totalChaptersRead}`,
  ];
  if (s.currentStreakDays > 0 || s.longestStreakDays > 0) {
    lines.push(`• Streak: ${s.currentStreakDays}d current · ${s.longestStreakDays}d best`);
  }
  if (s.chaptersLast7Days > 0) {
    lines.push(`• Last 7 days: ${s.chaptersLast7Days} chapters`);
  }
  if (Array.isArray(s.topTags) && s.topTags.length) {
    lines.push(`• Top genres: ${s.topTags.slice(0, 5).map((x) => x.tag).join(", ")}`);
  }
  if (Array.isArray(s.topAuthors) && s.topAuthors.length) {
    lines.push(`• Favorite authors: ${s.topAuthors.slice(0, 3).map((x) => x.author).join(", ")}`);
  }
  lines.push("msync.glcode.id");
  return lines.join("\n");
}
