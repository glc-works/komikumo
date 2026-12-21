import {
  escapeHtml,
  getRuntimeHttpFetch,
  sanitizeSafeImageUrl,
} from "./runtime.mjs";
import { buildCoverInnerHtml, observeLazyCovers } from "./coverLoader.mjs";

export const DEFAULT_CREATORS_API_URL = "https://msync-api.glcode.id";
export const CREATOR_STUDIO_URL = "https://msync.glcode.id/creators";

export function resolveCreatorAssetUrl(rawUrl, apiBase = DEFAULT_CREATORS_API_URL) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  const base = String(apiBase || DEFAULT_CREATORS_API_URL).replace(/\/+$/, "");
  return `${base}${s.startsWith("/") ? s : `/${s}`}`;
}

export function buildWorkFromCreatorSeries(series, apiBase = DEFAULT_CREATORS_API_URL) {
  const coverUrl = series.coverUrl ? resolveCreatorAssetUrl(series.coverUrl, apiBase) : null;
  const binding = {
    provider: "msync_creator",
    baseUrl: apiBase,
    seriesId: series.seriesId,
    slug: series.slug,
    sourceName: `Komikumo Creator (@${series.authorHandle || "creator"})`,
    mangaId: series.slug || series.seriesId,
    url: series.slug || series.seriesId,
  };
  return {
    workId: series.workId || `msw_cr_${series.seriesId}`,
    canonicalTitle: series.title || "Untitled",
    author: series.authorHandle ? `@${series.authorHandle}` : null,
    coverUrl,
    canonicalTags: Array.isArray(series.tags) ? series.tags : [],
    externalIds: {},
    sourceBindings: [binding],
  };
}

