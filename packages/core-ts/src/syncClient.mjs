// A peer file that stays missing or unreadable is retried for at least this long and this often, then skipped so one
// bad file can't fail that peer's sync forever. The peer's next snapshot still carries the skipped changes.
export const FAILED_FILE_GRACE_MS = 24 * 60 * 60 * 1000;
export const FAILED_FILE_MIN_ATTEMPTS = 5;
export const DEFAULT_STALE_DEVICE_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_S3_LIST_PAGES = 50;
const GL_DRIVE_BATCH_DELETE_LIMIT = 100;
const PROFILE_INFO_FILE = "profile.json.mse2";

class UnreadableSyncFileError extends Error {}

/**
 * Platform-agnostic Sync v1 HTTP orchestrator interoperable with `mihon-sync` Android peers.
 *
 * - Default profile syncs under `devices/<deviceId>/` (100% backward-compatible).
 * - Custom/private profiles sync under `profiles/<profileId>/devices/<deviceId>/` and encrypt
 *   payloads E2E via cross-platform `MSE2` (`PBKDF2-HMAC-SHA256` 120k + `AES-256-GCM`, `.jsonl.gz.mse2`)
 *   by default so Android `mihon-sync` v0.21.3-sync.13+ and MSync Web/HarmonyOS interoperate seamlessly.
 * - Supports WebDAV (Basic Auth & GLC Drive Bearer Auth) AND S3-compatible storage (Cloudflare R2 /
 *   Backblaze B2 / MinIO / AWS S3) via pure-Rust `S3SigV4Signer`.
 */
export class MsyncSyncClient {
  /**
   * @param {object} deps
   * @param {object} deps.bridge - MsyncCoreBridge (`encodeSyncOpsGzipBase64`, `decodeSyncOpsGzipBase64`, `encryptE2eMse2Base64`, `encryptE2ePayloadBase64`, `decryptE2ePayloadBase64`, `parseWebdavHrefs`, `parseS3ListObjectsKeys`, `signS3Request`, `applySyncBatch`)
   * @param {typeof fetch} deps.httpFetch - Platform HTTP implementation (`fetch` or HarmonyOS `@kit.NetworkKit` adapter)
   */
  constructor({ bridge, httpFetch }) {
    this.bridge = bridge;
    this.httpFetch = httpFetch;
  }

  buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return `${cleanBase}/${devicesPrefix}/${deviceId}/head.json`;
  }

  buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    return `${cleanBase}/${devicesPrefix}/${deviceId}/${snapshotFile}`;
  }

  async _encodePayloadFile(ops, baseName, e2eOptions) {
    const needsRawPortableJsonl =
      Array.isArray(ops) &&
      ops.some(
        (op) =>
          op &&
          (op.type === "PORTABLE_REPO_UPSERT" ||
            op.type === "PORTABLE_REPO_DELETE" ||
            op.type === "TRACK_UPSERT" ||
            op.type === "TRACK_DELETE" ||
            Boolean(op.portableRepoUrl)),
      );

    let wireBase64 = null;
    if (needsRawPortableJsonl) {
      const jsonl =
        ops.map((op) => unquoteLargeSourceIdsInJson(JSON.stringify(op))).join("\n") +
        (ops.length ? "\n" : "");
      const gz = await gzipUtf8(jsonl);
      if (gz) wireBase64 = uint8ArrayToBase64(gz);
    }
    if (!wireBase64) {
      const encodedEnv = JSON.parse(
        this.bridge.encodeSyncOpsGzipBase64(unquoteLargeSourceIdsInJson(JSON.stringify(ops))),
      );
      if (!encodedEnv.ok) throw new Error(encodedEnv.error || "Failed to encode sync payload");
      wireBase64 = encodedEnv.data;
    }

    let fileName = `${baseName}.jsonl.gz`;

    if (e2eOptions?.secret) {
      const format = e2eOptions.format || "mse2";
      if (format === "mse1") {
        if (!e2eOptions.saltHex) {
          throw new Error("MSE1 encryption requires a 16-byte saltHex");
        }
        const encEnv = JSON.parse(
          this.bridge.encryptE2ePayloadBase64(e2eOptions.secret, e2eOptions.saltHex, wireBase64),
        );
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt sync payload (MSE1)");
        wireBase64 = encEnv.data;
        fileName = `${baseName}.jsonl.gz.mse1`;
      } else {
        const encEnv = JSON.parse(this.bridge.encryptE2eMse2Base64(e2eOptions.secret, wireBase64));
        if (!encEnv.ok) throw new Error(encEnv.error || "Failed to E2E-encrypt sync payload (MSE2)");
        wireBase64 = encEnv.data;
        fileName = `${baseName}.jsonl.gz.mse2`;
      }
    }

    return {
      bodyBytes: base64ToUint8Array(wireBase64),
      wireBase64,
      fileName,
    };
  }

  async _encodeSnapshotPayload(ops, headSeq, e2eOptions) {
    const seqPadded = String(headSeq).padStart(8, "0");
    const encoded = await this._encodePayloadFile(ops, `snapshot-${seqPadded}`, e2eOptions);
    return {
      bodyBytes: encoded.bodyBytes,
      wireBase64: encoded.wireBase64,
      snapshotFile: encoded.fileName,
    };
  }

  async _decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions) {
    const isMse1 =
      fileName.endsWith(".mse1") ||
      (rawBytes.length >= 4 &&
        rawBytes[0] === 0x4d &&
        rawBytes[1] === 0x53 &&
        rawBytes[2] === 0x45 &&
        rawBytes[3] === 0x31);
    const isMse2 =
      fileName.endsWith(".mse2") ||
      (rawBytes.length >= 4 &&
        rawBytes[0] === 0x4d &&
        rawBytes[1] === 0x53 &&
        rawBytes[2] === 0x45 &&
        rawBytes[3] === 0x32);

    let gzipBytes = rawBytes;
    let gzipBase64 = null;

    if (isMse1 || isMse2) {
      if (!e2eOptions?.secret || (isMse1 && !e2eOptions?.saltHex)) {
        throw new Error(`Peer ${peerId} uses E2E encryption; enter passphrase to decrypt`);
      }
      const decEnv = JSON.parse(
        this.bridge.decryptE2ePayloadBase64(
          e2eOptions.secret,
          e2eOptions.saltHex || "",
          uint8ArrayToBase64(rawBytes),
        ),
      );
      if (!decEnv.ok) throw new Error(decEnv.error || `Failed to decrypt ${fileName}`);
      gzipBase64 = decEnv.data;
      gzipBytes = base64ToUint8Array(gzipBase64);
    }

    // Prefer single-pass native DecompressionStream gunzip + JSONL parse (avoids base64 + double JSON parse
    // and preserves additive fields like portableRepoUrl/portableRepoName/portableRepoSigningKey).
    const rawText = await gunzipUtf8(gzipBytes);
    if (rawText !== null) {
      return parseRawSyncOpsJsonl(rawText);
    }

    const b64 = gzipBase64 ?? uint8ArrayToBase64(gzipBytes);
    const opsEnv = JSON.parse(quoteLargeSourceIdsInJson(this.bridge.decodeSyncOpsGzipBase64(b64)));
    if (!opsEnv.ok) throw new UnreadableSyncFileError(opsEnv.error || `Failed to decode ${fileName}`);
    return opsEnv.data || [];
  }

  _mergeBatchedOps(ops, currentState) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { state: currentState, applied: 0, skippedStale: 0, skippedTombstoned: 0 };
    }
    const wirePayload = unquoteLargeSourceIdsInJson(JSON.stringify({ state: currentState, ops }));
    const mergeEnv = JSON.parse(quoteLargeSourceIdsInJson(this.bridge.applySyncBatch(wirePayload)));
    if (!mergeEnv.ok) throw new Error(mergeEnv.error || "Failed to merge sync batch");
    return {
      state: mergeEnv.data.state,
      applied: mergeEnv.data.applied,
      skippedStale: mergeEnv.data.skippedStale,
      skippedTombstoned: mergeEnv.data.skippedTombstoned,
    };
  }

  /**
   * Merges large sync op batches in chunks while yielding between batches so mobile WebView
   * animations and tap events stay responsive during initial sign-in sync.
   */
  async _mergeBatchedOpsAsync(ops, currentState, { chunkSize = 3000, onProgress = null } = {}) {
    if (!Array.isArray(ops) || ops.length === 0) {
      return { state: currentState, applied: 0, skippedStale: 0, skippedTombstoned: 0 };
    }
    if (ops.length <= chunkSize) {
      const res = this._mergeBatchedOps(ops, currentState);
      if (typeof onProgress === "function") onProgress(ops.length, ops.length);
      return res;
    }
    let state = currentState;
    let applied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    for (let i = 0; i < ops.length; i += chunkSize) {
      const slice = ops.slice(i, i + chunkSize);
      const res = this._mergeBatchedOps(slice, state);
      state = res.state;
      applied += res.applied;
      skippedStale += res.skippedStale;
      skippedTombstoned += res.skippedTombstoned;
      if (typeof onProgress === "function") {
        onProgress(Math.min(i + slice.length, ops.length), ops.length);
      }
      if (i + chunkSize < ops.length) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return { state, applied, skippedStale, skippedTombstoned };
  }

  async _decodeAndMergeFile(rawBytes, fileName, peerId, currentState, e2eOptions) {
    const ops = await this._decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions);
    const merged = this._mergeBatchedOps(ops, currentState);
    return {
      ops,
      state: merged.state,
      applied: merged.applied,
      skippedStale: merged.skippedStale,
      skippedTombstoned: merged.skippedTombstoned,
    };
  }

  _extractHeadFiles(head, prevKnown = null) {
    const files = [];
    const lastSeenSeq = Number(prevKnown?.headSeq) || 0;
    const snapshotSeq = Number(head?.snapshotSeq) || 0;
    const needsSnapshot = Boolean(head?.snapshotFile) && (lastSeenSeq <= 0 || snapshotSeq > lastSeenSeq);
    if (needsSnapshot) {
      files.push(head.snapshotFile);
    }
    const effectiveStartSeq = needsSnapshot ? snapshotSeq : lastSeenSeq;

    if (Array.isArray(head?.opFiles)) {
      const entries = [...head.opFiles].sort(
        (a, b) => (Number(a?.startSeq) || 0) - (Number(b?.startSeq) || 0),
      );
      for (const entry of entries) {
        if (typeof entry === "string" && entry) {
          files.push(entry);
        } else if (entry && typeof entry.file === "string" && entry.file) {
          const endSeq = Number(entry.endSeq);
          if (!Number.isFinite(endSeq) || endSeq <= 0 || endSeq > effectiveStartSeq) {
            files.push(entry.file);
          }
        }
      }
    }
    return files;
  }

  /**
   * Downloads and decodes the files of one peer that weren't merged yet, including those that failed on earlier syncs.
   * `failedFiles` lists what is still missing or unreadable, to be stored with the peer's head for the next sync.
   * `fetchFile` resolves to the file's HTTP response.
   */
  async _pullPeerFiles({ peerId, head, prevKnown, fetchFile, e2eOptions, nowMs }) {
    const ops = [];
    const failedFiles = [];
    const previousFailures = new Map((prevKnown?.failedFiles || []).map((f) => [f.file, f]));

    const download = async (fileName) => {
      const res = await fetchFile(fileName);
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Download of ${fileName} from peer ${peerId} failed: HTTP ${res.status}`);
      }
      return { fileName, rawBytes: res.ok ? new Uint8Array(await res.arrayBuffer()) : null };
    };
    const pull = async (fileNames) => {
      const failed = new Set();
      const FETCH_BATCH = 4;
      for (let i = 0; i < fileNames.length; i += FETCH_BATCH) {
        for (const { fileName, rawBytes } of await Promise.all(fileNames.slice(i, i + FETCH_BATCH).map(download))) {
          let fileOps = null;
          if (rawBytes) {
            try {
              fileOps = await this._decodePayloadFileToOps(rawBytes, fileName, peerId, e2eOptions);
            } catch (err) {
              if (!(err instanceof UnreadableSyncFileError)) throw err;
            }
          }
          if (fileOps) {
            for (const op of fileOps) ops.push(op);
            continue;
          }
          failed.add(fileName);
          const previous = previousFailures.get(fileName);
          const attempts = (previous?.attempts || 0) + 1;
          const firstFailedAtMs = previous?.firstFailedAtMs ?? nowMs;
          if (attempts < FAILED_FILE_MIN_ATTEMPTS || nowMs - firstFailedAtMs < FAILED_FILE_GRACE_MS) {
            failedFiles.push({ file: fileName, attempts, firstFailedAtMs });
          }
        }
      }
      return failed;
    };

    let newFiles = this._extractHeadFiles(head, prevKnown);
    // A new snapshot replaces every older file, so earlier failures no longer matter.
    if (previousFailures.size > 0 && !newFiles.includes(head.snapshotFile)) {
      const allFiles = this._extractHeadFiles(head);
      const retryFiles = allFiles.filter((f) => previousFailures.has(f));
      const stillFailed = await pull(retryFiles);
      const firstRecovered = allFiles.findIndex((f) => previousFailures.has(f) && !stillFailed.has(f));
      // Later files were merged without the recovered one. Merge them again so its older changes don't win.
      newFiles = allFiles.filter(
        (f, i) =>
          !previousFailures.has(f) && (newFiles.includes(f) || (firstRecovered !== -1 && i > firstRecovered)),
      );
    }
    await pull(newFiles);
    return { ops, failedFiles };
  }

  async _ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId, subDir = "" }) {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const extra = String(subDir || "").replace(/^\/+|\/+$/g, "");
    const relDir = [
      String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, ""),
      encodeURIComponent(deviceId),
      extra,
    ]
      .filter(Boolean)
      .join("/");
    const segments = relDir.split("/").filter(Boolean);
    let current = cleanBase;
    for (const seg of segments) {
      current = `${current}/${seg}`;
      try {
        await this.httpFetch(`${current}/`, {
          method: "MKCOL",
          headers: authHeader ? { Authorization: authHeader } : {},
        });
      } catch {
        // Ignore network/method errors on servers that auto-create or disallow MKCOL.
      }
    }
  }

  async _deleteWebdavFileBestEffort(url, authHeader) {
    try {
      await this.httpFetch(url, {
        method: "DELETE",
        headers: authHeader ? { Authorization: authHeader } : {},
      });
    } catch {
      // ignore cleanup failures
    }
  }

  _buildGlDriveEndpointUrl(apiBaseUrl, endpoint, relPath) {
    const cleanApi = String(apiBaseUrl || "").replace(/\/+$/, "");
    const cleanPath = String(relPath || "").replace(/^\/+|\/+$/g, "");
    return cleanPath
      ? `${cleanApi}/${endpoint}?path=${encodeURIComponent(cleanPath)}`
      : `${cleanApi}/${endpoint}`;
  }

  async _deleteGlDriveFilesBestEffort(glDriveApiUrl, glAuthHeader, relPaths) {
    const uniquePaths = Array.from(new Set((relPaths || []).filter(Boolean)));
    if (uniquePaths.length === 0) return;

    if (uniquePaths.length > 1) {
      const batchUrl = `${String(glDriveApiUrl || "").replace(/\/+$/, "")}/batch-delete`;
      let fallbackToSingle = false;
      for (let i = 0; i < uniquePaths.length; i += GL_DRIVE_BATCH_DELETE_LIMIT) {
        const chunk = uniquePaths.slice(i, i + GL_DRIVE_BATCH_DELETE_LIMIT);
        try {
          const res = await this._fetchWithRetry(batchUrl, {
            method: "POST",
            headers: {
              Authorization: glAuthHeader,
              Accept: "application/json",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ paths: chunk }),
          });
          if (res.status === 404 || res.status === 405) {
            fallbackToSingle = true;
            break;
          }
          if (!res.ok) {
            fallbackToSingle = true;
            break;
          }
        } catch {
          fallbackToSingle = true;
          break;
        }
      }
      if (!fallbackToSingle) return;
    }

    await Promise.all(
      uniquePaths.map((rel) =>
        this._deleteWebdavFileBestEffort(
          this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", rel),
          glAuthHeader,
        ),
      ),
    );
  }

  async _fetchWithRetry(url, initOrBuilder) {
    const transientStatuses = new Set([408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
    const retryDelaysMs = Array.isArray(this.propfindRetryDelaysMs)
      ? this.propfindRetryDelaysMs
      : [300, 900];
    let res = null;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const init = typeof initOrBuilder === "function" ? initOrBuilder() : initOrBuilder;
        res = await this.httpFetch(url, init);
        if (attempt < retryDelaysMs.length && transientStatuses.has(res.status)) {
          const retryAfterSec = Number.parseInt(res.headers?.get?.("Retry-After") || "", 10);
          const delayMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 3000)
              : retryDelaysMs[attempt];
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        return res;
      } catch (err) {
        if (attempt >= retryDelaysMs.length) throw err;
        const delayMs = retryDelaysMs[attempt];
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return res;
  }

  async pushSingleSnapshot({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    headSeq,
    e2eOptions = null,
    webProviderConfig = null,
    installedExtensions = null,
    previousSnapshotFile = null,
    obsoleteOpFiles = [],
    nowMs = Date.now(),
  }) {
    const { bodyBytes, snapshotFile } = await this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    const relDeviceDir = `${cleanPrefix}/${deviceId}`;
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    if (useGlDriveApi) {
      const snapUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/${snapshotFile}`);
      const snapRes = await this._fetchWithRetry(snapUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      });
      if (snapRes.status === 404 || snapRes.status === 405) {
        useGlDriveApi = false;
      } else if (!snapRes.ok) {
        throw new Error(`Snapshot upload failed: HTTP ${snapRes.status}`);
      }
    }

    if (!useGlDriveApi) {
      const snapshotUrl = this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile);
      const putInit = {
        method: "PUT",
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      };
      let snapRes = await this.httpFetch(snapshotUrl, putInit);
      if (!snapRes.ok && (snapRes.status === 404 || snapRes.status === 409)) {
        await this._ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId });
        snapRes = await this.httpFetch(snapshotUrl, putInit);
      }
      if (!snapRes.ok) {
        throw new Error(`Snapshot upload failed: HTTP ${snapRes.status}`);
      }
    }

    const normalizedInstalledExts = Array.isArray(installedExtensions)
      ? normalizeSyncInstalledExtensions(installedExtensions)
      : null;
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq,
      snapshotSeq: headSeq,
      snapshotFile,
      opFiles: [],
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
      ...(normalizedInstalledExts !== null ? { installedExtensions: normalizedInstalledExts } : {}),
    };

    if (useGlDriveApi) {
      const headUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/head.json`);
      const headRes = await this._fetchWithRetry(headUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    } else {
      const headUrl = this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId);
      const headRes = await this.httpFetch(headUrl, {
        method: "PUT",
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    }

    // Best-effort cleanup of replaced snapshot & superseded op files so Drive storage stays lean.
    const toDelete = [];
    const seenDelete = new Set();
    const queueDelete = (rel) => {
      const clean = String(rel || "").replace(/^\/+/, "");
      if (!clean || clean === snapshotFile || clean === "head.json" || seenDelete.has(clean)) return;
      seenDelete.add(clean);
      toDelete.push(clean);
    };
    if (previousSnapshotFile && previousSnapshotFile !== snapshotFile) {
      queueDelete(previousSnapshotFile);
    }
    for (const entry of obsoleteOpFiles || []) {
      const rel = typeof entry === "string" ? entry : entry?.file;
      if (rel) queueDelete(rel);
    }
    if (toDelete.length > 0) {
      if (useGlDriveApi) {
        await this._deleteGlDriveFilesBestEffort(
          glDriveApiUrl,
          glAuthHeader,
          toDelete.map((rel) => `${relDeviceDir}/${rel}`),
        );
      } else {
        await Promise.all(
          toDelete.map((rel) =>
            this._deleteWebdavFileBestEffort(
              this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, rel),
              authHeader,
            ),
          ),
        );
      }
    }

    return head;
  }

  /**
   * Uploads a tiny incremental delta op file under `ops/<startSeq>-<endSeq>.jsonl.gz(.mse2)`
   * while keeping the existing compacted snapshot intact so peers only download a few KB.
   */
  async pushDeltaOps({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    startSeq,
    endSeq,
    snapshotSeq,
    snapshotFile,
    existingOpFiles = [],
    e2eOptions = null,
    webProviderConfig = null,
    installedExtensions = null,
    nowMs = Date.now(),
  }) {
    const startPad = String(startSeq).padStart(8, "0");
    const endPad = String(endSeq).padStart(8, "0");
    const { bodyBytes, fileName } = await this._encodePayloadFile(ops, `${startPad}-${endPad}`, e2eOptions);
    const relPath = `ops/${fileName}`;
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    const relDeviceDir = `${cleanPrefix}/${deviceId}`;
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    if (useGlDriveApi) {
      const opUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/${relPath}`);
      const opRes = await this._fetchWithRetry(opUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      });
      if (opRes.status === 404 || opRes.status === 405) {
        useGlDriveApi = false;
      } else if (!opRes.ok) {
        throw new Error(`Delta op upload failed: HTTP ${opRes.status}`);
      }
    }

    if (!useGlDriveApi) {
      const opUrl = this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, relPath);
      const putInit = {
        method: "PUT",
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          "Content-Type": "application/octet-stream",
        },
        body: bodyBytes,
      };
      let opRes = await this.httpFetch(opUrl, putInit);
      if (!opRes.ok && (opRes.status === 404 || opRes.status === 409)) {
        await this._ensureWebdavCollections({ baseUrl, authHeader, devicesPrefix, deviceId, subDir: "ops" });
        opRes = await this.httpFetch(opUrl, putInit);
      }
      if (!opRes.ok) {
        throw new Error(`Delta op upload failed: HTTP ${opRes.status}`);
      }
    }

    const opFiles = [
      ...(Array.isArray(existingOpFiles) ? existingOpFiles : []),
      {
        file: relPath,
        startSeq,
        endSeq,
        count: ops.length,
      },
    ];
    const normalizedInstalledExts = Array.isArray(installedExtensions)
      ? normalizeSyncInstalledExtensions(installedExtensions)
      : null;
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq: endSeq,
      snapshotSeq,
      snapshotFile,
      opFiles,
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
      ...(normalizedInstalledExts !== null ? { installedExtensions: normalizedInstalledExts } : {}),
    };

    if (useGlDriveApi) {
      const headUrl = this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${relDeviceDir}/head.json`);
      const headRes = await this._fetchWithRetry(headUrl, {
        method: "PUT",
        headers: {
          Authorization: glAuthHeader,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    } else {
      const headUrl = this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId);
      const headRes = await this.httpFetch(headUrl, {
        method: "PUT",
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(head),
      });
      if (!headRes.ok) {
        throw new Error(`DeviceHead upload failed: HTTP ${headRes.status}`);
      }
    }
    return head;
  }

  /** Child folders of `relPath`, or `null` when it doesn't exist. `unsupported` means: use WebDAV instead. */
  async _listGlDriveDirectories(glDriveApiUrl, glAuthHeader, relPath) {
    const res = await this._fetchWithRetry(this._buildGlDriveEndpointUrl(glDriveApiUrl, "list", relPath), {
      method: "GET",
      headers: {
        Authorization: glAuthHeader,
        Accept: "application/json",
      },
    });
    if (res.status === 404 || res.status === 405) return { unsupported: true, directories: null };
    if (!res.ok) throw new Error(`GL Drive list failed: HTTP ${res.status}`);
    const listing = await res.json();
    if (!listing?.exists) return { unsupported: false, directories: null };
    const directories = (listing.directories || []).filter((dir) => typeof dir === "string" && dir);
    return { unsupported: false, directories };
  }

  /** Child names of `relPath`, or `null` when it doesn't exist. */
  async _listWebdavDirectories(baseUrl, authHeader, relPath) {
    const res = await this._fetchWithRetry(`${baseUrl}/${relPath}/`, {
      method: "PROPFIND",
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
        Depth: "1",
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`,
    });
    if (res.status === 404 || res.status === 410) return null;
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV PROPFIND failed: HTTP ${res.status}`);
    }
    const hrefsEnv = JSON.parse(this.bridge.parseWebdavHrefs(await res.text()));
    if (!hrefsEnv.ok) throw new Error(hrefsEnv.error || "Failed to parse WebDAV PROPFIND XML");

    const names = [];
    const prefixSegment = `/${relPath}/`;
    for (const rawHref of hrefsEnv.data || []) {
      const idx = rawHref.indexOf(prefixSegment);
      if (idx === -1) continue;
      const remainder = rawHref.slice(idx + prefixSegment.length).replace(/^\/+|\/+$/g, "");
      if (!remainder || remainder.includes("/")) continue;
      names.push(decodeURIComponent(remainder));
    }
    return names;
  }

  /** Object keys under `prefix`, relative to it, or `null` when the bucket doesn't exist. */
  async _listS3Keys({ baseUrl, region, accessKey, secretKey, prefix }) {
    const baseParsed = new URL(baseUrl);
    const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "");
    // Bucket root is origin + first path segment when using path-style URLs (e.g. https://endpoint/bucket/prefix)
    const pathSegments = baseParsed.pathname.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
    const bucketRootUrl = new URL(`${baseParsed.origin}/${pathSegments[0] || ""}`);
    const objectPrefix = `${[...pathSegments.slice(1), cleanPrefix].join("/")}/`;

    const keys = [];
    let continuationToken = null;
    const seenTokens = new Set();
    for (let page = 0; page < MAX_S3_LIST_PAGES; page++) {
      const queryPairs = [
        ["list-type", "2"],
        ["prefix", objectPrefix],
      ];
      if (continuationToken) {
        queryPairs.push(["continuation-token", continuationToken]);
      }
      const canonicalQuery = queryPairs
        .map(([k, v]) => `${encodeS3Component(k)}=${encodeS3Component(v)}`)
        .sort()
        .join("&");
      const listRes = await this._fetchWithRetry(`${bucketRootUrl.toString()}?${canonicalQuery}`, () => ({
        method: "GET",
        headers: this._signS3("GET", bucketRootUrl, region, accessKey, secretKey, "", canonicalQuery),
      }));
      if (listRes.status === 404 && page === 0) return null;
      if (!listRes.ok) {
        throw new Error(`S3 ListObjectsV2 failed: HTTP ${listRes.status}`);
      }

      const xml = await listRes.text();
      const keysEnv = JSON.parse(this.bridge.parseS3ListObjectsKeys(xml));
      if (!keysEnv.ok) throw new Error(keysEnv.error || "Failed to parse S3 ListObjectsV2 XML");
      for (const key of keysEnv.data || []) {
        const idx = key.indexOf(objectPrefix);
        if (idx !== -1) keys.push(key.slice(idx + objectPrefix.length));
      }

      const nextToken = parseS3ContinuationToken(xml);
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
    return keys;
  }

  /** `connection.accessKey` selects S3. Otherwise GL Drive when it has a token, else WebDAV. */
  async _requestFile(connection, method, relPath, bytes = null) {
    const { baseUrl, authHeader, glDriveApiUrl, glDriveBearerToken, region, accessKey, secretKey } = connection;
    const init = (headers) => ({
      method,
      headers: { ...headers, ...(bytes ? { "Content-Type": "application/octet-stream" } : {}) },
      ...(bytes ? { body: bytes } : {}),
    });
    const fileUrl = `${String(baseUrl || "").replace(/\/+$/, "")}/${relPath}`;
    if (accessKey) {
      const payload = bytes ? uint8ArrayToBase64(bytes) : "";
      return this._fetchWithRetry(fileUrl, () =>
        init(this._signS3(method, new URL(fileUrl), region, accessKey, secretKey, payload)),
      );
    }
    if (glDriveApiUrl && glDriveBearerToken) {
      const res = await this._fetchWithRetry(
        this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", relPath),
        init({ Authorization: `Bearer ${glDriveBearerToken}` }),
      );
      const unsupported = method === "PUT" && (res.status === 404 || res.status === 405);
      if (!unsupported) return res;
    }
    return this._fetchWithRetry(fileUrl, init(authHeader ? { Authorization: authHeader } : {}));
  }

  /**
   * Publishes a private profile's name and settings, encrypted with that profile's own passphrase, so another
   * device can find the profile with `findProfiles`. The Android app reads and writes the same file.
   */
  async publishProfileInfo(connection, passphrase, { profileId, displayName, isNsfwVault, isHidden }) {
    const info = { schemaVersion: 1, profileId, displayName, isNsfwVault, isHidden };
    const plain = uint8ArrayToBase64(new TextEncoder().encode(JSON.stringify(info)));
    const env = JSON.parse(this.bridge.encryptE2eMse2Base64(passphrase, plain));
    if (!env.ok) throw new Error(env.error || "Failed to encrypt profile info");
    const relPath = `profiles/${profileId}/${PROFILE_INFO_FILE}`;
    const bodyBytes = base64ToUint8Array(env.data);
    let res = await this._requestFile(connection, "PUT", relPath, bodyBytes);
    if (
      (res.status === 404 || res.status === 409) &&
      !connection.accessKey &&
      connection.baseUrl
    ) {
      const cleanBase = String(connection.baseUrl).replace(/\/+$/, "");
      const headers = connection.authHeader ? { Authorization: connection.authHeader } : {};
      for (const dir of ["profiles", `profiles/${profileId}`]) {
        try {
          await this._fetchWithRetry(`${cleanBase}/${dir}/`, { method: "MKCOL", headers });
        } catch {
          // ignore if collection already exists
        }
      }
      res = await this._requestFile(connection, "PUT", relPath, bodyBytes);
    }
    if (!res.ok) throw new Error(`Profile info upload failed: HTTP ${res.status}`);
  }

  /** Private profiles in this storage that `passphrase` opens. Says nothing about the ones it doesn't open. */
  async findProfiles(connection, passphrase) {
    const found = [];
    const { profileIds, reachable } = await this._listProfileIds(connection);
    for (const profileId of profileIds) {
      const res = await this._requestFile(reachable, "GET", `profiles/${profileId}/${PROFILE_INFO_FILE}`);
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`Profile info download failed: HTTP ${res.status}`);
      const bytes = uint8ArrayToBase64(new Uint8Array(await res.arrayBuffer()));
      const env = JSON.parse(this.bridge.decryptE2ePayloadBase64(passphrase, "", bytes));
      if (!env.ok) continue;
      const info = JSON.parse(new TextDecoder().decode(base64ToUint8Array(env.data)));
      if (info?.profileId !== profileId || !String(info.displayName || "").trim()) continue;
      found.push({
        profileId,
        displayName: String(info.displayName).trim(),
        isNsfwVault: Boolean(info.isNsfwVault),
        isHidden: Boolean(info.isHidden),
      });
    }
    return found;
  }

  /** `reachable` is the connection to read those profiles with: without GL Drive's API if the server lacks it. */
  async _listProfileIds(connection) {
    const { baseUrl, authHeader, glDriveApiUrl, glDriveBearerToken, region, accessKey, secretKey } = connection;
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    let reachable = connection;
    let names = null;
    if (accessKey) {
      const keys = await this._listS3Keys({ baseUrl: cleanBase, region, accessKey, secretKey, prefix: "profiles" });
      names = (keys || []).filter((k) => k.endsWith(`/${PROFILE_INFO_FILE}`)).map((k) => k.split("/")[0]);
    } else {
      if (glDriveApiUrl && glDriveBearerToken) {
        const listing = await this._listGlDriveDirectories(glDriveApiUrl, `Bearer ${glDriveBearerToken}`, "profiles");
        names = listing.directories;
        if (listing.unsupported) reachable = { baseUrl, authHeader };
      } else {
        reachable = { baseUrl, authHeader };
      }
      if (!reachable.glDriveApiUrl) names = await this._listWebdavDirectories(cleanBase, authHeader, "profiles");
    }
    const profileIds = [...new Set(names || [])].filter((id) => /^[A-Za-z0-9_-]{3,64}$/.test(id));
    return { profileIds, reachable };
  }

  /**
   * Discovers peer devices via GL Drive App REST API (preferred for GLC Drive) or WebDAV PROPFIND,
   * checks peer head.json concurrently, downloads ONLY unseen delta opFiles (or snapshot if peer compacted
   * past lastSeenSeq), auto-decrypts `.mse2`/`.mse1`, and merges operations via `msync-core` LWW engine.
   */
  async pullAndMergeWebdavPeers({
    baseUrl,
    authHeader,
    glDriveApiUrl = null,
    glDriveBearerToken = null,
    devicesPrefix,
    localDeviceId,
    initialState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} },
    e2eOptions = null,
    knownPeerHeads = null,
    nowMs = Date.now(),
  }) {
    const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
    const cleanPrefix = String(devicesPrefix || "devices").replace(/^\/+|\/+$/g, "");
    let useGlDriveApi = Boolean(glDriveApiUrl && glDriveBearerToken);
    const glAuthHeader = useGlDriveApi ? `Bearer ${glDriveBearerToken}` : "";

    const emptyResult = () => ({
      state: initialState,
      peersSynced: [],
      peerHeads: {},
      changedPeers: 0,
      totalApplied: 0,
      skippedStale: 0,
      skippedTombstoned: 0,
      ops: [],
      incompletePeers: [],
      portableRepos: {},
      portablePlugins: {},
      extensionStores: {},
      tracks: {},
      webProviderConfig: null,
    });

    let directories = null;
    if (useGlDriveApi) {
      const listing = await this._listGlDriveDirectories(glDriveApiUrl, glAuthHeader, cleanPrefix);
      if (listing.unsupported) useGlDriveApi = false;
      else directories = listing.directories;
    }
    if (!useGlDriveApi) {
      directories = await this._listWebdavDirectories(cleanBase, authHeader, cleanPrefix);
    }
    if (!directories) return emptyResult();
    const peerIds = new Set(directories.filter((dir) => dir !== localDeviceId));

    // Fetch all peer head.json descriptors concurrently (1 RTT instead of N sequential RTTs).
    const peerHeadEntries = (
      await Promise.all(
        Array.from(peerIds).map(async (peerId) => {
          const prevKnown = knownPeerHeads?.[peerId];
          const headUrl = useGlDriveApi
            ? this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${cleanPrefix}/${peerId}/head.json`)
            : this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId);
          const headers = useGlDriveApi
            ? { Authorization: glAuthHeader }
            : authHeader
              ? { Authorization: authHeader }
              : {};
          if (useGlDriveApi && prevKnown?.headEtag && !prevKnown.failedFiles?.length) {
            headers["If-None-Match"] = prevKnown.headEtag;
          }
          const headRes = await this._fetchWithRetry(headUrl, {
            method: "GET",
            headers,
            cache: "no-store",
          });
          if (headRes.status === 304 && prevKnown) {
            const responseEtag = headRes.headers?.get?.("ETag") || headRes.headers?.get?.("etag") || prevKnown.headEtag;
            return {
              peerId,
              notModified: true,
              headEtag: responseEtag || null,
              head: {
                deviceId: peerId,
                deviceName: prevKnown.deviceName || peerId,
                headSeq: Number(prevKnown.headSeq) || 0,
                snapshotSeq: Number(prevKnown.snapshotSeq) || 0,
                updatedAt: Number(prevKnown.updatedAt) || 0,
              },
            };
          }
          if (!headRes.ok) return null;
          const head = await headRes.json();
          const headEtag = headRes.headers?.get?.("ETag") || headRes.headers?.get?.("etag") || null;
          return { peerId, head, headEtag, notModified: false };
        }),
      )
    ).filter(Boolean);

    let currentState = initialState;
    const peersSynced = [];
    const peerHeads = {};
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    let changedPeers = 0;
    const incompletePeers = [];
    let latestWebProviderConfig = null;

    for (const { peerId, head, headEtag, notModified } of peerHeadEntries) {
      const prevKnown = knownPeerHeads?.[peerId];
      const headSeq = Number(head.headSeq) || 0;
      const snapshotSeq = Number(head.snapshotSeq) || 0;
      const updatedAt = Number(head.updatedAt) || 0;
      const deviceName = head.deviceName || peerId;
      const peerInstalledExts = Array.isArray(head.installedExtensions)
        ? normalizeSyncInstalledExtensions(head.installedExtensions)
        : notModified && Array.isArray(prevKnown?.installedExtensions)
          ? prevKnown.installedExtensions
          : null;
      peerHeads[peerId] = {
        headSeq,
        snapshotSeq,
        updatedAt,
        deviceName,
        ...(headEtag ? { headEtag } : {}),
        ...(peerInstalledExts !== null ? { installedExtensions: peerInstalledExts } : {}),
      };
      if (
        head.webProviderConfig &&
        typeof head.webProviderConfig === "object" &&
        (!latestWebProviderConfig ||
          (Number(head.webProviderConfig.updatedAtMs) || 0) >=
            (Number(latestWebProviderConfig.updatedAtMs) || 0))
      ) {
        latestWebProviderConfig = head.webProviderConfig;
      }

      const unchanged = Boolean(
        notModified ||
          (prevKnown &&
            headSeq <= (Number(prevKnown.headSeq) || 0) &&
            updatedAt <= (Number(prevKnown.updatedAt) || 0)),
      );
      if (unchanged && !prevKnown?.failedFiles?.length) {
        peersSynced.push({ deviceId: peerId, deviceName, headSeq, unchanged: true });
        continue;
      }

      const { ops, failedFiles } = await this._pullPeerFiles({
        peerId,
        head,
        prevKnown,
        e2eOptions,
        nowMs,
        fetchFile: (fileName) => {
          const fileUrl = useGlDriveApi
            ? this._buildGlDriveEndpointUrl(glDriveApiUrl, "file", `${cleanPrefix}/${peerId}/${fileName}`)
            : this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName);
          return this._fetchWithRetry(fileUrl, {
            method: "GET",
            cache: "no-store",
            headers: useGlDriveApi
              ? { Authorization: glAuthHeader }
              : authHeader
                ? { Authorization: authHeader }
                : {},
          });
        },
      });
      for (const op of ops) collectedOps.push(op);
      if (failedFiles.length > 0) {
        peerHeads[peerId].failedFiles = failedFiles;
        incompletePeers.push({ deviceId: peerId, deviceName, failedFileCount: failedFiles.length });
      }
      if (!unchanged || ops.length > 0) changedPeers += 1;
      peersSynced.push({ deviceId: peerId, deviceName, headSeq, ...(unchanged ? { unchanged } : {}) });
    }

    if (collectedOps.length > 0) {
      const merged = await this._mergeBatchedOpsAsync(collectedOps, currentState);
      currentState = merged.state;
      totalApplied += merged.applied;
      skippedStale += merged.skippedStale;
      skippedTombstoned += merged.skippedTombstoned;
    }

    const { portableRepos, portablePlugins, extensionStores, tracks } =
      mergePortableReposAndStores(collectedOps);
    return {
      state: currentState,
      peersSynced,
      peerHeads,
      changedPeers,
      totalApplied,
      skippedStale,
      skippedTombstoned,
      ops: collectedOps,
      incompletePeers,
      portableRepos,
      portablePlugins,
      extensionStores,
      tracks,
      webProviderConfig: latestWebProviderConfig,
    };
  }

  _signS3(method, urlObj, region, accessKey, secretKey, payloadBase64 = "", canonicalQuery = "") {
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const env = JSON.parse(
      this.bridge.signS3Request(
        JSON.stringify({
          method,
          host: urlObj.host,
          canonicalUri: urlObj.pathname || "/",
          canonicalQuery,
          region: region || "auto",
          accessKey,
          secretKey,
          amzDate,
          payloadBase64,
        }),
      ),
    );
    if (!env.ok) throw new Error(env.error || "Failed to sign S3 SigV4 request");
    return env.data;
  }

  async _deleteS3FileBestEffort(urlStr, region, accessKey, secretKey) {
    try {
      const urlObj = new URL(urlStr);
      const headers = this._signS3("DELETE", urlObj, region, accessKey, secretKey);
      await this.httpFetch(urlObj.toString(), { method: "DELETE", headers });
    } catch {
      // ignore cleanup failures
    }
  }

  /**
   * Pushes a compacted Sync v1 snapshot + head.json to an S3-compatible bucket (R2 / B2 / MinIO / AWS S3)
   * using pure-Rust AWS Signature V4 signing.
   */
  async pushSingleSnapshotS3({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    headSeq,
    e2eOptions = null,
    webProviderConfig = null,
    installedExtensions = null,
    previousSnapshotFile = null,
    obsoleteOpFiles = [],
    nowMs = Date.now(),
  }) {
    const { bodyBytes, wireBase64, snapshotFile } = await this._encodeSnapshotPayload(ops, headSeq, e2eOptions);
    const snapshotUrl = new URL(this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, snapshotFile));
    const snapRes = await this._fetchWithRetry(snapshotUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", snapshotUrl, region, accessKey, secretKey, wireBase64),
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    }));
    if (!snapRes.ok) {
      throw new Error(`S3 snapshot upload failed: HTTP ${snapRes.status}`);
    }

    const normalizedInstalledExts = Array.isArray(installedExtensions)
      ? normalizeSyncInstalledExtensions(installedExtensions)
      : null;
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq,
      snapshotSeq: headSeq,
      snapshotFile,
      opFiles: [],
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
      ...(normalizedInstalledExts !== null ? { installedExtensions: normalizedInstalledExts } : {}),
    };
    const headJson = JSON.stringify(head);
    const headBytes = new TextEncoder().encode(headJson);
    const headBytesBase64 = uint8ArrayToBase64(headBytes);
    const headUrl = new URL(this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId));
    const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", headUrl, region, accessKey, secretKey, headBytesBase64),
        "Content-Type": "application/json",
      },
      body: headBytes,
    }));
    if (!headRes.ok) {
      throw new Error(`S3 head.json upload failed: HTTP ${headRes.status}`);
    }

    const toDelete = [];
    const seenDelete = new Set();
    const queueDelete = (rel) => {
      const clean = String(rel || "").replace(/^\/+/, "");
      if (!clean || clean === snapshotFile || clean === "head.json" || seenDelete.has(clean)) return;
      seenDelete.add(clean);
      toDelete.push(clean);
    };
    if (previousSnapshotFile && previousSnapshotFile !== snapshotFile) {
      queueDelete(previousSnapshotFile);
    }
    for (const entry of obsoleteOpFiles || []) {
      const rel = typeof entry === "string" ? entry : entry?.file;
      if (rel) queueDelete(rel);
    }
    if (toDelete.length > 0) {
      await Promise.all(
        toDelete.map((rel) =>
          this._deleteS3FileBestEffort(
            this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, rel),
            region,
            accessKey,
            secretKey,
          ),
        ),
      );
    }

    return head;
  }

  async pushDeltaOpsS3({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    deviceId,
    deviceName,
    ops,
    startSeq,
    endSeq,
    snapshotSeq,
    snapshotFile,
    existingOpFiles = [],
    e2eOptions = null,
    webProviderConfig = null,
    installedExtensions = null,
    nowMs = Date.now(),
  }) {
    const startPad = String(startSeq).padStart(8, "0");
    const endPad = String(endSeq).padStart(8, "0");
    const { bodyBytes, wireBase64, fileName } = await this._encodePayloadFile(
      ops,
      `${startPad}-${endPad}`,
      e2eOptions,
    );
    const relPath = `ops/${fileName}`;
    const opUrl = new URL(this.buildSnapshotUrl(baseUrl, devicesPrefix, deviceId, relPath));
    const opRes = await this._fetchWithRetry(opUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", opUrl, region, accessKey, secretKey, wireBase64),
        "Content-Type": "application/octet-stream",
      },
      body: bodyBytes,
    }));
    if (!opRes.ok) {
      throw new Error(`S3 delta op upload failed: HTTP ${opRes.status}`);
    }

    const opFiles = [
      ...(Array.isArray(existingOpFiles) ? existingOpFiles : []),
      {
        file: relPath,
        startSeq,
        endSeq,
        count: ops.length,
      },
    ];
    const normalizedInstalledExts = Array.isArray(installedExtensions)
      ? normalizeSyncInstalledExtensions(installedExtensions)
      : null;
    const head = {
      schemaVersion: 1,
      deviceId,
      deviceName,
      headSeq: endSeq,
      snapshotSeq,
      snapshotFile,
      opFiles,
      updatedAt: nowMs,
      ...(webProviderConfig ? { webProviderConfig } : {}),
      ...(normalizedInstalledExts !== null ? { installedExtensions: normalizedInstalledExts } : {}),
    };
    const headBytes = new TextEncoder().encode(JSON.stringify(head));
    const headBytesBase64 = uint8ArrayToBase64(headBytes);
    const headUrl = new URL(this.buildDeviceHeadUrl(baseUrl, devicesPrefix, deviceId));
    const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
      method: "PUT",
      headers: {
        ...this._signS3("PUT", headUrl, region, accessKey, secretKey, headBytesBase64),
        "Content-Type": "application/json",
      },
      body: headBytes,
    }));
    if (!headRes.ok) {
      throw new Error(`S3 head.json upload failed: HTTP ${headRes.status}`);
    }
    return head;
  }

  /**
   * Discovers peer devices via S3 ListObjectsV2 (with ContinuationToken pagination & transient retries),
   * checks peer head.json concurrently, downloads ONLY unseen delta opFiles (or snapshot if peer compacted
   * past lastSeenSeq), auto-decrypts `.mse2`/`.mse1`, and merges via `msync-core`.
   */
  async pullAndMergeS3Peers({
    baseUrl,
    region = "auto",
    accessKey,
    secretKey,
    devicesPrefix,
    localDeviceId,
    initialState = { manga: {}, chapters: {}, history: {}, categories: {}, tombstones: {} },
    e2eOptions = null,
    knownPeerHeads = null,
    nowMs = Date.now(),
  }) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const keys = await this._listS3Keys({ baseUrl: cleanBase, region, accessKey, secretKey, prefix: devicesPrefix });
    if (!keys) {
      return {
        state: initialState,
        peersSynced: [],
        peerHeads: {},
        changedPeers: 0,
        totalApplied: 0,
        skippedStale: 0,
        skippedTombstoned: 0,
        ops: [],
        incompletePeers: [],
        portableRepos: {},
        portablePlugins: {},
        extensionStores: {},
        tracks: {},
        webProviderConfig: null,
      };
    }
    const peerIds = new Set();
    for (const key of keys) {
      const slash = key.indexOf("/");
      if (slash > 0 && key.slice(0, slash) !== localDeviceId) peerIds.add(key.slice(0, slash));
    }

    const peerHeadEntries = (
      await Promise.all(
        Array.from(peerIds).map(async (peerId) => {
          const headUrl = new URL(this.buildDeviceHeadUrl(cleanBase, devicesPrefix, peerId));
          const headRes = await this._fetchWithRetry(headUrl.toString(), () => ({
            method: "GET",
            headers: this._signS3("GET", headUrl, region, accessKey, secretKey),
          }));
          if (!headRes.ok) return null;
          const head = await headRes.json();
          return { peerId, head };
        }),
      )
    ).filter(Boolean);

    let currentState = initialState;
    const peersSynced = [];
    const peerHeads = {};
    const collectedOps = [];
    let totalApplied = 0;
    let skippedStale = 0;
    let skippedTombstoned = 0;
    let changedPeers = 0;
    const incompletePeers = [];
    let latestWebProviderConfig = null;

    for (const { peerId, head } of peerHeadEntries) {
      const headSeq = Number(head.headSeq) || 0;
      const snapshotSeq = Number(head.snapshotSeq) || 0;
      const updatedAt = Number(head.updatedAt) || 0;
      const deviceName = head.deviceName || peerId;
      const peerInstalledExts = Array.isArray(head.installedExtensions)
        ? normalizeSyncInstalledExtensions(head.installedExtensions)
        : null;
      peerHeads[peerId] = {
        headSeq,
        snapshotSeq,
        updatedAt,
        deviceName,
        ...(peerInstalledExts !== null ? { installedExtensions: peerInstalledExts } : {}),
      };
      if (
        head.webProviderConfig &&
        typeof head.webProviderConfig === "object" &&
        (!latestWebProviderConfig ||
          (Number(head.webProviderConfig.updatedAtMs) || 0) >=
            (Number(latestWebProviderConfig.updatedAtMs) || 0))
      ) {
        latestWebProviderConfig = head.webProviderConfig;
      }

      const prevKnown = knownPeerHeads?.[peerId];
      const unchanged = Boolean(
        prevKnown &&
          headSeq <= (Number(prevKnown.headSeq) || 0) &&
          updatedAt <= (Number(prevKnown.updatedAt) || 0),
      );
      if (unchanged && !prevKnown.failedFiles?.length) {
        peersSynced.push({ deviceId: peerId, deviceName, headSeq, unchanged });
        continue;
      }

      const { ops, failedFiles } = await this._pullPeerFiles({
        peerId,
        head,
        prevKnown,
        e2eOptions,
        nowMs,
        fetchFile: (fileName) => {
          const fileUrl = new URL(this.buildSnapshotUrl(cleanBase, devicesPrefix, peerId, fileName));
          return this._fetchWithRetry(fileUrl.toString(), () => ({
            method: "GET",
            headers: this._signS3("GET", fileUrl, region, accessKey, secretKey),
          }));
        },
      });
      for (const op of ops) collectedOps.push(op);
      if (failedFiles.length > 0) {
        peerHeads[peerId].failedFiles = failedFiles;
        incompletePeers.push({ deviceId: peerId, deviceName, failedFileCount: failedFiles.length });
      }
      if (!unchanged || ops.length > 0) changedPeers += 1;
      peersSynced.push({ deviceId: peerId, deviceName, headSeq, ...(unchanged ? { unchanged } : {}) });
    }

    if (collectedOps.length > 0) {
      const merged = await this._mergeBatchedOpsAsync(collectedOps, currentState);
      currentState = merged.state;
      totalApplied += merged.applied;
      skippedStale += merged.skippedStale;
      skippedTombstoned += merged.skippedTombstoned;
    }

    const { portableRepos, portablePlugins, extensionStores, tracks } =
      mergePortableReposAndStores(collectedOps);
    return {
      state: currentState,
      peersSynced,
      peerHeads,
      changedPeers,
      totalApplied,
      skippedStale,
      skippedTombstoned,
      ops: collectedOps,
      incompletePeers,
      portableRepos,
      portablePlugins,
      extensionStores,
      tracks,
      webProviderConfig: latestWebProviderConfig,
    };
  }
}

