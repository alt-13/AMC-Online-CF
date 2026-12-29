// Browser-side export: D1 rows + R2 posters  ->  .amc file download.
//
// The inverse of import.ts. Fetches the row bundle (no image bytes) plus each
// poster on demand from R2, rebuilds the in-memory catalog, and serialises it
// back to the exact binary layout the desktop Ant Movie Catalog expects.

import type { CatalogRow, CustomFieldDefRow, MovieRow, ImportResult } from "../amc/mapping";
import { isInexactCp, type TextEncoding } from "../amc/codepages";
import { runPool } from "./pool";
import { runJob } from "./amcworker";
import { isBlobKey } from "../amc/posterkey";
import { serverError } from "./servererror";

/** Which half of an export is running. "building" has no count to report — the
 *  rebuild+serialise pass is one opaque chunk of Worker CPU — so it is reported
 *  as (0, 0) and the UI shows it indeterminate. */
export type ExportPhase = "posters" | "building";

/** fetch() that applies the caller's auth headers and can refresh+retry on 401. */
export type AuthedFetch = (
  path: string,
  init?: RequestInit,
  extra?: Record<string, string>,
) => Promise<Response>;

export interface ExportOptions {
  tenantId: string;
  authHeader?: string;
  onProgress?: (done: number, total: number, phase: ExportPhase) => void;
  /**
   * Request function to use. Export fetches one poster per movie, so a big
   * catalog can run past the access-token TTL; the app passes its `authedFetch`,
   * which reads the CURRENT token per request and refreshes on a 401. Falls back
   * to plain fetch with the (frozen) `authHeader` for tests/standalone use.
   */
  fetcher?: AuthedFetch;
  /** Rows per bundle page. Pages are fetched concurrently; keep it large enough
   *  that a big catalog is a handful of requests, not hundreds. */
  pageSize?: number;
  /** Asked before the posters are fetched when films hold characters the file's
   *  codepage lacks, with their titles. False rejects with an AbortError. Without
   *  it they are replaced unasked. */
  confirmInexact?: (titles: string[]) => Promise<boolean>;
  /** Download only: the user chose to export a library whose import is unfinished.
   *  Posters the server no longer has are then left out instead of failing it. */
  allowIncomplete?: boolean;
  /** Called with how many pictures `allowIncomplete` left out, if any. */
  onMissingPosters?: (count: number) => void;
}

/** Thrown when a download is refused because an import, new or repeated, is unfinished. The caller
 *  may offer `allowIncomplete`, unless there are no `films` to export. */
export class UnfinishedReimportError extends Error {
  constructor(public films: number) {
    super(
      `An import of this library has not finished, so ${films ? "films may be missing" : "there are no films to export"}` +
      " - nothing was exported. If it is still running, let it finish. " +
      "Otherwise import the .amc file again, restoring it from a backup first if it is missing.",
    );
    this.name = "UnfinishedReimportError";
  }
}

/** How many poster GETs to keep in flight while prefetching. Higher than
 *  import's upload concurrency: downloads are the cheap direction, and export's
 *  serial fetch loop was the single largest cost in a push. */
const PREFETCH_CONCURRENCY = 8;

type ExtraRow = ImportResult["extras"][number];

interface ExportBundle {
  catalog: CatalogRow;
  customFieldDefs: CustomFieldDefRow[];
  movies: MovieRow[];
  extras: ExtraRow[];
}

function headers(o: ExportOptions): HeadersInit {
  return o.authHeader ? { authorization: o.authHeader } : {};
}

/** The caller's authed fetch, or a plain-fetch fallback using `authHeader`. */
function requester(o: ExportOptions): AuthedFetch {
  return o.fetcher ?? ((path, init = {}) => fetch(path, { ...init, headers: headers(o) }));
}

/** Titles of the films with text (extras included) that the codepage can't hold.
 *  Library-level text needs no check: only an import writes it, so it always fits. */
function inexactFilms({ catalog, movies, extras }: ExportBundle): string[] {
  const enc = (catalog.text_encoding ?? "utf-8") as TextEncoding;
  if (enc === "utf-8") return [];
  const inexact = (row: object) =>
    Object.values(row).some((v) => typeof v === "string" && isInexactCp(v, enc));
  const byExtra = new Set(extras.filter(inexact).map((e) => e.movie_id));
  return movies
    .filter((m) => byExtra.has(m.id) || inexact(m))
    .map((m) => m.original_title || m.translated_title || "(untitled)");
}

