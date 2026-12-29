import test from "node:test";
import assert from "node:assert/strict";
import {
  createSocialManager,
  getCatalogContribChoice,
  isCatalogAutoContributeEnabled,
  profileAllowsAutoContribution,
  setCatalogAutoContributeEnabled,
} from "../../../apps/web/src/modules/socialManager.mjs";
import { saveProfileLibrary, saveProfileSyncConfig } from "../../../apps/web/src/store.mjs";
import { createMigrationManager } from "../../../apps/web/src/modules/migrationManager.mjs";
import { t } from "../../../apps/web/src/i18n.mjs";

const KEY = "msync.v1.catalogContribConsent";
const LEGACY_KEY = "msync.v1.catalogAutoContribute";
const OPEN = { profileId: "default", authPolicy: "NONE", isHidden: false };
const WORK = { workId: "w1", canonicalTitle: "Solo Leveling", author: "Chugong", canonicalTags: ["action"] };

function withBrowser(initial, run) {
  const saved = { localStorage: globalThis.localStorage, window: globalThis.window };
  const store = new Map(Object.entries(initial));
  const requests = [];
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = {
    fetch: async (url) => {
      requests.push(String(url));
      return { ok: true, status: 200, json: async () => ({ workId: "cloud-1", results: [], comments: [] }) };
    },
  };
  return Promise.resolve(run({ store, requests })).finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
}

function makeSocial(profile = OPEN, incognitoMode = false) {
  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) els.set(id, { hidden: false, textContent: "", innerHTML: "" });
    return els.get(id);
  };
  const social = createSocialManager({
    state: { incognitoMode },
    $,
    showToast() {},
    getActiveProfile: () => profile,
  });
  return { social, $ };
}

test("everyone without an answer is asked, including installs that had it on", async () => {
  for (const initial of [{}, { [LEGACY_KEY]: "true" }, { [LEGACY_KEY]: "1" }]) {
    await withBrowser(initial, () => {
      assert.equal(getCatalogContribChoice(), "ask");
      assert.equal(isCatalogAutoContributeEnabled(), false);
    });
  }
});

test("a no from before the question stays a no until the person says yes", async () => {
  for (const raw of ["false", "0"]) {
    await withBrowser({ [LEGACY_KEY]: raw }, () => {
      assert.equal(getCatalogContribChoice(), "off");
      setCatalogAutoContributeEnabled(true);
      assert.equal(getCatalogContribChoice(), "on");
      setCatalogAutoContributeEnabled(false);
      assert.equal(getCatalogContribChoice(), "off");
    });
  }
});

test("unreadable storage never counts as a yes", () =>
  withBrowser({ [KEY]: "yes" }, () => {
    globalThis.localStorage.getItem = () => {
      throw new Error("blocked");
    };
    assert.equal(getCatalogContribChoice(), "ask");
    assert.equal(isCatalogAutoContributeEnabled(), false);
  }));

test("hidden and PIN-locked profiles never contribute on their own", () => {
  assert.equal(profileAllowsAutoContribution(OPEN), true);
  assert.equal(profileAllowsAutoContribution({ profileId: "default" }), true);
  assert.equal(profileAllowsAutoContribution({ ...OPEN, isHidden: true }), false);
  assert.equal(profileAllowsAutoContribution({ ...OPEN, authPolicy: "BIOMETRIC_OR_PIN" }), false);
  assert.equal(profileAllowsAutoContribution(null), false);
});

test("without a yes, or in a private profile, no automatic path makes a request", async () => {
  const cases = [
    [{}, OPEN],
    [{ [LEGACY_KEY]: "true" }, OPEN],
    [{ [KEY]: "no" }, OPEN],
    [{ [KEY]: "yes" }, { ...OPEN, isHidden: true }],
    [{ [KEY]: "yes" }, { ...OPEN, authPolicy: "BIOMETRIC_OR_PIN" }],
  ];
  for (const [stored, profile] of cases) {
    await withBrowser(stored, async ({ requests }) => {
      saveProfileLibrary("default", [WORK]);
      const { social } = makeSocial(profile);
      await social.contributeLibraryToCatalog({ force: false });
      await social.contributeLibraryToCatalog({ force: true, silent: false });
      await social.syncCloudChapters(WORK, [{ chapterNumber: 1, name: "Ch. 1" }]);
      await social.syncCategoriesToCloudLists();
      await social.loadWorkSocialPanel(WORK);
      assert.deepEqual(requests, [], `${JSON.stringify(stored)} ${JSON.stringify(profile)}`);
    });
  }
});

