/**
 * Active 2-way external tracker clients for AniList (GraphQL v2), MyAnimeList (API v2),
 * Kitsu (JSON:API), and MangaUpdates (API v1).
 * Compatible with Mihon Sync's Sync v1 `TRACK_UPSERT` / `TRACK_DELETE` IDs:
 *   1 = MyAnimeList
 *   2 = AniList
 *   3 = Kitsu
 *   7 = MangaUpdates
 */

export const TRACKER_ID_MAL = 1;
export const TRACKER_ID_ANILIST = 2;
export const TRACKER_ID_KITSU = 3;
export const TRACKER_ID_MANGA_UPDATES = 7;

export const TRACKER_STATUS = {
  READING: 1,
  COMPLETED: 2,
  ON_HOLD: 3,
  DROPPED: 4,
  PLAN_TO_READ: 5,
};

const ANILIST_TO_STATUS = {
  CURRENT: TRACKER_STATUS.READING,
  COMPLETED: TRACKER_STATUS.COMPLETED,
  PAUSED: TRACKER_STATUS.ON_HOLD,
  DROPPED: TRACKER_STATUS.DROPPED,
  PLANNING: TRACKER_STATUS.PLAN_TO_READ,
  REPEATING: TRACKER_STATUS.READING,
};

const STATUS_TO_ANILIST = {
  [TRACKER_STATUS.READING]: "CURRENT",
  [TRACKER_STATUS.COMPLETED]: "COMPLETED",
  [TRACKER_STATUS.ON_HOLD]: "PAUSED",
  [TRACKER_STATUS.DROPPED]: "DROPPED",
  [TRACKER_STATUS.PLAN_TO_READ]: "PLANNING",
};

const MAL_TO_STATUS = {
  reading: TRACKER_STATUS.READING,
  completed: TRACKER_STATUS.COMPLETED,
  on_hold: TRACKER_STATUS.ON_HOLD,
  dropped: TRACKER_STATUS.DROPPED,
  plan_to_read: TRACKER_STATUS.PLAN_TO_READ,
};

const STATUS_TO_MAL = {
  [TRACKER_STATUS.READING]: "reading",
  [TRACKER_STATUS.COMPLETED]: "completed",
  [TRACKER_STATUS.ON_HOLD]: "on_hold",
  [TRACKER_STATUS.DROPPED]: "dropped",
  [TRACKER_STATUS.PLAN_TO_READ]: "plan_to_read",
};

const KITSU_TO_STATUS = {
  current: TRACKER_STATUS.READING,
  completed: TRACKER_STATUS.COMPLETED,
  on_hold: TRACKER_STATUS.ON_HOLD,
  dropped: TRACKER_STATUS.DROPPED,
  planned: TRACKER_STATUS.PLAN_TO_READ,
};

const STATUS_TO_KITSU = {
  [TRACKER_STATUS.READING]: "current",
  [TRACKER_STATUS.COMPLETED]: "completed",
  [TRACKER_STATUS.ON_HOLD]: "on_hold",
  [TRACKER_STATUS.DROPPED]: "dropped",
  [TRACKER_STATUS.PLAN_TO_READ]: "planned",
};

export function formatTrackerStatusLabel(statusCode) {
  switch (Number(statusCode)) {
    case TRACKER_STATUS.COMPLETED:
      return "Completed";
    case TRACKER_STATUS.ON_HOLD:
      return "On Hold";
    case TRACKER_STATUS.DROPPED:
      return "Dropped";
    case TRACKER_STATUS.PLAN_TO_READ:
      return "Plan to Read";
    default:
      return "Reading";
  }
}

export function parseAniListMediaListCollection(data) {
  const lists = Array.isArray(data?.MediaListCollection?.lists) ? data.MediaListCollection.lists : [];
  const seen = new Map();
  for (const group of lists) {
    const entries = Array.isArray(group?.entries) ? group.entries : [];
    for (const entry of entries) {
      const m = entry?.media;
      if (!m?.id) continue;
      const remoteId = Number(m.id);
      if (seen.has(remoteId)) continue;
      const title = String(m.title?.userPreferred || m.title?.english || m.title?.romaji || "Untitled").trim();
      const malId = Number.isFinite(Number(m.idMal)) && Number(m.idMal) > 0 ? Number(m.idMal) : null;
      const genres = Array.isArray(m.genres) ? m.genres.map((g) => String(g || "").trim().toLowerCase()).filter(Boolean) : [];
      seen.set(remoteId, {
        trackerId: TRACKER_ID_ANILIST,
        remoteId,
        malId,
        title,
        totalChapters: Number(m.chapters) || 0,
        remoteUrl: String(m.siteUrl || `https://anilist.co/manga/${remoteId}`),
        coverUrl: String(m.coverImage?.large || m.coverImage?.medium || ""),
        status: ANILIST_TO_STATUS[entry.status] || TRACKER_STATUS.READING,
        lastChapterRead: Number(entry.progress) || 0,
        score: Number(entry.score) || 0,
        genres,
        publicationStatus: String(m.status || "").toLowerCase(),
      });
    }
  }
  return Array.from(seen.values());
}