export function mergePortableReposAndStores(ops) {
  const portableRepos = {};
  const portablePlugins = {};
  const extensionStores = {};
  const tracks = {};
  for (const op of ops || []) {
    if (!op || typeof op !== "object") continue;
    const ts = Number(op.timestamp) || 0;
    if (op.type === "PORTABLE_REPO_UPSERT" || op.type === "PORTABLE_REPO_DELETE") {
      const url = String(op.portableRepoUrl || "").trim();
      if (!url) continue;
      const prev = portableRepos[url];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "PORTABLE_REPO_DELETE") {
          portableRepos[url] = {
            indexUrl: url,
            name: prev?.name || "",
            signingKeyHex: prev?.signingKeyHex || null,
            updatedAtMs: ts,
            deleted: true,
          };
        } else {
          portableRepos[url] = {
            indexUrl: url,
            name: String(op.portableRepoName || prev?.name || "").trim(),
            signingKeyHex: op.portableRepoSigningKey ? String(op.portableRepoSigningKey).trim() : null,
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
      if (op.type === "PORTABLE_REPO_UPSERT" && Array.isArray(op.portableInstalledPlugins)) {
        for (const p of op.portableInstalledPlugins) {
          const pluginId = String(p?.pluginId || "").trim();
          if (!pluginId) continue;
          const pTs = Number(p.updatedAtMs ?? p.installedAtMs ?? ts) || 0;
          const prevP = portablePlugins[pluginId];
          if (!prevP || pTs >= prevP.updatedAtMs) {
            if (p.deleted) {
              portablePlugins[pluginId] = {
                pluginId,
                name: prevP?.name || String(p.name || "").trim(),
                repoIndexUrl: prevP?.repoIndexUrl || url,
                pluginUrl: prevP?.pluginUrl || null,
                sha256Hex: prevP?.sha256Hex || null,
                isNsfw: Boolean(prevP?.isNsfw || p.isNsfw),
                updatedAtMs: pTs,
                deleted: true,
              };
            } else {
              portablePlugins[pluginId] = {
                pluginId,
                name: String(p.name || prevP?.name || pluginId).trim(),
                repoIndexUrl: String(p.repoIndexUrl || url).trim(),
                pluginUrl: p.pluginUrl ? String(p.pluginUrl).trim() : prevP?.pluginUrl || null,
                sha256Hex: p.sha256Hex ? String(p.sha256Hex).trim().toLowerCase() : prevP?.sha256Hex || null,
                isNsfw: Boolean(p.isNsfw),
                updatedAtMs: pTs,
                deleted: false,
              };
            }
          }
        }
      }
    } else if (op.type === "EXTENSION_STORE_UPSERT" || op.type === "EXTENSION_STORE_DELETE") {
      const url = String(op.extensionStoreUrl || "").trim();
      if (!url) continue;
      const prev = extensionStores[url];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "EXTENSION_STORE_DELETE") {
          extensionStores[url] = {
            url,
            name: prev?.name || "",
            updatedAtMs: ts,
            deleted: true,
          };
        } else {
          extensionStores[url] = {
            url,
            name: String(op.extensionStoreName || prev?.name || "").trim(),
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
    } else if (op.type === "TRACK_UPSERT" || op.type === "TRACK_DELETE") {
      const mSource = normalizeSourceId(op.manga?.source);
      const mUrl = String(op.manga?.url || "").trim();
      const trackerId = Number(op.trackerId ?? op.track?.trackerId) || 0;
      if (!mUrl || !trackerId) continue;
      const tKey = `${mSource}|${mUrl}|${trackerId}`;
      const prev = tracks[tKey];
      if (!prev || ts >= prev.updatedAtMs) {
        if (op.type === "TRACK_DELETE") {
          tracks[tKey] = {
            manga: { source: mSource, url: mUrl },
            trackerId,
            updatedAtMs: ts,
            deleted: true,
          };
        } else if (op.track && typeof op.track === "object") {
          tracks[tKey] = {
            manga: { source: mSource, url: mUrl },
            trackerId,
            remoteId: Number(op.track.remoteId) || 0,
            title: String(op.track.title || op.mangaMeta?.title || "").trim(),
            lastChapterRead: Number(op.track.lastChapterRead) || 0,
            totalChapters: Number(op.track.totalChapters) || 0,
            status: Number(op.track.status) || 0,
            score: Number(op.track.score) || 0,
            remoteUrl: String(op.track.remoteUrl || "").trim(),
            updatedAtMs: ts,
            deleted: false,
          };
        }
      }
    }
  }
  return { portableRepos, portablePlugins, extensionStores, tracks };
}

/**
 * Quotes 64-bit integer `source` / `sourceId` JSON values (>= 16 digits) as strings
 * before `JSON.parse` so 63-bit Mihon/Portable IDs never lose precision in JS IEEE-754 `Number`.
 */
export function quoteLargeSourceIdsInJson(text) {
  return String(text || "").replace(/("(?:source|sourceId)"\s*:\s*)(-?\d{16,19})(?=\s*[,}\]])/g, '$1"$2"');
}

