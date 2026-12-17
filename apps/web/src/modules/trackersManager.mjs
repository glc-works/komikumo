import {
  AniListTrackerClient,
  MyAnimeListTrackerClient,
  KitsuTrackerClient,
  MangaUpdatesTrackerClient,
  TRACKER_ID_ANILIST,
  TRACKER_ID_MAL,
  TRACKER_ID_KITSU,
  TRACKER_ID_MANGA_UPDATES,
  TRACKER_STATUS,
  formatTrackerStatusLabel,
} from "../../../../packages/core-ts/src/index.mjs";
import {
  loadProfileTrackerAuth,
  saveProfileTrackerAuth,
  loadProfileTracks,
  saveProfileTracks,
} from "../store.mjs";
import { escapeHtml, getRuntimeHttpFetch } from "./runtime.mjs";

const TRACKER_NAMES = {
  1: "MyAnimeList",
  2: "AniList",
  3: "Kitsu",
  4: "Shikimori",
  5: "Bangumi",
  6: "Komga",
  7: "MangaUpdates",
  8: "Kavita",
  9: "Suwayomi",
};

const SERVICE_META = {
  anilist: { label: "AniList", trackerId: TRACKER_ID_ANILIST },
  mal: { label: "MyAnimeList", trackerId: TRACKER_ID_MAL },
  kitsu: { label: "Kitsu", trackerId: TRACKER_ID_KITSU },
  mangaupdates: { label: "MangaUpdates", trackerId: TRACKER_ID_MANGA_UPDATES },
};

