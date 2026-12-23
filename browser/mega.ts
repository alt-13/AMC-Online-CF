// Mega.nz sync — runs in the BROWSER, not the Worker.
//
// MEGAcmd (the native binary the self-hosted app used) can't run on Cloudflare,
// and doing Mega's AES in a Worker fights the CPU/time budget. But the export
// flow already holds the whole `.amc` Blob in memory in the browser, and megajs
// is pure-JS and browser-capable — so Mega belongs here.
//
// THE FINGERPRINT FIX: megajs uploads only the `n` (name) attribute and never
// the `c` fingerprint, so files it uploads are rejected by the MEGAsync desktop
// client ("file fingerprint missing"). megajs *does* merge caller-supplied
// attributes, so we compute the fingerprint ourselves (mega-fingerprint.ts) and
// pass it as `attributes.c`. See mega-fingerprint.test.ts for the verification.
//
// This module is the raw megajs layer only. The provider-agnostic seam the app
// talks to is CloudConnector (frontend/connector.ts); frontend/connector-mega.ts
// is the adapter between the two.

import { Storage, File as MegaFile } from "megajs";
import { computeFingerprint } from "./mega-fingerprint";
import { isAmcName, splitAmcPath } from "./cloudpath";

export interface MegaDownload {
  name: string;
  bytes: Uint8Array;
  /** modification time in whole seconds */
  mtimeSec?: number;
}

/**
 * Transfer tuning for both directions.
 *
 * megajs defaults to 4 connections (main.browser-es.mjs — `maxConnections` in
 * both the download and upload paths). That is conservative for a multi-hundred-
 * megabyte .amc: the import download and the export upload are the two costs that
 * dominate a sync once posters are cached. More connections is the one cheap win,
 * and the right value is empirical — named and exported so it is trivial to
 * retune (a phone whose uplink saturates below 8 connections gains nothing).
 *
 * Chunk SIZE stays on megajs's defaults. Download would tolerate a bigger one (a
 * chunk there is a plain ranged GET), but upload must not: the 128 KB start +
 * 128 KB increment is exactly what lands every POST offset on MEGA's canonical
 * chunk boundaries (128K, 384K, 768K, 1280K, …, then 1 MB steps). An
 * `initialChunkSize` of 1 MB moves the offsets to 1M/2M/3M — off boundary — and
 * the API rejects the second chunk with "Server returned error -7" (ERANGE) for
 * every file over 1 MB. Do not set it here.
 *
 * Frozen because this one object is shared across both directions:
 * uploadToMega spreads it into a fresh object before handing it to megajs (so
 * megajs's in-place mutation of its argument can't touch the shared original),
 * but downloadFromMega passes it straight through. Today's megajs only reads
 * from it, so that's not a live bug — but nothing besides megajs's current
 * implementation guarantees that, and a version bump could silently start
 * corrupting this object for the rest of the session. Object.freeze turns a
 * future write into a loud failure (throws in strict mode, a silent no-op
 * otherwise) instead of that.
 */
export const TRANSFER_OPTS = Object.freeze({ maxConnections: 8 });

// --- Mega provider ---------------------------------------------------------

export interface MegaCredentials {
  email: string;
  password: string;
}

/** Log in and wait until the account tree is ready. Do this in the browser;
 *  never send the password to the Worker. */
export async function loginToMega(creds: MegaCredentials): Promise<Storage> {
  const storage = new Storage({
    email: creds.email, password: creds.password, autoload: false, keepalive: false,
  });
  await storage.ready;
  await loadTree(storage, true);
  return storage;
}

/** A node as Mega sends it, and the change events ("action packets") we apply. */
interface RawNode { h: string; p?: string }
interface Packet { a: string; n?: string; at?: string; ts?: number; t?: { f?: RawNode[] } }

/** The megajs internals loadTree needs; its types declare none of them. */
interface Internals {
  api: {
    keepalive: boolean;
    gateway: string;
    sid: string;
    fetch(url: string, init: RequestInit): Promise<Response>;
    pull(sn: string): void;
  };
  files: Record<string, MegaFile | undefined>;
  _importFile(f: RawNode): MegaFile;
}

/**
 * Load the account tree as it is NOW. The listing alone may be an old snapshot:
 * Mega sends what changed since as separate events, which megajs does not wait
 * for (qgustavor/mega#272), so a replaced file still resolved to its deleted
 * predecessor. Rejects rather than leave a stale tree behind.
 *
 * `live` keeps the tree updated afterwards through megajs's own long poll.
 */
