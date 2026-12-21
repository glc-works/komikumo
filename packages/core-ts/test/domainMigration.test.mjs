import test from "node:test";
import assert from "node:assert/strict";
import {
  MIGRATION_SNAPSHOT_FORMAT,
  PRIMARY_WEB_ORIGIN,
  buildMigrationSnapshot,
  getOriginMigrationState,
  restoreMigrationSnapshot,
} from "../../../apps/web/src/modules/domainMigration.mjs";

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("getOriginMigrationState excludes native Android WebView and Tauri Desktop even on msync-app.glcode.id", () => {
  const storage = createMemoryStorage({
    "msync.v1.library.default": JSON.stringify([{ workId: "w1", title: "Demo" }]),
  });
  assert.equal(
    getOriginMigrationState({
      hostname: "msync-app.glcode.id",
      isNativeAndroid: true,
      storage,
    }).mode,
    "none",
  );
  assert.equal(
    getOriginMigrationState({
      hostname: "msync-app.glcode.id",
      isNativeTauri: true,
      storage,
    }).mode,
    "none",
  );
});

test("getOriginMigrationState detects legacy browser data, cloud sync, and app.komikumo.com ?migrate=1 import mode", () => {
  const withData = createMemoryStorage({
    "msync.v1.library.default": JSON.stringify([{ workId: "w1" }]),
    "msync.v1.syncConfig.default": JSON.stringify({ backend: "glc", baseUrl: "https://drive.glcode.id/apps/x" }),
  });
  const legacyState = getOriginMigrationState({
    hostname: "msync-app.glcode.id",
    storage: withData,
  });
  assert.equal(legacyState.mode, "legacy_banner");
  assert.equal(legacyState.hasLocalData, true);
  assert.equal(legacyState.hasCloudSync, true);
  assert.equal(legacyState.targetUrl, `${PRIMARY_WEB_ORIGIN}/?migrate=1`);

  const emptyState = getOriginMigrationState({
    hostname: "msync-app.glcode.id",
    storage: createMemoryStorage(),
  });
  assert.equal(emptyState.mode, "legacy_banner");
  assert.equal(emptyState.hasLocalData, false);
  assert.equal(emptyState.targetUrl, `${PRIMARY_WEB_ORIGIN}/`);

  const importState = getOriginMigrationState({
    hostname: "app.komikumo.com",
    search: "?migrate=1",
    storage: createMemoryStorage(),
  });
  assert.equal(importState.mode, "import");
});

test("buildMigrationSnapshot strips OAuth/WebDAV secrets and restoreMigrationSnapshot strictly allowlists msync.v1.* keys", () => {
  const src = createMemoryStorage({
    "msync.v1.library.default": JSON.stringify([{ workId: "msw_1", canonicalTitle: "Solo" }]),
    "msync.v1.syncConfig.default": JSON.stringify({
      backend: "webdav",
      baseUrl: "https://dav.example.org/sync",
      password: "super-secret-password",
      accessToken: "oauth-token-123",
    }),
    "msync.v1.oauthToken": "must-not-export",
    unrelated_key: "ignored",
  });

  const snap = buildMigrationSnapshot(src, "https://msync-app.glcode.id");
  assert.equal(snap.format, MIGRATION_SNAPSHOT_FORMAT);
  assert.equal(snap.entries["msync.v1.oauthToken"], undefined);
  assert.equal(snap.entries.unrelated_key, undefined);
  const restoredCfg = JSON.parse(snap.entries["msync.v1.syncConfig.default"]);
  assert.equal(restoredCfg.baseUrl, "https://dav.example.org/sync");
  assert.equal(restoredCfg.password, undefined);
  assert.equal(restoredCfg.accessToken, undefined);

  // Inject malicious/non-allowlisted key into snapshot payload and verify restore rejects it
  const tampered = {
    ...snap,
    entries: {
      ...snap.entries,
      "evil.injected": "nope",
      "msync.v1.secretKey": "nope",
    },
  };
  const dst = createMemoryStorage();
  const result = restoreMigrationSnapshot(JSON.stringify(tampered), dst);
  assert.equal(result.restoredKeys, 2);
  assert.equal(dst.getItem("evil.injected"), null);
  assert.equal(dst.getItem("msync.v1.secretKey"), null);
  assert.equal(JSON.parse(dst.getItem("msync.v1.library.default"))[0].workId, "msw_1");
});