/** Rebuild an .amc file for `catalogId`, returning both the Blob and the
 *  content_rev its bundle was read at. Shared by exportAmcFile (download path,
 *  rev discarded) and buildAmcFile (push path, rev recorded as synced_rev).
 *  `wholeOnly` refuses rows that may be incomplete; a push leaves it off because
 *  syncCatalogToOrigin makes its own checks and lets edits stay pending. */
async function buildInternal(
  catalogId: string,
  opts: ExportOptions,
  wholeOnly = false,
): Promise<{ blob: Blob; contentRev: number }> {
  const send = requester(opts);
  const pageSize = opts.pageSize ?? 500;
  const base = `/api/catalog/${encodeURIComponent(catalogId)}/export`;

  const jget = async <T>(qs: string): Promise<T> => {
    const res = await send(`${base}?${qs}`);
    if (!res.ok) throw await serverError(res, `export bundle fetch failed (${res.status})`);
    return (await res.json()) as T;
  };

  // Meta first — it tells us how many pages there are. Then every movie and
  // extra page at once: the Worker used to loop these serially inside a single
  // request, which cost a round-trip per 500 rows in sequence.
  type Meta = {
    catalog: CatalogRow;
    customFieldDefs: CustomFieldDefRow[];
    movieCount: number;
    extraCount: number;
    // The revision this bundle was read at. A push records THIS as
    // synced_rev, so an edit made during a multi-minute upload stays pending
    // instead of being silently marked synced.
    content_rev: number;
  };
  const meta = await jget<Meta>("part=meta");
  // '' marks an unfinished import; null is a healthy, never synced library.
  if (wholeOnly && meta.catalog.content_hash === "" && !(opts.allowIncomplete && meta.movieCount)) {
    throw new UnfinishedReimportError(meta.movieCount);
  }

  const pageOffsets = (count: number): number[] =>
    Array.from({ length: Math.ceil(count / pageSize) }, (_, i) => i * pageSize);

  const [moviePages, extraPages] = await Promise.all([
    Promise.all(pageOffsets(meta.movieCount).map((offset) =>
      jget<MovieRow[]>(`part=movies&limit=${pageSize}&offset=${offset}`))),
    Promise.all(pageOffsets(meta.extraCount).map((offset) =>
      jget<ExtraRow[]>(`part=extras&limit=${pageSize}&offset=${offset}`))),
  ]);

  // A re-import (or any edit) between the pages can mix old and new rows, which
  // `allowIncomplete` does not permit either.
  if (wholeOnly && (await jget<Meta>("part=meta")).content_rev !== meta.content_rev) {
    throw new Error("This library changed while it was being read - nothing was exported. Please export again.");
  }

  const bundle: ExportBundle = {
    catalog: meta.catalog,
    customFieldDefs: meta.customFieldDefs,
    movies: moviePages.flat(),
    extras: extraPages.flat(),
  };

  if (opts.confirmInexact) {
    const titles = inexactFilms(bundle);
    if (titles.length && !(await opts.confirmInexact(titles))) {
      throw new DOMException("Export cancelled", "AbortError");
    }
  }

  // Collect every distinct key first. A key shared across rows (two movies with
  // the same artwork) is fetched once.
  const posterKeys = new Set<string>();
  for (const mv of bundle.movies) if (mv.poster_key) posterKeys.add(mv.poster_key);
  for (const e of bundle.extras) if (e.poster_key) posterKeys.add(e.poster_key);

  const posterCache = new Map<string, Uint8Array>();

  /** Null: the poster is gone, and the user agreed to an incomplete copy. */
  const fetchPoster = async (key: string): Promise<Uint8Array | null> => {
    // Same rule as api.ts posterObjectUrl: a LEGACY key is overwritten in place
    // and revalidates, and a 304 can hand back an empty body — which here would
    // write a 0-byte poster into the .amc. A blob key is immutable, so it may
    // cache.
    const r = await send(
      `/api/poster?key=${encodeURIComponent(key)}`,
      isBlobKey(key) ? {} : { cache: "no-store" },
    );
    if (r.status === 404 && wholeOnly && opts.allowIncomplete) return null;
    if (!r.ok) {
      const { message } = await serverError(r, `poster fetch failed (${r.status})`);
      throw new Error(`${message} for ${key}`);
    }
    return new Uint8Array(await r.arrayBuffer());
  };

  // PREFETCH. rowsToCatalog awaits getPoster inside its per-movie loop, so
  // leaving the fetches to it makes the whole export a serial chain of
  // round-trips. Filling the cache up front with a bounded pool turns that into
  // ~keys/PREFETCH_CONCURRENCY round-trips instead. Peak memory is unchanged:
  // rowsToCatalog already holds every poster in the movies array before
  // serialising, so the cache is not an extra copy of anything.
  const keys = [...posterKeys];
  if (keys.length) opts.onProgress?.(0, keys.length, "posters");
  await runPool(
    keys.map((key) => async () => {
      const bytes = await fetchPoster(key);
      if (bytes) posterCache.set(key, bytes);
    }),
    PREFETCH_CONCURRENCY,
    (done, total) => opts.onProgress?.(done, total, "posters"),
  );

  // Without its bytes, a `pic_path` would claim a picture that is not there (rule 4).
  const missing = [...bundle.movies, ...bundle.extras]
    .filter((row) => row.poster_key && !posterCache.has(row.poster_key));
  for (const row of missing) Object.assign(row, { poster_key: null, pic_path: "" });
  if (missing.length) opts.onMissingPosters?.(missing.length);

  // Posters are in; everything after this is one long synchronous pass with no
  // countable unit of work, so say so instead of leaving the last poster count
  // on screen looking stuck.
  opts.onProgress?.(0, 0, "building");

  // Rebuild + serialise in a Worker: it is 10-30 s of blocked main thread on a
  // big catalog, which is exactly when a mobile browser kills the tab. The
  // prefetched posters are TRANSFERRED in rather than copied, so peak memory is
  // unchanged — but this side loses them, which is fine, nothing below reads
  // the cache again.
  //
  // The prefetch above filled the cache with every key the rows still reference, so
  // the job's poster lookup is a map read; a miss is unreachable by
  // construction and the job throws rather than silently dropping artwork.
  //
  // `text_encoding` re-encodes strings to the catalog's original on-disk
  // codepage so unedited text is byte-identical to what was imported (no-op for
  // UTF-8). Rows predating that column read back as undefined -> UTF-8.
  const posters = [...posterCache.entries()];
  const job = await runJob(
    {
      op: "export",
      catalog: bundle.catalog,
      customFieldDefs: bundle.customFieldDefs,
      movies: bundle.movies,
      extras: bundle.extras,
      posters,
      encoding: (bundle.catalog.text_encoding ?? "utf-8") as TextEncoding,
    },
    posters.map(([, bytes]) => bytes.buffer as ArrayBuffer),
  );
  const out = (job as { result: Uint8Array }).result;

  return {
    blob: new Blob([out as BlobPart], { type: "application/octet-stream" }),
    contentRev: meta.content_rev,
  };
}

/** Rebuild an .amc file for `catalogId` and return it as a Blob for download.
 *  Throws rather than return a file that may be missing films, unless
 *  `allowIncomplete` is set. */
export async function exportAmcFile(catalogId: string, opts: ExportOptions): Promise<Blob> {
  return (await buildInternal(catalogId, opts, true)).blob;
}

/** The built `.amc` plus the revision its bundle was read at. The push path
 *  needs both: the bytes to upload, and the rev to record as synced. */
export interface BuiltAmc {
  bytes: Uint8Array;
  contentRev: number;
}

/** Like exportAmcFile, but also reports the content_rev the bundle was read at. */
export async function buildAmcFile(catalogId: string, opts: ExportOptions): Promise<BuiltAmc> {
  const { blob, contentRev } = await buildInternal(catalogId, opts);
  return { bytes: new Uint8Array(await blob.arrayBuffer()), contentRev };
}

/** Convenience: build the file and trigger a browser download. */
export async function downloadAmcFile(
  catalogId: string,
  filename: string,
  opts: ExportOptions,
): Promise<void> {
  const blob = await exportAmcFile(catalogId, opts);
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename.endsWith(".amc") ? filename : `${filename}.amc`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
}
