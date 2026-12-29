// CF frontend API client — the thin bits around the browser import/export glue.
//
// import.ts / export.ts already own the heavy binary flows; this covers the
// plain metadata calls (list catalogs, catalog info, movie CRUD) so a Vue app
// can drive the whole port from one module.

import type { CatalogRow, CustomFieldDefRow, MovieRow } from "../amc/mapping";
import { sha256Hex, blobKey, isBlobKey } from "../amc/posterkey";
import { sweepAll } from "../browser/sweep";
import { serverError } from "../browser/servererror";
import { dateToDelphi } from "./fields";

export type { CatalogRow, CustomFieldDefRow, MovieRow };
export { importAmcFile } from "../browser/import";
export { exportAmcFile, downloadAmcFile, UnfinishedReimportError } from "../browser/export";

// --- session (tenant + auth header) ----------------------------------------
//
// The Worker takes the tenant from the JWT; it is kept here only to build poster
// keys.

let _tenantId = "default";
let _authHeader: string | undefined;

export function setSession(tenantId: string, authHeader?: string): void {
  _tenantId = tenantId;
  _authHeader = authHeader;
}

/**
 * Options object the import/export helpers expect.
 *
 * `fetcher` matters: import/export are the two LONG flows (one request per
 * poster), so they can easily outlive the ~1h access token. Handing them the
 * live `authedFetch` — rather than only the token string, which would be frozen
 * at call time — means each of their requests reads the current token and
 * transparently refreshes on a 401 instead of failing halfway through.
 */
export function session(): {
  tenantId: string;
  authHeader?: string;
  fetcher: AuthedFetch;
} {
  return { tenantId: _tenantId, authHeader: _authHeader, fetcher: authedFetch };
}

const requestError = (action: string, res: Response): Promise<Error> =>
  serverError(res, `${action} -> ${res.status}`);

// --- auth ------------------------------------------------------------------
//
// register/login return { access_token, tenant_id } and set an httpOnly refresh
// cookie (scoped to /api/auth). We stash the access token in-memory and mirror
// it into the session so import/export/CRUD all authenticate. The refresh
// cookie survives a reload; call restoreSession() on app boot to swap it for a
// fresh access token without re-prompting.

interface AuthResponse {
  access_token: string;
  tenant_id: string;
}

async function authPost(path: string, body?: unknown): Promise<AuthResponse> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include", // send/receive the refresh cookie
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw Object.assign(await requestError(path, res), { status: res.status });
  return res.json() as Promise<AuthResponse>;
}

function adoptSession(r: AuthResponse): AuthResponse {
  setSession(r.tenant_id, `Bearer ${r.access_token}`);
  return r;
}

export const auth = {
  /** First-run probe: true when no account exists yet, so the gate should offer
   *  "create account" instead of "sign in". Mirrors pm's `/setup`. Fails closed
   *  (false → show login) if the endpoint is unreachable. */
  needsSetup: async (): Promise<boolean> => {
    try {
      const res = await fetch("/api/auth/status", { credentials: "include" });
      if (!res.ok) return false;
      const j = (await res.json()) as { needs_setup?: boolean };
      return j.needs_setup === true;
    } catch {
      return false;
    }
  },

  register: (email: string, password: string) =>
    authPost("/api/auth/register", { email, password }).then(adoptSession),

  login: (emailOrUsername: string, password: string) =>
    authPost("/api/auth/login", { email: emailOrUsername, password }).then(adoptSession),

  /** Swap the httpOnly refresh cookie for a fresh access token. Returns false
   *  when there is no valid session (fresh visitor or expired refresh). */
  restoreSession: async (): Promise<boolean> => {
    try {
      adoptSession(await authPost("/api/auth/refresh"));
      return true;
    } catch {
      return false;
    }
  },

  logout: async (): Promise<void> => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    } finally {
      setSession("default", undefined);
    }
  },
};

function headers(extra: Record<string, string> = {}): HeadersInit {
  const h: Record<string, string> = { ...extra };
  if (_authHeader) h.authorization = _authHeader;
  return h;
}

// The access token lives ~1h; on a 401 we transparently swap the httpOnly
// refresh cookie for a fresh token (once, deduped across concurrent calls) and
// retry, so a tab left open past the TTL keeps working instead of erroring out.
let refreshing: Promise<boolean> | null = null;

