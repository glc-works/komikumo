import {
  SourcePluginClient,
  matchChaptersForMigration,
} from "../../../../packages/core-ts/src/index.mjs";
import {
  loadProfileSyncedExtensionStores,
  loadProviderConfig,
  peekProfileProgress,
} from "../store.mjs";
import { getWorkProgressSummary } from "./canonicalLibrary.mjs";
import { triggerHaptic } from "./haptics.mjs";
import { rankMigrationSources } from "./migrationManager.mjs";
import {
  escapeHtml,
  invokeAndroidApkExt,
  isApkExtensionsOptedIn,
  isApkExtensionsSupported,
  setApkExtensionsOptedIn,
} from "./runtime.mjs";

const BATCH_SCAN_LIMIT = 20;

/**
 * Pure analyzer: inspects every work's sourceBindings against currently active
 * Portable Plugins, installed Android APK sources, and configured Suwayomi/Komga servers.
 */
export function analyzeMissingLibrarySources({
  works = [],
  installedPlugins = [],
  installedApkSources = [],
  providerConfig = null,
  syncedApkStores = [],
} = {}) {
  const pluginIds = new Set();
  for (const rec of installedPlugins || []) {
    const pid = String(rec?.manifest?.pluginId || rec?.pluginId || "").trim();
    if (pid) pluginIds.add(pid);
  }

  const apkSourceIds = new Set();
  for (const src of installedApkSources || []) {
    const sid = String(src?.sourceId ?? src?.id ?? "").trim();
    if (sid && sid !== "0") apkSourceIds.add(sid);
  }

  const provUrl = String(providerConfig?.baseUrl || "").trim();
  const hasServer = Boolean(provUrl && provUrl !== "http://127.0.0.1:4567");

  const missingWorks = [];
  const groupMap = new Map();

  for (const work of works || []) {
    const bindings = Array.isArray(work?.sourceBindings) ? work.sourceBindings : [];
    if (bindings.length === 0) continue;

    let hasActiveBinding = false;
    let isLocalOnly = true;
    let primaryMissing = null;

    for (const b of bindings) {
      if (!b || typeof b !== "object") continue;
      const provider = String(b.provider || "").trim().toLowerCase();
      const pluginId = String(b.pluginId || "").trim();
      const sourceIdStr = String(b.sourceId ?? "").trim();
      const sourceIdNum = Number(sourceIdStr);
      const url = String(b.url || "").trim();

      if (
        provider === "local" ||
        provider === "local_cbz" ||
        url.startsWith("/local/") ||
        (url.startsWith("/work/") && (!sourceIdNum || sourceIdNum <= 0) && !pluginId)
      ) {
        continue;
      }
      isLocalOnly = false;

      if (pluginId && pluginIds.has(pluginId)) {
        hasActiveBinding = true;
        break;
      }
      if (Number.isFinite(sourceIdNum) && sourceIdNum > 0 && apkSourceIds.has(String(Math.trunc(sourceIdNum)))) {
        hasActiveBinding = true;
        break;
      }
      if ((provider === "suwayomi" || provider === "komga") && hasServer) {
        hasActiveBinding = true;
        break;
      }

      if (!primaryMissing) {
        if (Number.isFinite(sourceIdNum) && sourceIdNum > 0) {
          const cleanSid = String(Math.trunc(sourceIdNum));
          primaryMissing = {
            key: `mihon:${cleanSid}`,
            kind: "apk",
            sourceId: cleanSid,
            pluginId: "",
            label: b.sourceName ? `${b.sourceName}` : `Mihon Source #${cleanSid.slice(-6)}`,
          };
        } else if (pluginId) {
          primaryMissing = {
            key: `msync:${pluginId}`,
            kind: "plugin",
            sourceId: "",
            pluginId,
            label: b.sourceName || pluginId,
          };
        }
      }
    }

    if (isLocalOnly || hasActiveBinding || !primaryMissing) continue;

    missingWorks.push(work);
    let grp = groupMap.get(primaryMissing.key);
    if (!grp) {
      grp = {
        ...primaryMissing,
        count: 0,
        works: [],
        sampleTitles: [],
      };
      groupMap.set(primaryMissing.key, grp);
    }
    grp.count += 1;
    grp.works.push(work);
    if (grp.sampleTitles.length < 3 && work.canonicalTitle) {
      grp.sampleTitles.push(work.canonicalTitle);
    }
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  const missingApkSourceIds = groups.filter((g) => g.kind === "apk" && g.sourceId).map((g) => g.sourceId);

  return {
    totalWorks: Array.isArray(works) ? works.length : 0,
    missingWorkCount: missingWorks.length,
    missingWorks,
    groups,
    missingApkSourceIds,
    syncedApkStoresCount: Array.isArray(syncedApkStores) ? syncedApkStores.length : 0,
  };
}

/**
 * Pure matcher: given missing numeric Mihon sourceIds and parsed APK repo catalog entries,
 * returns the minimal deduplicated set of APK extensions needed to restore those sources.
 */
export function matchMissingSourcesInApkCatalogs(missingSourceIds = [], catalogEntries = [], countBySourceId = null) {
  const wanted = new Set((missingSourceIds || []).map((id) => String(id).trim()).filter(Boolean));
  if (wanted.size === 0 || !Array.isArray(catalogEntries) || catalogEntries.length === 0) {
    return { matchedExtensions: [], unmatchedSourceIds: Array.from(wanted) };
  }

  const byPkg = new Map();
  const matchedIds = new Set();

  for (const item of catalogEntries) {
    if (!item || !item.pkg || !item.apkUrl) continue;
    const sources = Array.isArray(item.sources) ? item.sources : [];
    const hits = [];
    for (const s of sources) {
      const sid = String(s?.id ?? "").trim();
      if (sid && wanted.has(sid)) {
        hits.push({ id: sid, name: String(s?.name || item.name || sid), lang: String(s?.lang || item.lang || "all") });
        matchedIds.add(sid);
      }
    }
    if (hits.length === 0) continue;

    const existing = byPkg.get(item.pkg);
    const affectedWorkCount = hits.reduce(
      (sum, h) => sum + (countBySourceId instanceof Map ? Number(countBySourceId.get(h.id)) || 0 : 1),
      0,
    );
    if (!existing || (Number(item.code) || 0) > (Number(existing.code) || 0)) {
      byPkg.set(item.pkg, {
        pkg: item.pkg,
        name: item.name || item.pkg,
        apkUrl: item.apkUrl,
        lang: item.lang || "all",
        version: item.version || "1.0",
        code: Number(item.code) || 0,
        nsfw: Boolean(item.nsfw),
        matchedSources: hits,
        affectedWorkCount,
      });
    }
  }

  const matchedExtensions = Array.from(byPkg.values()).sort(
    (a, b) => b.affectedWorkCount - a.affectedWorkCount || a.name.localeCompare(b.name),
  );
  const unmatchedSourceIds = Array.from(wanted).filter((id) => !matchedIds.has(id));
  return { matchedExtensions, unmatchedSourceIds };
}

/**
 * Interactive Post-Sign-In Source Assistant:
 * - Path A (Android Full): 1-click import of synced APK extension repos + install ONLY needed extensions.
 * - Path B (All platforms): Batch Migration Wizard to Non-APK Portable Plugins preserving read progress.
 */
export function createSourceAssistant(ctx) {
  const {
    state,
    $,
    showToast,
    getActiveProfile,
    activeProfileAllowsNsfw,
    getLibrary,
    switchView,
  } = ctx;

  let dismissedForSession = false;
  let activeTab = isApkExtensionsSupported() ? "apk" : "migrate";
  let lastAnalysis = null;
  let matchedApkCandidates = [];
  let batchMatches = [];
  let scanCancelled = false;
  let isScanning = false;

  function computeCurrentAnalysis() {
    const profileId = getActiveProfile().profileId;
    const works = getLibrary();
    const installedPlugins = ctx.plugins?.getInstalledPluginsList?.(profileId) || [];
    const installedApkSources = ctx.apkExt?.getInstalledApkSources?.() || [];
    const providerConfig = loadProviderConfig();
    const syncedApkStores = loadProfileSyncedExtensionStores(profileId);
    lastAnalysis = analyzeMissingLibrarySources({
      works,
      installedPlugins,
      installedApkSources,
      providerConfig,
      syncedApkStores,
    });
    return lastAnalysis;
  }

  function renderMissingBanners() {
    const analysis = computeCurrentAnalysis();
    const targets = [$("home-source-assistant-banner"), $("library-source-assistant-banner")].filter(Boolean);
    if (!targets.length) return analysis;

    const shouldShow = !dismissedForSession && analysis.missingWorkCount > 0;
    for (const el of targets) {
      if (!shouldShow) {
        el.hidden = true;
        el.innerHTML = "";
        continue;
      }
      const srcCount = analysis.groups.length;
      const hasApkPath = isApkExtensionsSupported() && analysis.missingApkSourceIds.length > 0;
      const hint = hasApkPath
        ? "Install the same Mihon APK sources in 1 click, or migrate to cross-platform non-APK Portable Plugins."
        : "Migrate these titles to cross-platform non-APK Portable Plugins while keeping all read progress.";
      el.hidden = false;
      el.innerHTML = `
        <div style="min-width:0; flex:1 1 220px;">
          <div style="font-weight:700; font-size:13.5px;">
            ${analysis.missingWorkCount} ${analysis.missingWorkCount === 1 ? "title" : "titles"} from ${srcCount} ${srcCount === 1 ? "source" : "sources"} need setup
          </div>
          <div class="muted" style="font-size:12px; margin-top:2px;">${escapeHtml(hint)}</div>
        </div>
        <div class="row" style="gap:6px; flex-shrink:0;">
          <button class="btn btn-primary btn-sm" type="button" data-sa-open="1">Restore / Migrate</button>
          <button class="btn btn-ghost btn-sm" type="button" data-sa-dismiss="1" aria-label="Dismiss">×</button>
        </div>
      `;
      el.querySelector("[data-sa-open]")?.addEventListener("click", () => {
        triggerHaptic("light");
        openModal({ preferredTab: hasApkPath ? "apk" : "migrate" });
      });
      el.querySelector("[data-sa-dismiss]")?.addEventListener("click", () => {
        triggerHaptic("tick");
        dismissedForSession = true;
        for (const t of targets) {
          t.hidden = true;
          t.innerHTML = "";
        }
      });
    }
    return analysis;
  }

  function setProgress(pct, text) {
    const wrap = $("sa-progress-wrap");
    const fill = $("sa-progress-fill");
    const lbl = $("sa-progress-label");
    if (!wrap) return;
    if (pct === null) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    if (fill) fill.style.width = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    if (lbl) lbl.textContent = text || "";
  }

  function setActiveTab(tab) {
    const canApk = isApkExtensionsSupported();
    activeTab = tab === "apk" && canApk ? "apk" : "migrate";
    const tabApk = $("sa-tab-apk");
    const tabMig = $("sa-tab-migrate");
    const paneApk = $("sa-pane-apk");
    const paneMig = $("sa-pane-migrate");
    if (tabApk) {
      tabApk.hidden = !canApk;
      tabApk.setAttribute("aria-selected", String(activeTab === "apk"));
    }
    if (tabMig) {
      tabMig.setAttribute("aria-selected", String(activeTab === "migrate"));
    }
    if (paneApk) paneApk.hidden = activeTab !== "apk";
    if (paneMig) paneMig.hidden = activeTab !== "migrate";
  }

  function renderApkPane() {
    const analysis = lastAnalysis || computeCurrentAnalysis();
    const profileId = getActiveProfile().profileId;
    const syncedStores = loadProfileSyncedExtensionStores(profileId);
    const summaryEl = $("sa-apk-summary");
    const listEl = $("sa-apk-matches");
    const installBtn = $("btn-sa-apk-install");
    const scanBtn = $("btn-sa-apk-scan");

    if (summaryEl) {
      summaryEl.innerHTML = `
        <strong>${analysis.missingApkSourceIds.length} Mihon source(s)</strong> used by <strong>${analysis.missingWorkCount}</strong> library title(s).
        ${
          syncedStores.length > 0
            ? `<div class="muted" style="margin-top:3px;">Found ${syncedStores.length} synced extension repo(s) from Mihon Sync.</div>`
            : `<div class="muted" style="margin-top:3px;">Paste your Tachiyomi/Mihon <code>index.min.json</code> repo URL below to auto-match only the extensions your library uses.</div>`
        }
      `;
    }
    if (scanBtn) {
      scanBtn.textContent = isApkExtensionsOptedIn()
        ? "Scan Repos & Match My Library"
        : "Enable APK Host & Match My Library";
    }
    if (!listEl) return;
    listEl.innerHTML = "";

    if (matchedApkCandidates.length === 0) {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px; padding:8px 2px;">Tap the button above to scan your synced repos and list only the extensions needed by your library.</div>`;
      if (installBtn) installBtn.hidden = true;
      return;
    }

    for (const ext of matchedApkCandidates) {
      const row = document.createElement("label");
      row.className = "source-assistant-row matched";
      row.style.cursor = "pointer";
      const srcNames = ext.matchedSources.map((s) => s.name).join(", ");
      row.innerHTML = `
        <input type="checkbox" data-sa-apk-pkg="${escapeHtml(ext.pkg)}" checked />
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; font-size:13px;">${escapeHtml(ext.name)} <span class="tag-badge">${escapeHtml(String(ext.lang).toUpperCase())}</span> ${ext.nsfw ? `<span class="tag-badge">18+</span>` : ""}</div>
          <div class="muted" style="font-size:11.5px;">Used by <strong>${ext.affectedWorkCount}</strong> title(s) · ${escapeHtml(srcNames)}</div>
        </div>
        <span class="tag-badge accent">v${escapeHtml(ext.version)}</span>
      `;
      listEl.appendChild(row);
    }

    const updateInstallCount = () => {
      if (!installBtn) return;
      const checked = listEl.querySelectorAll("input[data-sa-apk-pkg]:checked").length;
      installBtn.hidden = checked === 0;
      installBtn.textContent = `Install Selected (${checked})`;
    };
    listEl.querySelectorAll("input[data-sa-apk-pkg]").forEach((cb) => {
      cb.addEventListener("change", () => {
        triggerHaptic("tick");
        updateInstallCount();
      });
    });
    updateInstallCount();
  }

  async function scanApkReposForMissingSources({ extraRepoUrl = "" } = {}) {
    if (!isApkExtensionsSupported()) return;
    const analysis = computeCurrentAnalysis();
    const profileId = getActiveProfile().profileId;
    const syncedStores = loadProfileSyncedExtensionStores(profileId);

    if (!isApkExtensionsOptedIn()) {
      setApkExtensionsOptedIn(true);
      ctx.apkExt?.renderPanelVisibility?.();
    }

    setProgress(12, "Connecting to APK extension host…");
    try {
      const repoUrls = new Set();
      for (const s of syncedStores) {
        if (s?.url) repoUrls.add(String(s.url).trim());
      }
      if (extraRepoUrl.trim()) {
        repoUrls.add(extraRepoUrl.trim());
      }

      // Import synced/extra repos into native APK host & collect all saved repos
      let activeRepos = [];
      try {
        const listRes = await invokeAndroidApkExt("listInstalled", {});
        if (Array.isArray(listRes?.repos)) {
          for (const r of listRes.repos) repoUrls.add(String(r).trim());
        }
      } catch {
        // ignore
      }

      for (const url of repoUrls) {
        if (!url) continue;
        try {
          const addRes = await invokeAndroidApkExt("addRepo", { url });
          if (Array.isArray(addRes?.repos)) activeRepos = addRes.repos;
        } catch {
          // keep trying remaining repos
        }
      }
      const reposToFetch = activeRepos.length > 0 ? activeRepos : Array.from(repoUrls);
      if (reposToFetch.length === 0) {
        setProgress(null);
        showToast("Paste a Tachiyomi/Mihon index.min.json repo URL first.");
        return;
      }

      const allowNsfw = activeProfileAllowsNsfw();
      const allCatalogItems = [];
      for (let i = 0; i < reposToFetch.length; i += 1) {
        const url = reposToFetch[i];
        setProgress(20 + ((i + 1) / reposToFetch.length) * 65, `Scanning repo ${i + 1} / ${reposToFetch.length}…`);
        try {
          const catRes = await invokeAndroidApkExt("fetchRepoCatalog", { url });
          const items = Array.isArray(catRes?.items) ? catRes.items : [];
          for (const item of items) {
            if (!item.nsfw || allowNsfw) allCatalogItems.push(item);
          }
        } catch {
          // continue other repos
        }
      }

      const countBySourceId = new Map();
      for (const g of analysis.groups) {
        if (g.kind === "apk" && g.sourceId) countBySourceId.set(g.sourceId, g.count);
      }

      const { matchedExtensions, unmatchedSourceIds } = matchMissingSourcesInApkCatalogs(
        analysis.missingApkSourceIds,
        allCatalogItems,
        countBySourceId,
      );
      matchedApkCandidates = matchedExtensions;
      setProgress(null);
      renderApkPane();
      if (matchedExtensions.length > 0) {
        triggerHaptic("confirm");
        showToast(`Matched ${matchedExtensions.length} extension(s) for your library`);
      } else {
        triggerHaptic("reject");
        showToast(
          unmatchedSourceIds.length > 0
            ? "No matching APK extensions found in those repos — try Migrating to Non-APK."
            : "All library sources are already installed!",
        );
      }
    } catch (err) {
      setProgress(null);
      triggerHaptic("reject");
      showToast(`Scan failed: ${err.message}`);
    }
  }

  async function installSelectedApkCandidates() {
    const listEl = $("sa-apk-matches");
    const installBtn = $("btn-sa-apk-install");
    if (!listEl) return;
    const selectedPkgs = new Set(
      Array.from(listEl.querySelectorAll("input[data-sa-apk-pkg]:checked")).map((el) => el.dataset.saApkPkg),
    );
    const queue = matchedApkCandidates.filter((c) => selectedPkgs.has(c.pkg));
    if (queue.length === 0) return;

    if (installBtn) installBtn.disabled = true;
    let installedOk = 0;
    try {
      for (let i = 0; i < queue.length; i += 1) {
        const ext = queue[i];
        setProgress(
          Math.round(((i + 0.5) / queue.length) * 100),
          `Installing ${ext.name} (${i + 1} / ${queue.length})…`,
        );
        try {
          await invokeAndroidApkExt("installFromRepo", {
            apkUrl: ext.apkUrl,
            pkgName: ext.pkg,
            name: ext.name,
            versionName: ext.version,
            nsfw: Boolean(ext.nsfw),
          });
          installedOk += 1;
        } catch {
          // continue installing remaining extensions
        }
      }
      setProgress(100, "Refreshing installed sources…");
      await ctx.apkExt?.refreshInstalled?.(true);
      setProgress(null);
      matchedApkCandidates = [];
      const updated = renderMissingBanners();
      renderApkPane();
      renderMigratePane();
      triggerHaptic(installedOk > 0 ? "confirm" : "reject");
      showToast(
        installedOk > 0
          ? `Installed ${installedOk} source extension(s)!`
          : "Could not install selected extensions.",
      );
      if (updated.missingWorkCount === 0) {
        $("modal-source-assistant")?.classList.remove("open");
      }
    } finally {
      if (installBtn) installBtn.disabled = false;
    }
  }

  function renderMigratePane({ preselectGroupKey = "" } = {}) {
    const analysis = lastAnalysis || computeCurrentAnalysis();
    const profileId = getActiveProfile().profileId;
    const allowNsfw = activeProfileAllowsNsfw();
    const installedPlugins = (ctx.plugins?.getInstalledPluginsList?.(profileId) || []).filter(
      (rec) => !rec?.manifest?.nsfw || allowNsfw,
    );

    const groupSelect = $("sa-migrate-group");
    const targetSelect = $("sa-migrate-target-plugin");
    const noPluginBox = $("sa-migrate-no-plugins");
    const controlsWrap = $("sa-migrate-controls");
    const resultsEl = $("sa-migrate-results");
    const applyBtn = $("btn-sa-migrate-apply");

    if (groupSelect) {
      const prev = preselectGroupKey || groupSelect.value;
      groupSelect.innerHTML = "";
      const allOpt = document.createElement("option");
      allOpt.value = "__all__";
      allOpt.textContent = `All missing titles (${analysis.missingWorkCount})`;
      groupSelect.appendChild(allOpt);
      for (const g of analysis.groups) {
        const opt = document.createElement("option");
        opt.value = g.key;
        opt.textContent = `${g.label} (${g.count} ${g.count === 1 ? "title" : "titles"})`;
        groupSelect.appendChild(opt);
      }
      if (prev && Array.from(groupSelect.options).some((o) => o.value === prev)) {
        groupSelect.value = prev;
      }
    }

    if (noPluginBox) noPluginBox.hidden = installedPlugins.length > 0;
    if (controlsWrap) controlsWrap.hidden = installedPlugins.length === 0;

    if (targetSelect) {
      const prevTarget = targetSelect.value;
      targetSelect.innerHTML = "";
      const autoOpt = document.createElement("option");
      autoOpt.value = "__auto__";
      autoOpt.textContent = `Auto-pick best across all ${installedPlugins.length} Portable Plugin(s)`;
      targetSelect.appendChild(autoOpt);
      for (const rec of installedPlugins) {
        const pid = rec.manifest?.pluginId || rec.pluginId;
        const opt = document.createElement("option");
        opt.value = pid;
        opt.textContent = `${rec.manifest?.name || pid} (${String(rec.manifest?.lang || "all").toUpperCase()})`;
        targetSelect.appendChild(opt);
      }
      if (prevTarget && Array.from(targetSelect.options).some((o) => o.value === prevTarget)) {
        targetSelect.value = prevTarget;
      }
    }

    if (!resultsEl) return;
    resultsEl.innerHTML = "";
    if (batchMatches.length === 0) {
      resultsEl.innerHTML = `<div class="muted" style="font-size:12.5px; padding:8px 2px;">Tap <strong>Scan &amp; Match Titles</strong> to preview non-APK matches and chapter transfer counts before migrating.</div>`;
      if (applyBtn) applyBtn.hidden = true;
      return;
    }

    for (let i = 0; i < batchMatches.length; i += 1) {
      const m = batchMatches[i];
      const row = document.createElement("label");
      row.className = "source-assistant-row matched";
      row.style.cursor = "pointer";
      row.innerHTML = `
        <input type="checkbox" data-sa-mig-idx="${i}" checked />
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; font-size:13px;">${escapeHtml(m.work.canonicalTitle)}</div>
          <div class="muted" style="font-size:11.5px;">
            → <strong>${escapeHtml(m.candidate.sourceLabel)}</strong> · ${escapeHtml(m.candidate.title)}
          </div>
          <div class="muted" style="font-size:11px; margin-top:2px;">
            ${m.chapters.length} ch. available · <strong>${m.matchReport.matchedReadCount}</strong> read ch. preserved
          </div>
        </div>
      `;
      resultsEl.appendChild(row);
    }

    const updateApplyCount = () => {
      if (!applyBtn) return;
      const checked = resultsEl.querySelectorAll("input[data-sa-mig-idx]:checked").length;
      applyBtn.hidden = checked === 0;
      applyBtn.textContent = `Migrate Selected (${checked})`;
    };
    resultsEl.querySelectorAll("input[data-sa-mig-idx]").forEach((cb) => {
      cb.addEventListener("change", () => {
        triggerHaptic("tick");
        updateApplyCount();
      });
    });
    updateApplyCount();
  }

  async function runBatchMigrationScan() {
    if (isScanning) {
      scanCancelled = true;
      return;
    }
    const analysis = lastAnalysis || computeCurrentAnalysis();
    const profileId = getActiveProfile().profileId;
    const allowNsfw = activeProfileAllowsNsfw();
    const allPlugins = (ctx.plugins?.getInstalledPluginsList?.(profileId) || []).filter(
      (rec) => !rec?.manifest?.nsfw || allowNsfw,
    );
    if (allPlugins.length === 0) {
      showToast("Install at least one Portable Plugin in Browse first.");
      return;
    }

    const groupKey = $("sa-migrate-group")?.value || "__all__";
    const targetPluginId = $("sa-migrate-target-plugin")?.value || "__auto__";
    const groupWorks =
      groupKey === "__all__"
        ? analysis.missingWorks
        : analysis.groups.find((g) => g.key === groupKey)?.works || [];
    const batch = groupWorks.slice(0, BATCH_SCAN_LIMIT);
    if (batch.length === 0) {
      showToast("No missing titles in the selected group.");
      return;
    }

    const scanBtn = $("btn-sa-migrate-scan");
    isScanning = true;
    scanCancelled = false;
    batchMatches = [];
    if (scanBtn) scanBtn.textContent = "Stop Scan";

    const progressMap = peekProfileProgress(profileId);
    const preferredPlugins =
      targetPluginId === "__auto__"
        ? allPlugins
        : allPlugins.filter((rec) => (rec.manifest?.pluginId || rec.pluginId) === targetPluginId);

    try {
      for (let i = 0; i < batch.length; i += 1) {
        if (scanCancelled) break;
        const work = batch[i];
        setProgress(
          Math.round(((i + 0.5) / batch.length) * 100),
          `Matching "${work.canonicalTitle}" (${i + 1} / ${batch.length})…`,
        );

        const ranked = rankMigrationSources(preferredPlugins, [], []).plugins.slice(0, 3);
        let best = null;
        const normTarget = String(work.canonicalTitle || "").toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, " ").trim();

        for (const rec of ranked) {
          if (scanCancelled) break;
          try {
            const client = new SourcePluginClient({
              bridge: state.bridge,
              httpFetch: ctx.plugins.getPluginFetchFor(rec),
            });
            const res = await client.search({
              bundle: rec.bundle,
              allowNsfw,
              query: work.canonicalTitle,
              page: 1,
            });
            const items = Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
            if (!items.length) continue;

            // Pick best title match (exact normalized match first, else top result)
            const chosen =
              items.find(
                (it) =>
                  String(it.title || "").toLowerCase().replace(/[^a-z0-9\p{L}]+/gu, " ").trim() === normTarget,
              ) || items[0];

            const mangaId = String(chosen.id || chosen.mangaId || chosen.url || "");
            const chapters = await client.chapters({
              bundle: rec.bundle,
              allowNsfw,
              mangaId,
            });
            if (!Array.isArray(chapters) || chapters.length === 0) continue;

            const oldSummary = getWorkProgressSummary(work, progressMap);
            const matchReport = matchChaptersForMigration(oldSummary.chapters, chapters);
            best = {
              work,
              candidate: {
                provider: "msync_plugin",
                sourceLabel: rec.manifest?.name || rec.pluginId,
                pluginId: rec.manifest?.pluginId || rec.pluginId,
                pluginRecord: rec,
                mangaId,
                url: String(chosen.url || chosen.id || ""),
                title: String(chosen.title || work.canonicalTitle),
                coverUrl: chosen.coverUrl || chosen.thumbnailUrl || "",
              },
              chapters,
              matchReport,
            };
            break;
          } catch {
            // try next plugin
          }
        }

        if (best) {
          batchMatches.push(best);
          renderMigratePane();
        }
      }
      setProgress(null);
      renderMigratePane();
      triggerHaptic(batchMatches.length > 0 ? "confirm" : "reject");
      const extraNote =
        groupWorks.length > BATCH_SCAN_LIMIT
          ? ` (scanned first ${BATCH_SCAN_LIMIT} of ${groupWorks.length})`
          : "";
      showToast(
        batchMatches.length > 0
          ? `Found ${batchMatches.length} non-APK match(es)${extraNote}`
          : `No matches found in selected Portable Plugin(s)${extraNote}`,
      );
    } finally {
      isScanning = false;
      if (scanBtn) scanBtn.textContent = "Scan & Match Titles";
    }
  }

  async function applySelectedBatchMigrations() {
    const resultsEl = $("sa-migrate-results");
    const applyBtn = $("btn-sa-migrate-apply");
    if (!resultsEl || !ctx.migration?.executeMigration) return;

    const indices = Array.from(resultsEl.querySelectorAll("input[data-sa-mig-idx]:checked"))
      .map((el) => Number(el.dataset.saMigIdx))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < batchMatches.length);
    if (indices.length === 0) return;

    if (applyBtn) applyBtn.disabled = true;
    let migrated = 0;
    try {
      for (let i = 0; i < indices.length; i += 1) {
        const entry = batchMatches[indices[i]];
        setProgress(
          Math.round(((i + 1) / indices.length) * 100),
          `Migrating "${entry.work.canonicalTitle}" (${i + 1} / ${indices.length})…`,
        );
        try {
          await ctx.migration.executeMigration(entry.work, entry.candidate, entry.chapters, entry.matchReport, {
            silent: true,
          });
          migrated += 1;
        } catch {
          // continue remaining titles
        }
      }
      setProgress(null);
      batchMatches = [];
      const updated = renderMissingBanners();
      renderMigratePane();
      if (state.activeView === "library") ctx.renderLibrary?.();
      else state.libraryDirty = true;
      if (state.activeView === "home") ctx.renderHome?.();
      triggerHaptic(migrated > 0 ? "confirm" : "reject");
      showToast(`Migrated ${migrated} title(s) to Non-APK Portable Plugins!`);
      if (updated.missingWorkCount === 0) {
        $("modal-source-assistant")?.classList.remove("open");
      }
    } finally {
      if (applyBtn) applyBtn.disabled = false;
    }
  }

  function openModal({ preferredTab = null, groupKey = "", autoScanApk = false } = {}) {
    const modal = $("modal-source-assistant");
    if (!modal) return;
    computeCurrentAnalysis();
    setProgress(null);
    setActiveTab(preferredTab || (isApkExtensionsSupported() ? "apk" : "migrate"));
    renderApkPane();
    renderMigratePane({ preselectGroupKey: groupKey });
    modal.classList.add("open");
    if (autoScanApk && activeTab === "apk" && isApkExtensionsSupported()) {
      void scanApkReposForMissingSources();
    }
  }

  function bindEvents() {
    const modal = $("modal-source-assistant");
    $("btn-close-source-assistant")?.addEventListener("click", () => {
      scanCancelled = true;
      modal?.classList.remove("open");
    });
    modal?.addEventListener("click", (ev) => {
      if (ev.target === modal) {
        scanCancelled = true;
        modal.classList.remove("open");
      }
    });
    $("sa-tab-apk")?.addEventListener("click", () => {
      triggerHaptic("tick");
      setActiveTab("apk");
      renderApkPane();
    });
    $("sa-tab-migrate")?.addEventListener("click", () => {
      triggerHaptic("tick");
      setActiveTab("migrate");
      renderMigratePane();
    });
    $("btn-sa-apk-scan")?.addEventListener("click", () => {
      triggerHaptic("light");
      const extraUrl = $("sa-apk-extra-repo")?.value || "";
      void scanApkReposForMissingSources({ extraRepoUrl: extraUrl });
    });
    $("btn-sa-apk-install")?.addEventListener("click", () => {
      triggerHaptic("light");
      void installSelectedApkCandidates();
    });
    $("btn-sa-migrate-scan")?.addEventListener("click", () => {
      triggerHaptic("light");
      void runBatchMigrationScan();
    });
    $("btn-sa-migrate-apply")?.addEventListener("click", () => {
      triggerHaptic("light");
      void applySelectedBatchMigrations();
    });
    $("btn-sa-open-browse-plugins")?.addEventListener("click", () => {
      triggerHaptic("light");
      modal?.classList.remove("open");
      switchView("browse");
    });
  }

  function isWorkMissingActiveSource(work) {
    if (!work) return false;
    const analysis = lastAnalysis || computeCurrentAnalysis();
    return analysis.missingWorks.some((w) => w.workId === work.workId);
  }

  return {
    bindEvents,
    computeCurrentAnalysis,
    renderMissingBanners,
    openModal,
    isWorkMissingActiveSource,
  };
}
