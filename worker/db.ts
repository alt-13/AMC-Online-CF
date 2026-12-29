// D1 access helpers for the AMC Worker.
//
// Kept tiny and explicit: no ORM, no query builder. Every statement is a
// prepared, parameterised D1 call so the Worker stays well under the Free-plan
// 10ms CPU budget per request.

import type {
  CatalogRow,
  CustomFieldDefRow,
  MovieRow,
  ImportResult,
} from "../amc/mapping";
import { MAX_INT32, toInt32 } from "../amc/types";

export type ExtraRow = ImportResult["extras"][number];

export interface Env {
  DB: D1Database;
  R2: R2Bucket;
  ASSETS: Fetcher;
  /** Limits login attempts. Optional: without the binding, login is unlimited. */
  LOGIN_LIMITER?: RateLimit;
  /** HS256 / PBKDF2 secret. Set with: wrangler secret put AUTH_SECRET */
  AUTH_SECRET: string;
  /** Optional separate key for encrypting stored cloud credentials. Falls back
   *  to AUTH_SECRET when unset. Set one if you ever rotate AUTH_SECRET so stored
   *  Mega credentials survive the rotation. wrangler secret put ENCRYPTION_SECRET */
  ENCRYPTION_SECRET?: string;
  /** OPTIONAL global fallback OMDb key. The key is normally per-user (set in
   *  Settings, encrypted in user_settings.omdb_key), so a deploy needs no OMDb
   *  secret at all. Set this only to give every user a shared default:
   *  wrangler secret put OMDB_API_KEY  (free key at omdbapi.com). */
  OMDB_API_KEY?: string;
  /** OPTIONAL global fallback TMDB key, same model as OMDB_API_KEY. */
  TMDB_API_KEY?: string;
}

// --- users -----------------------------------------------------------------

export interface UserRow {
  id: string;
  email: string;
  email_lower: string;
  password_hash: string;
  created_at: number;
}

export async function getUserByEmail(env: Env, email: string): Promise<UserRow | null> {
  return env.DB.prepare(`SELECT * FROM users WHERE email_lower = ?`)
    .bind(email.trim().toLowerCase())
    .first<UserRow>();
}

/** True if an account with this id still exists. A single indexed PK lookup —
 *  cheap enough to run on the auth gate so a validly-signed token whose account
 *  is gone (DB reset, user deleted) is rejected with 401 instead of blowing up
 *  later on a FOREIGN KEY write (user_cloud / user_settings both REFERENCES users). */
export async function userExists(env: Env, id: string): Promise<boolean> {
  const row = await env.DB.prepare(`SELECT 1 AS ok FROM users WHERE id = ?`).bind(id).first<{ ok: number }>();
  return row !== null;
}

/** How many accounts exist. 0 means first-run: registration is open to create
 *  the single operator account (see the pm-style bootstrap in worker/index.ts). */
export async function countUsers(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>();
  return row?.n ?? 0;
}

export async function insertUser(env: Env, u: UserRow): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO users (id, email, email_lower, password_hash, created_at) VALUES (?,?,?,?,?)`,
  )
    .bind(u.id, u.email, u.email_lower, u.password_hash, u.created_at)
    .run();
}

// --- user cloud config -----------------------------------------------------

export interface UserCloudRow {
  user_id: string;
  provider: string;
  path: string;
  credential: string | null; // base64(iv‖AES-GCM ct), NULL if none
  updated_at: number;
}

export async function getUserCloud(
  env: Env,
  userId: string,
  provider: string,
): Promise<UserCloudRow | null> {
  return env.DB.prepare(`SELECT * FROM user_cloud WHERE user_id = ? AND provider = ?`)
    .bind(userId, provider)
    .first<UserCloudRow>();
}

export async function listUserClouds(env: Env, userId: string): Promise<UserCloudRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM user_cloud WHERE user_id = ?`)
    .bind(userId)
    .all<UserCloudRow>();
  return results ?? [];
}