export function parseMalUserMangaList(json) {
  const rows = Array.isArray(json?.data) ? json.data : [];
  const seen = new Map();
  for (const row of rows) {
    const m = row?.node;
    if (!m?.id) continue;
    const remoteId = Number(m.id);
    if (seen.has(remoteId)) continue;
    const st = row?.list_status || m?.my_list_status || {};
    const genres = Array.isArray(m.genres) ? m.genres.map((g) => String(g?.name || g || "").trim().toLowerCase()).filter(Boolean) : [];
    seen.set(remoteId, {
      trackerId: TRACKER_ID_MAL,
      remoteId,
      malId: remoteId,
      title: String(m.title || "Untitled").trim(),
      totalChapters: Number(m.num_chapters) || 0,
      remoteUrl: `https://myanimelist.net/manga/${remoteId}`,
      coverUrl: String(m.main_picture?.large || m.main_picture?.medium || ""),
      status: MAL_TO_STATUS[st.status] || TRACKER_STATUS.READING,
      lastChapterRead: Number(st.num_chapters_read) || 0,
      score: Number(st.score) || 0,
      genres,
      publicationStatus: String(m.status || "").toLowerCase(),
    });
  }
  return Array.from(seen.values());
}

export class AniListTrackerClient {
  constructor({ accessToken = "", httpFetch = globalThis.fetch, endpoint = "https://graphql.anilist.co" } = {}) {
    this.accessToken = String(accessToken || "").trim();
    this.httpFetch = httpFetch;
    this.endpoint = endpoint;
  }

  async graphql(query, variables = {}) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }
    const res = await this.httpFetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
    });
    if (!res?.ok) {
      throw new Error(`AniList HTTP ${res?.status || 0}`);
    }
    const json = await res.json();
    if (Array.isArray(json?.errors) && json.errors.length > 0) {
      throw new Error(json.errors[0]?.message || "AniList GraphQL error");
    }
    return json?.data || {};
  }

  async getViewer() {
    if (!this.accessToken) throw new Error("AniList access token is required");
    const data = await this.graphql(`query { Viewer { id name } }`);
    if (!data?.Viewer?.id) throw new Error("Invalid AniList token");
    return { id: Number(data.Viewer.id), username: String(data.Viewer.name || "AniList") };
  }

  async searchManga(query, limit = 8) {
    const q = String(query || "").trim();
    if (!q) return [];
    const data = await this.graphql(
      `query ($search: String, $perPage: Int) {
        Page(page: 1, perPage: $perPage) {
          media(search: $search, type: MANGA, sort: SEARCH_MATCH) {
            id
            siteUrl
            chapters
            title { userPreferred romaji english }
            coverImage { medium }
            mediaListEntry { status progress score(format: POINT_10_DECIMAL) }
          }
        }
      }`,
      { search: q, perPage: limit },
    );
    const items = data?.Page?.media || [];
    return items.map((m) => ({
      trackerId: TRACKER_ID_ANILIST,
      remoteId: Number(m.id),
      title: String(m.title?.userPreferred || m.title?.english || m.title?.romaji || "Untitled"),
      totalChapters: Number(m.chapters) || 0,
      remoteUrl: String(m.siteUrl || `https://anilist.co/manga/${m.id}`),
      coverUrl: m.coverImage?.medium || "",
      status: ANILIST_TO_STATUS[m.mediaListEntry?.status] || TRACKER_STATUS.READING,
      lastChapterRead: Number(m.mediaListEntry?.progress) || 0,
      score: Number(m.mediaListEntry?.score) || 0,
    }));
  }

  async fetchUserMangaList({ userId = null, userName = null } = {}) {
    let targetUserId = userId;
    if (!targetUserId && !userName) {
      const viewer = await this.getViewer();
      targetUserId = viewer.id;
    }
    const data = await this.graphql(
      `query ($userId: Int, $userName: String) {
        MediaListCollection(userId: $userId, userName: $userName, type: MANGA) {
          lists {
            name
            entries {
              status
              progress
              score(format: POINT_10_DECIMAL)
              media {
                id
                idMal
                siteUrl
                chapters
                status
                genres
                title { userPreferred romaji english }
                coverImage { large medium }
              }
            }
          }
        }
      }`,
      { userId: targetUserId ? Number(targetUserId) : undefined, userName: userName || undefined },
    );
    return parseAniListMediaListCollection(data);
  }

  async updateProgress({ remoteId, lastChapterRead, status = TRACKER_STATUS.READING, score = null }) {
    if (!this.accessToken) throw new Error("Connect AniList first to push progress");
    const variables = {
      mediaId: Number(remoteId),
      progress: Math.max(0, Math.floor(Number(lastChapterRead) || 0)),
      status: STATUS_TO_ANILIST[Number(status)] || "CURRENT",
    };
    if (score !== null && score !== undefined && Number(score) >= 0) {
      variables.score = Number(score);
    }
    const data = await this.graphql(
      `mutation ($mediaId: Int, $progress: Int, $status: MediaListStatus, $score: Float) {
        SaveMediaListEntry(mediaId: $mediaId, progress: $progress, status: $status, score: $score) {
          id
          status
          progress
          score(format: POINT_10_DECIMAL)
        }
      }`,
      variables,
    );
    const saved = data?.SaveMediaListEntry || {};
    return {
      remoteId: Number(remoteId),
      status: ANILIST_TO_STATUS[saved.status] || Number(status) || TRACKER_STATUS.READING,
      lastChapterRead: Number(saved.progress ?? variables.progress) || 0,
      score: Number(saved.score ?? score ?? 0) || 0,
    };
  }
}

