/**
 * Pure cross-device Reading Stats & Wrapped analytics engine for MSync.
 * Computes total chapters & pages read, content type/format breakdown (Manga, Manhwa, Manhua,
 * Webtoon, Comics, One-shot, Novel), normalized genre affinity (EN/ID synonyms), library status
 * breakdown, reading streaks, 7-day & weekday rhythm, top sources, top authors, most read series,
 * and a privacy-safe shareable Wrapped card.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const GENRE_SYNONYM_MAP = new Map([
  ["action", ["action", "Action"]],
  ["aksi", ["action", "Action"]],
  ["laga", ["action", "Action"]],
  ["adventure", ["adventure", "Adventure"]],
  ["petualangan", ["adventure", "Adventure"]],
  ["petualang", ["adventure", "Adventure"]],
  ["comedy", ["comedy", "Comedy"]],
  ["komedi", ["comedy", "Comedy"]],
  ["humor", ["comedy", "Comedy"]],
  ["drama", ["drama", "Drama"]],
  ["fantasy", ["fantasy", "Fantasy"]],
  ["fantasi", ["fantasy", "Fantasy"]],
  ["romance", ["romance", "Romance"]],
  ["romansa", ["romance", "Romance"]],
  ["romantis", ["romance", "Romance"]],
  ["percintaan", ["romance", "Romance"]],
  ["sci-fi", ["sci-fi", "Sci-Fi"]],
  ["scifi", ["sci-fi", "Sci-Fi"]],
  ["science-fiction", ["sci-fi", "Sci-Fi"]],
  ["fiksi-ilmiah", ["sci-fi", "Sci-Fi"]],
  ["slice-of-life", ["slice-of-life", "Slice of Life"]],
  ["sehari-hari", ["slice-of-life", "Slice of Life"]],
  ["kehidupan-sehari-hari", ["slice-of-life", "Slice of Life"]],
  ["horror", ["horror", "Horror"]],
  ["horor", ["horror", "Horror"]],
  ["mystery", ["mystery", "Mystery"]],
  ["misteri", ["mystery", "Mystery"]],
  ["psychological", ["psychological", "Psychological"]],
  ["psikologis", ["psychological", "Psychological"]],
  ["psikologi", ["psychological", "Psychological"]],
  ["supernatural", ["supernatural", "Supernatural"]],
  ["supranatural", ["supernatural", "Supernatural"]],
  ["thriller", ["thriller", "Thriller"]],
  ["suspense", ["suspense", "Suspense"]],
  ["tragedy", ["tragedy", "Tragedy"]],
  ["tragedi", ["tragedy", "Tragedy"]],
  ["historical", ["historical", "Historical"]],
  ["history", ["historical", "Historical"]],
  ["sejarah", ["historical", "Historical"]],
  ["martial-arts", ["martial-arts", "Martial Arts"]],
  ["bela-diri", ["martial-arts", "Martial Arts"]],
  ["silat", ["martial-arts", "Martial Arts"]],
  ["school-life", ["school-life", "School Life"]],
  ["school", ["school-life", "School Life"]],
  ["sekolah", ["school-life", "School Life"]],
  ["sports", ["sports", "Sports"]],
  ["sport", ["sports", "Sports"]],
  ["olahraga", ["sports", "Sports"]],
  ["shounen", ["shounen", "Shounen"]],
  ["shonen", ["shounen", "Shounen"]],
  ["shoujo", ["shoujo", "Shoujo"]],
  ["shojo", ["shoujo", "Shoujo"]],
  ["seinen", ["seinen", "Seinen"]],
  ["josei", ["josei", "Josei"]],
  ["isekai", ["isekai", "Isekai"]],
  ["dunia-lain", ["isekai", "Isekai"]],
  ["reincarnation", ["reincarnation", "Reincarnation"]],
  ["reinkarnasi", ["reincarnation", "Reincarnation"]],
  ["magic", ["magic", "Magic"]],
  ["sihir", ["magic", "Magic"]],
  ["mecha", ["mecha", "Mecha"]],
  ["harem", ["harem", "Harem"]],
  ["ecchi", ["ecchi", "Ecchi"]],
  ["cooking", ["cooking", "Cooking"]],
  ["kuliner", ["cooking", "Cooking"]],
  ["music", ["music", "Music"]],
  ["musik", ["music", "Music"]],
  ["murim", ["murim", "Murim"]],
  ["wuxia", ["wuxia", "Wuxia"]],
  ["xianxia", ["xianxia", "Xianxia"]],
]);

const FORMAT_ONLY_SLUGS = new Set([
  "manga",
  "manhwa",
  "manhua",
  "webtoon",
  "long-strip",
  "webcomic",
  "web-comic",
  "comic",
  "comics",
  "western",
  "graphic-novel",
  "bande-dessinee",
  "oneshot",
  "one-shot",
  "novel",
  "light-novel",
  "web-novel",
  "full-color",
  "colored",
  "official-colored",
  "fan-colored",
  "adaptation",
  "web-novel-adaptation",
  "4-koma",
]);

const FORMAT_META = {
  manga: { key: "manga", label: "Manga" },
  manhwa: { key: "manhwa", label: "Manhwa" },
  manhua: { key: "manhua", label: "Manhua" },
  webtoon: { key: "webtoon", label: "Webtoon" },
  comics: { key: "comics", label: "Comics" },
  oneshot: { key: "oneshot", label: "One-shot" },
  novel: { key: "novel", label: "Novel" },
  other: { key: "other", label: "Other" },
};

const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const IGNORED_AUTHORS = new Set(["unknown", "n/a", "na", "none", "-", "various", "anonymous"]);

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

function normalizeTagKey(raw) {
  return String(raw || "")
    .normalize("NFKC")
    .replace(/\s*[(\[]\s*\d[\d.,kKmM+]*\s*[)\]]\s*$/, "")
    .trim()
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function toTitleCaseLabel(slug, rawFallback = "") {
  const cleanedRaw = String(rawFallback || "").trim();
  if (cleanedRaw && /[A-Z]/.test(cleanedRaw) && /[a-z]/.test(cleanedRaw)) {
    return cleanedRaw;
  }
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function canonicalizeTag(raw) {
  const key = normalizeTagKey(raw);
  if (!key || key.length > 36) return null;
  const known = GENRE_SYNONYM_MAP.get(key);
  if (known) return { slug: known[0], label: known[1] };
  return { slug: key, label: toTitleCaseLabel(key, raw) };
}

function extractRawWorkTags(work) {
  const out = [];
  if (Array.isArray(work?.canonicalTags)) out.push(...work.canonicalTags);
  if (Array.isArray(work?.tags)) out.push(...work.tags);
  if (Array.isArray(work?.genres)) out.push(...work.genres);
  return out;
}

function extractSourceLabel(work) {
  const direct = String(work?.sourceName || "").trim();
  if (direct) return direct;
  const binding = Array.isArray(work?.sourceBindings) ? work.sourceBindings[0] : null;
  if (binding?.sourceName) return String(binding.sourceName).trim();
  if (binding?.pluginName) return String(binding.pluginName).trim();
  if (binding?.pluginId) return String(binding.pluginId).trim();
  if (binding?.sourceId != null && String(binding.sourceId).trim()) {
    return `Source #${binding.sourceId}`;
  }
  return "";
}

export function classifyWorkFormat(work, tagKeys = null) {
  const keys = new Set(tagKeys || []);
  const explicitType = normalizeTagKey(work?.format || work?.type || work?.mediaType || "");
  if (explicitType) keys.add(explicitType);
  if (!tagKeys) {
    for (const raw of extractRawWorkTags(work)) {
      const k = normalizeTagKey(raw);
      if (k) keys.add(k);
    }
  }
  const sourceLower = extractSourceLabel(work).toLowerCase();

  if (["manhwa", "korean", "kr", "murim"].some((k) => keys.has(k))) return "manhwa";
  if (["manhua", "chinese", "cn", "wuxia", "xianxia"].some((k) => keys.has(k))) return "manhua";
  if (["webtoon", "long-strip", "webcomic", "web-comic"].some((k) => keys.has(k))) return "webtoon";
  if (["oneshot", "one-shot"].some((k) => keys.has(k))) return "oneshot";
  if (["comic", "comics", "western", "graphic-novel", "bande-dessinee"].some((k) => keys.has(k))) return "comics";
  if (["novel", "light-novel", "web-novel"].some((k) => keys.has(k))) return "novel";
  if (["manga", "doujinshi", "4-koma", "shounen", "seinen", "shoujo", "josei"].some((k) => keys.has(k))) {
    return "manga";
  }
  if (sourceLower.includes("manhua")) return "manhua";
  if (
    sourceLower.includes("manhwa") ||
    sourceLower.includes("asura") ||
    sourceLower.includes("reaper") ||
    sourceLower.includes("flame")
  ) {
    return "manhwa";
  }
  if (sourceLower.includes("webtoon") || sourceLower.includes("toonily")) return "webtoon";
  if (sourceLower.includes("comic") && !sourceLower.includes("manga")) return "comics";
  if (sourceLower.includes("manga")) return "manga";
  return "other";
}

export function computeReadingStats(works = [], progressMap = {}, nowMs = Date.now()) {
  const list = Array.isArray(works) ? works.filter(Boolean) : [];
  const entries = progressMap && typeof progressMap === "object" ? Object.values(progressMap) : [];

  let totalChaptersRead = 0;
  let totalPagesRead = 0;
  const chaptersByDay = new Map();
  const chaptersByWork = new Map();
  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0]; // Mon..Sun
  const readWorks = new Set();

  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const isRead = Boolean(item.read);
    const page = Number(item.page) || 0;
    const total = Number(item.total) || 0;
    const wid = item.workId ? String(item.workId) : "";
    if (isRead) {
      totalChaptersRead += 1;
      totalPagesRead += total > 0 ? total : Math.max(page, 1);
      if (wid) {
        readWorks.add(wid);
        chaptersByWork.set(wid, (chaptersByWork.get(wid) || 0) + 1);
      }
      const ts = Number(item.readAtMs || item.updatedAt || 0);
      if (Number.isFinite(ts) && ts > 0) {
        const key = utcDayKey(ts);
        chaptersByDay.set(key, (chaptersByDay.get(key) || 0) + 1);
        const dow = new Date(ts).getUTCDay(); // 0=Sun..6=Sat
        const monIdx = dow === 0 ? 6 : dow - 1;
        weekdayCounts[monIdx] += 1;
      }
    } else if (page > 0) {
      totalPagesRead += page;
      if (wid) readWorks.add(wid);
    }
  }

  let completedCount = 0;
  let readingCount = 0;
  let unreadCount = 0;
  const genreMap = new Map();
  const formatMap = new Map();
  const authorMap = new Map();
  const sourceMap = new Map();
  const workReadRows = [];

  for (const work of list) {
    const wid = String(work.workId || "");
    const status = String(work.publicationStatus || work.status || "").trim().toLowerCase();
    const readCh = chaptersByWork.get(wid) || 0;
    const hasProgress = readWorks.has(wid) || readCh > 0;
    if (status === "completed" && hasProgress) {
      completedCount += 1;
    } else if (hasProgress) {
      readingCount += 1;
    } else {
      unreadCount += 1;
    }

    const rawTags = extractRawWorkTags(work);
    const seenKeys = new Set();
    const seenGenres = new Set();
    for (const rawTag of rawTags) {
      const normKey = normalizeTagKey(rawTag);
      if (normKey) seenKeys.add(normKey);
      const canon = canonicalizeTag(rawTag);
      if (!canon || FORMAT_ONLY_SLUGS.has(canon.slug) || seenGenres.has(canon.slug)) continue;
      seenGenres.add(canon.slug);
      const prev = genreMap.get(canon.slug) || {
        slug: canon.slug,
        label: canon.label,
        titleCount: 0,
        readChapters: 0,
        score: 0,
      };
      prev.titleCount += 1;
      prev.readChapters += readCh;
      prev.score += (hasProgress ? 2 : 1) + Math.min(readCh, 120) * 0.1;
      genreMap.set(canon.slug, prev);
    }

    const fmtKey = classifyWorkFormat(work, seenKeys);
    const fmtPrev = formatMap.get(fmtKey) || {
      key: fmtKey,
      label: FORMAT_META[fmtKey]?.label || "Other",
      titleCount: 0,
      readChapters: 0,
    };
    fmtPrev.titleCount += 1;
    fmtPrev.readChapters += readCh;
    formatMap.set(fmtKey, fmtPrev);

    const author = String(work.author || "").trim();
    if (author.length >= 2 && !IGNORED_AUTHORS.has(author.toLowerCase())) {
      const aKey = author.toLowerCase();
      const prev = authorMap.get(aKey) || { author, titleCount: 0, readChapters: 0, score: 0 };
      prev.titleCount += 1;
      prev.readChapters += readCh;
      prev.score += (hasProgress ? 2 : 1) + Math.min(readCh, 100) * 0.05;
      authorMap.set(aKey, prev);
    }

    const srcLabel = extractSourceLabel(work);
    if (srcLabel) {
      const sKey = srcLabel.toLowerCase();
      const prev = sourceMap.get(sKey) || { name: srcLabel, titleCount: 0, readChapters: 0 };
      prev.titleCount += 1;
      prev.readChapters += readCh;
      sourceMap.set(sKey, prev);
    }

    if (readCh > 0 && work.canonicalTitle) {
      workReadRows.push({
        workId: wid,
        title: String(work.canonicalTitle).trim(),
        readChapters: readCh,
      });
    }
  }

  // Last 7 days chart buckets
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

  // Last 30 days active days & chapter count
  let activeDaysLast30 = 0;
  let chaptersLast30Days = 0;
  for (let offset = 0; offset < 30; offset += 1) {
    const key = utcDayKey(nowMs - offset * DAY_MS);
    const count = chaptersByDay.get(key) || 0;
    if (count > 0) {
      activeDaysLast30 += 1;
      chaptersLast30Days += count;
    }
  }
  const avgChaptersPerActiveDay = activeDaysLast30 > 0 ? chaptersLast30Days / activeDaysLast30 : 0;

  // Current reading streak (counting back from today or yesterday)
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

  // Longest streak from sorted active day keys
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

  // Weekday rhythm
  const maxWeekday = Math.max(0, ...weekdayCounts);
  const weekdayRhythm = maxWeekday > 0
    ? WEEKDAY_LABELS.map((label, idx) => ({
        label,
        count: weekdayCounts[idx],
        barPct: Math.round((weekdayCounts[idx] / maxWeekday) * 100),
      }))
    : [];
  let peakDayLabel = null;
  if (maxWeekday > 0) {
    const peakIdx = weekdayCounts.indexOf(maxWeekday);
    peakDayLabel = WEEKDAY_LABELS[peakIdx] || null;
  }

  const totalWorks = list.length;
  const formatBreakdown = Array.from(formatMap.values())
    .sort((a, b) => {
      if ((a.key === "other") !== (b.key === "other")) return a.key === "other" ? 1 : -1;
      return b.titleCount - a.titleCount || b.readChapters - a.readChapters;
    })
    .map((f) => ({
      ...f,
      sharePct: totalWorks > 0 ? Math.round((f.titleCount / totalWorks) * 100) : 0,
    }));

  const sortedGenres = Array.from(genreMap.values())
    .sort((a, b) => b.score - a.score || b.titleCount - a.titleCount || a.slug.localeCompare(b.slug))
    .slice(0, 10);
  const totalGenreScore = sortedGenres.reduce((sum, g) => sum + g.score, 0) || 1;
  const maxGenreScore = sortedGenres[0]?.score || 1;
  const topGenres = sortedGenres.map((g) => ({
    slug: g.slug,
    label: g.label,
    titleCount: g.titleCount,
    readChapters: g.readChapters,
    score: g.score,
    sharePct: Math.round((g.score / totalGenreScore) * 100),
    barPct: Math.max(8, Math.round((g.score / maxGenreScore) * 100)),
  }));

  // Backward-compatible topTags alias
  const topTags = topGenres.slice(0, 6).map((g) => ({ tag: g.slug, label: g.label, score: g.score }));

  const topAuthors = Array.from(authorMap.values())
    .sort((a, b) => b.titleCount - a.titleCount || b.readChapters - a.readChapters || a.author.localeCompare(b.author))
    .slice(0, 5);

  const topSources = Array.from(sourceMap.values())
    .sort((a, b) => b.titleCount - a.titleCount || b.readChapters - a.readChapters || a.name.localeCompare(b.name))
    .slice(0, 5);

  const mostReadTitles = workReadRows
    .sort((a, b) => b.readChapters - a.readChapters || a.title.localeCompare(b.title))
    .slice(0, 5);

  const startedWorksCount = readingCount + completedCount;
  const startedPct = totalWorks > 0 ? Math.round((startedWorksCount / totalWorks) * 100) : 0;
  const avgChaptersPerStarted = startedWorksCount > 0 ? totalChaptersRead / startedWorksCount : 0;

  return {
    totalWorks,
    completedCount,
    readingCount,
    unreadCount,
    startedPct,
    totalChaptersRead,
    totalPagesRead,
    currentStreakDays,
    longestStreakDays,
    activeDaysLast30,
    chaptersLast7Days: daily7.reduce((sum, d) => sum + d.count, 0),
    chaptersLast30Days,
    avgChaptersPerActiveDay,
    avgChaptersPerStarted,
    daily7,
    weekdayRhythm,
    peakDayLabel,
    formatBreakdown,
    topGenres,
    totalUniqueGenres: genreMap.size,
    topTags,
    topAuthors,
    topSources,
    mostReadTitles,
  };
}

export function formatReadingWrappedText(stats, profileName = "") {
  const s = stats || computeReadingStats([], {});
  const header = profileName
    ? `📚 Reading Wrapped · Komikumo (${profileName})`
    : "📚 Reading Wrapped · Komikumo";
  const lines = [
    header,
    `• Library: ${s.totalWorks} titles (${s.readingCount} reading · ${s.completedCount} completed · ${s.unreadCount} unread)`,
    `• Chapters read: ${s.totalChaptersRead} (${s.totalPagesRead} pages)`,
  ];
  if (s.currentStreakDays > 0 || s.longestStreakDays > 0) {
    lines.push(`• Streak: ${s.currentStreakDays}d current · ${s.longestStreakDays}d best`);
  }
  if (s.chaptersLast7Days > 0) {
    lines.push(`• Last 7 days: ${s.chaptersLast7Days} chapters`);
  }
  if (Array.isArray(s.formatBreakdown) && s.formatBreakdown.length) {
    lines.push(
      `• Types: ${s.formatBreakdown
        .slice(0, 3)
        .map((f) => `${f.label} (${f.sharePct}%)`)
        .join(", ")}`,
    );
  }
  const genreLabels = Array.isArray(s.topGenres) && s.topGenres.length
    ? s.topGenres.slice(0, 5).map((g) => g.label)
    : Array.isArray(s.topTags)
      ? s.topTags.slice(0, 5).map((x) => x.tag)
      : [];
  if (genreLabels.length) {
    lines.push(`• Top genres: ${genreLabels.join(", ")}`);
  }
  if (Array.isArray(s.topAuthors) && s.topAuthors.length) {
    lines.push(`• Favorite authors: ${s.topAuthors.slice(0, 3).map((x) => x.author).join(", ")}`);
  }
  lines.push("msync.glcode.id");
  return lines.join("\n");
}
