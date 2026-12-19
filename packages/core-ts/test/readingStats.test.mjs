import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyWorkFormat,
  computeReadingStats,
  formatReadingWrappedText,
} from "../../../apps/web/src/modules/readingStats.mjs";

test("computeReadingStats separates content formats from pure genres and merges EN/ID synonyms", () => {
  const nowMs = Date.parse("2026-12-10T21:00:00Z"); // Thursday
  const works = [
    {
      workId: "w1",
      canonicalTitle: "Solo Leveling",
      author: "Chugong",
      publicationStatus: "completed",
      canonicalTags: ["Manhwa", "Long Strip", "Aksi", "Fantasi"],
      sourceName: "Asura Scans",
    },
    {
      workId: "w2",
      canonicalTitle: "One Piece",
      author: "Eiichiro Oda",
      publicationStatus: "ongoing",
      tags: ["Manga", "Shounen", "Action", "Adventure"],
      sourceName: "MangaDex",
    },
    {
      workId: "w3",
      canonicalTitle: "Martial Peak",
      author: "Momo",
      publicationStatus: "ongoing",
      genres: ["Manhua", "Wuxia", "Action"],
      sourceName: "ManhuaPlus",
    },
    {
      workId: "w4",
      canonicalTitle: "Lore Olympus",
      author: "Rachel Smythe",
      publicationStatus: "ongoing",
      canonicalTags: ["Webtoon", "Romansa"],
      sourceName: "Webtoon",
    },
  ];

  const progress = {
    p1: { workId: "w1", read: true, page: 20, total: 20, readAtMs: nowMs },
    p2: { workId: "w1", read: true, page: 25, total: 25, readAtMs: nowMs - 86_400_000 },
    p3: { workId: "w2", read: true, page: 18, total: 18, readAtMs: nowMs },
    p4: { workId: "w2", read: true, page: 18, total: 18, readAtMs: nowMs },
    p5: { workId: "w2", read: true, page: 18, total: 18, readAtMs: nowMs - 2 * 86_400_000 },
  };

  const stats = computeReadingStats(works, progress, nowMs);

  assert.equal(stats.totalWorks, 4);
  assert.equal(stats.totalChaptersRead, 5);
  assert.equal(stats.completedCount, 1);
  assert.equal(stats.readingCount, 1);
  assert.equal(stats.unreadCount, 2);
  assert.equal(stats.currentStreakDays, 3);
  assert.equal(stats.longestStreakDays, 3);
  assert.equal(stats.peakDayLabel, "Thu");

  const formats = Object.fromEntries(stats.formatBreakdown.map((f) => [f.key, f.titleCount]));
  assert.deepEqual(formats, {
    manga: 1,
    manhwa: 1,
    manhua: 1,
    webtoon: 1,
  });

  const genreSlugs = stats.topGenres.map((g) => g.slug);
  assert.ok(genreSlugs.includes("action"));
  assert.ok(genreSlugs.includes("fantasy"));
  assert.ok(genreSlugs.includes("romance"));
  assert.ok(!genreSlugs.includes("manhwa"));
  assert.ok(!genreSlugs.includes("manga"));
  assert.ok(!genreSlugs.includes("manhua"));
  assert.ok(!genreSlugs.includes("webtoon"));
  assert.ok(!genreSlugs.includes("long-strip"));

  const action = stats.topGenres.find((g) => g.slug === "action");
  assert.equal(action.titleCount, 3);
  assert.equal(action.readChapters, 5);

  assert.equal(stats.mostReadTitles[0].title, "One Piece");
  assert.equal(stats.mostReadTitles[0].readChapters, 3);
  assert.equal(stats.topSources.length, 4);

  const wrapped = formatReadingWrappedText(stats, "Main");
  assert.match(wrapped, /Types:/);
  assert.match(wrapped, /Top genres:/);
  assert.match(wrapped, /Action/);
});

test("classifyWorkFormat falls back to source hints when tags are empty", () => {
  assert.equal(classifyWorkFormat({ sourceName: "Asura Scans" }), "manhwa");
  assert.equal(classifyWorkFormat({ sourceName: "ManhuaPlus" }), "manhua");
  assert.equal(classifyWorkFormat({ sourceName: "MangaDex" }), "manga");
  assert.equal(classifyWorkFormat({ sourceName: "ReadComicOnline" }), "comics");
  assert.equal(classifyWorkFormat({ sourceName: "Local" }), "other");
});