/**
 * Restores string-encoded integer `source` fields back into unquoted JSON numbers
 * when writing Sync v1 wire JSONL or crossing the Rust `i64` WASM boundary.
 */
export function unquoteLargeSourceIdsInJson(text) {
  return String(text || "").replace(/("source"\s*:\s*)"(-?\d{1,19})"(?=\s*[,}\]])/g, "$1$2");
}

/**
 * Normalizes a 63-bit Mihon/Portable source ID into a lossless canonical decimal string ("0" if absent/invalid).
 */
export function normalizeSourceId(value) {
  if (typeof value === "bigint") {
    return value >= 0n ? value.toString() : "0";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d{1,19}$/.test(trimmed)) {
      try {
        return BigInt(trimmed).toString();
      } catch {
        return trimmed;
      }
    }
    return "0";
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return String(Math.trunc(value));
  }
  return "0";
}

// Pure-JS RFC 6234 SHA-256 (synchronous, zero external dependencies) so Web/Desktop/Exp compute the
// exact same 63-bit portable source ID as Android `PortableHttpSource.generatePortableId`.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256BytesSync(bytes) {
  const bitLen = bytes.length * 8;
  const padLen = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outDv = new DataView(out.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => outDv.setUint32(idx * 4, val, false));
  return out;
}