export class MyAnimeListTrackerClient {
  constructor({ accessToken = "", httpFetch = globalThis.fetch, apiBase = "https://api.myanimelist.net/v2" } = {}) {
    this.accessToken = String(accessToken || "").trim();
    this.httpFetch = httpFetch;
    this.apiBase = String(apiBase || "https://api.myanimelist.net/v2").replace(/\/+$/, "");
  }

  authHeaders(extra = {}) {
    if (!this.accessToken) throw new Error("MyAnimeList access token is required");
    return {
      Authorization: `Bearer ${this.accessToken}`,
      Accept: "application/json",
      ...extra,
    };
  }

  async getViewer() {
    const res = await this.httpFetch(`${this.apiBase}/users/@me?fields=id,name`, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res?.ok) throw new Error(`MyAnimeList HTTP ${res?.status || 0}`);
    const data = await res.json();
    if (!data?.id) throw new Error("Invalid MyAnimeList token");
    return { id: Number(data.id), username: String(data.name || "MAL") };
  }

  async searchManga(query, limit = 8) {
    const q = String(query || "").trim();
    if (!q) return [];
    const url = `${this.apiBase}/manga?q=${encodeURIComponent(q)}&limit=${Math.min(20, limit)}&fields=num_chapters,my_list_status,main_picture`;
    const res = await this.httpFetch(url, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res?.ok) throw new Error(`MyAnimeList HTTP ${res?.status || 0}`);
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    return list.map((row) => {
      const m = row?.node || {};
      const st = m.my_list_status || {};
      return {
        trackerId: TRACKER_ID_MAL,
        remoteId: Number(m.id),
        title: String(m.title || "Untitled"),
        totalChapters: Number(m.num_chapters) || 0,
        remoteUrl: `https://myanimelist.net/manga/${m.id}`,
        coverUrl: m.main_picture?.medium || "",
        status: MAL_TO_STATUS[st.status] || TRACKER_STATUS.READING,
        lastChapterRead: Number(st.num_chapters_read) || 0,
        score: Number(st.score) || 0,
      };
    });
  }

