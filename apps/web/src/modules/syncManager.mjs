import {
  MsyncSyncClient,
  GlcOAuthPkceClient,
  DEFAULT_GLC_OAUTH_CONFIG,
} from "../../../../packages/core-ts/src/index.mjs";
import { unwrapEnvelope } from "../wasmBridge.mjs";
import {
  loadProfileProgress,
  saveProfileProgress,
  loadProfileWorkEvents,
  saveProfileWorkEvents,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  saveOnboardingSeen,
} from "../store.mjs";
import { GLC_PKCE_SESSION_KEY, getRuntimeHttpFetch } from "./runtime.mjs";

export function createSyncManager(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    getLibrary,
    setLibrary,
    renderLibrary,
    renderHome,
    renderStatusFooter,
    mergeWorksIntoPrimary,
    upsertWorkWithCanonicalMatch,
  } = ctx;

  function getCurrentCleanUrl() {
    const u = new URL(window.location.href);
    u.search = "";
    u.hash = "";
    return u.toString();
  }

  function getGlcOAuthRedirectUri() {
    const u = new URL(window.location.href);
    u.search = "";
    u.hash = "";
    if (u.pathname.endsWith("/index.html")) {
      u.pathname = u.pathname.slice(0, -"index.html".length);
    }
    // Canonical GitHub Pages URL is /msync/ (root index.html forwards ?code=&state= to ./apps/web/).
    if (u.pathname.endsWith("/apps/web/")) {
      u.pathname = u.pathname.slice(0, -"apps/web/".length);
    }
    return u.toString();
  }

  function savePendingPkceSession(payload) {
    const encoded = JSON.stringify(payload);
    try {
      sessionStorage.setItem(GLC_PKCE_SESSION_KEY, encoded);
    } catch {
      // ignore
    }
    try {
      localStorage.setItem(GLC_PKCE_SESSION_KEY, encoded);
    } catch {
      // ignore
    }
  }

  function consumePendingPkceSession() {
    let raw = null;
    try {
      raw = sessionStorage.getItem(GLC_PKCE_SESSION_KEY);
      sessionStorage.removeItem(GLC_PKCE_SESSION_KEY);
    } catch {
      // ignore
    }
    try {
      if (!raw) raw = localStorage.getItem(GLC_PKCE_SESSION_KEY);
      localStorage.removeItem(GLC_PKCE_SESSION_KEY);
    } catch {
      // ignore
    }
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function detectDriveDevicePlatform() {
    const ua = String(navigator.userAgent || "").toLowerCase();
    if (/iphone|ipad|ipod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
      return "ios";
    }
    if (/android/.test(ua)) return "android";
    if (/mac os x|macintosh/.test(ua)) return "macos";
    if (/windows/.test(ua)) return "windows";
    if (/linux/.test(ua)) return "linux";
    return "other";
  }

  function updateGlcOAuthStatusUi(cfg) {
    const isGlcConnected = Boolean(
      cfg?.backend === "glc" && cfg?.password && (cfg?.glcAccountEmail || cfg?.username),
    );
    const who = cfg?.glcAccountEmail || cfg?.username || "GLC Drive";
    if ($("sync-glc-connected-card")) $("sync-glc-connected-card").hidden = !isGlcConnected;
    if ($("sync-glc-signin-card")) $("sync-glc-signin-card").hidden = isGlcConnected;
    if ($("sync-glc-connected-email")) $("sync-glc-connected-email").textContent = who;
    if ($("btn-glc-oauth-signout")) $("btn-glc-oauth-signout").hidden = !isGlcConnected;
    if ($("glc-oauth-status")) {
      $("glc-oauth-status").textContent = isGlcConnected
        ? `Connected to GLC Drive (${who})`
        : "";
    }
    // Keep technical URL/token fields collapsed whenever connected via GLC OIDC.
    const advDetails = $("sync-advanced-details");
    if (advDetails && isGlcConnected) {
      advDetails.open = false;
    }
  }

  async function startGlcOAuthSignIn(opts = {}) {
    try {
      const profileId = getActiveProfile().profileId;
      const cfg = loadProfileSyncConfig(profileId);
      const explicitPrompt = opts && typeof opts === "object" && "prompt" in opts ? opts.prompt : null;
      // After a user signs out, default to prompt=login so account.glcode.id lets them choose another account.
      const prompt = explicitPrompt || (cfg?.glcForceAccountChooser ? "login" : null);
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const req = await oauth.createAuthorizationRequest({
        redirectUri: getGlcOAuthRedirectUri(),
        prompt,
      });
      savePendingPkceSession({
        profileId,
        state: req.state,
        codeVerifier: req.codeVerifier,
        redirectUri: req.redirectUri,
        createdAtMs: req.createdAtMs,
      });
      window.location.assign(req.authorizeUrl);
    } catch (err) {
      showToast(`GLC OAuth sign-in error: ${err.message}`);
    }
  }

  async function handleGlcOAuthCallbackOnBoot() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const returnedState = params.get("state");
    const errParam = params.get("error");
    if (!code && !errParam) return;

    window.history.replaceState({}, document.title, getCurrentCleanUrl());

    if (errParam) {
      showToast(`GLC Drive sign-in declined: ${errParam}`);
      consumePendingPkceSession();
      return;
    }

    const pending = consumePendingPkceSession();
    if (!pending) {
      showToast("GLC OAuth session expired — please sign in again.");
      return;
    }

    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      const tokens = await oauth.exchangeAuthorizationCode({
        code,
        returnedState,
        expectedState: pending.state,
        codeVerifier: pending.codeVerifier,
        redirectUri: pending.redirectUri,
        createdAtMs: pending.createdAtMs ?? 0,
      });

      const platform = detectDriveDevicePlatform();
      const deviceName = `MSync (${platform === "ios" ? "iPhone/iPad" : platform})`;
      let paired = await oauth.pairDriveDevice({
        accessToken: tokens.accessToken,
        name: deviceName,
        platform,
        clientVersion: "0.5.1",
      });
      if (paired.status === "select_mailbox" && paired.mailboxes.length > 0) {
        const list = paired.mailboxes.map((m, idx) => `${idx + 1}. ${m.address}`).join("\n");
        const choice = window.prompt(`Choose a GLC Drive mailbox:\n${list}`, "1");
        const idx = Math.max(0, Math.min(paired.mailboxes.length - 1, (Number(choice) || 1) - 1));
        paired = await oauth.pairDriveDevice({
          accessToken: tokens.accessToken,
          name: deviceName,
          platform,
          clientVersion: "0.5.1",
          mailbox: paired.mailboxes[idx].address,
        });
      }
      if (paired.status !== "connected") {
        throw new Error("Could not complete GLC Drive device pairing");
      }

      const targetProfileId = pending.profileId || getActiveProfile().profileId;
      const cfg = loadProfileSyncConfig(targetProfileId);
      cfg.backend = "glc";
      cfg.baseUrl = paired.syncBaseUrl || DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
      cfg.username = paired.username;
      cfg.password = paired.token;
      cfg.glcAccountEmail = paired.email;
      cfg.glcOidcAccessToken = tokens.accessToken;
      cfg.glcRefreshToken = tokens.refreshToken;
      cfg.glcExpiresAtMs = tokens.expiresAtMs;
      delete cfg.glcForceAccountChooser;
      saveProfileSyncConfig(targetProfileId, cfg);
      saveOnboardingSeen(true);
      hydrateSyncForm();
      if (typeof renderStatusFooter === "function") renderStatusFooter();
      showToast(`Signed in as ${paired.email} · Syncing…`);
      // Pull remote library in the background without popping open raw sync settings.
      const pulled = await pullSyncPeers({ silent: true });
      if (!pulled?.ok) {
        showToast(`Signed in as ${paired.email} · Could not reach GLC Drive yet (tap ↻ to retry)`);
      } else if (pulled.added === 0 && pulled.progressMerged === 0) {
        showToast(`Signed in as ${paired.email} · Up to date`);
      }
      return true;
    } catch (err) {
      showToast(`GLC OAuth callback failed: ${err.message}`);
      return true;
    }
  }

  async function ensureFreshGlcAccessToken(profileId, cfg) {
    // Paired GLC Drive device tokens (gld_...) are long-lived WebDAV credentials and don't expire hourly.
    if (cfg.backend !== "glc" || !cfg.glcRefreshToken || String(cfg.password || "").startsWith("gld_")) {
      return cfg;
    }
    const expiresAt = Number(cfg.glcExpiresAtMs) || 0;
    if (expiresAt > Date.now() + 60_000 && cfg.password) {
      return cfg;
    }
    const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
    const rotated = await oauth.refreshTokens({ refreshToken: cfg.glcRefreshToken });
    const updated = {
      ...cfg,
      glcOidcAccessToken: rotated.accessToken,
      glcRefreshToken: rotated.refreshToken,
      glcExpiresAtMs: rotated.expiresAtMs,
    };
    saveProfileSyncConfig(profileId, updated);
    updateGlcOAuthStatusUi(updated);
    return updated;
  }

  async function signOutAndRevokeGlcOAuth() {
    const profileId = getActiveProfile().profileId;
    const cfg = loadProfileSyncConfig(profileId);
    try {
      const oauth = new GlcOAuthPkceClient({ httpFetch: getRuntimeHttpFetch() });
      if (cfg.password && String(cfg.password).startsWith("gld_")) {
        await oauth.revokeDriveDevice({ deviceToken: cfg.password }).catch(() => {});
      }
      if (cfg.glcRefreshToken) {
        await oauth.revokeToken({ token: cfg.glcRefreshToken, tokenTypeHint: "refresh_token" }).catch(() => {});
      }
      if (cfg.glcOidcAccessToken) {
        await oauth.revokeToken({ token: cfg.glcOidcAccessToken, tokenTypeHint: "access_token" }).catch(() => {});
      }
    } finally {
      cfg.username = "";
      cfg.password = "";
      delete cfg.glcAccountEmail;
      delete cfg.glcOidcAccessToken;
      delete cfg.glcRefreshToken;
      delete cfg.glcExpiresAtMs;
      // Ensure the next Sign In prompts account.glcode.id so the user can choose a different account.
      cfg.glcForceAccountChooser = true;
      saveProfileSyncConfig(profileId, cfg);
      hydrateSyncForm();
      if (typeof renderStatusFooter === "function") renderStatusFooter();
      showToast("Signed out of GLC Drive");
    }
  }

  function updateSyncBackendFields() {
    const backend = $("sync-backend").value;
    $("sync-s3-region-wrap").hidden = backend !== "s3";
    if ($("sync-glc-oauth-wrap")) $("sync-glc-oauth-wrap").hidden = true;
    if (backend === "s3") {
      $("sync-user-label").textContent = "Access Key ID";
      $("sync-pass-label").textContent = "Secret Access Key";
      $("sync-url").placeholder = "https://<account>.r2.cloudflarestorage.com/<bucket>/msync";
    } else if (backend === "glc") {
      $("sync-user-label").textContent = "GLC Drive Username (auto-filled by OIDC)";
      $("sync-pass-label").textContent = "GLC Drive Device Token (gld_… auto-filled by OIDC)";
      $("sync-url").placeholder = DEFAULT_GLC_OAUTH_CONFIG.driveDavEndpoint;
    } else {
      $("sync-user-label").textContent = "Username";
      $("sync-pass-label").textContent = "Password";
      $("sync-url").placeholder = "https://dav.example.com/remote.php/dav/files/user/msync";
    }
    updateGlcOAuthStatusUi(loadProfileSyncConfig(getActiveProfile().profileId));
  }

  function hydrateSyncForm() {
    const cfg = loadProfileSyncConfig(getActiveProfile().profileId);
    $("sync-backend").value = cfg.backend || "glc";
    $("sync-url").value = cfg.baseUrl || "";
    $("sync-s3-region").value = cfg.s3Region || "auto";
    $("sync-user").value = cfg.username || "";
    $("sync-pass").value = cfg.password || "";
    $("sync-output").hidden = true;
    updateSyncBackendFields();
  }

  function readSyncForm() {
    const prev = loadProfileSyncConfig(getActiveProfile().profileId);
    return {
      ...prev,
      backend: $("sync-backend").value,
      baseUrl: $("sync-url").value.trim(),
      s3Region: $("sync-s3-region").value.trim() || "auto",
      username: $("sync-user").value.trim(),
      password: $("sync-pass").value,
    };
  }

  function buildWebdavAuthHeader(cfg) {
    if (cfg.username) {
      return `Basic ${btoa(`${cfg.username}:${cfg.password}`)}`;
    }
    if (cfg.backend === "glc") {
      const token = (cfg.password || "").trim();
      return token ? `Bearer ${token}` : "";
    }
    return "";
  }

  function buildSnapshotOpsFromLibrary() {
    const profileId = getActiveProfile().profileId;
    const works = getLibrary();
    const progressMap = loadProfileProgress(profileId);
    const now = Date.now();
    const ops = [];
    let seq = 0;

    for (const w of works) {
      const primary = (w.sourceBindings || [])[0] || {};
      const mangaRef = {
        source: Number(primary.sourceId) || 0,
        url: String(primary.url || `/work/${w.workId}`),
      };
      const mangaMeta = {
        title: w.canonicalTitle,
        thumbnailUrl: w.coverUrl || undefined,
        author: w.author || undefined,
        status: 0,
        workId: w.workId,
        externalIds: w.externalIds || undefined,
        canonicalTags: w.canonicalTags || [],
      };
      seq += 1;
      ops.push({
        opId: `op_${now}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: now,
        type: "MANGA_FAVORITE",
        manga: mangaRef,
        mangaMeta,
        favorite: true,
        favoriteAtMs: now,
      });
    }

    for (const [chapterKey, entry] of Object.entries(progressMap)) {
      if (!entry || typeof entry.page !== "number") continue;
      const totalPages = Number(entry.total) || 0;
      const isFinished = Boolean(entry.read) || (totalPages > 0 && entry.page + 1 >= totalPages);
      const ts = Number(entry.updatedAt) || now;
      const mangaRef =
        entry.manga && typeof entry.manga.url === "string"
          ? { source: Number(entry.manga.source) || 0, url: entry.manga.url }
          : { source: 0, url: `/local/${chapterKey}` };
      const mangaMeta = {
        title: entry.mangaTitle || chapterKey.replace(/\.(cbz|zip)$/i, ""),
        status: 0,
      };
      const chapterMeta = {
        url: entry.chapterUrl || `/local/${chapterKey}`,
        name: entry.chapterName || chapterKey,
        chapterNumber: typeof entry.chapterNumber === "number" ? entry.chapterNumber : 1,
      };

      seq += 1;
      ops.push({
        opId: `op_ch_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: "CHAPTER_PROGRESS",
        manga: mangaRef,
        mangaMeta,
        chapter: chapterMeta,
        read: isFinished,
        bookmark: Boolean(entry.bookmark),
        lastPageRead: entry.page,
      });

      const readAtMs = Number(entry.readAtMs) || ts;
      seq += 1;
      ops.push({
        opId: `op_hist_${readAtMs}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: readAtMs,
        type: "HISTORY_UPSERT",
        manga: mangaRef,
        mangaMeta,
        chapter: chapterMeta,
        readAtMs,
        readDurationMs: Number(entry.readDurationMs) || 0,
      });
    }

    for (const ev of loadProfileWorkEvents(profileId)) {
      const ts = Number(ev.timestamp) || now;
      seq += 1;
      ops.push({
        opId: `op_work_${ts}_${seq}`,
        deviceId: state.deviceId,
        seq,
        timestamp: ts,
        type: ev.type,
        ...(ev.primaryWorkId ? { primaryWorkId: ev.primaryWorkId } : {}),
        ...(ev.absorbedWorkId ? { absorbedWorkId: ev.absorbedWorkId } : {}),
        ...(ev.splitWorkId ? { splitWorkId: ev.splitWorkId } : {}),
        ...(ev.splitTitle ? { splitTitle: ev.splitTitle } : {}),
        ...(ev.manga ? { manga: ev.manga } : {}),
      });
    }

    return ops;
  }

  function runSyncDryRun() {
    if (!state.bridge) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    const ops = buildSnapshotOpsFromLibrary();
    const encoded = unwrapEnvelope(state.bridge.encodeSyncOpsGzipBase64(JSON.stringify(ops)));
    const out = {
      profile: active.profileId,
      backend: cfg.backend,
      devicesPrefix: state.session.activeSyncDevicesPrefix,
      opsCount: ops.length,
      gzipBase64Bytes: encoded.length,
    };

    if (active.e2eEncryptedSync || $("sync-e2e-secret").value) {
      const secret = $("sync-e2e-secret").value || "demo-passphrase";
      const encrypted = unwrapEnvelope(state.bridge.encryptE2eMse2Base64(secret, encoded));
      const decrypted = unwrapEnvelope(state.bridge.decryptE2ePayloadBase64(secret, "", encrypted));
      out.e2eEnvelope = "MSE2 (PBKDF2-SHA256 120k + AES-256-GCM, Android mihon-sync compatible)";
      out.e2eCiphertextBase64Bytes = encrypted.length;
      out.roundTripVerified = decrypted === encoded;
    }

    if (cfg.backend === "s3" && cfg.baseUrl) {
      try {
        const parsed = new URL(cfg.baseUrl);
        const signed = unwrapEnvelope(
          state.bridge.signS3Request(
            JSON.stringify({
              method: "PUT",
              host: parsed.host,
              canonicalUri: `${parsed.pathname.replace(/\/+$/, "")}/${state.session.activeSyncDevicesPrefix}/${state.deviceId}/head.json`,
              canonicalQuery: "",
              region: cfg.s3Region || "auto",
              accessKey: cfg.username || "ACCESS",
              secretKey: cfg.password || "SECRET",
              amzDate: new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z",
              payloadBase64: "",
            }),
          ),
        );
        out.s3SigV4Preview = {
          authorizationPrefix: String(signed.Authorization || "").slice(0, 64) + "…",
          amzDate: signed["x-amz-date"],
        };
      } catch (err) {
        out.s3SignError = err.message;
      }
    }

    $("sync-output").textContent = JSON.stringify(out, null, 2);
    $("sync-output").hidden = false;
    showToast("Dry-run verified in Rust WASM");
  }

  async function pushSyncSnapshot() {
    if (!state.bridge || !state.session) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    if (!cfg.baseUrl) {
      showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return;
    }
    const e2eSecret = $("sync-e2e-secret").value;
    if (active.e2eEncryptedSync && !e2eSecret) {
      showToast("This private profile requires an E2E passphrase before syncing.");
      return;
    }
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions =
      active.e2eEncryptedSync || e2eSecret
        ? { secret: e2eSecret, format: "mse2", saltHex: cfg.e2eSaltHex }
        : null;
    try {
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      const nextSeq = (activeCfg.headSeq || 0) + 1;
      const ops = buildSnapshotOpsFromLibrary();
      const head =
        activeCfg.backend === "s3"
          ? await client.pushSingleSnapshotS3({
              baseUrl: activeCfg.baseUrl,
              region: activeCfg.s3Region || "auto",
              accessKey: activeCfg.username,
              secretKey: activeCfg.password,
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              deviceId: state.deviceId,
              deviceName: "MSync Web PWA",
              ops,
              headSeq: nextSeq,
              e2eOptions,
            })
          : await client.pushSingleSnapshot({
              baseUrl: activeCfg.baseUrl,
              authHeader: buildWebdavAuthHeader(activeCfg),
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              deviceId: state.deviceId,
              deviceName: "MSync Web PWA",
              ops,
              headSeq: nextSeq,
              e2eOptions,
            });
      activeCfg.headSeq = nextSeq;
      saveProfileSyncConfig(active.profileId, activeCfg);
      $("sync-output").textContent = JSON.stringify(head, null, 2);
      $("sync-output").hidden = false;
      showToast(`Pushed snapshot #${nextSeq} (${head.snapshotFile})`);
    } catch (err) {
      $("sync-output").textContent = `Push failed: ${err.message}`;
      $("sync-output").hidden = false;
      showToast(`Sync failed: ${err.message}`);
    }
  }

  async function pullSyncPeers({ silent = false } = {}) {
    if (!state.bridge || !state.session) return;
    const active = getActiveProfile();
    const cfg = readSyncForm();
    if (!cfg.baseUrl) {
      if (!silent) showToast("Enter a WebDAV, GLC Drive, or S3 endpoint URL first.");
      return;
    }
    const e2eSecret = $("sync-e2e-secret").value;
    const client = new MsyncSyncClient({ bridge: state.bridge, httpFetch: getRuntimeHttpFetch() });
    const e2eOptions = e2eSecret ? { secret: e2eSecret, saltHex: cfg.e2eSaltHex } : null;
    try {
      const activeCfg = await ensureFreshGlcAccessToken(active.profileId, cfg);
      const merged =
        activeCfg.backend === "s3"
          ? await client.pullAndMergeS3Peers({
              baseUrl: activeCfg.baseUrl,
              region: activeCfg.s3Region || "auto",
              accessKey: activeCfg.username,
              secretKey: activeCfg.password,
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
            })
          : await client.pullAndMergeWebdavPeers({
              baseUrl: activeCfg.baseUrl,
              authHeader: buildWebdavAuthHeader(activeCfg),
              devicesPrefix: state.session.activeSyncDevicesPrefix,
              localDeviceId: state.deviceId,
              e2eOptions,
            });

      // Merge newly discovered favorites AND apply remote unfavorites into active profile library
      const existing = getLibrary();
      const removedKeys = new Set();
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (mangaState.favorite === false && mangaState.manga) {
          removedKeys.add(`${mangaState.manga.source}|${mangaState.manga.url}`);
        }
      }
      const kept = existing.filter((w) => {
        const primary = (w.sourceBindings || [])[0];
        if (!primary) return true;
        return !removedKeys.has(`${Number(primary.sourceId) || 0}|${String(primary.url || "")}`);
      });
      const removedCount = existing.length - kept.length;

      const existingIds = new Set(kept.map((w) => w.workId));
      const nextLibrary = [...kept];
      let added = 0;
      for (const mangaState of Object.values(merged.state?.manga || {})) {
        if (!mangaState.favorite || !mangaState.meta?.title) continue;
        const workId = mangaState.meta.workId || `msw_sync_${mangaState.manga.source}_${mangaState.manga.url}`;
        if (existingIds.has(workId)) continue;
        existingIds.add(workId);
        nextLibrary.unshift({
          workId,
          canonicalTitle: mangaState.meta.title,
          coverUrl: mangaState.meta.thumbnailUrl || null,
          author: mangaState.meta.author || null,
          canonicalTags: mangaState.meta.canonicalTags || [],
          externalIds: mangaState.meta.externalIds || {},
          sourceBindings: [{ sourceId: mangaState.manga.source, url: mangaState.manga.url }],
        });
        added += 1;
      }
      // Apply remote WORK_MERGE events from peers onto local library
      let workEventsApplied = 0;
      for (const wm of Object.values(merged.state?.workMerges || {})) {
        const pIdx = nextLibrary.findIndex((w) => w.workId === wm.primaryWorkId);
        const dIdx = nextLibrary.findIndex((w) => w.workId === wm.absorbedWorkId);
        if (pIdx >= 0 && dIdx >= 0 && pIdx !== dIdx) {
          nextLibrary[pIdx] = mergeWorksIntoPrimary(nextLibrary[pIdx], nextLibrary[dIdx]);
          nextLibrary.splice(dIdx, 1);
          workEventsApplied += 1;
        }
      }

      // Apply remote WORK_SPLIT events from peers onto local library
      for (const ws of Object.values(merged.state?.workSplits || {})) {
        const origIdx = nextLibrary.findIndex((w) => w.workId === ws.originalWorkId);
        if (origIdx < 0 || !ws.movedBinding) continue;
        if (nextLibrary.some((w) => w.workId === ws.newWorkId)) continue;
        const orig = nextLibrary[origIdx];
        const movedSource = Number(ws.movedBinding.source) || 0;
        const movedUrl = String(ws.movedBinding.url || "");
        const remainingBindings = (orig.sourceBindings || []).filter(
          (b) => !((Number(b.sourceId) || 0) === movedSource && String(b.url || "") === movedUrl),
        );
        if (remainingBindings.length === (orig.sourceBindings || []).length) continue;
        nextLibrary[origIdx] = { ...orig, sourceBindings: remainingBindings };
        nextLibrary.splice(origIdx + 1, 0, {
          workId: ws.newWorkId,
          canonicalTitle: ws.splitTitle || orig.canonicalTitle,
          author: orig.author || null,
          coverUrl: orig.coverUrl || null,
          canonicalTags: [...(orig.canonicalTags || [])],
          externalIds: {},
          sourceBindings: [{ sourceId: movedSource, url: movedUrl }],
        });
        workEventsApplied += 1;
      }

      if (added > 0 || removedCount > 0 || workEventsApplied > 0) {
        setLibrary(nextLibrary);
        renderLibrary();
        if (typeof renderHome === "function") renderHome();
        if (typeof renderStatusFooter === "function") renderStatusFooter();
      }

      // Merge pulled chapter reading progress into local profile progress store
      const localProgress = loadProfileProgress(active.profileId);
      let progressMerged = 0;
      for (const chState of Object.values(merged.state?.chapters || {})) {
        const chapterName = chState.chapter?.name || chState.chapter?.url;
        if (!chapterName) continue;
        const prev = localProgress[chapterName];
        const remoteTs = Number(chState.updatedTs ?? chState.updatedAt) || 0;
        if (!prev || remoteTs >= (Number(prev.updatedAt) || 0)) {
          localProgress[chapterName] = {
            page: Number(chState.lastPageRead) || 0,
            total: prev?.total || 0,
            read: Boolean(chState.read),
            bookmark: Boolean(chState.bookmark),
            manga: chState.manga || prev?.manga || null,
            chapterUrl: chState.chapter?.url || prev?.chapterUrl || null,
            chapterName,
            chapterNumber:
              typeof chState.chapter?.chapterNumber === "number"
                ? chState.chapter.chapterNumber
                : prev?.chapterNumber,
            updatedAt: remoteTs || Date.now(),
          };
          progressMerged += 1;
        }
      }
      if (progressMerged > 0) {
        saveProfileProgress(active.profileId, localProgress);
        if (typeof renderHome === "function") renderHome();
      }

      if (!silent) {
        $("sync-output").textContent = JSON.stringify(
          {
            backend: cfg.backend,
            peersSynced: merged.peersSynced,
            appliedOps: merged.totalApplied,
            skippedStale: merged.skippedStale,
            skippedTombstoned: merged.skippedTombstoned,
            addedToLibrary: added,
            removedFromLibrary: removedCount,
            progressMerged,
          },
          null,
          2,
        );
        $("sync-output").hidden = false;
        showToast(`Merged ${merged.peersSynced.length} peer(s) (+${added} titles, ${progressMerged} progress)`);
      } else if (added > 0 || progressMerged > 0) {
        showToast(`Synced ${added} titles & ${progressMerged} chapters from GLC Drive`);
      }
      return { ok: true, added, removedCount, progressMerged, peersSynced: merged.peersSynced.length };
    } catch (err) {
      if (!silent) {
        $("sync-output").textContent = `Pull failed: ${err.message}`;
        $("sync-output").hidden = false;
        showToast(`Pull failed: ${err.message}`);
      }
      return { ok: false, error: err.message };
    }
  }


  return {
    getGlcOAuthRedirectUri,
    updateGlcOAuthStatusUi,
    startGlcOAuthSignIn,
    handleGlcOAuthCallbackOnBoot,
    ensureFreshGlcAccessToken,
    signOutAndRevokeGlcOAuth,
    updateSyncBackendFields,
    hydrateSyncForm,
    readSyncForm,
    buildWebdavAuthHeader,
    buildSnapshotOpsFromLibrary,
    runSyncDryRun,
    pushSyncSnapshot,
    pullSyncPeers,
  };
}
