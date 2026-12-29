import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FAILED_FILE_GRACE_MS, FAILED_FILE_MIN_ATTEMPTS, MsyncSyncClient } from "../src/syncClient.mjs";
import { createWasmBridge } from "../../../apps/web/src/wasmBridge.mjs";
import * as wasmMod from "../../../apps/web/wasm/msync_wasm.js";

await wasmMod.default({
  module_or_path: fs.readFileSync(
    fileURLToPath(new URL("../../../apps/web/wasm/msync_wasm_bg.wasm", import.meta.url)),
  ),
});
const bridge = createWasmBridge(wasmMod);

const BASE = "https://storage.example/bucket";
const GARBAGE = new Uint8Array([1, 2, 3, 4]);

function favorite(n, seq, extra = {}) {
  return {
    opId: `op-${n}-${seq}`,
    deviceId: "phone",
    seq,
    timestamp: 1000 + seq,
    type: "MANGA_FAVORITE",
    manga: { source: 1, url: `/manga/${n}` },
    mangaMeta: { title: `Title ${n}` },
    favorite: true,
    favoriteAtMs: 1000 + seq,
    ...extra,
  };
}

/** A peer ("phone") with a snapshot at seq 1 and two delta files at seq 2 and 3. */
async function createRemote(backend) {
  const files = new Map();
  const statusOverrides = new Map();
  const gets = [];
  const httpFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const reply = (status, bytes = new Uint8Array()) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => new TextDecoder().decode(bytes),
      json: async () => JSON.parse(new TextDecoder().decode(bytes)),
      arrayBuffer: async () => bytes.slice().buffer,
    });
    if (method === "PUT") {
      files.set(url, typeof init.body === "string" ? new TextEncoder().encode(init.body) : init.body);
      return reply(201);
    }
    if (method === "DELETE") {
      files.delete(url);
      return reply(204);
    }
    const peers = [...new Set([...files.keys()].map((k) => k.split("/devices/")[1].split("/")[0]))];
    if (method === "PROPFIND") {
      const xml = peers.map((p) => `<d:response><d:href>/bucket/devices/${p}/</d:href></d:response>`).join("");
      return reply(207, new TextEncoder().encode(`<d:multistatus xmlns:d="DAV:">${xml}</d:multistatus>`));
    }
    if (url.includes("list-type=2")) {
      const xml = peers.map((p) => `<Contents><Key>devices/${p}/head.json</Key></Contents>`).join("");
      return reply(200, new TextEncoder().encode(`<ListBucketResult>${xml}</ListBucketResult>`));
    }
    gets.push(url.split("/devices/")[1]);
    if (statusOverrides.has(url)) return reply(statusOverrides.get(url));
    return files.has(url) ? reply(200, files.get(url)) : reply(404);
  };

  const client = new MsyncSyncClient({ bridge, httpFetch });
  const auth =
    backend === "s3" ? { accessKey: "key", secretKey: "secret" } : { authHeader: "Basic dGVzdDp0b2s=" };
  const common = { baseUrl: BASE, devicesPrefix: "devices", ...auth };
  const suffix = backend === "s3" ? "S3" : "";
  const device = { ...common, deviceId: "phone", deviceName: "Pixel 9" };

  let head = await client[`pushSingleSnapshot${suffix}`]({ ...device, ops: [favorite("a", 1)], headSeq: 1, nowMs: 1 });
  const pushDelta = async (op) => {
    head = await client[`pushDeltaOps${suffix}`]({
      ...device,
      ops: [op],
      startSeq: op.seq,
      endSeq: op.seq,
      snapshotSeq: head.snapshotSeq,
      snapshotFile: head.snapshotFile,
      existingOpFiles: head.opFiles,
      nowMs: op.seq,
    });
  };
  await pushDelta(favorite("b", 2));
  await pushDelta(favorite("c", 3));

  return {
    client,
    files,
    gets,
    statusOverrides,
    device,
    pushDelta,
    fileUrl: (index) => `${BASE}/devices/phone/${head.opFiles[index].file}`,
    snapshotUrl: () => `${BASE}/devices/phone/${head.snapshotFile}`,
    compact: async (ops, headSeq) => {
      head = await client[`pushSingleSnapshot${suffix}`]({ ...device, ops, headSeq, nowMs: headSeq });
    },
    pull: (knownPeerHeads = null, options = {}) =>
      client[backend === "s3" ? "pullAndMergeS3Peers" : "pullAndMergeWebdavPeers"]({
        ...common,
        localDeviceId: "web",
        knownPeerHeads,
        ...options,
      }),
  };
}

const titles = (result) =>
  Object.values(result.state.manga)
    .filter((m) => m.favorite)
    .map((m) => m.meta.title)
    .sort();

for (const backend of ["webdav", "s3"]) {
  test(`${backend}: a peer file that is missing on one sync is picked up by the next`, async () => {
    const remote = await createRemote(backend);
    const url = remote.fileUrl(0);
    const bytes = remote.files.get(url);
    remote.files.delete(url);

    const first = await remote.pull();
    assert.deepEqual(titles(first), ["Title a", "Title c"]);

    remote.files.set(url, bytes);
    const second = await remote.pull(first.peerHeads);
    assert.ok(titles(second).includes("Title b"), "the change in the missing file must not be lost");
  });

  test(`${backend}: an unreadable peer file does not stop the rest of the sync`, async () => {
    const remote = await createRemote(backend);
    const url = remote.fileUrl(0);
    const bytes = remote.files.get(url);
    remote.files.set(url, GARBAGE);

    const first = await remote.pull();
    assert.deepEqual(titles(first), ["Title a", "Title c"]);

    remote.files.set(url, bytes);
    const second = await remote.pull(first.peerHeads);
    assert.ok(titles(second).includes("Title b"));
  });
}