export async function upsertUserCloud(env: Env, row: UserCloudRow): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_cloud (user_id, provider, path, credential, updated_at)
       VALUES (?,?,?,?,?)
     ON CONFLICT(user_id, provider) DO UPDATE SET
       path       = excluded.path,
       credential = excluded.credential,
       updated_at = excluded.updated_at`,
  )
    .bind(row.user_id, row.provider, row.path, row.credential, row.updated_at)
    .run();
}

// --- user settings ---------------------------------------------------------

/** Raw settings JSON for a user, or null if they've never saved any. */
export async function getUserSettings(env: Env, userId: string): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT data FROM user_settings WHERE user_id = ?`)
    .bind(userId)
    .first<{ data: string }>();
  return row?.data ?? null;
}

export async function upsertUserSettings(
  env: Env,
  userId: string,
  data: string,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, data, updated_at) VALUES (?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  )
    .bind(userId, data, now)
    .run();
}

/** The encrypted per-user API-key columns on user_settings. A union, never a
 *  free string: the column name is interpolated into the SQL. */
export type ApiKeyColumn = "omdb_key" | "tmdb_key";

export async function getApiKey(env: Env, userId: string, col: ApiKeyColumn): Promise<string | null> {
  const row = await env.DB.prepare(`SELECT ${col} AS k FROM user_settings WHERE user_id = ?`)
    .bind(userId)
    .first<{ k: string | null }>();
  return row?.k ?? null;
}

/** Store (or clear, with null) one encrypted API key without touching `data`. */
export async function setApiKey(
  env: Env,
  userId: string,
  col: ApiKeyColumn,
  encrypted: string | null,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_settings (user_id, ${col}, updated_at) VALUES (?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET ${col} = excluded.${col}, updated_at = excluded.updated_at`,
  )
    .bind(userId, encrypted, now)
    .run();
}

// --- ext_info (display-only ratings/streaming cache) ------------------------

export async function getExtInfo(
  env: Env, tenantId: string, imdbId: string, region: string,
): Promise<{ data: string; fetched_at: number } | null> {
  return env.DB.prepare(
    `SELECT data, fetched_at FROM ext_info WHERE tenant_id = ? AND imdb_id = ? AND region = ?`,
  )
    .bind(tenantId, imdbId, region)
    .first<{ data: string; fetched_at: number }>();
}

export async function putExtInfo(
  env: Env, tenantId: string, imdbId: string, region: string, data: string, now: number,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO ext_info (tenant_id, imdb_id, region, data, fetched_at) VALUES (?,?,?,?,?)
     ON CONFLICT(tenant_id, imdb_id, region) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`,
  )
    .bind(tenantId, imdbId, region, data, now)
    .run();
}

/** Drop a tenant's cached answers (an API key changed → they may be stale). */
export async function clearExtInfo(env: Env, tenantId: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM ext_info WHERE tenant_id = ?`).bind(tenantId).run();
}

// --- catalogs --------------------------------------------------------------

export async function listCatalogs(env: Env, tenantId: string): Promise<CatalogRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM catalogs WHERE tenant_id = ? ORDER BY updated_at DESC`,
  )
    .bind(tenantId)
    .all<CatalogRow>();
  return results ?? [];
}

export async function getCatalog(
  env: Env,
  tenantId: string,
  id: string,
): Promise<CatalogRow | null> {
  return env.DB.prepare(`SELECT * FROM catalogs WHERE id = ? AND tenant_id = ?`)
    .bind(id, tenantId)
    .first<CatalogRow>();
}

/** The token of a new import. Negative, as deleteCatalogContents hands out revisions
 *  (0 and up): a re-import into the unfinished library must get another one. */
export const NEW_IMPORT = -1;

/** `unfinished` marks the catalog, like a re-import does (content_hash ''), until
 *  finishNewImport. Not set by older clients, which never finish theirs. */
