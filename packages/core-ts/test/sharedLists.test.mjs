import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCategoryListBadgeMap,
  buildCategorySyncPayloads,
  mergeSharedListIntoLibrary,
  normalizeFollowedListRecord,
  parseSharedListSlug,
  removeFollowedListRecord,
  selectFollowedListsNeedingRefresh,
  upsertFollowedListRecord,
} from "../../../apps/web/src/modules/sharedLists.mjs";

test("parseSharedListSlug handles hub URLs, query params, custom scheme, and bare slugs", () => {
  assert.equal(parseSharedListSlug("https://msync.glcode.id/l/sports-terbaik-a1b2c3"), "sports-terbaik-a1b2c3");
  assert.equal(parseSharedListSlug("https://msync.glcode.id/reader/?importList=top-manhwa-99"), "top-manhwa-99");
  assert.equal(parseSharedListSlug("msync://list/peak-fiction-42"), "peak-fiction-42");
  assert.equal(parseSharedListSlug("komikumo://list/peak-fiction-42"), "peak-fiction-42");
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

test("followed list records track live updates, skip auto-pulling NSFW into standard profile, and expose follower badges", () => {
  const stdProfile = { profileId: "default", displayName: "Main" };
  const initialRec = normalizeFollowedListRecord(
    {
      listId: "lst_1",
      slug: "sports-terbaik",
      title: "Sports Terbaik",
      ownerHandle: "dexa",
      visibility: "public",
      followerCount: 14,
      itemCount: 8,
      isNsfw: false,
      updatedAtMs: 1000,
    },
    "Sports Terbaik",
    "default",
  );
  let records = upsertFollowedListRecord([], initialRec);
  assert.equal(records.length, 1);
  assert.equal(records[0].followerCount, 14);

  // Cloud list updated to ts=2000 + a brand new safe list followed from Web Hub + an NSFW list (must NOT auto-pull)
  const cloudFollowing = [
    { listId: "lst_1", slug: "sports-terbaik", title: "Sports Terbaik", isNsfw: false, updatedAtMs: 2000, followerCount: 19 },
    { listId: "lst_2", slug: "seinen-top", title: "Seinen Top", isNsfw: false, updatedAtMs: 1500, followerCount: 7 },
    { listId: "lst_3", slug: "vault-18", title: "Vault 18+", isNsfw: true, updatedAtMs: 1500, followerCount: 3 },
  ];
  const due = selectFollowedListsNeedingRefresh(cloudFollowing, records, stdProfile);
  assert.deepEqual(
    due.map((d) => d.cloudList.slug),
    ["sports-terbaik", "seinen-top"],
  );

  // Badge map merges owned follower counts and followed list metadata per profile
  const owned = [
    {
      listId: "lst_own",
      slug: "favoritku",
      title: "Favoritku",
      sourceCategoryKey: "default:favoritku",
      visibility: "public",
      followerCount: 25,
      itemCount: 12,
    },
  ];
  const badges = buildCategoryListBadgeMap(owned, records, stdProfile);
  assert.equal(badges.get("favoritku")?.isOwner, true);
  assert.equal(badges.get("favoritku")?.followerCount, 25);
  assert.equal(badges.get("sports terbaik")?.isFollowed, true);
  assert.equal(badges.get("sports terbaik")?.ownerHandle, "dexa");
  assert.equal(badges.get("sports terbaik")?.followerCount, 14);

  records = removeFollowedListRecord(records, "default", "Sports Terbaik");
  assert.equal(records.length, 0);
});