/**
 * Computes the exact 63-bit Mihon/Komikumo portable source ID matching
 * Android `PortableHttpSource.generatePortableId(pluginId, lang)`.
 */
export function computePortableSourceId(pluginId, lang = "all", abiVersion = 1) {
  const cleanId = String(pluginId || "").trim().toLowerCase();
  const cleanLang = String(lang || "all").trim().toLowerCase() || "all";
  if (!cleanId) return "0";
  const key = `portable:${cleanId}/${cleanLang}/${abiVersion}`;
  const digest = sha256BytesSync(new TextEncoder().encode(key));
  let id = 0n;
  for (let i = 0; i < 8; i++) {
    id = (id << 8n) | BigInt(digest[i]);
  }
  return (id & 0x7fffffffffffffffn).toString();
}

function parseRawSyncOpsJsonl(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(quoteLargeSourceIdsInJson(trimmed));
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    try {
      out.push(JSON.parse(quoteLargeSourceIdsInJson(clean)));
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

async function gzipUtf8(text) {
  if (typeof CompressionStream !== "function") return null;
  try {
    const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  } catch {
    return null;
  }
}

async function gunzipUtf8(bytes) {
  if (typeof DecompressionStream !== "function" || !bytes || bytes.length < 2) return null;
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return null;
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    return await new Response(stream).text();
  } catch {
    return null;
  }
}

function unescapeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

/**
 * Extracts `<NextContinuationToken>` from an S3 ListObjectsV2 XML response when `<IsTruncated>true</IsTruncated>`.
 */
export function parseS3ContinuationToken(xml) {
  const text = String(xml || "");
  if (!/<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(text)) {
    return null;
  }
  const match = text.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/i);
  if (!match) return null;
  const token = unescapeXmlEntities(match[1].trim());
  return token || null;
}

