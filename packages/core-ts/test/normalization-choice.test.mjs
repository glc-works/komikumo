import test from "node:test";
import assert from "node:assert/strict";
import {
  createSocialManager,
  getCatalogContribChoice,
  initCatalogContribChoice,
  isCatalogAutoContributeEnabled,
  profileAllowsAutoContribution,
  setCatalogAutoContributeEnabled,
} from "../../../apps/web/src/modules/socialManager.mjs";
import { saveProfileLibrary } from "../../../apps/web/src/store.mjs";
import { t } from "../../../apps/web/src/i18n.mjs";

const KEY = "msync.v1.catalogAutoContribute";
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

function makeSocial(profile = OPEN) {
  const els = new Map();
  const $ = (id) => {
    if (!els.has(id)) els.set(id, { hidden: false, textContent: "", innerHTML: "" });
    return els.get(id);
  };
  const social = createSocialManager({
    state: { incognitoMode: false },
    $,
    showToast() {},
    getActiveProfile: () => profile,
  });
  return { social, $ };
}

test("installs from before the question keep normalization on without being asked", () =>
  withBrowser({}, () => {
    assert.equal(initCatalogContribChoice({ existingInstall: true }), "on");
    assert.equal(isCatalogAutoContributeEnabled(), true);
  }));

test("an earlier no stays a no, for old and new installs", async () => {
  for (const raw of ["false", "0"]) {
    for (const existingInstall of [true, false]) {
      await withBrowser({ [KEY]: raw }, ({ store }) => {
        assert.equal(initCatalogContribChoice({ existingInstall }), "off");
        assert.equal(store.get(KEY), raw);
      });
    }
  }
});

test("a new install waits for an answer, and looking used later doesn't turn it on", () =>
  withBrowser({}, () => {
    assert.equal(initCatalogContribChoice({ existingInstall: false }), "ask");
    assert.equal(isCatalogAutoContributeEnabled(), false);
    assert.equal(initCatalogContribChoice({ existingInstall: true }), "ask");
    setCatalogAutoContributeEnabled(true);
    assert.equal(getCatalogContribChoice(), "on");
  }));

test("unreadable storage never counts as a yes", () =>
  withBrowser({}, () => {
    globalThis.localStorage.getItem = () => {
      throw new Error("blocked");
    };
    assert.equal(initCatalogContribChoice({ existingInstall: true }), "ask");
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
    ["ask", OPEN],
    ["false", OPEN],
    ["true", { ...OPEN, isHidden: true }],
    ["true", { ...OPEN, authPolicy: "BIOMETRIC_OR_PIN" }],
  ];
  for (const [choice, profile] of cases) {
    await withBrowser({ [KEY]: choice }, async ({ requests }) => {
      saveProfileLibrary("default", [WORK]);
      const { social } = makeSocial(profile);
      await social.contributeLibraryToCatalog({ force: false });
      await social.contributeLibraryToCatalog({ force: true, silent: false });
      await social.syncCloudChapters(WORK, [{ chapterNumber: 1, name: "Ch. 1" }]);
      await social.syncCategoriesToCloudLists();
      await social.loadWorkSocialPanel(WORK);
      assert.deepEqual(requests, [], `${choice} ${JSON.stringify(profile)}`);
    });
  }
});

test("with a yes the library is sent, and ratings wait for a tap only without one", async () => {
  await withBrowser({ [KEY]: "true" }, async ({ requests }) => {
    saveProfileLibrary("default", [WORK]);
    await makeSocial().social.contributeLibraryToCatalog({ force: true });
    assert.ok(requests.some((u) => u.endsWith("/v1/works/catalog-check")));
  });
  await withBrowser({ [KEY]: "false" }, async ({ requests }) => {
    const { social, $ } = makeSocial();
    await social.loadWorkSocialPanel(WORK);
    assert.equal($("detail-social-ask").hidden, false);
    assert.equal($("detail-social-live").hidden, true);
    await social.loadWorkSocialPanel(WORK, { requested: true });
    assert.equal($("detail-social-ask").hidden, true);
    assert.ok(requests.some((u) => u.endsWith("/v1/works/resolve")));
  });
});

test("the question is translated in every language", () => {
  const keys = ["Title", "Why", "What", "Stored", "Freedom", "Yes", "No", "Privacy"].map((k) => `normalizeAsk${k}`);
  for (const lang of ["id", "zh-CN", "zh-TW", "ja", "ko", "ar"]) {
    for (const key of [...keys, "communityLoadNote", "communityLoadButton"]) {
      assert.ok(t(key, lang) && t(key, lang) !== t(key, "en"), `${lang} ${key}`);
    }
  }
});
