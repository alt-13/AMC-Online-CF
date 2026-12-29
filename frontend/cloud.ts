// Frontend bridge: cloud providers <-> the catalog import/export flows.
//
// Ties the CloudConnector seam (connector.ts — Mega, Drive, …) to export.ts
// (builds the .amc Blob) and import.ts (parses an .amc into D1+R2), carrying the
// auth session. The Vue components call this; they never touch a provider SDK.
//
// NOTHING provider-specific belongs in this file. Sessions, file nodes and
// fingerprints are opaque values handed back by the connector; the only thing
// this module knows about a provider is its name.
//
// Connections are EPHEMERAL: opened only for a transfer. Import connects, lists,
// pulls, then auto-disconnects. Export opens a connection to the catalog's own
// origin (its source_ref), pushes, and lets go of it. At most one live session
// exists PER PROVIDER (`live`), shared by whoever needs it at the time — the
// panel (cloudSession) and any running operation — and dropped by the last one.
//
// The provider session lives ONLY in this browser tab's memory. We never persist
// the credential to the Worker except, if the user opts in, ENCRYPTED at rest
// for auto-reconnect (worker/crypto.ts). See CF-PORT.md "Cloud sync".

import { reactive } from "vue";
import { importAmcFile, session, cloud, cf, type CatalogRow } from "./api";
import { buildAmcFile } from "../browser/export";
import type { ImportOptions, ImportPhase } from "../browser/import";
import { getCachedAmc, putCachedAmc, dropCachedAmc } from "./amccache";
import { parseSourceRef, pickActiveProvider, targetPath } from "./cloudref";
import {
  connectorFor, providerLabel, type ByteProgress, type CloudAmcFile, type CloudCredentials,
} from "./connector";
import type { TransferState } from "./syncstatus";
import { canSkipUpload, deriveStatus } from "./syncstatus";
import { sha256Hex } from "../amc/posterkey";
import { withWakeLock } from "./wakelock";

/** Thrown by syncCatalogToOrigin when the origin provider needs a login first. */
export class CloudLoginRequiredError extends Error {
  constructor(public provider: string) {
    super(`Connect ${providerLabel(provider)} to sync this library`);
    this.name = "CloudLoginRequiredError";
  }
}

type Phase = "download" | ImportPhase;
type PullProgress = (done: number, total: number, phase: Phase) => void;
type PushProgress = (done: number, total: number, phase: string) => void;

// --- reactive state --------------------------------------------------------

/** The single transient live session (connected + which provider + account). */
export const cloudSession = reactive({ connected: false, provider: "", email: "" });

/** Per-provider settings (path + whether a credential is stored) and which
 *  provider the UI is currently showing. `providers` is filled by
 *  loadCloudConfig; `active` is derived (newest credentialed provider). */
export const cloudSettings = reactive({
  active: "mega",
  loaded: false,
  providers: {} as Record<string, { path: string; hasCredential: boolean }>,
});

/**
 * Transfers currently running, keyed by catalog id (a new import, which has no
 * catalog yet, or a bulk add, by a random key).
 *
 * Shared rather than component-local on purpose: the catalogs-list chip and the
 * workspace sync button both need "is a push in flight for catalog X", and
 * MovieListView is a lazily-loaded chunk, so component state does not survive
 * navigating between the two views. This is also exactly the `inFlight`
 * argument deriveStatus takes, and what the beforeunload guard reads.
 */
export const transfers = reactive<Record<string, TransferState>>({});

/** Transfers ever started per catalog, so a remote check can tell that one ran
 *  while it was looking and its verdict is about the past. */
const transferCount = new Map<string, number>();

/** Mark a catalog as transferring and return a progress reporter + a finisher. */
export function beginTransfer(catalogId: string, phase: string, replacing = false, notice?: string) {
  // A push reading rows that a re-import is replacing would upload half a library.
  if (transfers[catalogId]) throw new Error("A transfer for this library is already running");
  transferCount.set(catalogId, (transferCount.get(catalogId) ?? 0) + 1);
  transfers[catalogId] = { phase, done: 0, total: 0, replacing, notice };
  return {
    progress(done: number, total: number, nextPhase = phase) {
      const t = transfers[catalogId];
      if (t) { t.done = done; t.total = total; t.phase = nextPhase; }
    },
    end() {
      delete transfers[catalogId];
    },
  };
}