export function createTrackersManager(ctx) {
  const { $, showToast, getActiveProfile, getLibrary, setLibrary, renderLibrary, renderHome } = ctx;

  function getAuth(profileId = getActiveProfile().profileId) {
    return loadProfileTrackerAuth(profileId);
  }

  function makeClient(trackerId, profileId = getActiveProfile().profileId) {
    const auth = getAuth(profileId);
    const httpFetch = getRuntimeHttpFetch();
    if (Number(trackerId) === TRACKER_ID_ANILIST) {
      return new AniListTrackerClient({
        accessToken: auth?.anilist?.token || "",
        httpFetch,
      });
    }
    if (Number(trackerId) === TRACKER_ID_MAL) {
      return new MyAnimeListTrackerClient({
        accessToken: auth?.mal?.token || "",
        httpFetch,
      });
    }
    if (Number(trackerId) === TRACKER_ID_KITSU) {
      return new KitsuTrackerClient({
        accessToken: auth?.kitsu?.token || "",
        userId: auth?.kitsu?.userId || null,
        httpFetch,
      });
    }
    if (Number(trackerId) === TRACKER_ID_MANGA_UPDATES) {
      return new MangaUpdatesTrackerClient({
        accessToken: auth?.mangaupdates?.token || "",
        httpFetch,
      });
    }
    return null;
  }

  function renderTrackerIntegrationsPanel() {
    const profileId = getActiveProfile().profileId;
    const auth = getAuth(profileId);
    let count = 0;

    for (const [key, meta] of Object.entries(SERVICE_META)) {
      const has = Boolean(auth?.[key]?.token);
      if (has) count += 1;
      const statusEl = $(`tracker-${key}-status`);
      if (statusEl) {
        statusEl.textContent = has
          ? `Connected as ${auth[key].username || `${meta.label} user`}`
          : "Not connected";
      }
      const discBtn = $(`btn-tracker-${key}-disconnect`);
      if (discBtn) discBtn.hidden = !has;
      const importBtn = $(`btn-tracker-${key}-import`);
      if (importBtn) importBtn.hidden = !has;
    }

    if ($("tracker-connected-count")) {
      $("tracker-connected-count").textContent = `${count} connected`;
    }
  }

  async function connectTracker(serviceKey) {
    const meta = SERVICE_META[serviceKey];
    if (!meta) return;
    const profileId = getActiveProfile().profileId;
    const inputEl = $(`tracker-${serviceKey}-token`);
    const token = String(inputEl?.value || "").trim();
    if (!token) {
      showToast(`Paste your ${meta.label} access token first.`);
      return;
    }
    const httpFetch = getRuntimeHttpFetch();
    const client =
      serviceKey === "anilist"
        ? new AniListTrackerClient({ accessToken: token, httpFetch })
        : serviceKey === "mal"
          ? new MyAnimeListTrackerClient({ accessToken: token, httpFetch })
          : serviceKey === "kitsu"
            ? new KitsuTrackerClient({ accessToken: token, httpFetch })
            : new MangaUpdatesTrackerClient({ accessToken: token, httpFetch });
    try {
      const viewer = await client.getViewer();
      const auth = getAuth(profileId);
      auth[serviceKey] = {
        token,
        userId: viewer.id,
        username: viewer.username,
        connectedAtMs: Date.now(),
      };
      saveProfileTrackerAuth(profileId, auth);
      if (inputEl) inputEl.value = "";
      renderTrackerIntegrationsPanel();
      showToast(`Connected ${meta.label} (${viewer.username})`);
    } catch (err) {
      showToast(`Tracker connect failed: ${err.message}`);
    }
  }

  function disconnectTracker(serviceKey) {
    const meta = SERVICE_META[serviceKey];
    if (!meta) return;
    const profileId = getActiveProfile().profileId;
    const auth = getAuth(profileId);
    delete auth[serviceKey];
    saveProfileTrackerAuth(profileId, auth);
    renderTrackerIntegrationsPanel();
    showToast(`Disconnected ${meta.label}`);
  }

  async function importUserListFromTracker(serviceKey) {
    const meta = SERVICE_META[serviceKey];
    if (!meta || (serviceKey !== "anilist" && serviceKey !== "mal")) return;
    const profileId = getActiveProfile().profileId;
    const auth = getAuth(profileId);
    if (!auth?.[serviceKey]?.token) {
      showToast(`Connect ${meta.label} first to import your reading list.`);
      return;
    }
    const client = makeClient(meta.trackerId, profileId);
    if (!client?.fetchUserMangaList) return;
    showToast(`Importing ${meta.label} manga list…`);
    try {
      const entries =
        serviceKey === "anilist"
          ? await client.fetchUserMangaList({ userId: auth.anilist.userId || null })
          : await client.fetchUserMangaList(300);
      if (!entries.length) {
        showToast(`No manga entries found in your ${meta.label} list.`);
        return;
      }

      const works = [...getLibrary()];
      const byExt = new Map();
      const byTitle = new Map();
      for (const w of works) {
        const ext = w.externalIds || {};
        if (ext.anilist) byExt.set(`anilist:${ext.anilist}`, w);
        if (ext.mal) byExt.set(`mal:${ext.mal}`, w);
        const norm = String(w.canonicalTitle || "").trim().toLowerCase();
        if (norm) byTitle.set(norm, w);
      }

      let addedWorks = 0;
      let linkedTracks = 0;
      const now = Date.now();
      for (const item of entries) {
        const extKey = serviceKey === "anilist" ? `anilist:${item.remoteId}` : `mal:${item.remoteId}`;
        const malKey = item.malId ? `mal:${item.malId}` : null;
        const normTitle = String(item.title || "").trim().toLowerCase();
        let target = byExt.get(extKey) || (malKey && byExt.get(malKey)) || byTitle.get(normTitle) || null;
        if (!target) {
          const workId = `tr_${serviceKey}_${item.remoteId}`;
          target = {
            workId,
            canonicalTitle: item.title,
            coverUrl: item.coverUrl || "",
            canonicalTags: Array.isArray(item.genres) ? item.genres.slice(0, 8) : [],
            categories: ["Imported"],
            publicationStatus: item.publicationStatus || undefined,
            externalIds: {
              anilist: serviceKey === "anilist" ? item.remoteId : undefined,
              mal: item.malId || (serviceKey === "mal" ? item.remoteId : undefined),
            },
            sourceBindings: [],
            updatedAtMs: now,
          };
          works.push(target);
          byExt.set(extKey, target);
          if (malKey) byExt.set(malKey, target);
          if (normTitle) byTitle.set(normTitle, target);
          addedWorks += 1;
        } else {
          target.externalIds = {
            ...(target.externalIds || {}),
            ...(serviceKey === "anilist" ? { anilist: item.remoteId } : {}),
            ...(item.malId ? { mal: item.malId } : {}),
          };
          if (!target.coverUrl && item.coverUrl) target.coverUrl = item.coverUrl;
        }
        upsertLocalTrack(profileId, target, item);
        linkedTracks += 1;
      }

      if (addedWorks > 0 && setLibrary) {
        setLibrary(works);
        renderLibrary?.();
        renderHome?.();
      }
      ctx.sync?.scheduleAutoPush?.(`tracker_import_${serviceKey}`);
      showToast(`Imported ${entries.length} titles from ${meta.label} (${addedWorks} added, ${linkedTracks} linked)`);
    } catch (err) {
      showToast(`${meta.label} list import failed: ${err.message}`);
    }
  }

  function buildTrackKey(work, trackerId, remoteId) {
    const primary = (work.sourceBindings || [])[0] || {};
    const mSource = Number(primary.sourceId) || 0;
    const mUrl = String(primary.url || `/work/${work.workId}`);
    return `${mSource}|${mUrl}|${Number(trackerId)}|${Number(remoteId) || 0}`;
  }

  function upsertLocalTrack(profileId, work, trackData) {
    const primary = (work.sourceBindings || [])[0] || {};
    const tracks = loadProfileTracks(profileId);
    const key = trackData._trackKey || buildTrackKey(work, trackData.trackerId, trackData.remoteId);
    const prev = tracks[key] || {};
    tracks[key] = {
      ...prev,
      trackerId: Number(trackData.trackerId),
      remoteId: Number(trackData.remoteId) || 0,
      workId: work.workId,
      manga: prev.manga || {
        source: Number(primary.sourceId) || 0,
        url: String(primary.url || `/work/${work.workId}`),
      },
      title: String(trackData.title || prev.title || work.canonicalTitle || ""),
      lastChapterRead: Number(trackData.lastChapterRead ?? prev.lastChapterRead ?? 0) || 0,
      totalChapters: Number(trackData.totalChapters ?? prev.totalChapters ?? 0) || 0,
      status: Number(trackData.status ?? prev.status ?? TRACKER_STATUS.READING) || TRACKER_STATUS.READING,
      score: Number(trackData.score ?? prev.score ?? 0) || 0,
      remoteUrl: String(trackData.remoteUrl || prev.remoteUrl || ""),
      deleted: false,
      updatedAtMs: Date.now(),
    };
    saveProfileTracks(profileId, tracks);
    ctx.sync?.scheduleAutoPush?.("track_upsert");
    return { key, record: tracks[key] };
  }

  async function pushTrackUpdate(profileId, work, key, updates) {
    const tracks = loadProfileTracks(profileId);
    const existing = tracks[key];
    if (!existing) return;
    const merged = {
      ...existing,
      ...updates,
      _trackKey: key,
    };
    const client = makeClient(merged.trackerId, profileId);
    const hasToken = Boolean(client?.accessToken);
    if (hasToken && Number(merged.remoteId) > 0) {
      try {
        const remote = await client.updateProgress({
          remoteId: merged.remoteId,
          lastChapterRead: merged.lastChapterRead,
          status: merged.status,
          score: merged.score,
        });
        merged.lastChapterRead = remote.lastChapterRead;
        merged.status = remote.status;
        merged.score = remote.score;
        upsertLocalTrack(profileId, work, merged);
        showToast(
          `Synced ${TRACKER_NAMES[merged.trackerId] || "Tracker"} → Ch. ${merged.lastChapterRead}`,
        );
        return;
      } catch (err) {
        upsertLocalTrack(profileId, work, merged);
        showToast(`Saved locally (${TRACKER_NAMES[merged.trackerId]} push failed: ${err.message})`);
        return;
      }
    }
    upsertLocalTrack(profileId, work, merged);
    showToast(`Updated ${TRACKER_NAMES[merged.trackerId] || "Tracker"} & queued for Mihon Sync`);
  }

  function removeLocalTrack(profileId, key) {
    const tracks = loadProfileTracks(profileId);
    if (!tracks[key]) return;
    tracks[key] = {
      ...tracks[key],
      deleted: true,
      updatedAtMs: Date.now(),
    };
    saveProfileTracks(profileId, tracks);
    ctx.sync?.scheduleAutoPush?.("track_delete");
  }

  async function autoSyncChapterProgress(workId, chapterNumber) {
    const chNum = Math.floor(Number(chapterNumber) || 0);
    if (!workId || chNum <= 0) return;
    const profileId = getActiveProfile().profileId;
    const work = getLibrary().find((w) => w.workId === workId);
    if (!work) return;
    const bindingUrls = new Set((work.sourceBindings || []).map((b) => String(b?.url || "")).filter(Boolean));
    const tracks = loadProfileTracks(profileId);
    for (const [key, tr] of Object.entries(tracks)) {
      if (!tr || tr.deleted) continue;
      const matches = tr.workId === work.workId || (tr.manga?.url && bindingUrls.has(String(tr.manga.url)));
      if (!matches) continue;
      if (chNum <= (Number(tr.lastChapterRead) || 0)) continue;
      const nextStatus =
        Number(tr.totalChapters) > 0 && chNum >= Number(tr.totalChapters)
          ? TRACKER_STATUS.COMPLETED
          : Number(tr.status) === TRACKER_STATUS.PLAN_TO_READ
            ? TRACKER_STATUS.READING
            : Number(tr.status) || TRACKER_STATUS.READING;
      await pushTrackUpdate(profileId, work, key, {
        lastChapterRead: chNum,
        status: nextStatus,
      }).catch(() => {});
    }
  }

  function renderWorkTrackersPanel(work) {
    const wrap = $("detail-trackers-wrap");
    const list = $("detail-trackers-list");
    const linkBox = $("detail-tracker-link-box");
    const resultsEl = $("detail-tracker-results");
    if (!wrap || !list) return;

    const profileId = getActiveProfile().profileId;
    const bindingUrls = new Set((work.sourceBindings || []).map((b) => String(b?.url || "")).filter(Boolean));
    const allTracks = Object.entries(loadProfileTracks(profileId) || {});
    const matching = allTracks.filter(
      ([, tr]) =>
        tr &&
        !tr.deleted &&
        (tr.workId === work.workId || (tr.manga?.url && bindingUrls.has(String(tr.manga.url)))),
    );

    if (linkBox) linkBox.hidden = true;
    if (resultsEl) resultsEl.innerHTML = "";
    if ($("detail-tracker-query")) $("detail-tracker-query").value = work.canonicalTitle || "";

    list.innerHTML = "";
    if (matching.length === 0) {
      list.innerHTML = `<div class="muted" style="font-size:12px;">Not linked to AniList or MyAnimeList yet.</div>`;
      return;
    }

    for (const [key, tr] of matching) {
      const label = TRACKER_NAMES[Number(tr.trackerId)] || `Tracker #${tr.trackerId}`;
      const chRead = Number(tr.lastChapterRead) || 0;
      const totalCh = Number(tr.totalChapters) || 0;
      const chText = totalCh > 0 ? `Ch. ${chRead} / ${totalCh}` : `Ch. ${chRead}`;
      const statusText = formatTrackerStatusLabel(tr.status);
      const scoreVal = Number(tr.score) || 0;
      const rawUrl = String(tr.remoteUrl || "").trim();
      const safeUrl = /^https:\/\//i.test(rawUrl) ? rawUrl : "";
      const row = document.createElement("div");
      row.className = "profile-item tracker-item";
      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div class="row" style="gap:6px; flex-wrap:wrap;">
            <strong style="font-size:13px;">${escapeHtml(label)}</strong>
            <span class="tag-badge">${escapeHtml(statusText)}</span>
            ${scoreVal > 0 ? `<span class="tag-badge sage">★ ${scoreVal}</span>` : ""}
          </div>
          <div class="muted" style="font-size:12px; margin-top:2px;">${escapeHtml(chText)}${tr.title ? ` · ${escapeHtml(tr.title)}` : ""}</div>
        </div>
        <div class="row" style="gap:4px; flex-shrink:0;">
          <button class="btn btn-sm" data-tr-inc="1" type="button" title="Increment chapter (+1)">+1</button>
          <button class="btn btn-sm btn-ghost" data-tr-edit="1" type="button" title="Edit chapter & score">Edit</button>
          ${safeUrl ? `<a class="btn btn-sm btn-ghost" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" title="Open on ${escapeHtml(label)}">↗</a>` : ""}
          <button class="btn btn-sm btn-ghost" data-tr-unlink="1" type="button" title="Unlink tracker" aria-label="Unlink tracker">×</button>
        </div>
      `;
      row.querySelector("[data-tr-inc]")?.addEventListener("click", async () => {
        await pushTrackUpdate(profileId, work, key, { lastChapterRead: chRead + 1 });
        renderWorkTrackersPanel(work);
      });
      row.querySelector("[data-tr-edit]")?.addEventListener("click", async () => {
        const nextChRaw = window.prompt(`Chapters read on ${label}:`, String(chRead));
        if (nextChRaw === null) return;
        const nextScoreRaw = window.prompt(`Score (0–10) on ${label}:`, String(scoreVal));
        if (nextScoreRaw === null) return;
        const parsedCh = Math.max(0, Math.floor(Number(nextChRaw) || 0));
        const parsedScore = Math.max(0, Math.min(10, Number(nextScoreRaw) || 0));
        await pushTrackUpdate(profileId, work, key, {
          lastChapterRead: parsedCh,
          score: parsedScore,
        });
        renderWorkTrackersPanel(work);
      });
      row.querySelector("[data-tr-unlink]")?.addEventListener("click", () => {
        removeLocalTrack(profileId, key);
        renderWorkTrackersPanel(work);
        showToast(`Unlinked ${label}`);
      });
      list.appendChild(row);
    }
  }

  async function searchTrackerForActiveWork() {
    const work = ctx.state?.detailWork;
    if (!work) return;
    const trackerId = Number($("detail-tracker-service")?.value || TRACKER_ID_ANILIST);
    const query = String($("detail-tracker-query")?.value || work.canonicalTitle || "").trim();
    const resultsEl = $("detail-tracker-results");
    if (!query || !resultsEl) return;

    const profileId = getActiveProfile().profileId;
    const client = makeClient(trackerId, profileId);
    if (!client) return;
    resultsEl.innerHTML = `<div class="muted" style="font-size:12px;">Searching ${TRACKER_NAMES[trackerId]}…</div>`;
    try {
      const matches = await client.searchManga(query, 6);
      resultsEl.innerHTML = "";
      if (!matches.length) {
        resultsEl.innerHTML = `<div class="muted" style="font-size:12px;">No matches found on ${TRACKER_NAMES[trackerId]}.</div>`;
        return;
      }
      for (const item of matches) {
        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:13px;">${escapeHtml(item.title)}</div>
            <div class="muted" style="font-size:11.5px;">${item.totalChapters ? `${item.totalChapters} ch` : "Ongoing"} · #${item.remoteId}</div>
          </div>
          <button class="btn btn-primary btn-sm" type="button">Link</button>
        `;
        row.querySelector("button").addEventListener("click", async () => {
          const { key } = upsertLocalTrack(profileId, work, item);
          if (client.accessToken && item.lastChapterRead === 0) {
            await pushTrackUpdate(profileId, work, key, {
              lastChapterRead: item.lastChapterRead,
              status: TRACKER_STATUS.READING,
            });
          } else {
            showToast(`Linked "${item.title}" (${TRACKER_NAMES[trackerId]})`);
          }
          renderWorkTrackersPanel(work);
        });
        resultsEl.appendChild(row);
      }
    } catch (err) {
      resultsEl.innerHTML = `<div style="color:var(--danger); font-size:12px;">${escapeHtml(err.message)}</div>`;
    }
  }

  function bindEvents() {
    for (const key of Object.keys(SERVICE_META)) {
      $(`btn-tracker-${key}-connect`)?.addEventListener("click", () => void connectTracker(key));
      $(`btn-tracker-${key}-disconnect`)?.addEventListener("click", () => disconnectTracker(key));
    }
    $("btn-tracker-anilist-import")?.addEventListener("click", () => void importUserListFromTracker("anilist"));
    $("btn-tracker-mal-import")?.addEventListener("click", () => void importUserListFromTracker("mal"));
    $("btn-detail-link-tracker")?.addEventListener("click", () => {
      const box = $("detail-tracker-link-box");
      if (!box) return;
      box.hidden = !box.hidden;
      if (!box.hidden) {
        $("detail-tracker-query")?.focus();
      }
    });
    $("btn-detail-tracker-search")?.addEventListener("click", () => void searchTrackerForActiveWork());
    $("detail-tracker-query")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void searchTrackerForActiveWork();
      }
    });
    renderTrackerIntegrationsPanel();
  }

  return {
    bindEvents,
    renderTrackerIntegrationsPanel,
    renderWorkTrackersPanel,
    autoSyncChapterProgress,
    importUserListFromTracker,
  };
}
