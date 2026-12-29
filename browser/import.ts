// Browser-side import: .amc file  ->  D1 rows + R2 posters.
//
// This is the half of the port that must run in the browser, where memory is
// plentiful. It parses the (potentially multi-hundred-MB) binary blob, lifts
// every embedded poster into R2 via the Worker, then streams the resulting
// rows to D1 in small chunks so no single Worker request is large or slow.

import type { ImportResult } from "../amc/mapping";
import type { LegacyEncoding } from "../amc/codepages";
import { runPool } from "./pool";
import { runJob } from "./amcworker";
import type { ImportJobResult, PosterJob } from "./amcjob";
import { sweepAll } from "./sweep";
import { serverError } from "./servererror";

/** Progress stages an import reports, in the order they occur. A re-import can
 *  return to "posters" after "rows", for posters deleted meanwhile. */
export type ImportPhase = "reading" | "hashing" | "posters" | "rows";

/** fetch() that applies the caller's auth headers and can refresh+retry on 401. */
export type AuthedFetch = (
  path: string,
  init?: RequestInit,
  extra?: Record<string, string>,
) => Promise<Response>;

export interface ImportOptions {
  tenantId: string;
  /** Authorization header value ("Bearer …"). */
  authHeader?: string;
  /**
   * Request function to use. An import issues one request per poster, so it can
   * run past the access-token TTL; the app passes its `authedFetch`, which reads
   * the CURRENT token per request and refreshes on a 401. Without it we fall back
   * to plain fetch with the (frozen) `authHeader` — fine for tests/standalone use.
   */
  fetcher?: AuthedFetch;
  /** Movies per commit request. Keep small to respect the Free-plan CPU cap. */
  chunkSize?: number;
  /** Progress callback: (done, total, phase). "reading" = parsing the binary
   *  (done/total are 0 — one synchronous pass, not countable); "hashing" =
   *  content-addressing each poster, counted per movie. */
  onProgress?: (done: number, total: number, phase: ImportPhase) => void;
  /**
   * Stable origin key for a cloud pull (e.g. "mega:<folder>:<file>.amc"). When
   * set, once the import succeeds every older catalog with the same key is
   * dropped, so re-pulling the same file replaces rather than duplicates it.
   * Omitted for direct file uploads.
   */
  sourceRef?: string | null;
  /**
   * Name to show when the .amc has no internal catalog name (most files don't) —
   * typically the source filename, so the library shows "Filme" not "(untitled)".
   * Display only: an export writes the file's own (empty) name back.
   */
  fallbackName?: string;
  /**
   * OPTIONAL override for the legacy-codepage auto-detection. Normally omitted:
   * a non-UTF-8 (ANSI) catalog's codepage is detected automatically. Set this
   * only to force a specific page (windows-1252/1250/1251) when correcting a
   * rare misdetection. Ignored for clean UTF-8 catalogs.
   */
  legacyEncoding?: LegacyEncoding;
  /**
   * Force the new catalog's id instead of generating one. Normally omitted — the
   * import mints a UUID. Set by the re-import path (which writes into an
   * existing catalog) and by tests that need a predictable poster key.
   */
  catalogId?: string;
  /**
   * Re-import INTO this existing catalog instead of creating a new one. The
   * catalog id and its source_ref survive, and — because
   * the R2 prefix is unchanged — the blob dedup probe skips re-uploading every
   * poster whose bytes are already there.
   *
   * Changes the failure policy: a failed re-import must NOT purge, because the
   * catalog's only other copy may be the .amc on the cloud. Retry instead.
   */
  reimportInto?: string;
  /** Re-import only: the content_rev the user agreed to discard. The Worker
   *  answers 409 and drops nothing when the catalog has moved past it. */
  agreedRev?: number;
  /** Called once every row is in, with what the sync state must then record. The
   *  revision counts this import's own writes only, so an edit made elsewhere
   *  while it ran stays pending. */
  onCommitted?: (s: { synced_rev: number; reimport?: number }) => void;
}