test("with a yes the library is sent, and ratings wait for a tap only without one", async () => {
  await withBrowser({ [KEY]: "yes" }, async ({ requests }) => {
    saveProfileLibrary("default", [WORK]);
    await makeSocial().social.contributeLibraryToCatalog({ force: true });
    assert.ok(requests.some((u) => u.endsWith("/v1/works/catalog-check")));
  });
  await withBrowser({ [KEY]: "no" }, async ({ requests }) => {
    const { social, $ } = makeSocial();
    await social.loadWorkSocialPanel(WORK);
    assert.equal($("detail-social-ask").hidden, false);
    assert.equal($("detail-social-live").hidden, true);
    await social.loadWorkSocialPanel(WORK, { requested: true });
    assert.equal($("detail-social-ask").hidden, true);
    assert.ok(requests.some((u) => u.endsWith("/v1/works/resolve")));
  });
});

test("incognito never looks a title up until the person taps", () =>
  withBrowser({ [KEY]: "yes" }, async ({ requests }) => {
    const { social, $ } = makeSocial(OPEN, true);
    await social.loadWorkSocialPanel(WORK);
    assert.equal($("detail-social-ask").hidden, false);
    assert.deepEqual(requests, []);
  }));

test("migration asks the catalog for hints only when a title may be looked up", async () => {
  const work = { ...WORK, cloudWorkId: "cloud-1" };
  const cases = [
    ["yes", OPEN, false, work, 1],
    ["no", OPEN, false, work, 0],
    ["yes", OPEN, true, work, 0],
    ["yes", { ...OPEN, isHidden: true }, false, work, 0],
    ["yes", OPEN, false, { ...work, canonicalTags: ["Hentai"] }, 0],
  ];
  for (const [answer, profile, incognito, target, expected] of cases) {
    await withBrowser({ [KEY]: answer }, async ({ requests }) => {
      const { social } = makeSocial(profile, incognito);
      const migration = createMigrationManager({
        state: {},
        social,
        getActiveProfile: () => profile,
        activeProfileAllowsNsfw: () => false,
      });
      await migration.searchMigrationCandidates(target, "Solo Leveling");
      assert.equal(requests.length, expected, `${answer} ${JSON.stringify(profile)} ${incognito}`);
    });
  }
});

test("the automatic category sync leaves adult titles out", () =>
  withBrowser({ [KEY]: "yes" }, async () => {
    const bodies = [];
    globalThis.window.fetch = async (url, init) => {
      bodies.push(JSON.parse(init?.body || "{}"));
      return { ok: true, status: 200, json: async () => ({ lists: [] }) };
    };
    saveProfileSyncConfig("default", { backend: "glc_drive", glcOidcAccessToken: "token" });
    saveProfileLibrary("default", [
      { ...WORK, cloudWorkId: "ok-1", categories: ["Fav"] },
      { ...WORK, workId: "w2", canonicalTags: ["hentai"], cloudWorkId: "adult-1", categories: ["Fav"] },
      { ...WORK, workId: "w3", isNsfw: true, cloudWorkId: "adult-2", categories: ["Fav"] },
    ]);
    await makeSocial().social.syncCategoriesToCloudLists();
    assert.deepEqual(bodies.map((b) => b.categories.map((c) => c.workIds)), [[["ok-1"]]]);
  }));

test("a no that can't be saved still stops sending", () =>
  withBrowser({ [KEY]: "yes" }, () => {
    const { setItem } = globalThis.localStorage;
    globalThis.localStorage.setItem = () => {
      throw new Error("full");
    };
    assert.equal(setCatalogAutoContributeEnabled(false), false);
    assert.equal(isCatalogAutoContributeEnabled(), false);
    globalThis.localStorage.setItem = setItem;
    assert.equal(setCatalogAutoContributeEnabled(true), true);
    assert.equal(isCatalogAutoContributeEnabled(), true);
  }));

test("the question is translated in every language", () => {
  const keys = ["Title", "Why", "What", "Stored", "Freedom", "Yes", "No", "Privacy"].map((k) => `normalizeAsk${k}`);
  for (const lang of ["id", "zh-CN", "zh-TW", "ja", "ko", "ar"]) {
    for (const key of [...keys, "communityLoadNote", "communityLoadButton"]) {
      assert.ok(t(key, lang) && t(key, lang) !== t(key, "en"), `${lang} ${key}`);
    }
  }
});