// "may": closing the tab early on leaves no library (until it is created, before
// the posters), or the old contents of the re-imported one (until its posters are up).
const NEW_IMPORT_NOTICE =
  "An import is still running. Keep this tab open. If you close it, the new library may be left incomplete, " +
  "with films missing. You would then have to delete it and import the file again.";
const REIMPORT_NOTICE =
  "A re-import is still running. Keep this tab open. If you close it, the library may be left incomplete, " +
  "with films missing, until you run the re-import again.";

const BULK_ADD_NOTICE =
  "Films from your list are still being added. Keep this tab open. If you close it, the remaining films will " +
  "not be added, and you would have to enter the list again.";

/** Register an import that creates a library, from a local file or the cloud. */
export function beginImport(phase: string) {
  return beginTransfer(crypto.randomUUID(), phase, false, NEW_IMPORT_NOTICE);
}

/** Register a "Bulk add" run. Not under its catalog's id: it must not lock it. */
export function beginBulkAdd() {
  return beginTransfer(crypto.randomUUID(), "adding", false, BULK_ADD_NOTICE);
}

/** The warnings of all running imports. The browser's own prompt on closing the
 *  tab cannot show custom text, so the page shows these for as long as they run. */
export function importNotices(): string[] {
  return [...new Set(Object.values(transfers).flatMap((t) => t.notice ?? []))];
}

/** True while any transfer or import is running — the beforeunload guard's condition. */
export function anyTransferActive(): boolean {
  return Object.keys(transfers).length > 0;
}

function providerState(p: string): { path: string; hasCredential: boolean } {
  return (cloudSettings.providers[p] ??= { path: "", hasCredential: false });
}

let configLoad: Promise<void> | null = null;

/** Load every provider row from the server and pick the active provider. Safe to
 *  call repeatedly; swallows errors so the UI still renders when unauthenticated. */
export function loadCloudConfig(): Promise<void> {
  return (configLoad ??= fetchCloudConfig().finally(() => { configLoad = null; }));
}

async function fetchCloudConfig(): Promise<void> {
  try {
    const rows = await cloud.get();
    const map: Record<string, { path: string; hasCredential: boolean }> = {};
    for (const r of rows) map[r.provider] = { path: r.path, hasCredential: r.hasCredential };
    cloudSettings.providers = map;
    // A panel that is still connected keeps showing the provider it is on.
    cloudSettings.active = cloudSession.connected ? cloudSession.provider : pickActiveProvider(rows);
    providerState(cloudSettings.active); // ensure an entry exists for the form
    cloudSettings.loaded = true;
  } catch {
    /* not authenticated yet / offline — leave defaults */
  }
}

/** Persist the active provider's `.amc` path (never touches the credential). */
export async function saveActivePath(path: string): Promise<void> {
  const provider = cloudSettings.active;
  providerState(provider).path = path;
  const c = await cloud.save({ provider, path });
  cloudSettings.providers[provider] = { path: c.path, hasCredential: c.hasCredential };
}

// --- connect / disconnect --------------------------------------------------

/** Store one provider's credential blob, encrypted at rest by the Worker. Also
 *  the write-back path for an OAuth refresh token a connector renewed (the
 *  `path` is left out so the stored one survives). */
async function saveCredential(provider: string, creds: CloudCredentials): Promise<void> {
  const c = await cloud.save({ provider, credential: JSON.stringify(creds) });
  cloudSettings.providers[provider] = { path: c.path, hasCredential: c.hasCredential };
}

/** How often each provider's credential was forgotten: a session opened before
 *  that must not write its renewed token back. */
const forgets = new Map<string, number>();

/** Credential write-backs still in flight, per provider. */
const saving = new Map<string, Promise<void>>();

/** onCredentials for a login whose credential is stored. A renewed one belongs
 *  there too: Microsoft's refresh token is single-use, and the next login needs
 *  its replacement — so storedLogin waits for these before reading. */
function keepCredential(provider: string): (creds: CloudCredentials) => void {
  const issued = forgets.get(provider);
  return (creds) => {
    const save = async () => {
      if (forgets.get(provider) === issued) await saveCredential(provider, creds);
    };
    const before = saving.get(provider) ?? Promise.resolve();
    saving.set(provider, before.then(save).catch(() => {}));
  };
}