/**
 * Identifies remote peer devices whose last `updatedAt` timestamp exceeds `maxAgeMs` (default 90 days),
 * always excluding `localDeviceId` so the active device is never flagged for garbage collection.
 */
export function findStalePeerDevices({
  peerHeads = {},
  localDeviceId = "",
  maxAgeMs = DEFAULT_STALE_DEVICE_AGE_MS,
  nowMs = Date.now(),
} = {}) {
  const thresholdMs = Math.max(0, Number(maxAgeMs) || DEFAULT_STALE_DEVICE_AGE_MS);
  const stale = [];
  for (const [deviceId, head] of Object.entries(peerHeads || {})) {
    if (!deviceId || deviceId === localDeviceId) continue;
    const updatedAt = Number(head?.updatedAt ?? head?.updatedAtMs ?? 0);
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) continue;
    const ageMs = nowMs - updatedAt;
    if (ageMs > thresholdMs) {
      stale.push({
        deviceId,
        deviceName: String(head?.deviceName || deviceId),
        updatedAt,
        ageMs,
      });
    }
  }
  return stale.sort((a, b) => a.updatedAt - b.updatedAt);
}

/**
 * Normalizes the optional `installedExtensions` array on Sync v1 `head.json`
 * so it matches Komikumo Android's `SyncInstalledExtension(pkgName, name, signatures)`.
 */
export function normalizeSyncInstalledExtensions(list = []) {
  if (!Array.isArray(list)) return [];
  const byPkg = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const pkgName = String(item.pkgName || item.pkg || "").trim();
    if (!pkgName) continue;
    const name = String(item.name || pkgName).trim() || pkgName;
    const signatures = Array.isArray(item.signatures)
      ? Array.from(new Set(item.signatures.map((s) => String(s || "").trim()).filter(Boolean))).sort()
      : [];
    const existing = byPkg.get(pkgName);
    if (!existing) {
      byPkg.set(pkgName, { pkgName, name, signatures });
    } else if (signatures.length > 0) {
      existing.signatures = Array.from(new Set([...existing.signatures, ...signatures])).sort();
    }
  }
  return Array.from(byPkg.values()).sort((a, b) => a.pkgName.localeCompare(b.pkgName));
}

function encodeS3Component(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function base64ToUint8Array(b64) {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