export async function loadTree(storage: Storage, live = false): Promise<void> {
  const s = storage as unknown as Internals;
  const { api } = s;
  const pull = api.pull;
  // With keepalive on, megajs hands the snapshot's sequence number to pull().
  let sn: string | undefined;
  api.pull = (first) => { sn = first; };
  api.keepalive = true;
  try {
    await storage.reload(true);
  } finally {
    api.pull = pull;
    api.keepalive = live;
  }

  for (let busy = 0; ; ) {
    if (!sn) throw new Error("Mega did not say how current its file list is — please try again");
    const query = new URLSearchParams({ sn, ssl: "1", sid: api.sid });
    const res = await api.fetch(`${api.gateway}sc?${query}`, {
      method: "POST",
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Mega's file list could not be updated (HTTP ${res.status})`);
    const reply = (await res.json()) as number | { a?: Packet[]; sn?: string; w?: string };
    if (typeof reply === "number") {
      if (reply !== -3 || ++busy > 4) throw new Error(`Mega's file list could not be updated (error ${reply})`);
      await new Promise((r) => setTimeout(r, 500 * 2 ** busy)); // -3 = try again
      continue;
    }
    for (const p of reply.a ?? []) applyPacket(s, p);
    if (reply.sn) sn = reply.sn;
    if (reply.w) break; // "wait here for news": nothing is pending any more
    if (!reply.sn) throw new Error("Mega's file list could not be updated (unexpected reply)");
  }
  if (live) api.pull(sn);
}

/** Not megajs's own handler: that one throws on a deletion of a node it does not
 *  know, which a snapshot newer than the event produces. */
function applyPacket(s: Internals, p: Packet): void {
  const detach = (node: MegaFile) => {
    const siblings = node.parent?.children as MegaFile[] | undefined;
    const i = siblings?.indexOf(node) ?? -1;
    if (i >= 0) siblings!.splice(i, 1);
  };
  const known = p.n ? s.files[p.n] : undefined;
  if (p.a === "d" && known) {
    detach(known); // stays in `files`: a move is a deletion followed by a "t"
  } else if (p.a === "u" && known && p.at) {
    if (p.ts) known.timestamp = p.ts;
    known.decryptAttributes(p.at);
  } else if (p.a === "t") {
    for (const f of p.t?.f ?? []) {
      const parent = f.p ? s.files[f.p] : undefined;
      const node = s.files[f.h];
      if (node) {
        detach(node);
        node.parent = parent as typeof node.parent;
        (parent?.children as MegaFile[] | undefined)?.push(node);
      } else if (!parent || parent.directory) { // under a file it is an old version
        s._importFile(f);
      }
    }
  }
}

// Anything we can upload into: the account (uploads to root) or a folder node.
// Both expose `.upload(opts, source).complete` at runtime; megajs's folder type
// declares only a Writable return, so we describe the shape we actually use.
type Uploader = {
  upload(
    opts: unknown,
    source?: unknown,
  ): {
    complete: Promise<unknown>;
    on(ev: "progress", cb: (p: { bytesUploaded: number; bytesTotal: number }) => void): void;
  };
};

/**
 * Upload bytes to Mega WITH a correct fingerprint so the desktop client accepts
 * the file. `attributes.c` is the piece megajs would otherwise omit.
 *
 * `target` is the account (upload to root) or a folder node from folderAt/
 * ensureFolderAt (upload into that folder).
 */
export async function uploadToMega(
  target: Storage | MegaFile,
  name: string,
  bytes: Uint8Array,
  mtimeSec: number = Math.floor(Date.now() / 1000),
  onProgress?: (uploaded: number, total: number) => void,
): Promise<MegaFile> {
  const c = computeFingerprint(bytes, mtimeSec);
  // megajs's uploadOpts type omits `attributes`, but at runtime it merges any
  // caller-supplied attributes before packing (it only forces `.n = name`), so
  // our `c` fingerprint survives. Cast past the too-narrow type.
  // Spread TRANSFER_OPTS FIRST so the explicit fields below always win — in
  // particular `attributes.c`, the fingerprint the desktop client requires.
  const opts = { ...TRANSFER_OPTS, name, size: bytes.byteLength, attributes: { c } };
  // megajs's buffer param is typed BufferString (Buffer | string); a Uint8Array
  // works at runtime. No `Buffer` global is referenced (this module targets the
  // browser).
  // megajs emits "progress" per acknowledged chunk ({bytesUploaded, bytesTotal}),
  // which is the only signal a multi-hundred-megabyte upload gives — without it
  // the UI sits frozen for minutes while the POSTs run.
  const upload = (target as unknown as Uploader).upload(opts, bytes);
  if (onProgress) {
    onProgress(0, bytes.byteLength);
    upload.on("progress", (p) => onProgress(p.bytesUploaded, p.bytesTotal || bytes.byteLength));
  }
  const file = await upload.complete;
  return file as unknown as MegaFile;
}

// --- paths -----------------------------------------------------------------
//
// The path grammar itself is provider-neutral and lives in cloudpath.ts; what
// follows is how Mega resolves one.

/** Walk existing folders to the one named by `segments`; null if any is missing. */
export function folderAt(storage: Storage, segments: string[]): MegaFile | null {
  let node: MegaFile = storage.root as unknown as MegaFile;
  for (const seg of segments) {
    const children = (node.children ?? []) as MegaFile[];
    const next = children.find((c) => c.directory && (c.name ?? "") === seg);
    if (!next) return null;
    node = next;
  }
  return node;
}

/** Resolve a folder node by its stable Mega handle (nodeId). Used by origin
 *  push, where a catalog's source_ref stored the parent folder's handle. */
export function folderByHandle(storage: Storage, handle: string): MegaFile | null {
  if (handle && handle === (storage.root?.nodeId ?? "")) {
    return storage.root as unknown as MegaFile;
  }
  const found = storage.find(
    (f) => f.directory === true && (f.nodeId ?? "") === handle,
    true,
  ) as unknown as MegaFile | null;
  return found ?? null;
}

/** Like folderAt, but creates any missing folders along the way. */
export async function ensureFolderAt(storage: Storage, segments: string[]): Promise<MegaFile> {
  let node: MegaFile = storage.root as unknown as MegaFile;
  for (const seg of segments) {
    const children = (node.children ?? []) as MegaFile[];
    let next = children.find((c) => c.directory && (c.name ?? "") === seg) ?? null;
    if (!next) {
      next = (await (node as unknown as { mkdir(name: string): Promise<MegaFile> }).mkdir(
        seg,
      )) as MegaFile;
    }
    node = next;
  }
  return node;
}

/** List `.amc` files at a folder path ("" = root). `deep` recurses subfolders. */
export function listAmcFiles(storage: Storage, path = "", deep = false): MegaFile[] {
  const { segments } = splitAmcPath(path);
  const folder = folderAt(storage, segments);
  if (!folder) return [];
  const pool = deep
    ? ((folder.children ?? []) as MegaFile[]).concat(collectDeep(folder))
    : ((folder.children ?? []) as MegaFile[]);
  const seen = new Set<string>();
  return pool.filter((f) => {
    if (f.directory || !isAmcName(f.name ?? "")) return false;
    const id = f.nodeId ?? f.name ?? "";
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function collectDeep(folder: MegaFile): MegaFile[] {
  const out: MegaFile[] = [];
  for (const c of (folder.children ?? []) as MegaFile[]) {
    if (c.directory) {
      out.push(...((c.children ?? []) as MegaFile[]), ...collectDeep(c));
    }
  }
  return out;
}

/**
 * Resolve a full path ("/Folder/file.amc") to a single file node. Falls back to
 * a deep search by filename anywhere in the account when the exact folder path
 * has no match. Returns null if nothing matches.
 */
export function resolveAmcFile(storage: Storage, path: string): MegaFile | null {
  const { segments, filename } = splitAmcPath(path);
  if (!filename) return null;
  const folder = folderAt(storage, segments);
  if (folder) {
    const hit = ((folder.children ?? []) as MegaFile[]).find(
      (f) => !f.directory && (f.name ?? "") === filename,
    );
    if (hit) return hit;
  }
  // Not at that exact path — search the whole account for the filename.
  const found = storage.find(
    (f) => !f.directory && (f.name ?? "") === filename,
    true,
  ) as unknown as MegaFile | null;
  return found ?? null;
}

// Minimal view of the Node-style Readable megajs returns in the browser — just
// the three events we consume. Avoids pulling Node stream types into the app.
interface DownloadStream {
  on(ev: "data", cb: (chunk: Uint8Array) => void): void;
  on(ev: "end", cb: () => void): void;
  on(ev: "error", cb: (e: unknown) => void): void;
}

/**
 * Download a Mega file (a node from the account, or a share link). Streams so a
 * big file reports byte progress instead of sitting silent — `onProgress` fires
 * with (bytesLoaded, bytesTotal) as chunks arrive. Errors reject (and surface in
 * the UI) rather than hanging.
 */
export async function downloadFromMega(
  fileOrLink: MegaFile | string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<MegaDownload> {
  const file = typeof fileOrLink === "string" ? MegaFile.fromURL(fileOrLink) : fileOrLink;
  if (typeof fileOrLink === "string") await file.loadAttributes();

  const total = file.size ?? 0;
  const stream = file.download(TRANSFER_OPTS) as unknown as DownloadStream;

  // Preallocate to the known size and clamp writes, so peak memory is 1× the file
  // (matters on a phone) and a size mismatch can never overflow the buffer.
  const buf = total > 0 ? new Uint8Array(total) : null;
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  await new Promise<void>((resolve, reject) => {
    stream.on("data", (chunk) => {
      if (buf) {
        const c = loaded + chunk.length > total ? chunk.subarray(0, total - loaded) : chunk;
        buf.set(c, loaded);
        loaded += c.length;
      } else {
        chunks.push(chunk);
        loaded += chunk.length;
      }
      onProgress?.(loaded, total || loaded);
    });
    stream.on("end", () => resolve());
    stream.on("error", (e) => reject(e instanceof Error ? e : new Error(String(e))));
  });

  let bytes: Uint8Array;
  if (buf) {
    bytes = loaded === total ? buf : buf.subarray(0, loaded);
  } else {
    bytes = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { bytes.set(c, off); off += c.length; }
  }
  return { name: file.name ?? "", bytes, mtimeSec: file.timestamp };
}