/** Log in from the stored (encrypted) credential. */
async function storedLogin(provider: string): Promise<{ session: unknown; email: string }> {
  try {
    await saving.get(provider);
    const { credential } = await cloud.connect(provider);
    return await connectorFor(provider).login(
      JSON.parse(credential) as CloudCredentials,
      keepCredential(provider),
    );
  } catch {
    throw new CloudLoginRequiredError(provider);
  }
}

/** Live provider sessions, opaque to this module (see connector.ts). Shared
 *  rather than one per operation, because two logins from the same stored
 *  credential would each spend its single-use refresh token. */
interface Live {
  login: Promise<{ session: unknown; email: string }>;
  users: number;
}
const live = new Map<string, Live>();

/** One user's hold on a live session. `close` it exactly once; the session
 *  itself is dropped when nobody holds it any more. */
interface Connection {
  provider: string;
  session: unknown;
  email: string;
  close(): void;
}

/** The session with its view of the remote brought up to date. */
async function refreshed(provider: string, s: unknown): Promise<unknown> {
  return (await connectorFor(provider).refresh?.(s)) ?? s;
}

/** Join the provider's live session, or log in from the stored credential;
 *  throws CloudLoginRequiredError if that is not possible. */
async function openSession(provider: string, retried = false): Promise<Connection> {
  const entry = live.get(provider) ?? { login: storedLogin(provider), users: 0 };
  live.set(provider, entry);
  const first = entry.users++ === 0; // its login is brand new, here or from connect()
  const close = () => {
    if (--entry.users === 0 && live.get(provider) === entry) live.delete(provider);
  };
  let joined: { session: unknown; email: string };
  try {
    joined = await entry.login;
  } catch (e) {
    close();
    throw e;
  }
  if (first) return { provider, ...joined, close };
  try {
    return { provider, email: joined.email, session: await refreshed(provider, joined.session), close };
  } catch (e) {
    // Probably revoked. The panel can hold it for hours, so without a new login
    // every operation would keep failing on it.
    if (!retried && live.get(provider) === entry) live.delete(provider);
    close();
    if (retried) throw e;
    try {
      return await openSession(provider, true);
    } catch {
      // No better session to be had, and it may have been a blip: whoever still
      // holds this one can keep sharing it.
      if (entry.users > 0 && !live.has(provider)) live.set(provider, entry);
      throw e;
    }
  }
}

/** The CloudSync panel's hold, mirrored in cloudSession for the UI. */
let panel: Connection | null = null;
/** Bumped whenever the panel is pointed elsewhere, so a slow login that was
 *  overtaken by another choice does not take the panel back. */
let panelTurn = 0;

async function connectPanel(provider: string): Promise<boolean> {
  const turn = ++panelTurn;
  const conn = await openSession(provider);
  if (turn !== panelTurn) {
    conn.close();
    return false;
  }
  panel?.close();
  panel = conn;
  cloudSession.connected = true;
  cloudSession.provider = provider;
  cloudSession.email = conn.email;
  return true;
}

/** Log in to `provider` and hold the session for this tab. If `remember`, send
 *  the credential to be encrypted-at-rest for future auto-reconnect. */
export async function connect(
  provider: string,
  creds: CloudCredentials,
  remember = false,
): Promise<void> {
  const turn = panelTurn;
  // With `remember`, the connector may hand back a refreshed credential mid-way
  // (an OAuth refresh token) — persist each one it reports, then once more at
  // the end so a provider that reports nothing still gets its row.
  const s = await connectorFor(provider).login(creds, remember ? keepCredential(provider) : undefined);
  if (turn === panelTurn) {
    // Joinable only now: a background check must not wait on a sign-in popup.
    live.set(provider, { login: Promise.resolve(s), users: 0 });
    await connectPanel(provider);
  }
  if (remember) {
    await saving.get(provider);
    const c = await cloud.save({
      provider,
      path: providerState(provider).path,
      credential: JSON.stringify(creds),
    });
    cloudSettings.providers[provider] = { path: c.path, hasCredential: c.hasCredential };
  }
}

/** Reconnect `provider` from its stored (encrypted) credential. False if none. */
export async function autoConnect(provider: string): Promise<boolean> {
  try {
    return await connectPanel(provider);
  } catch {
    return false;
  }
}

