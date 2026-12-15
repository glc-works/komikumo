import {
  base64ToBytes,
  escapeHtml,
  invokeAndroidApkExt,
  isApkExtensionsOptedIn,
  isApkExtensionsSupported,
  sanitizeSafeImageUrl,
  setApkExtensionsOptedIn,
} from "./runtime.mjs";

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
      listEl.innerHTML = `<div class="muted" style="font-size:12.5px;">No APK extensions loaded yet. Install privately from a repo below, or MSync will auto-detect shared Mihon extensions already installed on this phone.</div>`;
      return;
    }

    for (const ext of visibleExts) {
      const row = document.createElement("div");
      row.className = "profile-item";
      const badge = ext.isShared ? "Shared App" : "Private";
      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; font-size:13px;">${escapeHtml(ext.name)} <span class="tag-badge">${escapeHtml(badge)}</span> ${ext.nsfw ? `<span class="tag-badge">18+</span>` : ""}</div>
          <div class="muted mono" style="font-size:11.5px;">${escapeHtml(ext.pkgName)} · v${escapeHtml(ext.versionName || "?")} · ${ext.sources?.length || 0} source(s)</div>
          ${ext.error ? `<div style="color:var(--accent); font-size:11.5px; margin-top:2px;">${escapeHtml(ext.error)}</div>` : ""}
        </div>
        ${ext.isShared ? "" : `<button class="btn btn-sm btn-ghost" type="button" data-apk-uninstall="1">Remove</button>`}
      `;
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
      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div style="font-weight:600; font-size:13px;">${escapeHtml(item.name)} <span class="tag-badge">${escapeHtml(String(item.lang || "all").toUpperCase())}</span> ${item.nsfw ? `<span class="tag-badge">18+</span>` : ""}</div>
          <div class="muted mono" style="font-size:11.5px;">v${escapeHtml(item.version)} · ${escapeHtml(item.pkg)}</div>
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
          renderInstalledSources();
          renderCatalog();
          showToast(`Installed "${item.name}" privately inside MSync`);
        } catch (err) {
          showToast(`Install failed: ${err.message}`);
          btn.disabled = false;
          btn.textContent = isInstalled ? "Reinstall" : "Install";
        }
      });
      listEl.appendChild(row);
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
      renderReposList();
      renderInstalledSources();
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
      renderCatalog();
      showToast(`Loaded ${catalogItems.length} APK extension(s)`);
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
          <div class="work-cover">
            ${safeThumb ? `<img src="${escapeHtml(safeThumb)}" alt="${escapeHtml(item.title)}" loading="lazy" referrerpolicy="no-referrer" />` : `<div class="work-cover-fallback"><span class="work-cover-fallback-title">${escapeHtml(item.title)}</span></div>`}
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
    } catch (err) {
      if (errEl) {
        errEl.textContent = `APK source error: ${err.message}`;
        errEl.hidden = false;
      }
      if (grid) grid.innerHTML = "";
    }
  }

  function bindEvents() {
    renderPanelVisibility();
    if (!isApkExtensionsSupported()) return;

    $("apk-ext-optin-toggle")?.addEventListener("change", async (ev) => {
      const enabled = Boolean(ev.target.checked);
      setApkExtensionsOptedIn(enabled);
      renderPanelVisibility();
      if (enabled) {
        showToast("Enabled Mihon / Keiyoushi APK extensions on this device");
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

  return {
    bindEvents,
    refreshInstalled,
    renderPanelVisibility,
    fetchApkChapters,
    fetchApkPages,
    fetchApkImageBlob,
  };
}