  async fetchUserMangaList(limit = 300) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 300));
    const url = `${this.apiBase}/users/@me/mangalist?fields=list_status,num_chapters,main_picture,genres,status&limit=${safeLimit}&sort=list_updated_at`;
    const res = await this.httpFetch(url, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res?.ok) throw new Error(`MyAnimeList HTTP ${res?.status || 0}`);
    const json = await res.json();
    return parseMalUserMangaList(json);
  }

  async updateProgress({ remoteId, lastChapterRead, status = TRACKER_STATUS.READING, score = null }) {
    const params = new URLSearchParams();
    params.set("status", STATUS_TO_MAL[Number(status)] || "reading");
    params.set("num_chapters_read", String(Math.max(0, Math.floor(Number(lastChapterRead) || 0))));
    if (score !== null && score !== undefined && Number(score) >= 0) {
      params.set("score", String(Math.max(0, Math.min(10, Math.round(Number(score))))));
    }
    const res = await this.httpFetch(`${this.apiBase}/manga/${Number(remoteId)}/my_list_status`, {
      method: "PUT",
      headers: this.authHeaders({ "Content-Type": "application/x-www-form-urlencoded" }),
      body: params.toString(),
    });
    if (!res?.ok) throw new Error(`MyAnimeList HTTP ${res?.status || 0}`);
    const saved = await res.json();
    return {
      remoteId: Number(remoteId),
      status: MAL_TO_STATUS[saved?.status] || Number(status) || TRACKER_STATUS.READING,
      lastChapterRead: Number(saved?.num_chapters_read ?? lastChapterRead) || 0,
      score: Number(saved?.score ?? score ?? 0) || 0,
    };
  }
}

export class KitsuTrackerClient {
  constructor({ accessToken = "", userId = null, httpFetch = globalThis.fetch, apiBase = "https://kitsu.io/api/edge" } = {}) {
    this.accessToken = String(accessToken || "").trim();
    this.userId = userId ? String(userId) : null;
    this.httpFetch = httpFetch;
    this.apiBase = String(apiBase || "https://kitsu.io/api/edge").replace(/\/+$/, "");
  }

  headers(extra = {}) {
    const out = {
      Accept: "application/vnd.api+json",
      ...extra,
    };
    if (this.accessToken) {
      out.Authorization = `Bearer ${this.accessToken}`;
    }
    return out;
  }

  async getViewer() {
    if (!this.accessToken) throw new Error("Kitsu access token is required");
    const res = await this.httpFetch(`${this.apiBase}/users?filter[self]=true`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res?.ok) throw new Error(`Kitsu HTTP ${res?.status || 0}`);
    const json = await res.json();
    const user = Array.isArray(json?.data) ? json.data[0] : null;
    if (!user?.id) throw new Error("Invalid Kitsu token");
    return { id: String(user.id), username: String(user.attributes?.name || "Kitsu") };
  }

  async searchManga(query, limit = 8) {
    const q = String(query || "").trim();
    if (!q) return [];
    const url = `${this.apiBase}/manga?filter[text]=${encodeURIComponent(q)}&page[limit]=${Math.min(20, limit)}`;
    const res = await this.httpFetch(url, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res?.ok) throw new Error(`Kitsu HTTP ${res?.status || 0}`);
    const json = await res.json();
    const items = Array.isArray(json?.data) ? json.data : [];
    return items.map((m) => {
      const attrs = m?.attributes || {};
      const slug = attrs.slug || m.id;
      return {
        trackerId: TRACKER_ID_KITSU,
        remoteId: Number(m.id) || 0,
        title: String(attrs.canonicalTitle || attrs.titles?.en || attrs.titles?.en_jp || "Untitled"),
        totalChapters: Number(attrs.chapterCount) || 0,
        remoteUrl: `https://kitsu.app/manga/${slug}`,
        coverUrl: String(attrs.posterImage?.medium || attrs.posterImage?.small || ""),
        status: TRACKER_STATUS.READING,
        lastChapterRead: 0,
        score: 0,
      };
    });
  }

  async updateProgress({ remoteId, lastChapterRead, status = TRACKER_STATUS.READING, score = null }) {
    if (!this.accessToken) throw new Error("Connect Kitsu first to push progress");
    let uid = this.userId;
    if (!uid) {
      const viewer = await this.getViewer();
      uid = viewer.id;
      this.userId = uid;
    }
    const existingRes = await this.httpFetch(
      `${this.apiBase}/library-entries?filter[userId]=${encodeURIComponent(uid)}&filter[mangaId]=${encodeURIComponent(String(remoteId))}`,
      { method: "GET", headers: this.headers() },
    );
    if (!existingRes?.ok) throw new Error(`Kitsu HTTP ${existingRes?.status || 0}`);
    const existingJson = await existingRes.json();
    const existingEntry = Array.isArray(existingJson?.data) ? existingJson.data[0] : null;

    const attributes = {
      status: STATUS_TO_KITSU[Number(status)] || "current",
      progress: Math.max(0, Math.floor(Number(lastChapterRead) || 0)),
    };
    if (score !== null && score !== undefined && Number(score) > 0) {
      attributes.ratingTwenty = Math.max(2, Math.min(20, Math.round(Number(score) * 2)));
    }

    const res = existingEntry?.id
      ? await this.httpFetch(`${this.apiBase}/library-entries/${encodeURIComponent(existingEntry.id)}`, {
          method: "PATCH",
          headers: this.headers({ "Content-Type": "application/vnd.api+json" }),
          body: JSON.stringify({ data: { id: existingEntry.id, type: "libraryEntries", attributes } }),
        })
      : await this.httpFetch(`${this.apiBase}/library-entries`, {
          method: "POST",
          headers: this.headers({ "Content-Type": "application/vnd.api+json" }),
          body: JSON.stringify({
            data: {
              type: "libraryEntries",
              attributes,
              relationships: {
                user: { data: { type: "users", id: uid } },
                manga: { data: { type: "manga", id: String(remoteId) } },
              },
            },
          }),
        });
    if (!res?.ok) throw new Error(`Kitsu HTTP ${res?.status || 0}`);
    const saved = await res.json();
    const savedAttrs = saved?.data?.attributes || {};
    return {
      remoteId: Number(remoteId),
      status: KITSU_TO_STATUS[savedAttrs.status] || Number(status) || TRACKER_STATUS.READING,
      lastChapterRead: Number(savedAttrs.progress ?? attributes.progress) || 0,
      score: savedAttrs.ratingTwenty ? Number(savedAttrs.ratingTwenty) / 2 : Number(score || 0),
    };
  }
}