/** Forget one provider's stored credential (clears it server-side). */
export async function forgetCredential(provider: string): Promise<void> {
  forgets.set(provider, (forgets.get(provider) ?? 0) + 1);
  await saving.get(provider); // one already on its way would land after the clear
  await cloud.save({ provider, credential: null });
  providerState(provider).hasCredential = false;
}

/** Disconnect the panel (keeps any stored credential). A running transfer keeps
 *  its own hold on the session. */
export function disconnect(): void {
  panelTurn++;
  panel?.close();
  panel = null;
  cloudSession.connected = false;
  cloudSession.provider = "";
  cloudSession.email = "";
}

/** Switch the UI to `provider`: drop the current session, then auto-connect if a
 *  credential is stored (else the connect form shows). */
export async function switchProvider(provider: string): Promise<void> {
  if (provider === cloudSession.provider && cloudSession.connected) {
    cloudSettings.active = provider;
    return;
  }
  disconnect();
  cloudSettings.active = provider;
  providerState(provider);
  if (cloudSettings.providers[provider]?.hasCredential) {
    await autoConnect(provider);
  }
}

// --- import (browse direction) ---------------------------------------------

/** List `.amc` files at the active provider's path. */
export function listAmc(
  path = providerState(cloudSettings.active).path,
  deep = false,
): Promise<CloudAmcFile[]> {
  if (!panel) throw new Error("Not connected");
  return connectorFor(panel.provider).listAmc(panel.session, path, deep);
}

async function linkedTo(sourceRef: string | null): Promise<CatalogRow[]> {
  return sourceRef ? (await cf.listCatalogs()).filter((c) => c.source_ref === sourceRef) : [];
}

/** The libraries importing `file` would replace, for the user to agree to and
 *  then pass to pull. Asks the server: a list in memory may predate edits. */
export async function linkedLibraries(file: CloudAmcFile): Promise<CatalogRow[]> {
  if (!panel) throw new Error("Not connected");
  return linkedTo(connectorFor(panel.provider).sourceRefOf(file));
}

// Must also hold for a resent first reimport-begin: its lost reply dropped the films.
const EDITED_MEANWHILE =
  "This library changed before the import could replace its films, so the import was stopped. Please check the library and try again.";

/**
 * The remote file as it is NOW, plus its bytes — from the cache only when those
 * were downloaded at this very content. The fingerprint returned is what gets
 * recorded as the sync baseline, so it has to describe these bytes.
 */
async function fetchRemote(
  conn: Connection,
  sourceRef: string,
  onProgress?: ByteProgress,
): Promise<{ file: CloudAmcFile; bytes: Uint8Array }> {
  const connector = connectorFor(conn.provider);
  const { locator } = parseSourceRef(sourceRef);
  const file = await connector.resolveLocator(conn.session, locator);
  if (!file) throw new Error("the cloud file this library came from no longer exists");

  const cached = await getCachedAmc(sourceRef, (stat) => connector.sameContent(stat, file));
  if (cached) {
    onProgress?.(cached.length, cached.length);
    return { file, bytes: cached };
  }

  const bytes = await connector.download(conn.session, file, onProgress);
  if (file.size && bytes.byteLength !== file.size) {
    throw new Error("the download does not match the cloud file's size — please try again");
  }
  await putCachedAmc(sourceRef, bytes, file);
  const after = await connector.resolveLocator(conn.session, locator);
  if (after?.fingerprint && file.fingerprint && !connector.sameContent(after, file)) {
    await dropCachedAmc(sourceRef);
    throw new Error("the cloud file changed while it was being downloaded — please try again");
  }
  return { file, bytes };
}

/** importAmcFile, dropping the cached download if it turns out not to parse:
 *  otherwise every retry would be served the same broken bytes. */
async function importBytes(
  bytes: Uint8Array,
  sourceRef: string | null,
  opts: Pick<ImportOptions, "reimportInto" | "agreedRev" | "onCommitted"> & {
    fallbackName: string;
    onProgress?: PullProgress;
  },
): Promise<string> {
  let parsed = false; // any phase after "reading" means the parser got through
  try {
    return await importAmcFile(new Blob([bytes as BlobPart], { type: "application/octet-stream" }), {
      ...session(),
      ...opts,
      sourceRef,
      onProgress: (done, total, phase) => {
        if (phase !== "reading") parsed = true;
        opts.onProgress?.(done, total, phase);
      },
    });
  } catch (e) {
    if (sourceRef && !parsed) await dropCachedAmc(sourceRef);
    throw e;
  }
}