export async function insertCatalog(env: Env, c: CatalogRow, unfinished: boolean): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO catalogs
       (id, tenant_id, version, name, mail, site, description,
        cfp_column_settings, cfp_gui_properties, text_encoding, source_ref,
        created_at, updated_at, display_name, synced_rev, content_hash)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(
      c.id, c.tenant_id, c.version, c.name, c.mail, c.site, c.description,
      c.cfp_column_settings, c.cfp_gui_properties, c.text_encoding ?? "utf-8",
      c.source_ref ?? null, c.created_at, c.updated_at, c.display_name ?? "",
      unfinished ? NEW_IMPORT : 0, unfinished ? "" : null,
    )
    .run();
}

/** Every film of a new import is in: leave the row as if it was never marked.
 *  False, changing nothing, when a re-import has taken the catalog over. */
export async function finishNewImport(env: Env, id: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `UPDATE catalogs SET synced_rev = 0, content_hash = NULL
      WHERE id = ? AND ((synced_rev = ? AND content_hash = '')
         OR (synced_rev = 0 AND content_hash IS NULL)) -- already finished: a repeated request
      RETURNING id`,
  )
    .bind(id, NEW_IMPORT)
    .first();
  return row !== null;
}

/** Other catalogs of this tenant that share a cloud origin key — the ones a
 *  fresh re-pull supersedes. `sourceRef` is never NULL here (uploads have none). */
export async function catalogsBySource(
  env: Env,
  tenantId: string,
  sourceRef: string,
): Promise<CatalogRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM catalogs WHERE tenant_id = ? AND source_ref = ?`,
  )
    .bind(tenantId, sourceRef)
    .all<CatalogRow>();
  return results ?? [];
}

/** Limits an import write to a catalog's newest re-import. Binds the catalog id
 *  and the token of deleteCatalogContents or NEW_IMPORT; null (an older client)
 *  always passes. */
const CURRENT_REIMPORT =
  `EXISTS (SELECT 1 FROM catalogs WHERE id = ? AND synced_rev = COALESCE(?, synced_rev))`;

/**
 * Bump a catalog's local revision. MUST be called from every mutation that
 * changes what an export would produce — otherwise the sync badge lies, which
 * is the one failure mode worse than a slow sync (a wrongly-clean badge loses
 * data). Call sites: movie create / update / delete, and each import chunk.
 *
 * `writes` are the mutation itself, run in the same transaction: a re-import
 * comparing content_rev in between would otherwise miss the edit. Returns the new
 * revision, or null when `reimport` is no longer the catalog's newest re-import.
 */
export async function bumpCatalogRev(
  env: Env,
  id: string,
  now: number,
  writes: D1PreparedStatement[],
  reimport: number | null = null,
): Promise<number | null> {
  const results = await env.DB.batch<{ content_rev: number }>([
    ...writes,
    env.DB.prepare(
      `UPDATE catalogs SET content_rev = content_rev + 1, updated_at = ?
        WHERE id = ? AND synced_rev = COALESCE(?, synced_rev) RETURNING content_rev`,
    ).bind(now, id, reimport),
  ]);
  return results[writes.length].results[0]?.content_rev ?? null;
}

/** Record the outcome of a successful push. `syncedRev` is the content_rev the
 *  push actually COVERED (captured before the upload started), never the
 *  current one — an edit made during a multi-minute upload must stay pending.
 *
 *  Returns whether the row holds this outcome, also when it already did (a resent
 *  report). False for one that was overtaken: a push must not clear the marker of
 *  an unfinished re-import (only a re-import of an older client, without a token,
 *  reports the current revision then) nor replace the baseline of a later sync,
 *  whose synced_rev is higher. A re-import, identified by its token, records only
 *  while it is the newest and unfinished.
 *
 *  An overtaken push may have put its older file over what the later sync covered,
 *  so the library can hold the only copy of those edits. The row must then read
 *  "conflict", never "changed externally", which offers a re-import as harmless. */
export async function setSyncState(
  env: Env,
  id: string,
  s: {
    synced_rev: number;
    content_hash: string;
    remote_fingerprint: string;
    remote_size: number;
    last_sync_at: number;
  },
  reimport: number | null = null,
): Promise<boolean> {
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE catalogs SET synced_rev = ?1, content_hash = ?2, remote_fingerprint = ?3,
              remote_size = ?4, last_sync_at = ?5, remote_state = 'match', remote_checked_at = ?5
        WHERE id = ?6 AND CASE WHEN ?7 IS NULL
          THEN synced_rev <= ?1 AND (content_hash IS NOT '' OR content_rev = ?1)
          ELSE synced_rev = ?7 AND content_hash = '' END`,
    ).bind(
      s.synced_rev, s.content_hash, s.remote_fingerprint,
      s.remote_size, s.last_sync_at, id, reimport,
    ),
    // Matches only if the push above was refused. MAX: one pending revision is
    // enough, so a repeated report adds none.
    env.DB.prepare(
      `UPDATE catalogs SET remote_state = 'differs', content_rev = MAX(content_rev, synced_rev + 1)
        WHERE id = ?1 AND ?2 IS NULL AND (synced_rev > ?3 OR content_hash = '')`,
    ).bind(id, reimport, s.synced_rev),
    env.DB.prepare(
      `SELECT 1 FROM catalogs
        WHERE id = ? AND synced_rev = ? AND content_hash = ? AND remote_fingerprint = ?`,
    ).bind(id, s.synced_rev, s.content_hash, s.remote_fingerprint),
  ]);
  return results[2].results.length > 0;
}