export class MangaUpdatesTrackerClient {
  constructor({ accessToken = "", httpFetch = globalThis.fetch, apiBase = "https://api.mangaupdates.com/v1" } = {}) {
    this.accessToken = String(accessToken || "").trim();
    this.httpFetch = httpFetch;
    this.apiBase = String(apiBase || "https://api.mangaupdates.com/v1").replace(/\/+$/, "");
  }

  headers(extra = {}) {
    const out = {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...extra,
    };
    if (this.accessToken) {
      out.Authorization = `Bearer ${this.accessToken}`;
    }
    return out;
  }

  async getViewer() {
    if (!this.accessToken) throw new Error("MangaUpdates session token is required");
    const res = await this.httpFetch(`${this.apiBase}/account/profile`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res?.ok) throw new Error(`MangaUpdates HTTP ${res?.status || 0}`);
    const json = await res.json();
    if (!json?.user_id) throw new Error("Invalid MangaUpdates token");
    return { id: Number(json.user_id), username: String(json.username || "MangaUpdates") };
  }

  async searchManga(query, limit = 8) {
    const q = String(query || "").trim();
    if (!q) return [];
    const res = await this.httpFetch(`${this.apiBase}/series/search`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ search: q, perpage: Math.min(20, limit) }),
    });
    if (!res?.ok) throw new Error(`MangaUpdates HTTP ${res?.status || 0}`);
    const json = await res.json();
    const results = Array.isArray(json?.results) ? json.results : [];
    return results.map((row) => {
      const rec = row?.record || {};
      const id = Number(rec.series_id) || 0;
      return {
        trackerId: TRACKER_ID_MANGA_UPDATES,
        remoteId: id,
        title: String(rec.title || "Untitled"),
        totalChapters: Number(rec.latest_chapter) || 0,
        remoteUrl: String(rec.url || `https://www.mangaupdates.com/series.html?id=${id}`),
        coverUrl: String(rec.image?.url?.thumb || rec.image?.url?.original || ""),
        status: TRACKER_STATUS.READING,
        lastChapterRead: 0,
        score: 0,
      };
    });
  }

  async updateProgress({ remoteId, lastChapterRead, status = TRACKER_STATUS.READING, score = null }) {
    if (!this.accessToken) throw new Error("Connect MangaUpdates first to push progress");
    const listId =
      Number(status) === TRACKER_STATUS.COMPLETED
        ? 2
        : Number(status) === TRACKER_STATUS.ON_HOLD
          ? 4
          : Number(status) === TRACKER_STATUS.DROPPED
            ? 3
            : Number(status) === TRACKER_STATUS.PLAN_TO_READ
              ? 1
              : 0;
    const progress = Math.max(0, Math.floor(Number(lastChapterRead) || 0));
    const res = await this.httpFetch(`${this.apiBase}/lists/series/update`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify([
        {
          series: { id: Number(remoteId) },
          list_id: listId,
          status: { chapter: progress },
        },
      ]),
    });
    if (!res?.ok) throw new Error(`MangaUpdates HTTP ${res?.status || 0}`);
    return {
      remoteId: Number(remoteId),
      status: Number(status) || TRACKER_STATUS.READING,
      lastChapterRead: progress,
      score: Number(score || 0),
    };
  }
}