/** Download an `.amc` and import it into D1+R2, then auto-disconnect. Returns the
 *  new catalog id. Mirrors the local-upload path (cache-then-import).
 *
 *  `replaces` is what linkedLibraries returned: the import deletes these, so they
 *  are locked from the first moment and must still be at the revision the user
 *  agreed to when the download is in. */
export async function pull(
  listed: CloudAmcFile,
  replaces: CatalogRow[],
  onProgress?: PullProgress,
): Promise<string> {
  const mine = panel;
  if (!mine) throw new Error("Not connected");
  const connector = connectorFor(mine.provider);
  const sourceRef = connector.sourceRefOf(listed);
  const locks: Array<ReturnType<typeof beginTransfer>> = [];
  const report: PullProgress = (done, total, phase) => {
    for (const l of locks) l.progress(done, total, phase);
    onProgress?.(done, total, phase);
  };
  const onBytes: ByteProgress = (loaded, total) => report(loaded, total, "download");

  let conn: Connection | null = null;
  try {
    locks.push(beginImport("download"));
    for (const c of replaces) locks.push(beginTransfer(c.id, "download", true));
    conn = await openSession(mine.provider);
    const { file, bytes } = sourceRef
      ? await fetchRemote(conn, sourceRef, onBytes)
      : { file: listed, bytes: await connector.download(conn.session, listed, onBytes) };

    const agreed = new Map(replaces.map((c) => [c.id, c.content_rev]));
    if ((await linkedTo(sourceRef)).some((c) => agreed.get(c.id) !== c.content_rev)) {
      throw new Error(EDITED_MEANWHILE);
    }

    let committed: { synced_rev: number; reimport?: number } = { synced_rev: 0 };
    const id = await importBytes(bytes, sourceRef, {
      onProgress: report,
      onCommitted: (s) => { committed = s; },
      fallbackName: file.name.replace(/\.amc$/i, ""),
    });

    // Record the bookkeeping now, or a freshly imported catalog sits at "unknown"
    // despite provably matching the file it came from. The bytes are in hand, so
    // the content hash is free — which makes an immediately-following Sync a
    // no-op via the skip-if-unchanged path.
    if (sourceRef) {
      try {
        await cf.setSyncState(id, {
          ...committed,
          content_hash: await sha256Hex(bytes),
          remote_fingerprint: file.fingerprint,
          remote_size: file.size || bytes.byteLength,
        });
      } catch {
        /* the catalog just reads "unknown" until the next check */
      }
      await dropCachedAmc(sourceRef);
    }

    // Ephemeral: nothing needs to stay connected after an import — unless the
    // user has pointed the panel elsewhere in the meantime.
    if (panel === mine) disconnect();
    return id;
  } finally {
    for (const l of locks) l.end();
    conn?.close();
  }
}

/** Download a catalog's origin `.amc` and return its bytes, caching them so a
 *  following re-import costs nothing extra. Used by the conflict dialog's
 *  compare step. */
export async function downloadOriginBytes(
  catalog: CatalogRow,
  onProgress?: (loaded: number, total: number) => void,
): Promise<Uint8Array> {
  if (!catalog.source_ref) throw new Error("catalog has no cloud origin");
  const conn = await openSession(parseSourceRef(catalog.source_ref).provider);
  try {
    return (await fetchRemote(conn, catalog.source_ref, onProgress)).bytes;
  } finally {
    conn.close();
  }
}

/**
 * Re-import a catalog from its cloud origin, replacing its contents in place.
 * Used when the .amc was edited externally.
 *
 * Rows are replaced wholesale — no per-movie merge. The format has no movie id,
 * and `number` is non-unique and user-editable (rule 12), so any merge key is a
 * heuristic that fails on exactly the edits people make (renames, renumbers).
 * Posters are what dedup saves, and content addressing makes that exact.
 *
 * A preceding "Compare with remote" download is reused through the cache.
 *
 * With `agreedRev`, the content_rev the user confirmed discarding, a library
 * edited since is left alone: checked here before the upload, and again by the
 * Worker in the transaction that drops the rows.
 */