export function createCreatorsManager(ctx) {
  const {
    $,
    showToast,
    getActiveProfile,
    upsertWorkWithCanonicalMatch,
    openWorkDetail,
    renderLibrary,
  } = ctx;

  let activeSort = "latest";
  let loadedOnce = false;

  function activeProfileAllowsNsfw() {
    const profile = getActiveProfile?.();
    if (!profile) return false;
    return profile.contentPolicy?.allowNsfw === true || profile.allowNsfw === true;
  }

  async function fetchCreatorSeriesList({
    query = "",
    lang = "all",
    sort = activeSort,
    allowNsfw = activeProfileAllowsNsfw(),
  } = {}) {
    const params = new URLSearchParams();
    if (query.trim()) params.set("q", query.trim());
    if (lang && lang !== "all") params.set("lang", lang);
    if (allowNsfw) params.set("nsfw", "true");
    params.set("sort", sort === "popular" ? "popular" : "latest");
    const res = await getRuntimeHttpFetch()(
      `${DEFAULT_CREATORS_API_URL}/v1/creators/series?${params.toString()}`,
      { method: "GET", headers: { Accept: "application/json" } },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return Array.isArray(data?.series) ? data.series : [];
  }

  async function fetchCreatorDetail(idOrSlug, baseUrl = DEFAULT_CREATORS_API_URL) {
    const api = String(baseUrl || DEFAULT_CREATORS_API_URL).replace(/\/+$/, "");
    const res = await getRuntimeHttpFetch()(
      `${api}/v1/creators/series/${encodeURIComponent(idOrSlug)}`,
      { method: "GET", headers: { Accept: "application/json" } },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  }

  async function fetchCreatorChapters(idOrSlug, baseUrl = DEFAULT_CREATORS_API_URL) {
    const detail = await fetchCreatorDetail(idOrSlug, baseUrl);
    const chapters = Array.isArray(detail?.chapters) ? detail.chapters : [];
    const authorHandle = detail?.series?.authorHandle || "";
    return chapters.map((ch) => ({
      id: ch.chapterId,
      chapterId: ch.chapterId,
      url: ch.chapterId,
      name: ch.title || `Chapter ${ch.chapterNumber}`,
      chapterNumber: typeof ch.chapterNumber === "number" ? ch.chapterNumber : null,
      pageCount: Number(ch.pageCount) || 0,
      scanlator: authorHandle ? `@${authorHandle}` : "Komikumo Original",
    }));
  }

  async function fetchCreatorPages(chapterId, baseUrl = DEFAULT_CREATORS_API_URL) {
    const api = String(baseUrl || DEFAULT_CREATORS_API_URL).replace(/\/+$/, "");
    const res = await getRuntimeHttpFetch()(
      `${api}/v1/creators/chapters/${encodeURIComponent(chapterId)}/pages`,
      { method: "GET", headers: { Accept: "application/json" } },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const pageUrls = (Array.isArray(data?.pageUrls) ? data.pageUrls : [])
      .map((u) => resolveCreatorAssetUrl(u, api))
      .filter(Boolean);
    return { pageUrls };
  }

  async function loadCreatorsFeed({ silent = false } = {}) {
    const grid = $("creators-feed-grid");
    const statusEl = $("creators-feed-status");
    if (!grid) return;
    loadedOnce = true;
    const query = ($("creators-search-input")?.value || "").trim();
    if (statusEl) {
      statusEl.textContent = "Loading Komikumo Creators…";
      statusEl.hidden = false;
    }
    try {
      const list = await fetchCreatorSeriesList({ query, sort: activeSort });
      grid.innerHTML = "";
      if (statusEl) statusEl.hidden = true;
      if (!list.length) {
        grid.innerHTML = `<div class="muted" style="grid-column:1/-1; font-size:13px; padding:8px 2px;">No creator originals found yet. Publish yours in 1 minute at <a href="${CREATOR_STUDIO_URL}" target="_blank" rel="noopener">Creator Studio ↗</a>.</div>`;
        return;
      }
      for (const s of list) {
        const card = document.createElement("div");
        card.className = "work-card";
        card.style.cursor = "default";
        const safeCover = sanitizeSafeImageUrl(resolveCreatorAssetUrl(s.coverUrl));
        card.innerHTML = `
          <div class="work-cover${safeCover ? " is-loading" : ""}" data-cover-host>
            ${buildCoverInnerHtml({ coverUrl: safeCover, title: s.title, kicker: "ORIGINAL" })}
            <span class="work-badge">ORIGINAL · ${escapeHtml(String(s.lang || "id").toUpperCase())}</span>
          </div>
          <div class="work-title">${escapeHtml(s.title)}</div>
          <div class="work-sub">@${escapeHtml(s.authorHandle || "creator")} · ${Number(s.chapterCount) || 0} ch</div>
          <div class="row" style="margin-top:8px; gap:6px;">
            <button class="btn btn-primary btn-sm" style="flex:1;" data-cr-read="1" type="button">Read</button>
            <button class="btn btn-sm" data-cr-add="1" type="button">+ Save</button>
          </div>
        `;
        card.querySelector("[data-cr-add]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromCreatorSeries(s);
          const { work, merged } = upsertWorkWithCanonicalMatch(candidate);
          renderLibrary();
          showToast(merged ? `Linked "${work.canonicalTitle}" in library` : `Saved "${work.canonicalTitle}" to library`);
        });
        card.querySelector("[data-cr-read]").addEventListener("click", (ev) => {
          ev.stopPropagation();
          const candidate = buildWorkFromCreatorSeries(s);
          const { work } = upsertWorkWithCanonicalMatch(candidate);
          renderLibrary();
          openWorkDetail(work);
          void ctx.plugins?.loadWorkOnlineChapters?.(work, candidate.sourceBindings[0]);
        });
        grid.appendChild(card);
      }
      observeLazyCovers(grid);
    } catch (err) {
      if (statusEl) {
        statusEl.textContent = silent
          ? "Creator catalog will appear once msync-api is updated."
          : `Could not load creators: ${err.message}`;
        statusEl.hidden = false;
      }
    }
  }

  async function handleCreatorDeepLinkOnBoot() {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    const slug = (params.get("creator") || "").trim();
    if (!slug) return;
    try {
      const detail = await fetchCreatorDetail(slug);
      if (!detail?.series) return;
      const candidate = buildWorkFromCreatorSeries(detail.series);
      const { work } = upsertWorkWithCanonicalMatch(candidate);
      renderLibrary();
      openWorkDetail(work);
      void ctx.plugins?.loadWorkOnlineChapters?.(work, candidate.sourceBindings[0]);
      // Clean ?creator= from URL bar without reload
      params.delete("creator");
      const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}${window.location.hash}`;
      window.history.replaceState({}, "", nextUrl);
    } catch {
      showToast(`Could not open creator comic "${slug}"`);
    }
  }

  function bindEvents() {
    $("btn-creators-refresh")?.addEventListener("click", () => {
      void loadCreatorsFeed({ silent: false });
    });
    $("btn-creators-search")?.addEventListener("click", () => {
      void loadCreatorsFeed({ silent: false });
    });
    $("creators-search-input")?.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        void loadCreatorsFeed({ silent: false });
      }
    });
    document.querySelectorAll("[data-creators-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeSort = btn.dataset.creatorsSort === "popular" ? "popular" : "latest";
        document.querySelectorAll("[data-creators-sort]").forEach((b) => {
          b.setAttribute("aria-pressed", String(b.dataset.creatorsSort === activeSort));
        });
        void loadCreatorsFeed({ silent: false });
      });
    });

    if (!loadedOnce) {
      void loadCreatorsFeed({ silent: true });
    }
  }

  return {
    bindEvents,
    loadCreatorsFeed,
    fetchCreatorChapters,
    fetchCreatorPages,
    handleCreatorDeepLinkOnBoot,
  };
}