function headers(o: ImportOptions, extra: Record<string, string> = {}): HeadersInit {
  return o.authHeader ? { ...extra, authorization: o.authHeader } : extra;
}

/** The caller's authed fetch, or a plain-fetch fallback using `authHeader`. */
function requester(o: ImportOptions): AuthedFetch {
  return (
    o.fetcher ??
    ((path, init = {}, extra = {}) => fetch(path, { ...init, headers: headers(o, extra) }))
  );
}

/** How many poster PUTs to keep in flight at once. Enough to hide round-trip
 *  latency without overwhelming a phone connection or the Worker. Deliberately
 *  lower than export's prefetch concurrency: uploads from a phone are the
 *  asymmetric direction. */
const POSTER_CONCURRENCY = 6;

/** PUT every poster to R2 with a bounded pool of concurrent workers. Rejects (so
 *  the import rolls back) on the first failure. Reports "posters" progress. */
async function uploadPosters(
  send: AuthedFetch,
  jobs: PosterJob[],
  onProgress?: (done: number, total: number, phase: ImportPhase) => void,
): Promise<void> {
  if (!jobs.length) return;
  onProgress?.(0, jobs.length, "posters");
  await runPool(
    jobs.map((job) => async () => {
      const res = await send(
        "/api/import/poster",
        { method: "PUT", body: job.data as BodyInit },
        { "x-poster-key": job.key, "content-type": "application/octet-stream" },
      );
      if (!res.ok) {
        const { message } = await serverError(res, `poster upload failed (${res.status})`);
        throw new Error(`${message} for ${job.key}`);
      }
    }),
    POSTER_CONCURRENCY,
    (done, total) => onProgress?.(done, total, "posters"),
  );
}

/**
 * Blob keys R2 already holds for this catalog, so an import can skip re-
 * uploading bytes that are already there. Content addressing is what makes this
 * exact — the key IS the hash, so "already present" needs no movie identity.
 *
 * Best-effort by design: a failure here must never fail an import, it just
 * means we upload everything (correct, only slower). Returns an empty set on
 * any error.
 */
// Hard cap on pages fetched. At up to ~1000 keys/page this is far beyond any
// real catalog, so it never bites in practice — it exists only so a
// misbehaving/looping server can't hang this "best-effort" helper forever.
// This function's whole contract is "never break an import", and an infinite
// loop with no error and no progress is worse than the safe fallback (upload
// everything) that every other failure path here already takes.
const EXISTING_BLOBS_MAX_PAGES = 50;

async function existingBlobKeys(send: AuthedFetch, catalogId: string): Promise<Set<string>> {
  const found = new Set<string>();
  let cursor: string | null = null;
  try {
    for (let page = 0; page < EXISTING_BLOBS_MAX_PAGES; page++) {
      const qs = new URLSearchParams({ catalogId });
      if (cursor) qs.set("cursor", cursor);
      const res = await send(`/api/import/existing-blobs?${qs}`);
      if (!res.ok) return new Set();
      const body = (await res.json()) as { keys: string[]; next: string | null };
      for (const k of body.keys) found.add(k);
      cursor = body.next;
      if (!cursor) return found;
    }
    // Exceeded the page cap without exhausting the cursor — bail out to the
    // same safe fallback as any other failure: upload everything.
    return new Set();
  } catch {
    return new Set();
  }
}

/** A re-import, probably from another device, now owns this library's contents. */
class OvertakenError extends Error {}

/** Fail an import step, keeping the 409 of an import that a newer one overtook
 *  readable. */
async function stepFailed(step: string, res: Response): Promise<Error> {
  return res.status === 409
    ? new OvertakenError("Another re-import of this library was started, probably on another device, so this one was stopped.")
    : serverError(res, `${step} failed (${res.status})`);
}