export async function reimportFromOrigin(
  catalog: CatalogRow,
  onProgress?: PullProgress,
  agreedRev?: number,
): Promise<void> {
  if (!catalog.source_ref) throw new Error("catalog has no cloud origin");
  const { provider } = parseSourceRef(catalog.source_ref);

  const tx = beginTransfer(catalog.id, "download", true, REIMPORT_NOTICE);
  let conn: Connection | null = null;
  try {
    conn = await openSession(provider);
    const { file, bytes } = await fetchRemote(conn, catalog.source_ref, (loaded, total) => {
      tx.progress(loaded, total, "download");
      onProgress?.(loaded, total, "download");
    });

    if (agreedRev !== undefined && (await cf.catalogInfo(catalog.id)).content_rev !== agreedRev) {
      throw new Error(EDITED_MEANWHILE);
    }

    let committed: { synced_rev: number; reimport?: number } = { synced_rev: 0 };
    await importBytes(bytes, catalog.source_ref, {
      reimportInto: catalog.id,
      agreedRev,
      onCommitted: (s) => { committed = s; },
      fallbackName: file.name.replace(/\.amc$/i, ""),
      onProgress: (done, total, phase) => {
        tx.progress(done, total, phase);
        onProgress?.(done, total, phase);
      },
    }).catch((e) => {
      throw e?.status === 409 ? new Error(EDITED_MEANWHILE) : e;
    });

    // The DB now matches the file we just read, so record that rather than
    // leaving the catalog "changed externally".
    await cf.setSyncState(catalog.id, {
      ...committed,
      content_hash: await sha256Hex(bytes),
      remote_fingerprint: file.fingerprint,
      remote_size: file.size || bytes.byteLength,
    });

    await dropCachedAmc(catalog.source_ref);

    // A re-import is the moment orphans appear in bulk: posters the previous
    // contents referenced and the new ones do not. Best-effort, so it never
    // fails the re-import.
    void cf.gcPosters(catalog.id);
  } finally {
    tx.end();
    conn?.close();
  }
}

// --- export (push direction) -----------------------------------------------

/** Thrown when a push is refused because the remote moved, or because the library
 *  is incomplete. The caller opens the conflict dialog rather than overwriting
 *  anything. */
export class RemoteMovedError extends Error {
  constructor(public kind: "conflict" | "changed-externally" | "unfinished") {
    super({
      conflict: "This library and the cloud file have both changed - resolve before syncing",
      "changed-externally": "The cloud file changed outside the app - re-import or resolve first",
      unfinished: "An import of this library has not finished - nothing was uploaded",
    }[kind]);
    this.name = "RemoteMovedError";
  }
}

/** Refuse to push over a remote already known to have moved, unless forced. A
 *  library whose import is unfinished (content_hash '') is never pushed. */
function refuseIfMoved(row: CatalogRow, force = false): void {
  if (row.content_hash === "") throw new RemoteMovedError("unfinished");
  if (force) return;
  const { kind } = deriveStatus(row);
  if (kind === "conflict" || kind === "changed-externally") throw new RemoteMovedError(kind);
}

/**
 * Push a catalog back to its cloud origin. The properties that matter:
 *
 *  - `synced_rev` records the revision the BUNDLE was read at, never the
 *    current one. An edit made during a multi-minute upload must stay pending.
 *  - If the rebuilt bytes hash to the stored content_hash, nothing is uploaded.
 *    Covers a repeated Sync click and an edit-then-undo.
 *  - The remote is looked up right before the upload and must still be the file
 *    the stored baseline describes; the cached verdict may be hours old. No
 *    baseline counts as moved, and a failed lookup fails the push. The rows
 *    compared are the server's, since `catalog` may be stale.
 *  - Not even `force` pushes a library that an import has left incomplete, or
 *    replaced while it was being read.
 */