/** Batch-record remote check verdicts. One D1 batch for the whole pass, since
 *  a single Mega login covers every catalog.
 *
 *  The stored fingerprint/size are the baseline of the last AGREED content, so
 *  only a "match" may move them (a provider can re-stamp identical bytes).
 *  Recording a differing file's fingerprint would make the next check compare
 *  that file with itself and report "match".
 *  A "match" for a row without a baseline is dropped: a re-import cleared it
 *  while the check was running, so the verdict is about the old contents. */
export async function setRemoteStates(
  env: Env,
  tenantId: string,
  rows: Array<{
    id: string;
    state: string;
    checked_at: number;
    remote_fingerprint?: string | null;
    remote_size?: number | null;
  }>,
): Promise<void> {
  if (!rows.length) return;
  const stmt = env.DB.prepare(
    `UPDATE catalogs
        SET remote_state = ?, remote_checked_at = ?,
            remote_fingerprint = COALESCE(?, remote_fingerprint),
            remote_size = COALESCE(?, remote_size)
      WHERE id = ? AND tenant_id = ?
        AND (? <> 'match' OR remote_fingerprint IS NOT NULL)`,
  );
  await env.DB.batch(
    rows.map((r) => {
      const agreed = r.state === "match";
      return stmt.bind(
        r.state, r.checked_at,
        (agreed && r.remote_fingerprint) || null, agreed ? r.remote_size ?? null : null,
        r.id, tenantId, r.state,
      );
    }),
  );
}

/** How many movie rows were written since `since`. Rows predating the
 *  updated_at column read NULL and correctly do not count. */
export async function countMoviesTouchedSince(
  env: Env,
  catalogId: string,
  since: number,
): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM movies WHERE catalog_id = ? AND updated_at > ?`,
  )
    .bind(catalogId, since)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function setCatalogSourceRef(
  env: Env,
  id: string,
  sourceRef: string,
  now: number,
): Promise<void> {
  await env.DB.prepare(`UPDATE catalogs SET source_ref = ?, updated_at = ? WHERE id = ?`)
    .bind(sourceRef, now, id)
    .run();
}

/** Every poster key this catalog's rows still point at (movies + extras), or null
 *  while an import is unfinished: its rows are incomplete then. Read in one
 *  transaction, so a re-import cannot begin or end between the two.
 *  Short strings only — safe to hold in a Worker. */
export async function referencedPosterKeys(env: Env, catalogId: string): Promise<Set<string> | null> {
  const [unfinished, keys] = await env.DB.batch<{ poster_key: string }>([
    env.DB.prepare(`SELECT 1 FROM catalogs WHERE id = ? AND content_hash = ''`).bind(catalogId),
    env.DB.prepare(
      `SELECT poster_key FROM movies WHERE catalog_id = ? AND poster_key IS NOT NULL
       UNION
       SELECT e.poster_key FROM movie_extras e
         JOIN movies m ON m.id = e.movie_id
        WHERE m.catalog_id = ? AND e.poster_key IS NOT NULL`,
    ).bind(catalogId, catalogId),
  ]);
  return unfinished.results.length ? null : new Set(keys.results.map((r) => r.poster_key));
}

/** Delete a catalog. movies + custom_field_defs + extras cascade via FK;
 *  posters in R2 are cleaned by the caller (purgeCatalog sweeps them by prefix). */
export async function deleteCatalog(env: Env, id: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM catalogs WHERE id = ?`).bind(id).run();
}

