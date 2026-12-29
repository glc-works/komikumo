import {
  base64ToBytes,
  escapeHtml,
  invokeAndroidApkExt,
  isAndroidCloudflareSolverSupported,
  isApkExtensionsOptedIn,
  isApkExtensionsSupported,
  openAndroidCloudflareSolver,
  sanitizeSafeImageUrl,
  setApkExtensionsOptedIn,
} from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";
import { triggerHaptic } from "./haptics.mjs";

/**
 * Pure detector: compares installed private APK extensions (`!ext.isShared`) against
 * fetched repo catalog entries by `versionCode` (`catalog.code > installed.versionCode`).
 */
export function findAvailableApkExtensionUpdates(installedExtensions = [], catalogEntries = []) {
  const bestByPkg = new Map();
  for (const item of catalogEntries || []) {
    if (!item?.pkg || !item?.apkUrl) continue;
    const prev = bestByPkg.get(item.pkg);
    if (!prev || (Number(item.code) || 0) > (Number(prev.code) || 0)) {
      bestByPkg.set(item.pkg, item);
    }
  }

  const updates = [];
  for (const ext of installedExtensions || []) {
    if (!ext?.pkgName || ext.isShared) continue;
    const remote = bestByPkg.get(ext.pkgName);
    if (!remote) continue;
    const localCode = Number(ext.versionCode) || 0;
    const remoteCode = Number(remote.code) || 0;
    if (remoteCode > localCode) {
      updates.push({
        pkg: ext.pkgName,
        name: remote.name || ext.name || ext.pkgName,
        currentVersion: ext.versionName || String(localCode),
        currentCode: localCode,
        latestVersion: remote.version || String(remoteCode),
        latestCode: remoteCode,
        apkUrl: remote.apkUrl,
        nsfw: Boolean(remote.nsfw),
      });
    }
  }
  return updates.sort((a, b) => a.name.localeCompare(b.name));
}