export async function syncCatalogToOrigin(
  catalog: CatalogRow,
  onProgress?: PushProgress,
  opts: { force?: boolean } = {},
): Promise<{ uploaded: boolean }> {
  if (!catalog.source_ref) throw new Error("catalog has no cloud origin");

  const { provider, locator } = parseSourceRef(catalog.source_ref);
  const connector = connectorFor(provider);

  const tx = beginTransfer(catalog.id, "building");
  // wakelock.ts exports exactly one thing: withWakeLock(fn), a wrapper. So the
  // whole push body runs inside it rather than acquiring/releasing a handle.
  return withWakeLock(async () => {
    let conn: Connection | null = null;
    try {
      // Refuse rather than overwrite — UNLESS the user chose "Push mine" in the
      // conflict dialog, which is the explicit click that makes it their decision.
      const before = await cf.catalogInfo(catalog.id);
      refuseIfMoved(before, opts.force);

      conn = await openSession(provider);
      const { bytes, contentRev } = await buildAmcFile(catalog.id, {
        ...session(),
        onProgress: (done, total, phase) => {
          tx.progress(done, total, phase);
          onProgress?.(done, total, phase);
        },
      });

      const hash = await sha256Hex(bytes);
      const remote = await refreshed(provider, conn.session);
      /** The remote's fingerprint if it already holds exactly these bytes. */
      let unchanged: string | null = null;

      const row = await cf.catalogInfo(catalog.id);
      refuseIfMoved(row, opts.force);
      // A re-import that ran start to finish during the build leaves no marker.
      if (row.last_sync_at !== before.last_sync_at) {
        throw new Error("This library was synced on another device meanwhile — nothing was uploaded. Please try again.");
      }
      if (!opts.force) {
        const existing = await connector.resolveLocator(remote, locator);
        const baseline = { fingerprint: row.remote_fingerprint ?? "", size: row.remote_size ?? 0 };
        if (existing && !connector.sameContent(existing, baseline)) {
          await cf.setRemoteStates([{ id: catalog.id, state: "differs" }]).catch(() => {});
          throw new RemoteMovedError(
            !baseline.fingerprint || row.content_rev > row.synced_rev ? "conflict" : "changed-externally",
          );
        }
        if (existing && canSkipUpload(row, hash)) unchanged = existing.fingerprint;
      }

      let fingerprint: string;
      if (unchanged !== null) {
        // Byte-identical to a remote we just confirmed is there. Skip the
        // upload; still advance synced_rev so the badge goes clean.
        fingerprint = unchanged;
        tx.progress(1, 1, "unchanged");
        onProgress?.(1, 1, "unchanged");
      } else {
        tx.progress(0, bytes.byteLength, "uploading");
        onProgress?.(0, bytes.byteLength, "uploading");
        // shortcut: a remote change during the upload itself is overwritten, use
        // each provider's If-Match/rev precondition if that ever happens.
        const stat = await connector.pushToLocator(remote, locator, bytes, (up, total) => {
          tx.progress(up, total, "uploading");
          onProgress?.(up, total, "uploading");
        });
        fingerprint = stat.fingerprint;
      }

      await cf.setSyncState(catalog.id, {
        synced_rev: contentRev,
        content_hash: hash,
        remote_fingerprint: fingerprint,
        remote_size: bytes.byteLength,
      });

      // A forced push is the conflict dialog's "Push mine" — its compare
      // download is of a file that no longer exists.
      if (opts.force && catalog.source_ref) await dropCachedAmc(catalog.source_ref);

      return { uploaded: unchanged === null };
    } finally {
      tx.end();
      conn?.close();
    }
  });
}

/** The source_ref of the file already at exactly `path`, or null if the path is
 *  free. A failed lookup throws: it does not mean "free". */
export async function findPushTarget(provider: string, path: string): Promise<string | null> {
  const conn = await openSession(provider);
  try {
    const connector = connectorFor(provider);
    const [file] = await connector.listAmc(conn.session, path, false);
    return file ? (connector.sourceRefOf(file) ?? "") : null;
  } finally {
    conn.close();
  }
}

/** First push of a no-origin catalog: push to a chosen provider+path, write the
 *  resulting source_ref back to the catalog, and return it. It is a first push,
 *  so the catalog should read `synced` afterwards. An existing file at the target
 *  is only replaced with `overwrite`, i.e. once the user has said so. */