/** Delete a catalog's CONTENTS but keep the catalog row itself. Used by
 *  re-import, which writes a fresh .amc into an existing catalog so its id and
 *  source_ref survive.
 *
 *  Also drops the sync baseline and bumps the revision, which derives as
 *  "conflict" until the finished re-import records a new sync state. Otherwise
 *  a re-import that dies halfway would read "synced" (losing data unnoticed) or
 *  "not-synced" (one click pushes the half-empty library over the good file).
 *  content_hash '' (never NULL, which also means "never synced") marks the
 *  re-import as unfinished: no push, forced or not, goes past it.
 *
 *  With `agreedRev`, nothing happens unless content_rev still equals it. Every
 *  statement carries the condition because D1 has no interactive transactions.
 *
 *  Returns the re-import's token, or null if nothing was deleted. The token is the
 *  revision this call moved the catalog past, kept in synced_rev (meaningless until
 *  the re-import finishes): the next call stores a higher one, while edits and
 *  import chunks move only content_rev. */
export async function deleteCatalogContents(
  env: Env,
  catalogId: string,
  now: number,
  agreedRev: number | null = null,
): Promise<number | null> {
  const target = `(SELECT id FROM catalogs WHERE id = ?1 AND content_rev = COALESCE(?2, content_rev))`;
  const results = await env.DB.batch<{ synced_rev: number }>([
    // movie_extras cascades from movies via FK, but be explicit: the FK is only
    // enforced when PRAGMA foreign_keys is on for the connection.
    env.DB.prepare(
      `DELETE FROM movie_extras WHERE movie_id IN (SELECT id FROM movies WHERE catalog_id = ${target})`,
    ).bind(catalogId, agreedRev),
    env.DB.prepare(`DELETE FROM movies WHERE catalog_id = ${target}`).bind(catalogId, agreedRev),
    env.DB.prepare(`DELETE FROM custom_field_defs WHERE catalog_id = ${target}`).bind(catalogId, agreedRev),
    // Last: it moves the revision the others compare.
    env.DB.prepare(
      `UPDATE catalogs SET synced_rev = content_rev, content_rev = content_rev + 1, updated_at = ?3,
              remote_state = 'differs', remote_checked_at = ?3,
              remote_fingerprint = NULL, remote_size = NULL, content_hash = ''
        WHERE id = ${target} RETURNING synced_rev`,
    ).bind(catalogId, agreedRev, now),
  ]);
  return results[3].results[0]?.synced_rev ?? null;
}

// --- custom field defs -----------------------------------------------------

/** Insert a catalog's defs. `header` (re-import only) replaces the .amc header
 *  columns of the already verified catalog in the same transaction, so header
 *  and defs can never describe two different files. Returns false, writing
 *  nothing, when `reimport` is no longer the catalog's newest re-import. */
