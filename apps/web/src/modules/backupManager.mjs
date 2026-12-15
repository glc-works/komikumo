import {
  saveAutoBackupForProfile,
  listAutoBackupsForProfile,
  loadAutoBackupRecord,
  deleteAutoBackupRecord,
} from "../cbzStore.mjs";
import { loadAutoBackupConfig, saveAutoBackupConfig } from "../store.mjs";
import { escapeHtml, triggerDownloadBytes } from "./runtime.mjs";

const INTERVAL_MS = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Manages scheduled local `.tachibk` rolling auto-backups per profile inside IndexedDB,
 * keeping private/stealth vault backups strictly isolated.
 */
export function createBackupManager(ctx) {
  const { state, $, showToast, getActiveProfile, getLibrary, handleTachibkBytes } = ctx;

  async function pruneOldBackups(profileId, maxKeep) {
    const items = await listAutoBackupsForProfile(profileId);
    if (items.length <= maxKeep) return;
    for (const stale of items.slice(maxKeep)) {
      await deleteAutoBackupRecord(stale.id).catch(() => {});
    }
  }

  async function createSnapshotNow({ reason = "manual", silent = false } = {}) {
    if (!state.bridge) {
      if (!silent) showToast("Rust WASM is still loading…");
      return null;
    }
    const profile = getActiveProfile();
    const works = getLibrary();
    if (!works.length) {
      if (!silent) showToast("Library is empty — nothing to back up yet.");
      return null;
    }
    try {
      const now = Date.now();
      const bytes = state.bridge.exportTachibkBytes(JSON.stringify(works), now);
      const stamp = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const fileName = `msync-${profile.profileId}-${stamp}.tachibk`;
      const record = await saveAutoBackupForProfile(profile.profileId, {
        fileName,
        workCount: works.length,
        bytes,
        reason,
      });
      const cfg = loadAutoBackupConfig(profile.profileId);
      saveAutoBackupConfig(profile.profileId, { ...cfg, lastBackupAtMs: now });
      await pruneOldBackups(profile.profileId, cfg.maxKeep);
      await renderAutoBackupPanel();
      if (!silent) showToast(`Saved local backup (${works.length} titles)`);
      return record;
    } catch (err) {
      if (!silent) showToast(`Auto-backup failed: ${err.message}`);
      return null;
    }
  }

  async function maybeRunScheduledBackup() {
    if (!state.bridge) return;
    const profile = getActiveProfile();
    const cfg = loadAutoBackupConfig(profile.profileId);
    if (cfg.interval === "off") return;
    const minAge = INTERVAL_MS[cfg.interval] || INTERVAL_MS.daily;
    if (Date.now() - (cfg.lastBackupAtMs || 0) < minAge) return;
    const works = getLibrary();
    if (!works.length) return;
    await createSnapshotNow({ reason: "auto", silent: true });
  }

  async function getAutoBackupCount(profileId = getActiveProfile().profileId) {
    try {
      const list = await listAutoBackupsForProfile(profileId);
      return list.length;
    } catch {
      return 0;
    }
  }

  async function renderAutoBackupPanel() {
    const profileId = getActiveProfile().profileId;
    const cfg = loadAutoBackupConfig(profileId);
    const selectEl = $("auto-backup-interval");
    if (selectEl) selectEl.value = cfg.interval;
    const listEl = $("auto-backup-list");
    if (!listEl) return;
    try {
      const items = await listAutoBackupsForProfile(profileId);
      if (!items.length) {
        listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">No local snapshots saved yet for this profile.</div>`;
        return;
      }
      listEl.innerHTML = "";
      for (const item of items) {
        const kb = Math.max(1, Math.round((item.sizeBytes || 0) / 1024));
        const when = new Date(item.savedAt || Date.now()).toLocaleString();
        const row = document.createElement("div");
        row.className = "profile-item";
        row.innerHTML = `
          <div style="min-width:0;">
            <div style="font-weight:600; font-size:13px;">${escapeHtml(item.fileName)}</div>
            <div class="muted" style="font-size:11.5px;">${item.workCount} titles · ${kb} KB · ${escapeHtml(item.reason || "auto")} · ${escapeHtml(when)}</div>
          </div>
          <div class="row" style="gap:6px; flex-wrap:nowrap;">
            <button class="btn btn-sm btn-primary" type="button" data-restore>Restore</button>
            <button class="btn btn-sm" type="button" data-download>↓</button>
            <button class="btn btn-sm btn-ghost" type="button" data-delete>✕</button>
          </div>
        `;
        row.querySelector("[data-restore]")?.addEventListener("click", async () => {
          const rec = await loadAutoBackupRecord(item.id);
          if (!rec?.bytes) {
            showToast("Backup record unavailable");
            return;
          }
          const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes);
          await handleTachibkBytes?.(bytes, item.fileName);
        });
        row.querySelector("[data-download]")?.addEventListener("click", async () => {
          const rec = await loadAutoBackupRecord(item.id);
          if (!rec?.bytes) return;
          const bytes = rec.bytes instanceof Uint8Array ? rec.bytes : new Uint8Array(rec.bytes);
          triggerDownloadBytes(bytes, item.fileName, "application/gzip");
          showToast(`Exported ${item.fileName}`);
        });
        row.querySelector("[data-delete]")?.addEventListener("click", async () => {
          await deleteAutoBackupRecord(item.id);
          await renderAutoBackupPanel();
          showToast("Deleted local backup snapshot");
        });
        listEl.appendChild(row);
      }
    } catch {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">Local IndexedDB backup unavailable in this browser context.</div>`;
    }
  }

  function wireBackupEvents() {
    $("auto-backup-interval")?.addEventListener("change", (ev) => {
      const profileId = getActiveProfile().profileId;
      const cfg = loadAutoBackupConfig(profileId);
      saveAutoBackupConfig(profileId, { ...cfg, interval: ev.target.value });
      showToast(`Auto-backup schedule: ${ev.target.value}`);
    });
    $("btn-auto-backup-now")?.addEventListener("click", () => {
      void createSnapshotNow({ reason: "manual", silent: false });
    });
  }

  return {
    createSnapshotNow,
    maybeRunScheduledBackup,
    getAutoBackupCount,
    renderAutoBackupPanel,
    wireBackupEvents,
  };
}
