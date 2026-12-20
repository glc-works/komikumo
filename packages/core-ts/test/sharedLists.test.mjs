import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCategorySyncPayloads,
  mergeSharedListIntoLibrary,
  parseSharedListSlug,
} from "../../../apps/web/src/modules/sharedLists.mjs";

test("parseSharedListSlug handles hub URLs, query params, custom scheme, and bare slugs", () => {
  assert.equal(parseSharedListSlug("https://msync.glcode.id/l/sports-terbaik-a1b2c3"), "sports-terbaik-a1b2c3");
  assert.equal(parseSharedListSlug("https://msync.glcode.id/reader/?importList=top-manhwa-99"), "top-manhwa-99");
  assert.equal(parseSharedListSlug("msync://list/peak-fiction-42"), "peak-fiction-42");
  assert.equal(parseSharedListSlug("/l/action-picks-123456"), "action-picks-123456");
  assert.equal(parseSharedListSlug("bare-slug-123"), "bare-slug-123");
  assert.equal(parseSharedListSlug("not a valid url with spaces"), null);
});

test("buildCategorySyncPayloads skips Hidden/NSFW profiles on auto-sync unless explicitly opted in", () => {
  const works = [
    { workId: "w1", cloudWorkId: "wrk_1", canonicalTitle: "Blue Lock", categories: ["Sports"] },
    { workId: "w2", cloudWorkId: "wrk_2", canonicalTitle: "Slam Dunk", categories: ["Sports"] },
  ];
  const standardProfile = { profileId: "default", displayName: "Main" };
  const vaultProfile = { profileId: "vault-1", displayName: "Private Vault", isVault: true, nsfw: true };

  const stdPayloads = buildCategorySyncPayloads(works, [{ name: "Sports" }], standardProfile);
  assert.equal(stdPayloads.length, 1);
  assert.equal(stdPayloads[0].sourceCategoryKey, "default:sports");
  assert.deepEqual(stdPayloads[0].workIds, ["wrk_1", "wrk_2"]);
  assert.equal(stdPayloads[0].visibility, undefined);
  assert.equal(stdPayloads[0].isNsfw, undefined);

  // Auto-sync skips vault/hidden profile by default
  assert.deepEqual(buildCategorySyncPayloads(works, [{ name: "Sports" }], vaultProfile), []);

  // Explicit opt-in share from vault/hidden profile succeeds and flags isNsfw=true
  const optInPayloads = buildCategorySyncPayloads(works, [{ name: "Sports" }], vaultProfile, {
    includePrivateProfile: true,
    onlyCategoryName: "Sports",
    visibility: "unlisted",
  });
  assert.equal(optInPayloads.length, 1);
  assert.equal(optInPayloads[0].visibility, "unlisted");
  assert.equal(optInPayloads[0].isNsfw, true);
});

test("mergeSharedListIntoLibrary imports unseen titles without sources and tags existing titles cleanly", () => {
  const existing = [
    {
      workId: "src:123",
      cloudWorkId: "wrk_1",
      canonicalTitle: "Blue Lock",
      sourceBindings: [{ sourceId: "src-a", remoteId: "123" }],
      categories: ["Reading"],
    },
  ];
  const detail = {
    list: {
      listId: "lst_1",
      slug: "sports-terbaik-a1b2c3",
      title: "Sports Terbaik",
      isNsfw: false,
    },
    items: [
      {
        work: {
          workId: "wrk_1",
          canonicalTitle: "Blue Lock",
          author: "Muneyuki Kaneshiro",
          coverUrl: "/v1/media/covers/cov_1",
          tags: ["Sports", "Football"],
        },
      },
      {
        work: {
          workId: "wrk_2",
          canonicalTitle: "Slam Dunk",
          author: "Takehiko Inoue",
          synopsis: "Basketball classic.",
          coverUrl: "/v1/media/covers/cov_2",
          tags: ["Sports", "Basketball"],
          externalIds: { anilist: 30051 },
        },
      },
    ],
  };

  const merged = mergeSharedListIntoLibrary(detail, existing, "https://msync-api.glcode.id");
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.updatedCount, 1);
  assert.equal(merged.works.length, 2);

  const imported = merged.works.find((w) => w.cloudWorkId === "wrk_2");
  assert.ok(imported);
  assert.deepEqual(imported.sourceBindings, []);
  assert.equal(imported.coverUrl, "https://msync-api.glcode.id/v1/media/covers/cov_2");
  assert.deepEqual(imported.categories, ["Sports Terbaik"]);

  const existingUpdated = merged.works.find((w) => w.cloudWorkId === "wrk_1");
  assert.deepEqual(existingUpdated.sourceBindings, [{ sourceId: "src-a", remoteId: "123" }]);
  assert.deepEqual(existingUpdated.categories, ["Reading", "Sports Terbaik"]);
});