export async function insertCustomFieldDefs(
  env: Env,
  catalogId: string,
  defs: CustomFieldDefRow[],
  header?: CatalogRow,
  reimport: number | null = null,
): Promise<boolean> {
  const stmt = env.DB.prepare(
    `INSERT INTO custom_field_defs
       (id, catalog_id, ordinal, tag, name, field_ext, field_type, default_value,
        media_info, multi_values, multi_values_sep, multi_values_rmp, multi_values_patch,
        excluded_in_scripts, gui_properties, list_values, list_auto_add, list_sort,
        list_auto_complete, list_use_catalog_values)
     SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${CURRENT_REIMPORT}`,
  );
  const stmts = defs.map((d) =>
    stmt.bind(
      d.id, d.catalog_id, d.ordinal, d.tag, d.name, d.field_ext, d.field_type,
      d.default_value, d.media_info, d.multi_values, d.multi_values_sep,
      d.multi_values_rmp, d.multi_values_patch, d.excluded_in_scripts,
      d.gui_properties, d.list_values, d.list_auto_add, d.list_sort,
      d.list_auto_complete, d.list_use_catalog_values, catalogId, reimport,
    ),
  );
  if (header) {
    stmts.push(
      env.DB.prepare(
        `UPDATE catalogs SET version = ?, name = ?, display_name = ?, mail = ?, site = ?,
                description = ?, cfp_column_settings = ?, cfp_gui_properties = ?, text_encoding = ?
          WHERE id = ? AND tenant_id = ? AND synced_rev = COALESCE(?, synced_rev)`,
      ).bind(
        header.version, header.name, header.display_name ?? "", header.mail, header.site,
        header.description, header.cfp_column_settings, header.cfp_gui_properties,
        header.text_encoding, header.id, header.tenant_id, reimport,
      ),
    );
  }
  stmts.push(env.DB.prepare(`SELECT 1 WHERE ${CURRENT_REIMPORT}`).bind(catalogId, reimport));
  return (await env.DB.batch(stmts))[stmts.length - 1].results.length > 0;
}

export async function getCustomFieldDefs(
  env: Env,
  catalogId: string,
): Promise<CustomFieldDefRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM custom_field_defs WHERE catalog_id = ? ORDER BY ordinal`,
  )
    .bind(catalogId)
    .all<CustomFieldDefRow>();
  return results ?? [];
}

// --- movies ----------------------------------------------------------------

const MOVIE_COLS = [
  "id", "catalog_id", "number", "date", "date_watched", "user_rating", "rating",
  "year", "length", "video_bitrate", "audio_bitrate", "disks", "color_tag",
  "checked", "media", "media_type", "source", "borrower", "original_title",
  "translated_title", "director", "producer", "writer", "composer", "country",
  "category", "certification", "actors", "url", "description", "comments",
  "file_path", "video_format", "audio_format", "resolution", "framerate",
  "languages", "subtitles", "size", "pic_path", "poster_key", "custom_values",
  "updated_at",
] as const;

/** Listing sort key, computed instead of stored. MUST stay byte-identical to
 *  the expression in idx_movies_sort (migrations/0004_drop_sort_title.sql) or
 *  SQLite will not use the index and every list turns into a sort of the whole
 *  catalog. translated_title is NOT NULL DEFAULT '' (never NULL), hence CASE
 *  rather than coalesce. */
const SORT_TITLE_SQL =
  `lower(CASE WHEN translated_title <> '' THEN translated_title ELSE original_title END)`;

// The movie/extras writes below only build statements: they take effect through
// bumpCatalogRev, in one transaction with the revision they cause.

export function insertMovies(
  env: Env,
  movies: MovieRow[],
  reimport: number | null = null,
): D1PreparedStatement[] {
  const placeholders = MOVIE_COLS.map(() => "?").join(",");
  const stmt = env.DB.prepare(
    `INSERT INTO movies (${MOVIE_COLS.join(",")}) SELECT ${placeholders} WHERE ${CURRENT_REIMPORT}`,
  );
  return movies.map((m) =>
    stmt.bind(
      ...MOVIE_COLS.map((c) => (m as unknown as Record<string, unknown>)[c]), m.catalog_id, reimport,
    ),
  );
}

export function insertExtras(
  env: Env,
  catalogId: string,
  extras: ExtraRow[],
  reimport: number | null = null,
): D1PreparedStatement[] {
  const stmt = env.DB.prepare(
    `INSERT INTO movie_extras
       (id, movie_id, ordinal, checked, tag, title, category, url, description,
        comments, created_by, pic_path, poster_key)
     SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${CURRENT_REIMPORT}`,
  );
  return extras.map((e) =>
    stmt.bind(
      e.id, e.movie_id, e.ordinal, e.checked, e.tag, e.title, e.category,
      e.url, e.description, e.comments, e.created_by, e.pic_path, e.poster_key,
      catalogId, reimport,
    ),
  );
}

/** Replace ALL of a movie's extras (delete + re-insert).
 *  Ordinals come from array order. The caller handles R2 poster cleanup for any
 *  extra removed by the edit — this only touches D1. Mirrors the "edit the whole
 *  movie" model of updateMovie: the client sends the full extras set it wants. */
export function replaceExtras(
  env: Env,
  catalogId: string,
  movieId: string,
  extras: ExtraRow[],
): D1PreparedStatement[] {
  return [
    env.DB.prepare(`DELETE FROM movie_extras WHERE movie_id = ?`).bind(movieId),
    ...insertExtras(env, catalogId, extras),
  ];
}

/** The next free on-disk `number` for a catalog (MAX + 1, or 1 when empty),
 *  capped at what the file's int32 can hold.
 *  Numbers are not unique by design (see schema.sql) — this only keeps a new row
 *  out of an existing series until the user deliberately renumbers it. */
export async function nextMovieNumber(env: Env, catalogId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT MAX(number) AS mx FROM movies WHERE catalog_id = ?`)
    .bind(catalogId)
    .first<{ mx: number | null }>();
  return Math.min((row?.mx ?? 0) + 1, MAX_MOVIE_NUMBER);
}

