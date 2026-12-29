import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  USAGE_STATS_ENDPOINT,
  createUsageStats,
  profileAllowsUsageStats,
  resolveUsageStatsTarget,
} from "../../../apps/web/src/modules/usageStats.mjs";
import { loadUsageStatsEnabled, saveUsageStatsEnabled } from "../../../apps/web/src/store.mjs";
import { assembleAndroidAssets } from "../../../scripts/assemble-android-assets.mjs";
import { buildWebPages } from "../../../scripts/build-web-pages.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ID = "11111111-2222-3333-4444-555555555555";
const MAIN = { profileId: "default", authPolicy: "NONE", isHidden: false, nsfwPolicy: "BLOCK", flagSecure: false };
const docWith = (content) => ({ querySelector: () => (content === null ? null : { content }) });

function setup(overrides = {}) {
  const sent = [];
  const env = { profile: MAIN, incognito: false, enabled: true, ...overrides };
  const stats = createUsageStats({
    target: { websiteId: ID, hostname: "app.komikumo.com", urlPrefix: "/app" },
    getProfile: () => env.profile,
    isIncognito: () => env.incognito,
    isEnabled: () => env.enabled,
    nav: { language: "id-ID", ...overrides.nav },
    fetchFn: (url, init) => {
      sent.push({ url, init });
      return Promise.reject(new Error("offline"));
    },
  });
  return { env, sent, stats };
}

test("usage stats need a valid website ID, a known web host, and a browser", () => {
  const base = { doc: docWith(ID), hostname: "app.komikumo.com", isNativeApp: false };
  assert.equal(resolveUsageStatsTarget(base).websiteId, ID);
  assert.equal(resolveUsageStatsTarget({ ...base, isNativeApp: true }), null);
  assert.equal(resolveUsageStatsTarget({ ...base, hostname: "localhost" }), null);
  assert.equal(resolveUsageStatsTarget({ ...base, doc: docWith(null) }), null);
  assert.equal(resolveUsageStatsTarget({ ...base, doc: docWith("not-an-id") }), null);
});

test("usage stats send only the fixed screen name, host, and language", () => {
  const { sent, stats } = setup();
  assert.equal(stats.countView("home"), true);
  assert.equal(stats.countView("home"), false, "re-rendering the same screen is one count");
  assert.equal(stats.countView("Some Manga Title"), false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, USAGE_STATS_ENDPOINT);
  assert.equal(sent[0].init.credentials, "omit");
  assert.equal(sent[0].init.referrerPolicy, "no-referrer");
  assert.deepEqual(JSON.parse(sent[0].init.body), {
    type: "event",
    payload: { website: ID, hostname: "app.komikumo.com", url: "/app/home", language: "id-ID" },
  });
});

test("usage stats stay silent for private profiles, incognito, opt-out, and browser signals", () => {
  for (const profile of [
    null,
    { ...MAIN, isHidden: true },
    { ...MAIN, authPolicy: "PIN" },
    { ...MAIN, flagSecure: true },
    { ...MAIN, nsfwPolicy: "ALLOW" },
    { ...MAIN, nsfwPolicy: undefined },
    { ...MAIN, isStealth: true },
  ]) {
    assert.equal(profileAllowsUsageStats(profile), false);
    assert.equal(setup({ profile }).stats.countView("reader"), false);
  }
  assert.equal(setup({ incognito: true }).stats.countView("reader"), false);
  assert.equal(setup({ enabled: false }).stats.countView("reader"), false);
  assert.equal(setup({ nav: { doNotTrack: "1" } }).stats.countView("reader"), false);
  assert.equal(setup({ nav: { globalPrivacyControl: true } }).stats.countView("reader"), false);
});

test("Komikumo Exp counts under its own label only when the Android build carries an ID", () => {
  const base = { doc: docWith(ID), hostname: "msync-app.glcode.id", isNativeApp: true };
  assert.deepEqual(resolveUsageStatsTarget({ ...base, nativeBridge: { getUsageStatsWebsiteId: () => ID } }), {
    websiteId: ID,
    hostname: "komikumo-exp.local",
    urlPrefix: "/exp",
  });
  assert.equal(resolveUsageStatsTarget({ ...base, nativeBridge: { getUsageStatsWebsiteId: () => "" } }), null);
  assert.equal(resolveUsageStatsTarget({ ...base, nativeBridge: {} }), null, "older shells have no such method");
});

test("Firebase in Komikumo Exp follows the same permission and waits for a known profile", () => {
  const calls = [];
  const env = { profile: null, incognito: false };
  const make = (isTelemetrySupported) =>
    createUsageStats({
      target: null,
      getProfile: () => env.profile,
      isIncognito: () => env.incognito,
      isEnabled: () => true,
      nav: {},
      fetchFn: () => assert.fail("no Umami ID, so nothing may be sent"),
      nativeBridge: { isTelemetrySupported: () => isTelemetrySupported, setTelemetryEnabled: (on) => calls.push(on) },
    });
  const stats = make(true);
  assert.equal(stats.isAvailable, true);
  stats.syncNativeTelemetry();
  env.profile = MAIN;
  stats.syncNativeTelemetry();
  env.incognito = true;
  stats.syncNativeTelemetry();
  env.incognito = false;
  env.profile = { ...MAIN, isHidden: true };
  stats.syncNativeTelemetry();
  stats.countView("home");
  assert.deepEqual(calls, [true, false, false]);

  const store = make(false);
  env.profile = MAIN;
  store.syncNativeTelemetry();
  assert.equal(store.isAvailable, false);
  assert.equal(calls.length, 3);
});

test("turning the stats off holds even when the device storage is full", () => {
  const previous = globalThis.localStorage;
  const saved = new Map();
  let full = true;
  globalThis.localStorage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      if (full) throw new Error("QuotaExceededError");
      saved.set(key, value);
    },
  };
  try {
    assert.equal(loadUsageStatsEnabled(), true);
    assert.equal(saveUsageStatsEnabled(false), false);
    assert.equal(loadUsageStatsEnabled(), false);
    full = false;
    assert.equal(saveUsageStatsEnabled(true), true);
    assert.equal(loadUsageStatsEnabled(), true);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
});

test("only the web bundle built with a website ID can count; Android assets never carry it", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-stats-"));
  const previous = process.env.UMAMI_WEBSITE_ID;
  process.env.UMAMI_WEBSITE_ID = ID;
  try {
    const read = (dir) => fs.readFileSync(path.join(dir, "index.html"), "utf8");
    assert.ok(read(buildWebPages(path.join(tmp, "web"), { usageStatsWebsiteId: ID })).includes(ID));
    assert.ok(!read(buildWebPages(path.join(tmp, "plain"))).includes("komikumo-usage-stats"));
    assert.ok(!read(assembleAndroidAssets(path.join(tmp, "android"))).includes("komikumo-usage-stats"));
    assert.throws(() => buildWebPages(path.join(tmp, "bad"), { usageStatsWebsiteId: "oops" }), /not a valid Umami website ID/);
  } finally {
    if (previous === undefined) delete process.env.UMAMI_WEBSITE_ID;
    else process.env.UMAMI_WEBSITE_ID = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("the privacy page describes the counting in both languages", () => {
  const page = fs.readFileSync(path.join(ROOT, "apps/web/privacy.html"), "utf8");
  for (const text of ["analytics.glcode.id", "Anonymous Usage Stats", "Statistik Penggunaan Anonim"]) {
    assert.ok(page.includes(text), text);
  }
});
