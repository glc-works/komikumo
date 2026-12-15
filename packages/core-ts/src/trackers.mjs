/**
 * Active 2-way external tracker clients for AniList (GraphQL v2) and MyAnimeList (API v2).
 * Compatible with Mihon Sync's Sync v1 `TRACK_UPSERT` / `TRACK_DELETE` IDs:
 *   1 = MyAnimeList
 *   2 = AniList
 */

export const TRACKER_ID_MAL = 1;
export const TRACKER_ID_ANILIST = 2;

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