export interface Page {
  limit?: number;
  offset?: number;
}

export async function listMovies(
  env: Env,
  catalogId: string,
  page: Page = {},
): Promise<MovieRow[]> {
  // Default "internal index" order, matching the Unraid app: by on-disk catalog
  // number DESCENDING. AMC numbers are NOT unique (whole series share number 1),
  // so the title breaks those ties alphabetically; `id` is a final stable
  // tiebreak so LIMIT/OFFSET paging never skips or repeats a row.
  let sql =
    `SELECT * FROM movies WHERE catalog_id = ? ORDER BY number DESC, ${SORT_TITLE_SQL}, id`;
  const binds: unknown[] = [catalogId];
  if (page.limit != null) {
    sql += ` LIMIT ?`;
    binds.push(page.limit);
    if (page.offset != null) {
      sql += ` OFFSET ?`;
      binds.push(page.offset);
    }
  }
  const { results } = await env.DB.prepare(sql).bind(...binds).all<MovieRow>();
  return results ?? [];
}

/** One page of a catalog's movies in on-disk order, for the export. Rows are
 *  inserted in file order and `movies` is a rowid table, so rowid IS that order;
 *  films added in the app follow at the end. */
export async function listMoviesInFileOrder(
  env: Env,
  catalogId: string,
  limit: number,
  offset: number,
): Promise<MovieRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM movies WHERE catalog_id = ? ORDER BY rowid LIMIT ? OFFSET ?`,
  )
    .bind(catalogId, limit, offset)
    .all<MovieRow>();
  return results ?? [];
}

export async function countMovies(env: Env, catalogId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM movies WHERE catalog_id = ?`)
    .bind(catalogId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function countExtras(env: Env, catalogId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM movie_extras e
       JOIN movies m ON m.id = e.movie_id
      WHERE m.catalog_id = ?`,
  )
    .bind(catalogId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function getMovie(env: Env, id: string): Promise<MovieRow | null> {
  return env.DB.prepare(`SELECT * FROM movies WHERE id = ?`).bind(id).first<MovieRow>();
}

export async function getExtras(env: Env, movieId: string): Promise<ExtraRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM movie_extras WHERE movie_id = ? ORDER BY ordinal`,
  )
    .bind(movieId)
    .all<ExtraRow>();
  return results ?? [];
}