test("a failed file is reported and retried without downloading the readable files again", async () => {
  const remote = await createRemote("webdav");
  remote.files.delete(remote.fileUrl(0));

  const first = await remote.pull(null, { nowMs: 100 });
  assert.deepEqual(first.incompletePeers, [{ deviceId: "phone", deviceName: "Pixel 9", failedFileCount: 1 }]);

  remote.gets.length = 0;
  const second = await remote.pull(first.peerHeads, { nowMs: 200 });
  assert.deepEqual(remote.gets, ["phone/head.json", "phone/ops/00000002-00000002.jsonl.gz"]);
  assert.equal(second.changedPeers, 0);
  assert.equal(second.incompletePeers.length, 1);
  assert.deepEqual(second.peerHeads.phone.failedFiles, [
    { file: "ops/00000002-00000002.jsonl.gz", attempts: 2, firstFailedAtMs: 100 },
  ]);
});

test("a missing snapshot is retried even though later files were merged", async () => {
  const remote = await createRemote("webdav");
  const url = remote.snapshotUrl();
  const bytes = remote.files.get(url);
  remote.files.delete(url);

  const first = await remote.pull();
  assert.deepEqual(titles(first), ["Title b", "Title c"]);

  remote.files.set(url, bytes);
  const second = await remote.pull(first.peerHeads);
  assert.ok(titles(second).includes("Title a"));
  assert.deepEqual(second.incompletePeers, []);
  assert.equal(second.peerHeads.phone.failedFiles, undefined);

  remote.gets.length = 0;
  await remote.pull(second.peerHeads);
  assert.deepEqual(remote.gets, ["phone/head.json"]);
});

test("an older change in a recovered file does not undo a newer one", async () => {
  const remote = await createRemote("webdav");
  await remote.pushDelta(favorite("a", 4, { favorite: false, favoriteAtMs: undefined }));
  await remote.pushDelta(favorite("a", 5));
  const url = remote.fileUrl(2);
  const bytes = remote.files.get(url);
  remote.files.delete(url);

  const first = await remote.pull();
  remote.files.set(url, bytes);
  const second = await remote.pull(first.peerHeads);
  assert.ok(titles(second).includes("Title a"));
});

test("a file that never becomes readable stops being retried after the grace period", async () => {
  const remote = await createRemote("webdav");
  remote.files.set(remote.fileUrl(0), GARBAGE);

  let heads = null;
  let result;
  for (let attempt = 1; attempt <= FAILED_FILE_MIN_ATTEMPTS; attempt += 1) {
    result = await remote.pull(heads, { nowMs: attempt });
    heads = result.peerHeads;
    assert.equal(result.incompletePeers.length, 1);
  }
  result = await remote.pull(heads, { nowMs: 1 + FAILED_FILE_GRACE_MS });
  assert.deepEqual(result.incompletePeers, []);

  remote.gets.length = 0;
  await remote.pull(result.peerHeads);
  assert.deepEqual(remote.gets, ["phone/head.json"]);
});

test("one failure long ago does not make the next failure final", async () => {
  const remote = await createRemote("webdav");
  remote.files.delete(remote.fileUrl(0));

  const first = await remote.pull(null, { nowMs: 1 });
  const second = await remote.pull(first.peerHeads, { nowMs: 1 + 10 * FAILED_FILE_GRACE_MS });
  assert.equal(second.incompletePeers.length, 1);
});

test("a new snapshot from the peer replaces a failed file", async () => {
  const remote = await createRemote("webdav");
  remote.files.delete(remote.fileUrl(0));

  const first = await remote.pull();
  await remote.compact([favorite("a", 1), favorite("b", 2), favorite("c", 3)], 4);
  const second = await remote.pull(first.peerHeads);
  assert.deepEqual(titles(second), ["Title a", "Title b", "Title c"]);
  assert.deepEqual(second.incompletePeers, []);
});

test("rejected credentials fail the pull instead of counting against the file", async () => {
  const remote = await createRemote("webdav");
  remote.statusOverrides.set(remote.fileUrl(0), 401);
  await assert.rejects(remote.pull(), /HTTP 401/);
});

test("operation types this version doesn't know are not an unreadable file", async () => {
  const remote = await createRemote("webdav");
  await remote.pushDelta({ opId: "future", deviceId: "phone", seq: 4, timestamp: 1004, type: "FROM_THE_FUTURE" });

  const result = await remote.pull();
  assert.deepEqual(titles(result), ["Title a", "Title b", "Title c"]);
  assert.deepEqual(result.incompletePeers, []);
});

test("describeIncompletePull names the devices and stays empty when nothing is missing", async () => {
  const { describeIncompletePull } = await import("../../../apps/web/src/modules/syncManager.mjs");
  assert.equal(describeIncompletePull([]), "");
  assert.equal(
    describeIncompletePull([
      { deviceId: "a", deviceName: "Pixel 9", failedFileCount: 1 },
      { deviceId: "b", deviceName: "Tablet", failedFileCount: 2 },
    ]),
    "Couldn't read 3 sync files from Pixel 9, Tablet. Some changes are missing. Will retry on the next sync.",
  );
});