/**
 * Parse an .amc file and import it. Returns the new catalog id.
 * `file` is a File/Blob from an <input type="file"> or drag-and-drop.
 */
export async function importAmcFile(file: Blob, opts: ImportOptions): Promise<string> {
  const chunkSize = opts.chunkSize ?? 200;
  const bytes = await file.arrayBuffer();

  // Fix the catalog id up front so a failure anywhere below — even during the
  // poster phase — can be rolled back by its prefix. Import is otherwise a
  // sequence of independent requests with no server-side transaction.
  const reimport = !!opts.reimportInto;
  const catalogId = opts.reimportInto ?? opts.catalogId ?? crypto.randomUUID();
  const send = requester(opts);

  try {
    // Parse the binary, detect its codepage and flatten it to rows — all in one
    // Worker job. It is the only long synchronous stretch in an import, and off
    // the main thread it no longer freezes the tab (which is how mobile
    // browsers decide to kill it). `bytes` is TRANSFERRED, not copied, so the
    // file never exists twice in memory.
    //
    // Poster keys are content-addressed and deterministic, so the job just
    // RECORDS each upload and returns the key; the bytes are pushed to R2 below
    // with bounded concurrency. Uploading one-at-a-time was the main slowdown —
    // a big catalog is thousands of serial round-trips over a phone.
    opts.onProgress?.(0, 0, "reading");
    const job = await runJob(
      {
        op: "import",
        bytes,
        tenantId: opts.tenantId,
        catalogId,
        sourceRef: opts.sourceRef ?? null,
        legacyEncoding: opts.legacyEncoding,
      },
      [bytes],
      (p) => opts.onProgress?.(p.done, p.total, p.phase),
    );
    const { rows, posterJobs } = (job as { result: ImportJobResult }).result;

    // Kept apart from `name`, which must reach the export unchanged.
    rows.catalog.display_name = opts.fallbackName?.trim() ?? "";

    // Drop posters R2 already holds. On a re-import where a few movies changed
    // this removes almost all of the poster traffic. Skipped for a brand-new
    // catalog: at this point its row does not exist in D1 yet, so the probe
    // would just 404 and fall back to uploading everything anyway.
    const existingCatalogId = opts.reimportInto ?? opts.catalogId;
    const present = existingCatalogId ? await existingBlobKeys(send, existingCatalogId) : new Set<string>();
    const toUpload = present.size ? posterJobs.filter((j) => !present.has(j.key)) : posterJobs;

    // Upload posters with a small pool of concurrent PUTs (overlaps latency).
    await uploadPosters(send, toUpload, opts.onProgress);

    // 1. Create the catalog + custom field definitions — or, for a re-import,
    //    clear the existing catalog's contents, then give the kept row the new
    //    file's header before any of its movies go in.
    let token: number | undefined; // sent along with every later write
    if (reimport) {
      // Bounded per request: the route clears a few R2 pages and hands back a
      // cursor, so loop it until the stale (non-blob) objects are gone.
      const rev = opts.agreedRev === undefined ? "" : `?rev=${opts.agreedRev}`;
      const begun = await sweepAll<{ next?: string | null; reimport?: number }>(
        send, `/api/catalog/${encodeURIComponent(catalogId)}/reimport-begin${rev}`,
      );
      token = begun?.reimport;
      const defs = await send(
        "/api/import/custom-field-defs",
        { method: "POST", body: JSON.stringify({ catalogId, catalog: rows.catalog, customFieldDefs: rows.customFieldDefs, reimport: token }) },
        { "content-type": "application/json" },
      );
      if (!defs.ok) throw await stepFailed("custom field defs", defs);
    } else {
      const created = await send(
        "/api/import/catalog",
        {
          method: "POST",
          body: JSON.stringify({ catalog: rows.catalog, customFieldDefs: rows.customFieldDefs, unfinished: true }),
        },
        { "content-type": "application/json" },
      );
      if (!created.ok) throw await serverError(created, `catalog create failed (${created.status})`);
      // An older Worker sends none: it did not mark the library, so nothing to finish.
      token = ((await created.json()) as { reimport?: number }).reimport;
    }

    // 2. Insert movies in chunks, carrying each chunk's extras alongside.
    const extrasByMovie = new Map<string, ImportResult["extras"]>();
    for (const e of rows.extras) {
      const list = extrasByMovie.get(e.movie_id) ?? [];
      list.push(e);
      extrasByMovie.set(e.movie_id, list);
    }

    const tokenParam = token === undefined ? "" : `&reimport=${token}`;
    let committedRev = token === undefined ? 0 : token + 1;
    for (let i = 0; i < rows.movies.length; i += chunkSize) {
      const movies = rows.movies.slice(i, i + chunkSize);
      const extras = movies.flatMap((mv) => extrasByMovie.get(mv.id) ?? []);
      const res = await send(
        `/api/import/movies?catalogId=${encodeURIComponent(catalogId)}${tokenParam}`,
        { method: "POST", body: JSON.stringify({ movies, extras }) },
        { "content-type": "application/json" },
      );
      if (!res.ok) throw await stepFailed(`movie chunk ${i}`, res);
      committedRev++;
      opts.onProgress?.(Math.min(i + chunkSize, rows.movies.length), rows.movies.length, "rows");
    }

    // gc-posters may have deleted a skipped blob before reimport-begin made it stop,
    // so look again and upload what is gone. Only now, so that a failure here leaves
    // every film in place; the re-import still counts as unfinished.
    if (reimport && posterJobs.length) {
      const kept = await existingBlobKeys(send, catalogId);
      await uploadPosters(send, posterJobs.filter((j) => !kept.has(j.key)), opts.onProgress);
    }

    // A re-import is finished by the sync state its caller records.
    if (!reimport && token !== undefined) {
      const res = await send(`/api/import/finish?catalogId=${encodeURIComponent(catalogId)}`, { method: "POST" });
      if (!res.ok) throw await stepFailed("finishing the import", res);
    }

    opts.onCommitted?.({ synced_rev: committedRev, reimport: reimport ? token : undefined });

    // 3. For a cloud re-pull that created a NEW catalog, drop older copies of
    //    the same source now that the fresh one is fully committed. A re-import
    //    wrote into the existing catalog, so there is nothing to supersede.
    //    Best-effort: a failure here only leaves a harmless duplicate, never a
    //    missing catalog.
    if (opts.sourceRef && !reimport) {
      try {
        const res = await send(`/api/catalog/${encodeURIComponent(catalogId)}/supersede`, {
          method: "POST",
        });
        // The superseded catalogs' rows are already gone; anything listed in
        // `pending` still has R2 objects that outran one bounded sweep. Finish
        // them here — best-effort, they are orphans either way.
        const body = (await res.json().catch(() => ({}))) as {
          pending?: Array<{ id: string; cursor: string }>;
        };
        for (const d of body.pending ?? []) {
          await sweepAll(send, `/api/catalog/${encodeURIComponent(d.id)}`, "DELETE", d.cursor);
        }
      } catch {
        /* keep the duplicate; the user can delete it manually */
      }
    }

    return catalogId;
  } catch (e) {
    // Best-effort rollback so a failed import never leaves a half-catalog or
    // orphan posters behind.
    //
    // NOT for a re-import: that catalog already existed, and its only other
    // copy may be the .amc on the cloud — purging it on a failed re-import
    // would destroy the user's data. A half-applied re-import is recoverable by
    // retrying (reimport-begin is idempotent), so leave it dirty and surface
    // the error. Nor once a re-import owns the library: that would purge its films.
    if (!reimport && !(e instanceof OvertakenError)) {
      try {
        await sweepAll(send, `/api/import/abort?catalogId=${encodeURIComponent(catalogId)}`);
      } catch {
        /* leave any residue for the next import/abort to clear */
      }
    }
    throw e;
  }
}