export async function getAllExtras(
  env: Env,
  catalogId: string,
  page: Page = {},
): Promise<ExtraRow[]> {
  let sql = `SELECT e.* FROM movie_extras e
       JOIN movies m ON m.id = e.movie_id
      WHERE m.catalog_id = ? ORDER BY e.movie_id, e.ordinal`;
  const binds: unknown[] = [catalogId];
  if (page.limit != null) {
    sql += ` LIMIT ?`;
    binds.push(page.limit);
    if (page.offset != null) {
      sql += ` OFFSET ?`;
      binds.push(page.offset);
    }
  }
  const { results } = await env.DB.prepare(sql).bind(...binds).all<ExtraRow>();
  return results ?? [];
}

/** The widest `number` the .amc format can hold. `movies.number` is written back
 *  out as a signed int32, which wraps silently, so a larger value would land in
 *  the exported file as a negative. Clamped here, at the storage boundary, so D1
 *  can never hold a number the exporter cannot write (rule 1). */
export const MAX_MOVIE_NUMBER = MAX_INT32;

/** `movies.number` has a floor of 0, unlike the other whole-number columns. */
export const normalizeMovieNumber = (v: unknown): number | null => toInt32(v, 0);

/** The other movie columns `writeMovie` (amc/parser.ts) writes as whole numbers. */
const INT_COLS = [
  "date", "date_watched", "user_rating", "rating", "year", "length",
  "video_bitrate", "audio_bitrate", "disks", "color_tag", "checked",
] as const;

/** A copy of a client's patch whose whole numbers are all storable. An unusable
 *  one is dropped, so the column is left alone: they are `INTEGER NOT NULL`, and
 *  binding a null/NaN would fail the whole save. */
export function normalizeMoviePatch(patch: Partial<MovieRow>): Partial<MovieRow> {
  const clean = { ...patch };
  for (const c of ["number", ...INT_COLS] as const) {
    if (!(c in clean)) continue;
    const n = c === "number" ? normalizeMovieNumber(clean[c]) : toInt32(clean[c]);
    if (n === null) delete clean[c];
    else clean[c] = n;
  }
  return clean;
}

/** Update a whitelisted set of scalar movie columns.
 *
 *  `id`/`catalog_id` are identity and stay server-owned. `number` IS editable:
 *  it is the on-disk catalog number, and users lean on it as a grouping key
 *  (one common convention parks every series under a single number so they sort
 *  together), so the detail form exposes it as "Number (#)". Duplicates are
 *  therefore expected and legal — schema.sql keeps no UNIQUE(catalog_id, number)
 *  for exactly that reason. What counts as a "series" is a per-catalog
 *  convention, NOT something this layer defines: the frontend asks the user for
 *  the rule (see `SeriesRule` in frontend/fields.ts). Only CREATE assigns a
 *  fresh number, via nextMovieNumber(). */
export function updateMovie(
  env: Env,
  id: string,
  patch: Partial<MovieRow>,
): D1PreparedStatement {
  const editable = MOVIE_COLS.filter((c) => c !== "id" && c !== "catalog_id");
  const clean = normalizeMoviePatch(patch) as Record<string, unknown>;
  // Stamp the row mtime on every update so the conflict dialog can count how
  // many movies were touched since the last sync.
  clean.updated_at = Date.now();
  const cols = editable.filter((c) => c in clean);
  const set = cols.map((c) => `${c} = ?`).join(", ");
  return env.DB.prepare(`UPDATE movies SET ${set} WHERE id = ?`)
    .bind(...cols.map((c) => clean[c]), id);
}

export function deleteMovie(env: Env, id: string): D1PreparedStatement {
  // movie_extras cascades via FK; posters in R2 are cleaned by the caller.
  return env.DB.prepare(`DELETE FROM movies WHERE id = ?`).bind(id);
}