export function createApkExtensionsManager(ctx) {
  const {
    $,
    showToast,
    getActiveProfile,
    upsertWorkWithCanonicalMatch,
    openWorkDetail,
    renderLibrary,
  } = ctx;

  let installedExtensions = [];
  let installedSources = [];
  let savedRepos = [];
  let catalogItems = [];
  let availableApkUpdates = [];
  let activeFeedMode = "popular";

  function activeProfileAllowsNsfw() {
    const profile = getActiveProfile?.();
    if (!profile) return false;
    return profile.contentPolicy?.allowNsfw === true || profile.allowNsfw === true;
  }

  async function fetchApkChapters(sourceId, mangaUrl, title = "") {
    const res = await invokeAndroidApkExt("chapters", {
      sourceId: String(sourceId),
      mangaUrl: String(mangaUrl),
      title: String(title || ""),
    });
    const list = Array.isArray(res?.chapters) ? res.chapters : [];
    return list.map((ch, idx) => ({
      id: ch.url,
      url: ch.url,
      name: ch.name || `Chapter ${idx + 1}`,
      chapterNumber:
        typeof ch.chapterNumber === "number" && Number.isFinite(ch.chapterNumber) && ch.chapterNumber >= 0
          ? ch.chapterNumber
          : null,
      scanlator: ch.scanlator || "",
      dateUpload: ch.dateUpload || 0,
      sourceId: String(sourceId),
    }));
  }

  async function fetchApkPages(sourceId, chapterUrl, chapterName = "") {
    const res = await invokeAndroidApkExt("pages", {
      sourceId: String(sourceId),
      chapterUrl: String(chapterUrl),
      chapterName: String(chapterName || ""),
    });
    const pages = Array.isArray(res?.pages) ? res.pages : [];
    const pageUrls = pages.map((p) => p?.imageUrl || p?.url).filter(Boolean);
    return { pageUrls, sourceId: String(sourceId) };
  }

  async function fetchApkImageBlob(sourceId, imageUrl) {
    const res = await invokeAndroidApkExt("fetchImage", {
      sourceId: String(sourceId),
      imageUrl: String(imageUrl),
    });
    const bytes = base64ToBytes(res.bodyBase64 || "");
    return new Blob([bytes], { type: res.contentType || "image/jpeg" });
  }

  function renderPanelVisibility() {
    const panel = $("apk-ext-panel");
    if (!panel) return;
    if (!isApkExtensionsSupported()) {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const optedIn = isApkExtensionsOptedIn();
    const toggle = $("apk-ext-optin-toggle");
    if (toggle) toggle.checked = optedIn;
    const body = $("apk-ext-body");
    if (body) body.hidden = !optedIn;
  }

  function renderReposList() {
    const listEl = $("apk-ext-repos-list");
    if (!listEl) return;
    listEl.innerHTML = "";
    if (!savedRepos.length) {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">No APK extension repos added yet. Paste a Tachiyomi/Mihon <code>index.min.json</code> URL above.</div>`;
      return;
    }
    for (const repoUrl of savedRepos) {
      const row = document.createElement("div");
      row.className = "profile-item";
      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div class="mono" style="font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(repoUrl)}</div>
        </div>
        <div class="row" style="gap:6px; flex-shrink:0;">
          <button class="btn btn-sm" type="button" data-apk-repo-load="1">Browse Repo</button>
          <button class="btn btn-sm btn-ghost" type="button" data-apk-repo-del="1">Remove</button>
        </div>
      `;
      row.querySelector("[data-apk-repo-load]").addEventListener("click", () => {
        void loadRepoCatalog(repoUrl);
      });
      row.querySelector("[data-apk-repo-del]").addEventListener("click", async () => {
        try {
          const res = await invokeAndroidApkExt("removeRepo", { url: repoUrl });
          savedRepos = Array.isArray(res?.repos) ? res.repos : [];
          renderReposList();
          showToast("Removed APK extension repo");
        } catch (err) {
          showToast(`Failed to remove repo: ${err.message}`);
        }
      });
      listEl.appendChild(row);
    }
  }

  function renderInstalledSources() {
    const listEl = $("apk-ext-installed-list");
    const selectEl = $("apk-ext-source-select");
    const allowNsfw = activeProfileAllowsNsfw();
    const visibleExts = installedExtensions.filter((ext) => allowNsfw || !ext.nsfw);
    const allowedPkgSet = new Set(visibleExts.map((e) => e.pkgName));
    const visibleSources = installedSources.filter((s) => allowedPkgSet.has(s.pkgName));

    if (selectEl) {
      const prev = selectEl.value;
      selectEl.innerHTML = "";
      if (!visibleSources.length) {
        const opt = document.createElement("option");
        opt.value = "";
        opt.textContent = "No APK extension installed yet";
        selectEl.appendChild(opt);
      } else {
        for (const src of visibleSources) {
          const opt = document.createElement("option");
          opt.value = src.id;
          opt.textContent = `${src.name} (${String(src.lang || "all").toUpperCase()})`;
          selectEl.appendChild(opt);
        }
        if (visibleSources.some((s) => s.id === prev)) {
          selectEl.value = prev;
        }
      }
    }

    if (!listEl) return;
    listEl.innerHTML = "";
    if (!visibleExts.length) {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">No APK extensions loaded yet. Install privately from a repo below, or Komikumo will auto-detect shared Mihon extensions already installed on this phone.</div>`;
      return;
    }

    for (const ext of visibleExts) {
      const row = document.createElement("div");
      row.className = "profile-item";
      const badge = ext.isShared ? "Shared App" : "Private";
      const configurableSrc = (ext.sources || []).find((s) => s?.isConfigurable);
      const catMatch = catalogItems.find((c) => c.pkg === ext.pkgName);
      const extIconUrl = ext.iconUrl || catMatch?.iconUrl || "";
      const initial = String(ext.name || "?").trim().charAt(0).toUpperCase() || "?";
      const iconHtml = extIconUrl
        ? `<img src="${escapeHtml(extIconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:7px;object-fit:cover;flex-shrink:0;background:var(--surface-2);" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';"><span class="tag-badge" style="display:none;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`
        : `<span class="tag-badge" style="display:inline-flex;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`;
      row.innerHTML = `
        <div class="row" style="gap:10px; align-items:center; min-width:0; flex:1;">
          ${iconHtml}
          <div style="min-width:0; flex:1;">
            <div style="font-weight:600; font-size:13px;">${escapeHtml(ext.name)} <span class="tag-badge">${escapeHtml(badge)}</span> ${ext.nsfw ? `<span class="tag-badge">18+</span>` : ""}</div>
            <div class="muted mono" style="font-size:11.5px;">${escapeHtml(ext.pkgName)} · v${escapeHtml(ext.versionName || "?")} · ${ext.sources?.length || 0} source(s)</div>
            ${ext.error ? `<div style="color:var(--accent); font-size:11.5px; margin-top:2px;">${escapeHtml(ext.error)}</div>` : ""}
          </div>
        </div>
        <div class="row" style="gap:6px; flex-shrink:0;">
          ${configurableSrc ? `<button class="btn btn-sm" type="button" data-apk-prefs="1" title="Source settings">⚙</button>` : ""}
          ${ext.isShared ? "" : `<button class="btn btn-sm btn-ghost" type="button" data-apk-uninstall="1">Remove</button>`}
        </div>
      `;
      row.querySelector("[data-apk-prefs]")?.addEventListener("click", () => {
        if (configurableSrc) void openApkSourcePreferences(configurableSrc);
      });
      const uninstallBtn = row.querySelector("[data-apk-uninstall]");
      if (uninstallBtn) {
        uninstallBtn.addEventListener("click", async () => {
          try {
            await invokeAndroidApkExt("uninstall", { pkgName: ext.pkgName });
            await refreshInstalled(true);
            showToast(`Removed private extension "${ext.name}"`);
          } catch (err) {
            showToast(`Uninstall failed: ${err.message}`);
          }
        });
      }
      listEl.appendChild(row);
    }
  }

  async function openApkSourcePreferences(src) {
    const modal = $("modal-apk-source-prefs");
    const listEl = $("apk-prefs-list");
    if (!modal || !listEl) return;
    if ($("apk-prefs-title")) $("apk-prefs-title").textContent = `${src.name} Settings`;
    if ($("apk-prefs-sub")) $("apk-prefs-sub").textContent = src.baseUrl || src.pkgName || "";
    listEl.innerHTML = `<div class="muted" style="font-size:13px;">Loading source preferences…</div>`;
    modal.classList.add("open");

    try {
      const res = await invokeAndroidApkExt("getSourcePreferences", { sourceId: String(src.id) });
      const items = Array.isArray(res?.prefs) ? res.prefs : [];
      listEl.innerHTML = "";
      if (!items.length) {
        listEl.innerHTML = `<div class="muted" style="font-size:13px;">This source does not expose any configurable preferences.</div>`;
        return;
      }
      for (const item of items) {
        const box = document.createElement("div");
        box.className = "panel stack";
        box.style.cssText = "padding:10px 12px; gap:6px;";
        if (item.type === "switch") {
          box.innerHTML = `
            <label class="row-between" style="cursor:pointer; gap:10px;">
              <div style="min-width:0;">
                <strong style="font-size:13.5px; display:block;">${escapeHtml(item.title)}</strong>
                ${item.summary ? `<span class="muted" style="font-size:12px;">${escapeHtml(item.summary)}</span>` : ""}
              </div>
              <input type="checkbox" ${item.boolValue ? "checked" : ""} />
            </label>
          `;
          box.querySelector("input").addEventListener("change", async (ev) => {
            try {
              await invokeAndroidApkExt("setSourcePreference", {
                sourceId: String(src.id),
                key: item.key,
                type: "switch",
                boolValue: Boolean(ev.target.checked),
              });
              showToast(`Updated ${item.title}`);
            } catch (err) {
              showToast(`Save failed: ${err.message}`);
            }
          });
        } else if (item.type === "list") {
          const opts = (item.entryValues || []).map((val, idx) => {
            const label = (item.entries || [])[idx] ?? val;
            const sel = val === item.stringValue ? " selected" : "";
            return `<option value="${escapeHtml(val)}"${sel}>${escapeHtml(label)}</option>`;
          });
          box.innerHTML = `
            <strong style="font-size:13.5px;">${escapeHtml(item.title)}</strong>
            ${item.summary ? `<span class="muted" style="font-size:12px;">${escapeHtml(item.summary)}</span>` : ""}
            <select class="select" style="font-size:13px;">${opts.join("")}</select>
          `;
          box.querySelector("select").addEventListener("change", async (ev) => {
            try {
              await invokeAndroidApkExt("setSourcePreference", {
                sourceId: String(src.id),
                key: item.key,
                type: "list",
                stringValue: String(ev.target.value),
              });
              showToast(`Updated ${item.title}`);
            } catch (err) {
              showToast(`Save failed: ${err.message}`);
            }
          });
        } else if (item.type === "multiselect") {
          const activeSet = new Set(item.stringSetValue || []);
          box.innerHTML = `
            <strong style="font-size:13.5px;">${escapeHtml(item.title)}</strong>
            ${item.summary ? `<span class="muted" style="font-size:12px;">${escapeHtml(item.summary)}</span>` : ""}
            <div class="row" style="gap:8px; flex-wrap:wrap;" data-ms-list="1"></div>
          `;
          const msWrap = box.querySelector("[data-ms-list]");
          (item.entryValues || []).forEach((val, idx) => {
            const label = (item.entries || [])[idx] ?? val;
            const lbl = document.createElement("label");
            lbl.className = "row";
            lbl.style.cssText = "gap:5px; font-size:12.5px; cursor:pointer;";
            lbl.innerHTML = `<input type="checkbox" value="${escapeHtml(val)}" ${activeSet.has(val) ? "checked" : ""} /><span>${escapeHtml(label)}</span>`;
            lbl.querySelector("input").addEventListener("change", async () => {
              const selected = Array.from(msWrap.querySelectorAll("input:checked")).map((i) => i.value);
              try {
                await invokeAndroidApkExt("setSourcePreference", {
                  sourceId: String(src.id),
                  key: item.key,
                  type: "multiselect",
                  stringSetValue: selected,
                });
                showToast(`Updated ${item.title}`);
              } catch (err) {
                showToast(`Save failed: ${err.message}`);
              }
            });
            msWrap.appendChild(lbl);
          });
        } else {
          box.innerHTML = `
            <strong style="font-size:13.5px;">${escapeHtml(item.title)}</strong>
            ${item.summary ? `<span class="muted" style="font-size:12px;">${escapeHtml(item.summary)}</span>` : ""}
            <div class="row" style="gap:6px;">
              <input class="input" type="text" value="${escapeHtml(item.stringValue || "")}" style="flex:1; font-size:13px;" />
              <button class="btn btn-primary btn-sm" type="button">Save</button>
            </div>
          `;
          const inp = box.querySelector("input");
          box.querySelector("button").addEventListener("click", async () => {
            try {
              await invokeAndroidApkExt("setSourcePreference", {
                sourceId: String(src.id),
                key: item.key,
                type: "text",
                stringValue: String(inp.value || ""),
              });
              showToast(`Updated ${item.title}`);
            } catch (err) {
              showToast(`Save failed: ${err.message}`);
            }
          });
        }
        listEl.appendChild(box);
      }
    } catch (err) {
      listEl.innerHTML = `<div style="color:var(--danger); font-size:13px;">Could not load settings: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderCatalog() {
    const wrap = $("apk-ext-catalog-wrap");
    const listEl = $("apk-ext-catalog-list");
    if (!wrap || !listEl) return;
    if (!catalogItems.length) {
      wrap.hidden = true;
      return;
    }
    wrap.hidden = false;
    const allowNsfw = activeProfileAllowsNsfw();
    const filterQ = ($("apk-ext-catalog-filter")?.value || "").trim().toLowerCase();
    const installedPkgs = new Set(installedExtensions.map((e) => e.pkgName));

    const filtered = catalogItems
      .filter((item) => allowNsfw || !item.nsfw)
      .filter((item) => {
        if (!filterQ) return true;
        return (
          item.name.toLowerCase().includes(filterQ) ||
          item.lang.toLowerCase().includes(filterQ) ||
          item.pkg.toLowerCase().includes(filterQ)
        );
      })
      .slice(0, 60);

    listEl.innerHTML = "";
    if (!filtered.length) {
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">No matching extensions in this repository.</div>`;
      return;
    }

    for (const item of filtered) {
      const isInstalled = installedPkgs.has(item.pkg);
      const row = document.createElement("div");
      row.className = "profile-item";
      const initial = String(item.name || "?").trim().charAt(0).toUpperCase() || "?";
      const iconHtml = item.iconUrl
        ? `<img src="${escapeHtml(item.iconUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:7px;object-fit:cover;flex-shrink:0;background:var(--surface-2);" onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='inline-flex';"><span class="tag-badge" style="display:none;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`
        : `<span class="tag-badge" style="display:inline-flex;width:28px;height:28px;border-radius:7px;align-items:center;justify-content:center;font-weight:700;flex-shrink:0;">${escapeHtml(initial)}</span>`;
      row.innerHTML = `
        <div class="row" style="gap:10px; align-items:center; min-width:0; flex:1;">
          ${iconHtml}
          <div style="min-width:0; flex:1;">
            <div style="font-weight:600; font-size:13px;">${escapeHtml(item.name)} <span class="tag-badge">${escapeHtml(String(item.lang || "all").toUpperCase())}</span> ${item.nsfw ? `<span class="tag-badge">18+</span>` : ""}</div>
            <div class="muted mono" style="font-size:11.5px;">v${escapeHtml(item.version)} · ${escapeHtml(item.pkg)}</div>
          </div>
        </div>
        <button class="btn btn-sm ${isInstalled ? "btn-ghost" : "btn-primary"}" type="button" data-apk-install="1">${isInstalled ? "Reinstall" : "Install"}</button>
      `;
      const btn = row.querySelector("[data-apk-install]");
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Installing…";
        try {
          const res = await invokeAndroidApkExt("installPrivate", {
            apkUrl: item.apkUrl,
            pkgName: item.pkg,
          }, 120000);
          installedExtensions = Array.isArray(res?.extensions) ? res.extensions : [];
          installedSources = Array.isArray(res?.sources) ? res.sources : [];
          availableApkUpdates = findAvailableApkExtensionUpdates(installedExtensions, catalogItems);
          renderInstalledSources();
          renderApkUpdatesBanner();
          renderCatalog();
          showToast(`Installed "${item.name}" privately inside Komikumo`);
        } catch (err) {
          showToast(`Install failed: ${err.message}`);
          btn.disabled = false;
          btn.textContent = isInstalled ? "Reinstall" : "Install";
        }
      });
      listEl.appendChild(row);
    }
  }

  function renderApkUpdatesBanner() {
    const bannerEl = $("apk-ext-updates-banner");
    if (!bannerEl) return;
    if (!availableApkUpdates.length) {
      bannerEl.hidden = true;
      bannerEl.innerHTML = "";
      return;
    }
    bannerEl.hidden = false;
    const names = availableApkUpdates
      .slice(0, 3)
      .map((u) => `${u.name} (v${u.currentVersion} → v${u.latestVersion})`)
      .join(", ");
    const count = availableApkUpdates.length;
    bannerEl.innerHTML = `
      <div style="min-width:0; flex:1 1 180px;">
        <div style="font-weight:700; font-size:13px;">${count} APK extension ${count === 1 ? "update" : "updates"} available</div>
        <div class="muted" style="font-size:12px;">${escapeHtml(names)}${count > 3 ? ` +${count - 3} more` : ""}</div>
      </div>
      <button class="btn btn-primary btn-sm" type="button" data-apk-update-all="1">Update All (${count})</button>
    `;
    bannerEl.querySelector("[data-apk-update-all]")?.addEventListener("click", (ev) => {
      void updateAllApkExtensions(ev.currentTarget);
    });
  }

  async function updateAllApkExtensions(triggerBtn = null) {
    const targets = [...availableApkUpdates];
    if (!targets.length) return;
    if (triggerBtn) triggerBtn.disabled = true;
    triggerHaptic("light");
    let updatedOk = 0;
    let failedCount = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const u = targets[i];
      if (triggerBtn) triggerBtn.textContent = `Updating ${i + 1} / ${targets.length}…`;
      try {
        const res = await invokeAndroidApkExt(
          "installPrivate",
          { apkUrl: u.apkUrl, pkgName: u.pkg },
          120000,
        );
        if (Array.isArray(res?.extensions)) installedExtensions = res.extensions;
        if (Array.isArray(res?.sources)) installedSources = res.sources;
        updatedOk += 1;
      } catch {
        failedCount += 1;
      }
    }
    await refreshInstalled(true);
    availableApkUpdates = findAvailableApkExtensionUpdates(installedExtensions, catalogItems);
    renderApkUpdatesBanner();
    renderCatalog();
    triggerHaptic(updatedOk > 0 ? "confirm" : "reject");
    if (updatedOk > 0) {
      showToast(
        failedCount > 0
          ? `Updated ${updatedOk} APK extension(s) (${failedCount} failed)`
          : `Updated ${updatedOk} APK extension(s)!`,
      );
    } else {
      showToast("Could not update APK extensions right now.");
    }
  }

  async function checkApkExtensionUpdates({ silent = false } = {}) {
    if (!isApkExtensionsOptedIn()) return [];
    const btn = $("btn-apk-ext-check-updates");
    const errEl = $("apk-ext-error");
    if (errEl) errEl.hidden = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Checking…";
    }
    try {
      await refreshInstalled(false);
      if (!savedRepos.length) {
        availableApkUpdates = [];
        renderApkUpdatesBanner();
        if (!silent) showToast("Add an APK extension repo first to check for updates.");
        return [];
      }
      const allEntries = [];
      for (const repoUrl of savedRepos) {
        try {
          const res = await invokeAndroidApkExt("fetchRepoCatalog", { url: repoUrl }, 45000);
          if (Array.isArray(res?.items)) allEntries.push(...res.items);
        } catch {
          // ignore unreachable repo while checking remaining repos
        }
      }
      if (allEntries.length > 0 && !catalogItems.length) {
        catalogItems = allEntries;
        renderCatalog();
      }
      availableApkUpdates = findAvailableApkExtensionUpdates(
        installedExtensions,
        allEntries.length > 0 ? allEntries : catalogItems,
      );
      renderApkUpdatesBanner();
      if (!silent) {
        triggerHaptic(availableApkUpdates.length > 0 ? "confirm" : "light");
        showToast(
          availableApkUpdates.length > 0
            ? `${availableApkUpdates.length} APK extension update(s) available!`
            : "All installed APK extensions are up to date.",
        );
      }
      return availableApkUpdates;
    } catch (err) {
      if (!silent && errEl) {
        errEl.textContent = `Update check failed: ${err.message}`;
        errEl.hidden = false;
      }
      return [];
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Check Updates";
      }
    }
  }

  async function refreshInstalled(forceReload = false) {
    if (!isApkExtensionsOptedIn()) return;
    try {
      const [reposRes, instRes] = await Promise.all([
        invokeAndroidApkExt("listRepos", {}),
        invokeAndroidApkExt("listInstalled", { reload: forceReload ? "true" : "false" }),
      ]);
      savedRepos = Array.isArray(reposRes?.repos) ? reposRes.repos : [];
      installedExtensions = Array.isArray(instRes?.extensions) ? instRes.extensions : [];
      installedSources = Array.isArray(instRes?.sources) ? instRes.sources : [];
      if (catalogItems.length > 0) {
        availableApkUpdates = findAvailableApkExtensionUpdates(installedExtensions, catalogItems);
      }
      renderReposList();
      renderInstalledSources();
      renderApkUpdatesBanner();
    } catch (err) {
      const errEl = $("apk-ext-error");
      if (errEl) {
        errEl.textContent = err.message;
        errEl.hidden = false;
      }
    }
  }

  async function loadRepoCatalog(repoUrl) {
    const errEl = $("apk-ext-error");
    if (errEl) errEl.hidden = true;
    showToast("Fetching APK extension catalog…");
    try {
      const res = await invokeAndroidApkExt("fetchRepoCatalog", { url: repoUrl }, 45000);
      catalogItems = Array.isArray(res?.items) ? res.items : [];
      availableApkUpdates = findAvailableApkExtensionUpdates(installedExtensions, catalogItems);
      renderApkUpdatesBanner();
      renderCatalog();
      showToast(
        availableApkUpdates.length > 0
          ? `Loaded ${catalogItems.length} extension(s) · ${availableApkUpdates.length} update(s) ready`
          : `Loaded ${catalogItems.length} APK extension(s)`,
      );
    } catch (err) {
      if (errEl) {
        errEl.textContent = `Could not load catalog: ${err.message}`;
        errEl.hidden = false;
      }
    }
  }

  function buildWorkFromApkManga(src, item) {
    const binding = {
      provider: "android_apk",
      sourceId: String(src.id),
      sourceName: src.name,
      mangaId: item.url,
      url: item.url,
    };
    return {
      workId: `msw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      canonicalTitle: item.title || "Untitled",
      author: item.author || item.artist || null,
      coverUrl: item.thumbnailUrl || null,
      canonicalTags: item.genre
        ? String(item.genre)
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : [],
      externalIds: {},
      sourceBindings: [binding],
    };
  }

  async function browseApkSource(mode = activeFeedMode) {
    activeFeedMode = mode;
    const sourceId = $("apk-ext-source-select")?.value || "";
    const query = ($("apk-ext-search-query")?.value || "").trim();
    const errEl = $("apk-ext-error");
    if (errEl) errEl.hidden = true;
    if (!sourceId) {
      showToast("Install or select an APK extension source first.");
      return;
    }
    const src = installedSources.find((s) => s.id === sourceId) || { id: sourceId, name: `Source #${sourceId}` };
    const grid = $("prov-results");
    if (grid) {
      grid.innerHTML = `<div class="muted" style="grid-column:1/-1; font-size:13px; padding:12px 4px;">Loading ${escapeHtml(src.name)}…</div>`;
    }
    try {
      const action = query && mode === "search" ? "search" : mode === "latest" ? "latest" : "popular";
      const res = await invokeAndroidApkExt(action, {
        sourceId,
        query,
        page: 1,
      });
      const mangas = Array.isArray(res?.mangas) ? res.mangas : [];
      if (!grid) return;
      grid.innerHTML = "";
      if (!mangas.length) {
        grid.innerHTML = `<div class="empty-state" style="grid-column:1/-1;"><h3>No results</h3><p>"${escapeHtml(src.name)}" returned 0 matching titles.</p></div>`;
        return;
      }
      for (const item of mangas) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeThumb = sanitizeSafeImageUrl(item.thumbnailUrl);
        card.innerHTML = `
          <div class="work-cover${safeThumb ? " is-loading" : ""}" data-cover-host>
            ${buildCoverInnerHtml({ coverUrl: safeThumb, title: item.title, kicker: src.name })}
            <span class="work-badge">${escapeHtml(src.name)} (APK)</span>
          </div>
          <div class="work-title">${escapeHtml(item.title)}</div>
          <div class="work-sub">${escapeHtml(item.author || String(src.lang || "all").toUpperCase())}</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-apk-read="1">Read</button>
            <button class="btn btn-sm" data-apk-add="1">+ Save</button>
          </div>
        `;
        card.querySelector("[data-apk-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromApkManga(src, item);
          const { work, merged } = upsertWorkWithCanonicalMatch(candidate);
          renderLibrary();
          showToast(merged ? `Linked "${work.canonicalTitle}" to existing title` : `Added "${work.canonicalTitle}" to library`);
        });
        card.querySelector("[data-apk-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromApkManga(src, item);
          const { work } = upsertWorkWithCanonicalMatch(candidate);
          renderLibrary();
          openWorkDetail(work);
          void ctx.plugins?.loadWorkOnlineChapters?.(work, {
            provider: "android_apk",
            sourceId: String(src.id),
            sourceName: src.name,
            mangaId: item.url,
            url: item.url,
          });
        });
        grid.appendChild(card);
      }
      observeLazyCovers(grid);
    } catch (err) {
      if (errEl) {
        const msg = String(err?.message || "Unknown error");
        const isCfLike = /403|503|cloudflare|challenge|captcha/i.test(msg);
        if (isCfLike && src?.baseUrl && isAndroidCloudflareSolverSupported()) {
          errEl.innerHTML = `
            <div class="row-between" style="gap:8px; flex-wrap:wrap;">
              <span>APK source error: ${escapeHtml(msg)}</span>
              <button class="btn btn-primary btn-sm" type="button" data-apk-cf-solve="1">Verify in WebView</button>
            </div>
          `;
          errEl.querySelector("[data-apk-cf-solve]")?.addEventListener("click", async () => {
            try {
              await openAndroidCloudflareSolver(src.baseUrl);
              showToast("Cookies refreshed — retrying source…");
              void browseApkSource(mode);
            } catch {
              // user cancelled
            }
          });
        } else {
          errEl.textContent = `APK source error: ${msg}`;
        }
        errEl.hidden = false;
      }
      if (grid) grid.innerHTML = "";
    }
  }

  function bindEvents() {
    renderPanelVisibility();
    const prefsModal = $("modal-apk-source-prefs");
    $("btn-close-apk-prefs")?.addEventListener("click", () => prefsModal?.classList.remove("open"));
    prefsModal?.addEventListener("click", (ev) => {
      if (ev.target === prefsModal) prefsModal.classList.remove("open");
    });
    if (!isApkExtensionsSupported()) return;

    $("apk-ext-optin-toggle")?.addEventListener("change", async (ev) => {
      const enabled = Boolean(ev.target.checked);
      setApkExtensionsOptedIn(enabled);
      renderPanelVisibility();
      if (enabled) {
        showToast("Enabled external APK extensions on this device");
        await refreshInstalled(true);
      } else {
        showToast("Disabled APK extension mode");
      }
    });

    $("btn-apk-repo-add")?.addEventListener("click", async () => {
      const input = $("apk-ext-repo-url");
      const url = (input?.value || "").trim();
      const errEl = $("apk-ext-error");
      if (errEl) errEl.hidden = true;
      if (!url) return;
      try {
        const res = await invokeAndroidApkExt("addRepo", { url });
        savedRepos = Array.isArray(res?.repos) ? res.repos : [];
        if (input) input.value = "";
        renderReposList();
        const latestUrl = savedRepos[savedRepos.length - 1] || url;
        await loadRepoCatalog(latestUrl);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message;
          errEl.hidden = false;
        }
      }
    });

    $("btn-apk-ext-rescan")?.addEventListener("click", async () => {
      await refreshInstalled(true);
      showToast(`Loaded ${installedExtensions.length} APK extension(s)`);
    });

    $("btn-apk-ext-check-updates")?.addEventListener("click", () => {
      void checkApkExtensionUpdates({ silent: false });
    });

    $("apk-ext-catalog-filter")?.addEventListener("input", () => {
      renderCatalog();
    });

    $("btn-apk-browse-popular")?.addEventListener("click", () => {
      void browseApkSource("popular");
    });

    $("btn-apk-browse-latest")?.addEventListener("click", () => {
      void browseApkSource("latest");
    });

    $("btn-apk-browse-search")?.addEventListener("click", () => {
      void browseApkSource("search");
    });

    $("apk-ext-search-query")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void browseApkSource("search");
      }
    });

    if (isApkExtensionsOptedIn()) {
      void refreshInstalled(false);
    }
  }

  function getInstalledApkSources() {
    if (!isApkExtensionsOptedIn()) return [];
    const allowNsfw = activeProfileAllowsNsfw();
    const allowedPkgSet = new Set(
      installedExtensions.filter((ext) => allowNsfw || !ext.nsfw).map((ext) => ext.pkgName),
    );
    return installedSources
      .filter((s) => allowedPkgSet.has(s.pkgName))
      .map((s) => ({ sourceId: s.id, name: s.name, lang: s.lang, pkgName: s.pkgName }));
  }

  async function searchApkSource(sourceId, query, page = 1) {
    const res = await invokeAndroidApkExt("search", {
      sourceId: String(sourceId),
      query: String(query || ""),
      page: Number(page) || 1,
    });
    return {
      items: Array.isArray(res?.mangas) ? res.mangas : [],
      hasNextPage: Boolean(res?.hasNextPage),
    };
  }

  function getInstalledApkExtensions({ includeNsfw = false } = {}) {
    if (!isApkExtensionsOptedIn()) return [];
    const allowNsfw = includeNsfw || activeProfileAllowsNsfw();
    return installedExtensions
      .filter((ext) => allowNsfw || !ext.nsfw)
      .map((ext) => ({
        pkgName: String(ext.pkgName || "").trim(),
        name: String(ext.name || ext.pkgName || "").trim(),
        nsfw: Boolean(ext.nsfw),
        signatures: Array.isArray(ext.signatures)
          ? ext.signatures.map((s) => String(s || "").trim()).filter(Boolean)
          : ext.signatureHash
            ? [String(ext.signatureHash).trim()]
            : [],
      }))
      .filter((ext) => ext.pkgName);
  }

  return {
    bindEvents,
    refreshInstalled,
    checkApkExtensionUpdates,
    renderPanelVisibility,
    fetchApkChapters,
    fetchApkPages,
    fetchApkImageBlob,
    getInstalledApkSources,
    getInstalledApkExtensions,
    searchApkSource,
  };
}

