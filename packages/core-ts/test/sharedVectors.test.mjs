// Runs the shared fixtures from msync-core against the committed WASM and the JS sync client.
// The files in ./vectors are an unchanged copy, see ./vectors/README.md before editing one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";

import * as wasm from "../../../apps/web/wasm/msync_wasm.js";
import { createWasmBridge, unwrapEnvelope } from "../../../apps/web/src/wasmBridge.mjs";
import { MsyncSyncClient } from "../src/index.mjs";

wasm.initSync({
  module: fs.readFileSync(new URL("../../../apps/web/wasm/msync_wasm_bg.wasm", import.meta.url)),
});
const bridge = createWasmBridge(wasm);
const vectorsDir = new URL("./vectors/", import.meta.url);

function expected(testCase, side) {
  if (!testCase.expectedBy) return testCase.expected;
  const values = Object.values(testCase.expectedBy).map((v) => JSON.stringify(v));
  assert.ok(new Set(values).size > 1 && testCase.why, "values no longer differ, use expected");
  return testCase.expectedBy[side];
}

const domains = {
  // Core does not export the normalizer to WASM. A work titled with the expected key only matches the
  // raw title when both normalize to that key.
  "title-normalization": ({ input }, want) => {
    const { decision } = unwrapEnvelope(
      bridge.matchCanonicalWork(
        JSON.stringify({
          existing: [
            {
              workId: "work-a",
              titles: { canonical: want },
              properties: { authors: ["Author"] },
              canonicalTags: [],
              externalIds: {},
              sourceBindings: [],
              provenance: "SOURCE_RAW",
            },
          ],
          candidateTitle: input,
          candidateAuthor: "Author",
        }),
      ),
    );
    assert.equal(decision, want === "" ? "CREATE_NEW" : "SUGGEST_MERGE");
  },
  "tag-canonicalization": ({ input }, want) => {
    assert.deepEqual(unwrapEnvelope(bridge.canonicalizeTag(input)) ?? null, want);
  },
  "chapter-number": ({ input }, want) => {
    const { volume, number, isExtra } = unwrapEnvelope(
      bridge.parseChapterNumber(input.name, input.sourceNumber),
    );
    assert.deepEqual({ volume: volume ?? null, number: number ?? null, isExtra }, want);
  },
  "s3-sigv4": ({ input }, want) => {
    assert.equal(unwrapEnvelope(bridge.signS3Request(JSON.stringify(input))).Authorization, want);
  },
  "mse2-envelope": ({ input }, want) => {
    const envelope = JSON.parse(
      bridge.decryptE2ePayloadBase64(input.passphrase, "", input.envelopeBase64),
    );
    if (want === null) assert.equal(envelope.ok, false);
    else assert.equal(Buffer.from(envelope.data, "base64").toString("utf8"), want);
  },
  compaction: ({ input }, want) => {
    const kept = unwrapEnvelope(bridge.compactSyncOps(JSON.stringify(input)));
    assert.deepEqual(kept.map((op) => op.opId), want);
  },
  "sync-op-wire": ({ input, coreOutput }) => {
    const gzip = unwrapEnvelope(bridge.encodeSyncOpsGzipBase64(`[${input}]`));
    assert.equal(zlib.gunzipSync(Buffer.from(gzip, "base64")).toString("utf8").trim(), coreOutput);
  },
  "manga-key": async ({ input }, want) => {
    const files = {
      "head.json": JSON.stringify({ headSeq: 1, opFiles: [{ file: "ops.jsonl.gz", startSeq: 1, endSeq: 1 }] }),
      "ops.jsonl.gz": zlib.gzipSync(`${input}\n`),
    };
    const { state } = await pullWebdav("/devices", listing("/devices/device-a/"), (name) => files[name]);
    assert.deepEqual(Object.keys(state.manga), [want]);
  },
  "webdav-listing": async ({ input, coreHrefs }, want) => {
    assert.deepEqual(unwrapEnvelope(bridge.parseWebdavHrefs(input.xml)), coreHrefs);
    const asked = [];
    await pullWebdav(input.basePath, input.xml, (_name, deviceId) => void asked.push(deviceId));
    assert.deepEqual(asked, want);
  },
  "s3-listing": async ({ input, coreKeys }, want) => {
    assert.deepEqual(unwrapEnvelope(bridge.parseS3ListObjectsKeys(input.xml)), coreKeys);
    const asked = [];
    const client = new MsyncSyncClient({
      bridge,
      httpFetch: fakeRemote(input.xml, (_name, deviceId) => void asked.push(deviceId)),
    });
    await client.pullAndMergeS3Peers({
      baseUrl: "https://s3.example.com/demo-bucket",
      accessKey: "made-up-access-key",
      secretKey: "made-up-secret-key",
      devicesPrefix: input.prefix.replace(/\/$/, ""),
      localDeviceId: "this-device",
    });
    assert.deepEqual(asked, want);
  },
};

function listing(href) {
  return `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href></d:response></d:multistatus>`;
}

/** Answers the first request with the listing and the rest from `file(name, deviceId)`, 404 without one. */
function fakeRemote(xml, file) {
  let listed = false;
  return async (url) => {
    if (!listed) {
      listed = true;
      return new Response(xml, { status: 207 });
    }
    const [deviceId, name] = new URL(url).pathname.split("/").slice(-2).map(decodeURIComponent);
    const body = file(name, deviceId);
    return new Response(body ?? null, { status: body ? 200 : 404 });
  };
}

function pullWebdav(basePath, xml, file) {
  const cut = basePath.lastIndexOf("/");
  return new MsyncSyncClient({ bridge, httpFetch: fakeRemote(xml, file) }).pullAndMergeWebdavPeers({
    baseUrl: `https://dav.example.com${basePath.slice(0, cut)}`,
    devicesPrefix: basePath.slice(cut + 1),
    localDeviceId: "this-device",
  });
}

test("every shared fixture has a runner", () => {
  const files = fs.readdirSync(vectorsDir).filter((name) => name.endsWith(".json"));
  assert.deepEqual(files.sort(), Object.keys(domains).map((d) => `${d}.json`).sort());
});

for (const [domain, run] of Object.entries(domains)) {
  test(`shared vectors: ${domain}`, async (t) => {
    const doc = JSON.parse(fs.readFileSync(new URL(`${domain}.json`, vectorsDir), "utf8"));
    assert.equal(doc.format, 1);
    const side = doc.source.web ? "web" : "core";
    for (const testCase of doc.cases) {
      await t.test(testCase.id, () => run(testCase, expected(testCase, side)));
    }
  });
}