export async function pushAdoptingOrigin(
  catalog: CatalogRow,
  provider: string,
  path: string,
  onProgress?: PushProgress,
  opts: { overwrite?: boolean } = {},
): Promise<string> {
  const connector = connectorFor(provider);
  // Spelled out in full so the check and the push agree on the file.
  const target = targetPath(path, catalog.name || "catalog");
  const tx = beginTransfer(catalog.id, "building");
  let conn: Connection | null = null;
  try {
    refuseIfMoved(await cf.catalogInfo(catalog.id), true); // an import finishing during the build would pass the check below
    conn = await openSession(provider);
    const { bytes, contentRev } = await buildAmcFile(catalog.id, {
      ...session(),
      onProgress: (done, total, phase) => { tx.progress(done, total, phase); onProgress?.(done, total, phase); },
    });
    refuseIfMoved(await cf.catalogInfo(catalog.id), true); // not even here an unfinished import
    const remote = await refreshed(provider, conn.session);
    if (!opts.overwrite && (await connector.listAmc(remote, target, false)).length) {
      throw new Error(`"${target}" already exists on ${providerLabel(provider)} — nothing was uploaded`);
    }
    tx.progress(0, bytes.byteLength, "uploading");
    onProgress?.(0, bytes.byteLength, "uploading");
    const { sourceRef, stat } = await connector.pushToPath(
      remote, target, bytes, (up, total) => {
        tx.progress(up, total, "uploading");
        onProgress?.(up, total, "uploading");
      },
    );
    await cf.setSyncState(catalog.id, {
      synced_rev: contentRev,
      content_hash: await sha256Hex(bytes),
      remote_fingerprint: stat.fingerprint,
      remote_size: stat.size,
    });
    return sourceRef;
  } finally {
    tx.end();
    conn?.close();
  }
}

// --- remote check pass -------------------------------------------------------

/** What one tree read concluded about one catalog. */
type RemoteVerdict = {
  id: string;
  state: "match" | "differs" | "missing";
};

/**
 * Compare every cloud-backed catalog against its remote file and record the
 * verdicts. NO DOWNLOAD: a connector's resolveLocator reports the fingerprint
 * and size from metadata alone (Mega's account tree, Drive's files.list). One
 * login per provider covers every catalog on it.
 *
 * Providers with no stored credential are skipped entirely — we never prompt
 * from here. Their catalogs keep whatever verdict they had, and the UI shows its
 * age.
 *
 * Best-effort: any failure leaves the affected catalogs' cached verdicts alone.
 *
 * Only verdicts are recorded, never the remote's current fingerprint: that is
 * the baseline of the last push or pull, and moving it onto a changed file would
 * make the next pass call the change "match".
 */
export async function checkRemoteStates(catalogs: CatalogRow[]): Promise<void> {
  // Without the config every provider looks credential-less and is skipped.
  if (!cloudSettings.loaded) await loadCloudConfig();

  const seen = new Map(catalogs.map((c) => [c.id, transferCount.get(c.id)]));
  const byProvider = new Map<string, CatalogRow[]>();
  for (const c of catalogs) {
    if (!c.source_ref) continue;
    const { provider } = parseSourceRef(c.source_ref);
    const list = byProvider.get(provider) ?? [];
    list.push(c);
    byProvider.set(provider, list);
  }

  const verdicts: RemoteVerdict[] = [];

  for (const [provider, list] of byProvider) {
    if (!cloudSettings.providers[provider]?.hasCredential) continue;
    const connector = connectorFor(provider);
    let conn: Connection;
    try {
      conn = await openSession(provider);
    } catch {
      continue; // no session, no verdict — the cached one stands
    }
    for (const c of list) {
      // Without a stored fingerprint there is nothing to compare against, so
      // record nothing rather than guess. The next push or pull supplies one.
      if (!c.remote_fingerprint) continue;
      try {
        const { locator } = parseSourceRef(c.source_ref!);
        const file = await connector.resolveLocator(conn.session, locator);
        if (!file) {
          verdicts.push({ id: c.id, state: "missing" });
          continue;
        }
        // Only the connector may compare fingerprints — what counts as "same
        // content" is provider-specific (see connector.ts).
        const same = connector.sameContent(file, {
          fingerprint: c.remote_fingerprint,
          size: c.remote_size ?? 0,
        });
        verdicts.push({ id: c.id, state: same ? "match" : "differs" });
      } catch {
        /* leave this catalog's cached verdict in place */
      }
    }
    conn.close();
  }

  // A transfer that started meanwhile knows better, and a failed re-import's
  // "differs" must not be papered over by a "match" from before it.
  const current = verdicts.filter((v) => !transfers[v.id] && transferCount.get(v.id) === seen.get(v.id));
  if (current.length) {
    try {
      await cf.setRemoteStates(current);
    } catch {
      /* the badges just stay stale */
    }
  }
}