/** fetch() that adds the current auth headers and retries once after a refresh. */
export type AuthedFetch = (
  path: string,
  init?: RequestInit,
  extra?: Record<string, string>,
) => Promise<Response>;

async function authedFetch(path: string, init: RequestInit = {}, extra: Record<string, string> = {}): Promise<Response> {
  const send = () => fetch(path, { ...init, headers: headers(extra) });
  let res = await send();
  if (res.status === 401 && _authHeader) {
    refreshing ??= auth.restoreSession().finally(() => (refreshing = null));
    if (await refreshing) res = await send();
  }
  return res;
}

async function jget<T>(path: string): Promise<T> {
  const res = await authedFetch(path);
  if (!res.ok) throw await requestError(path, res);
  return res.json() as Promise<T>;
}

/** Re-encode any browser-decodable image blob to JPEG bytes via a canvas.
 *  A passthrough for images already JPEG would still need decoding to strip
 *  odd color profiles, so we always round-trip through the canvas. */
async function toJpeg(blob: Blob, quality = 0.9): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas 2d context unavailable");
    ctx.drawImage(bitmap, 0, 0);
    const out = await canvas.convertToBlob({ type: "image/jpeg", quality });
    return new Uint8Array(await out.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

// --- catalog + movie metadata ----------------------------------------------

export interface CatalogInfo extends CatalogRow {
  movie_count: number;
  custom_field_defs: CustomFieldDefRow[];
}

/** One "extra" record attached to a movie (behind-the-scenes clips, trailers…).
 *  The editor manages the text fields + `checked`; `id`/`ordinal`/`pic_path`/
 *  `poster_key` round-trip so the Worker preserves an extra's existing poster. */
export interface Extra {
  id?: string;
  ordinal?: number;
  checked: number;
  tag: string;
  title: string;
  category: string;
  url: string;
  description: string;
  comments: string;
  created_by: string;
  pic_path?: string;
  poster_key?: string | null;
}

export const cf = {
  listCatalogs: () => jget<CatalogRow[]>("/api/catalogs"),

  catalogInfo: (id: string) => jget<CatalogInfo>(`/api/catalog/${encodeURIComponent(id)}/info`),

  // Walk the server's bounded pages and return the full list, so callers keep the
  // simple "all movies in memory" model (instant client-side search) while the
  // Worker never runs one unbounded query. A change between two pages shifts the
  // offsets, which skips or repeats a film: start over, but at most twice.
  listMovies: async (
    id: string,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<MovieRow[]> => {
    const PAGE = 500;
    for (let restarts = 0; ; restarts++) {
      const all = new Map<string, MovieRow>();
      let total: number | undefined;
      for (let offset = 0; ; offset += PAGE) {
        const res = await jget<{ movies: MovieRow[]; total: number }>(
          `/api/catalog/${encodeURIComponent(id)}/movies?limit=${PAGE}&offset=${offset}`,
        );
        for (const m of res.movies) all.set(m.id, m);
        const read = offset + res.movies.length;
        const last = res.movies.length < PAGE || read >= res.total;
        const shifted = res.total !== (total ??= res.total) || all.size < read || (last && read !== total);
        if (shifted && restarts < 2) break;
        onProgress?.(all.size, res.total);
        if (last) return [...all.values()];
      }
    }
  },

  getMovie: (id: string) => jget<MovieRow & { extras: Extra[] }>(`/api/movies/${encodeURIComponent(id)}`),

  /** Update a movie. Also carries the catalog's new content_rev (a mutation
   *  like any other) so the caller's sync button stays accurate without
   *  re-fetching the catalog row. */
  updateMovie: async (
    id: string,
    patch: Partial<MovieRow> & { extras?: Extra[] },
  ): Promise<MovieRow & { extras: Extra[]; content_rev?: number }> => {
    const res = await authedFetch(`/api/movies/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(patch),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("update movie", res);
    return res.json() as Promise<MovieRow & { extras: Extra[]; content_rev?: number }>;
  },

  /** Delete a movie. Returns the catalog's new content_rev so the caller's sync
   *  button stays accurate without re-fetching the catalog row. */
  deleteMovie: async (id: string): Promise<number | undefined> => {
    const res = await authedFetch(`/api/movies/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw await requestError("delete movie", res);
    if (res.status === 204) return undefined; // pre-migration Workers
    const body = (await res.json().catch(() => ({}))) as { content_rev?: number };
    return body.content_rev;
  },

  /** Delete a catalog and all its posters. The rows go in the first request;
   *  the R2 sweep is bounded per request, so loop until the prefix is clear. */
  deleteCatalog: async (id: string): Promise<void> => {
    await sweepAll(authedFetch, `/api/catalog/${encodeURIComponent(id)}`, "DELETE");
  },

  /** Adopt a cloud origin for a catalog that had none (first cloud push). */
  setSourceRef: async (id: string, sourceRef: string): Promise<void> => {
    const res = await authedFetch(`/api/catalog/${encodeURIComponent(id)}/source-ref`, {
      method: "POST",
      body: JSON.stringify({ source_ref: sourceRef }),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("set source_ref", res);
  },

  /** Record the outcome of a push. `syncedRev` must be the content_rev the
   *  push COVERED (captured before the upload), not the current one; `reimport`
   *  is the token of a finished re-import. Rejects with a readable message
   *  when a later sync or re-import overtook it. */
  setSyncState: async (
    catalogId: string,
    s: {
      synced_rev: number; content_hash: string; remote_fingerprint: string; remote_size: number;
      reimport?: number;
    },
  ): Promise<void> => {
    const res = await authedFetch(
      `/api/catalog/${encodeURIComponent(catalogId)}/sync-state`,
      { method: "POST", body: JSON.stringify(s) },
      { "content-type": "application/json" },
    );
    if (res.status === 409) {
      throw new Error(
        "This library was re-imported or synced on another device meanwhile, so it is not marked as synced. Please check its status before syncing again.",
      );
    }
    if (!res.ok) throw await requestError("sync-state", res);
  },

  /** Batch-record remote check verdicts from one tree read. */
  setRemoteStates: async (
    states: Array<{
      id: string;
      state: "match" | "differs" | "missing";
      remote_fingerprint?: string | null;
      remote_size?: number | null;
    }>,
  ): Promise<void> => {
    if (!states.length) return;
    const res = await authedFetch(
      "/api/catalogs/remote-state",
      { method: "POST", body: JSON.stringify({ states }) },
      { "content-type": "application/json" },
    );
    if (!res.ok) throw await requestError("remote-state", res);
  },

  /** Create a movie in a catalog. The Worker assigns the next on-disk number;
   *  pass any editable columns to prefill (e.g. an OMDb patch). Date Added
   *  defaults to today here: the Worker only knows the UTC day. Also carries
   *  the catalog's new content_rev so the caller's sync button stays accurate
   *  without re-fetching the catalog row. */
  createMovie: async (
    catalogId: string,
    patch: Partial<MovieRow> = {},
  ): Promise<MovieRow & { content_rev?: number }> => {
    const res = await authedFetch(`/api/catalog/${encodeURIComponent(catalogId)}/movies`, {
      method: "POST",
      body: JSON.stringify({ ...patch, date: patch.date ?? dateToDelphi(new Date()) }),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("create movie", res);
    return res.json() as Promise<MovieRow & { content_rev?: number }>;
  },

  /** Store poster bytes under a content-addressed key. */
  putPoster: async (key: string, bytes: Uint8Array): Promise<void> => {
    const res = await authedFetch("/api/import/poster", {
      method: "PUT",
      body: bytes as BodyInit,
    }, { "x-poster-key": key, "content-type": "application/octet-stream" });
    if (!res.ok) throw await requestError("store poster", res);
  },

  /** Re-encode an image to JPEG (the format .amc embeds) and store it as the
   *  movie's poster. The caller then drops the old one (deleteLegacyPoster).
   *
   *  The key is the hash of the bytes, never the movie id: overwriting a key in
   *  place would serve the old poster from the immutable cache for a year. */
  setPicture: async (
    movie: MovieRow,
    image: Blob,
  ): Promise<MovieRow & { content_rev?: number }> => {
    const jpeg = await toJpeg(image);
    const key = blobKey(_tenantId, movie.catalog_id, await sha256Hex(jpeg));
    await cf.putPoster(key, jpeg);
    return cf.updateMovie(movie.id, { poster_key: key, pic_path: ".jpg" });
  },

  /**
   * Set a movie's poster from an image URL. The heavy lifting stays in the
   * browser (consistent with import/export): the Worker only proxies the fetch
   * to dodge the IMDb CDN's missing CORS headers.
   *
   * Also carries the catalog's new content_rev (via the underlying
   * updateMovie call) so the caller's sync button stays accurate without
   * re-fetching the catalog row.
   */
  setPictureFromUrl: async (
    movie: MovieRow,
    imageUrl: string,
  ): Promise<MovieRow & { content_rev?: number }> => {
    const proxied = await authedFetch(`/api/proxy-image?url=${encodeURIComponent(imageUrl)}`);
    if (!proxied.ok) throw await requestError("fetch image", proxied);
    const updated = await cf.setPicture(movie, await proxied.blob());
    if (movie.poster_key) await cf.deleteLegacyPoster(movie.poster_key);
    return updated;
  },

  // NOTE: /api/poster is Bearer-gated, so a bare <img src="/api/poster?..."> will
  // 401 — an <img> can't send an Authorization header. Use posterObjectUrl() to
  // fetch the bytes with the session header and bind the returned object URL to
  // the <img>. Remember to URL.revokeObjectURL() when the element goes away.
  posterObjectUrl: async (key: string): Promise<string> => {
    // `no-store` exists for LEGACY keys only. Those are overwritten in place, so
    // the browser can hold an ETag without the body and the server answers 304
    // with no bytes — which surfaced as posters intermittently failing to load
    // on mobile. A blob key is immutable, so it is never revalidated and that
    // path cannot arise: let it cache, and the list/detail views get the same
    // win export does.
    const res = await authedFetch(
      `/api/poster?key=${encodeURIComponent(key)}`,
      isBlobKey(key) ? {} : { cache: "no-store" },
    );
    if (!res.ok) throw await requestError("poster", res);
    return URL.createObjectURL(await res.blob());
  },

  /** Delete the LEGACY poster object a movie no longer points at. No-op for blob
   *  keys (a hash can be shared, so only the GC may remove one). Best-effort: the
   *  edit already succeeded, so a failure (offline, DNS, CORS, …) must not be
   *  reported as a failed one — it just leaves an orphan. */
  deleteLegacyPoster: async (key: string): Promise<void> => {
    if (isBlobKey(key)) return;
    try {
      const res = await authedFetch(`/api/poster?key=${encodeURIComponent(key)}`, { method: "DELETE" });
      if (!res.ok) console.warn(`deleteLegacyPoster: ${key} -> ${res.status}`);
    } catch (e) {
      console.warn(`deleteLegacyPoster: ${key}`, e);
    }
  },

  /** Reclaim superseded poster blobs, one R2 page per request. Best-effort:
   *  any failure just leaves the orphans for next time. Returns how many were
   *  deleted. */
  gcPosters: async (catalogId: string): Promise<number> => {
    let deleted = 0;
    let cursor: string | null = null;
    try {
      do {
        const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const res = await authedFetch(
          `/api/catalog/${encodeURIComponent(catalogId)}/gc-posters${qs}`,
          { method: "POST" },
        );
        if (!res.ok) break;
        const page = (await res.json()) as { deleted: number; next: string | null };
        deleted += page.deleted;
        cursor = page.next;
      } while (cursor);
    } catch {
      /* orphans are harmless; try again after the next re-import */
    }
    return deleted;
  },
};

// --- OMDb / IMDb lookup ----------------------------------------------------
//
// The only metadata source kept for the POC. `search` returns pick-list rows;
// `fetch` returns a { patch, poster_url } — apply `patch` to the movie via
// updateMovie, then hand `poster_url` to setPictureFromUrl for the artwork.

export interface OmdbSuggestion {
  label: string;
  tt: string;
  url: string;
  year?: number;
  kind?: string;
}

/** All ratings on the stored 0–100 scale (rule 3); null = source has none. */
export interface Ratings {
  imdb: number | null;
  rt: number | null;
  metacritic: number | null;
}

export interface OmdbResult {
  patch: Partial<MovieRow>;
  poster_url: string;
  ratings: Ratings;
}

export interface OmdbKeyState {
  hasKey: boolean; // a usable key exists (personal or global fallback)
  personal: boolean; // this user has their own key stored
}
export type KeyState = OmdbKeyState;

/** The per-user encrypted key endpoints, same contract for OMDb and TMDB. */
function keyApi(which: "omdb" | "tmdb") {
  const label = which === "omdb" ? "OMDb" : "TMDB";
  return {
    /** Whether a key is available (never returns the key itself). */
    keyState: () => jget<KeyState>(`/api/${which}/key`),
    /** Set (string), keep ("" / undefined), or clear (null) the personal key. */
    saveKey: async (key: string | null): Promise<KeyState> => {
      const res = await authedFetch(`/api/${which}/key`, {
        method: "PUT",
        body: JSON.stringify({ key }),
      }, { "content-type": "application/json" });
      if (!res.ok) throw await requestError(`save ${label} key`, res);
      return res.json() as Promise<KeyState>;
    },
  };
}

export const omdb = {
  search: (query: string) =>
    jget<OmdbSuggestion[]>(`/api/omdb/search?q=${encodeURIComponent(query)}`),

  fetch: (ttOrUrl: string) =>
    jget<OmdbResult>(`/api/omdb/fetch?i=${encodeURIComponent(ttOrUrl)}`),

  ...keyApi("omdb"),
};

export const tmdb = {
  ...keyApi("tmdb"),
  /** Every streaming service in a region, for the subscription picker. */
  services: (region: string) =>
    jget<Omit<Provider, "kind">[]>(`/api/tmdb/services?region=${encodeURIComponent(region)}`),
};

// --- ratings + streaming for the header (display-only, cached 7 d) ---------

export interface Provider {
  id: number;
  name: string;
  logo: string;
  kind: "flatrate" | "free" | "ads";
}

export interface ExtInfo {
  ratings: Ratings | null;
  providers: { link: string; list: Provider[] } | null;
  region: string;
  fetched_at: number;
  missing: ("omdb" | "tmdb")[];
}

export const extinfo = {
  get: (tt: string, region: string, refresh = false) =>
    jget<ExtInfo>(
      `/api/extinfo?i=${encodeURIComponent(tt)}&region=${encodeURIComponent(region)}${refresh ? "&refresh=1" : ""}`,
    ),
};

// --- app settings (field visibility + search field) ------------------------

export interface AppSettings {
  field_visibility: { desktop: Record<string, boolean>; mobile: Record<string, boolean> };
  search_field: string;
}

export const settings = {
  get: () => jget<AppSettings>("/api/settings"),

  save: async (s: AppSettings): Promise<AppSettings> => {
    const res = await authedFetch("/api/settings", {
      method: "PUT",
      body: JSON.stringify(s),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("save settings", res);
    return res.json() as Promise<AppSettings>;
  },
};

// --- cloud sync config -----------------------------------------------------
//
// Per-user provider + .amc path + an OPTIONAL credential encrypted at rest by
// the Worker (see worker/crypto.ts). `get` never returns the secret — only a
// `hasCredential` flag; `connect` is the explicit call that hands the decrypted
// credential back so the browser can log in to the provider.

export interface CloudConfig {
  provider: string;
  path: string;
  hasCredential: boolean;
  updatedAt: number;
}

export const cloud = {
  /** All of this user's provider rows (empty when nothing configured). */
  get: () => jget<CloudConfig[]>("/api/cloud"),

  /** Save one provider's path and, optionally, its credential:
   *  omit / "" = keep stored, `null` = forget it, a string = encrypt + store. */
  save: async (patch: {
    provider: string;
    path?: string;
    credential?: string | null;
  }): Promise<CloudConfig> => {
    const res = await authedFetch("/api/cloud", {
      method: "PUT",
      body: JSON.stringify(patch),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("save cloud config", res);
    return res.json() as Promise<CloudConfig>;
  },

  /** Fetch the DECRYPTED credential for one provider to log in with. */
  connect: async (provider: string): Promise<{ provider: string; path: string; credential: string }> => {
    const res = await authedFetch("/api/cloud/connect", {
      method: "POST",
      body: JSON.stringify({ provider }),
    }, { "content-type": "application/json" });
    if (!res.ok) throw await requestError("cloud connect", res);
    return res.json() as Promise<{ provider: string; path: string; credential: string }>;
  },
};
