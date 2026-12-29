# Cloud sync — revisions, status, conflicts

How a catalog in D1 is kept in step with the `.amc` file it came from in the
cloud. Read [`CF-PORT.md`](CF-PORT.md) first for the data flow this sits on.

Cloud transfers run **only in the browser** (megajs crypto can't live in a
Worker, the Worker never holds a whole `.amc`, and Drive's REST API sends
permissive CORS so no proxy is needed). The Worker only stores the bookkeeping
the browser reports.

Every provider sits behind **one interface**, `CloudConnector` in
`frontend/connector.ts` (`connector-mega.ts`, `connector-drive.ts`,
`connector-onedrive.ts`, `connector-dropbox.ts`).
`frontend/cloud.ts` owns the workflow and is provider-free: sessions, file nodes
and fingerprints are opaque values it hands straight back to the connector.
Adding a backend is one `connector-*.ts` plus one line in `CONNECTORS`.

## The reference: `catalogs.source_ref`

`"<provider>:<provider-specific locator>"`. Every connector uses
`"<folder handle>:<filename>"` (Mega node handle / Drive or OneDrive folder id /
Dropbox parent **path**, `""` at the root) — resolving by NAME inside a stable
folder is what survives the delete-and-recreate that overwrites and users do to a
file, so the file's own id is never stored. Dropbox is the one whose folder
handle is not stable across a rename of that folder: the catalog then reads as
remote-gone and the user re-picks it (its ids carry a colon, so they cannot be
the handle). Split on the **first** colon only — locators and filenames keep
colons of their own. Pure
helpers in `frontend/cloudref.ts`.
A direct-upload catalog has no `source_ref` (status `local-only`) until
`POST /api/catalog/:id/source-ref` adopts one on its first push.

## The revision counter (migration 0003)

`catalogs.content_rev` is bumped by **every** movie mutation
(`db.bumpCatalogRev`); `synced_rev` is the value that was pushed. `content_rev -
synced_rev` is the exact number of pending revisions — a counter, not a
timestamp, so no clock skew between Worker, browser and provider.

Remote half: `content_hash` (of the pushed bytes), `remote_fingerprint` +
`remote_size` (the **baseline**: the file both sides last agreed on, so a check
that finds a different file must never move it), `remote_state`, `remote_checked_at`, `last_sync_at`.
`movies.updated_at` powers "M movies touched since the last sync"
(`touched_since_sync` on `/api/catalog/:id/info`).

Pre-0003 rows land on `0/0` with `remote_checked_at = NULL`, which derives as
**unknown** — honest, because no fingerprint is held for them.

## Status derivation — pure, one function

`deriveStatus(catalog, inFlight?)` in `frontend/syncstatus.ts` is the only place
status is computed; the catalogs-list chip and the workspace sync button both
read it. Kinds: `local-only`, `syncing`, `unknown`, `remote-gone`, `synced`,
`not-synced`, `changed-externally`, `conflict`.

**The guiding asymmetry: a false "changed externally" is safe (it prompts a
re-import, which is idempotent); a false "synced" loses data.** Every ambiguity
must resolve away from `synced`. Order of the checks in `deriveStatus` is load-
bearing — each assumes the ones above did not fire.

## A push re-checks the remote

`syncCatalogToOrigin` resolves the remote after the build, right before the
upload, and compares it with the stored baseline — the cached verdict may be
hours old. Moved, or no baseline at all → record `differs` and throw
`RemoteMovedError` (callers open the conflict dialog); a failed lookup fails the
push; a missing file is re-created. `force` ("Push mine") skips this, but no push
passes an unfinished import, new or repeated (`content_hash = ''`), or a library that
was synced elsewhere during the build (`last_sync_at` moved): the bytes may be
incomplete.
A download (`exportAmcFile`) likewise refuses an unfinished import
(`UnfinishedReimportError`), and a library whose `content_rev` moved while its pages
were read. Only the first can be overridden, by the user in the libraries list
(`allowIncomplete`), and only if any films are left: they may be the only copy. In that
mode alone, a poster the server no longer has (404) is left out and counted for the user
instead of failing the export. The file is named "INCOMPLETE - …", and the marker
stays, so pushes stay refused.
Known limit: a push writes replacements for letters the file's codepage lacks
(CLAUDE.md rule 5) and still counts as synced, so taking the cloud file back later
loses the originals. The re-import, conflict and Cloud sync import dialogs say so.
A first push (`pushAdoptingOrigin`) refuses an existing target unless the user
confirmed the overwrite. Known limit: a remote change during the upload itself is
still overwritten. If a later sync was recorded meanwhile, the overtaken push's
report is refused and leaves the row in `conflict` with at least one revision
pending: its older file may now be in the cloud, and D1 may hold the only copy of
the newer edits.

Sessions are shared per provider and counted (`openSession` in `cloud.ts`): close
only the hold you opened, never the panel's. A joined session that turns out dead
is replaced once from the stored credential; a refresh token is dropped only when
the provider rejects the grant. A provider answering from a snapshot
(Mega's tree) implements `CloudConnector.refresh`. Mega's listing itself may be
outdated: `loadTree` in `browser/mega.ts` applies the changes Mega sends
separately before anything is looked up. Never call megajs's `reload()` directly.

An import that replaces a library locks it (`TransferState.replacing`: it cannot
be opened) and re-checks `content_rev` after the download, aborting if it moved.
A push does not lock. The lock is per tab. Against an edit from another device, a
re-import also sends the agreed revision with `reimport-begin`, which checks it in
the transaction that drops the rows. Every edit is stored in one transaction with
its revision bump, so that check cannot miss one. An edit made while the new rows
are being written stays pending: a re-import records the revision its own writes
account for, not the current one. A pull from the cloud panel has just
the check after the download: an edit made before its `supersede` is still lost.

Two overlapping re-imports: the newer wins. `reimport-begin` returns a token (the
revision it moved past, kept in `synced_rev` until the re-import finishes), every
later write of that re-import carries it, and the insert itself checks it: 409 and
nothing written once a newer one began. A client without a token is not checked.

A new import is marked unfinished too, from the request that creates the library
(before any poster is uploaded) until `POST /api/import/finish`, before `supersede`
drops older copies. Its token is
the constant -1 in `synced_rev`, so a re-import into the unfinished library ("Take
remote") overtakes it. The overtaken import must not roll the library back:
`/api/import/abort` answers 409.
Finishing leaves `content_hash` NULL and `synced_rev` 0, as if never marked. An
interrupted one is recovered by importing the cloud file again, or, for an uploaded
file, by deleting the library and importing again. A client that does not ask for the
mark, or a Worker that returns no token, works as before, without it.

## Never merge rows by `number + title`

The `.amc` format has no movie id and `number` is non-unique and user-editable
(CLAUDE.md rule 12), so there is no merge key. **Write paths replace a
catalog's rows wholesale** (`POST /api/catalog/:id/reimport-begin`, then a normal
import) and never match rows heuristically.

The one exception is `frontend/syncdiff.ts`, which builds the conflict dialog's
read-only summary (`onlyLocal` / `onlyRemote` / `differing` + sample titles).
Nothing is written from it, so approximate is fine there — and only there. Its
`differing` comparison relies on both sides sharing the same "unset" convention
(`NOT NULL DEFAULT -1 / ''` in `schema.sql`, `-1` in `amc/types.ts`); a
migration making one of those eight columns nullable would produce spurious
counts.

## Fingerprints and the transfer itself

A fingerprint is **opaque**, and only the connector's `sameContent(a, b)`
compares two. Mega's packs a content CRC next to an mtime, so a byte comparison
would call a mtime-only touch a change; Drive's is a plain `md5Checksum` and
OneDrive's a `quickXorHash`/`sha256Hash` (re-read for ~7 s if late), Dropbox's a `content_hash`. An
empty fingerprint is never a match — the safe direction. A push RETURNS the
resulting fingerprint, because only the connector knows what the provider
stored.

Mega: `browser/mega-fingerprint.ts` computes the fingerprint client-side and
`browser/mega.ts` injects it as `attributes.c` — MEGAsync rejects files without
it. Chunk offsets must stay on MEGA chunk boundaries (no `initialChunkSize`
override).

Drive: a chunked **resumable** upload (8 MiB, a 256 KiB multiple as Google
requires), because `fetch` cannot report progress on a single request body and a
silent multi-hundred-megabyte upload is exactly what the UI must not do. A 308
reply carries the range Drive actually committed, which may be less than was
sent, so the next offset comes from that header. A push overwrites the existing
file **by id**, so its Drive id, share links and comments survive.

OneDrive: the same shape over Graph's upload sessions (9.375 MiB chunks, a 320 KiB
multiple as Graph requires). A 202 reply carries `nextExpectedRanges`, the range
Graph actually committed, so the next offset comes from there. A push addresses
the file by parent + name with `conflictBehavior: replace`, which overwrites in
place — item id and share links survive.

Dropbox: the same shape over an upload session (8 MiB chunks — any size is legal
here, so this is purely progress granularity), committed with `mode: overwrite`,
which replaces in place so the file id and its share links survive. Note that
Dropbox reports "not there" as **HTTP 409** with an `error_summary`, not a 404;
the connector keys its "gone" verdict on that summary, so a 5xx still means "no
verdict" rather than "deleted".

Downloaded `.amc` blobs are cached in IndexedDB (`frontend/amccache.ts`, pruned
on boot) with the fingerprint they were read at, and served only while the
remote still has it; `frontend/cloud.ts` bridges provider ↔ import/export and holds
the per-user cloud config + remember-me.

## Sync API

| Method & path | Purpose |
|---|---|
| `POST /api/catalog/:id/source-ref` | adopt a cloud origin for a catalog that had none |
| `POST /api/catalog/:id/sync-state` | record a push or re-import outcome: `synced_rev`, `content_hash`, fingerprint, size, for a re-import also its token `reimport`. 409 when a later sync or re-import has overtaken it: a push may neither clear the unfinished marker nor replace a newer baseline, and makes the row read `conflict` (browser reports; `remote_state = 'match'` is known, not guessed) |
| `POST /api/catalogs/remote-state` | record a remote-check pass with no download. Fingerprint/size are stored only with `match`, and a `match` for a row without a baseline is ignored |
| `POST /api/catalog/:id/reimport-begin?rev=&cursor=` | replace a catalog's contents in place: drop rows/defs, then page an R2 sweep (catalog row survives). With `rev` (optional, ignored with a `cursor`), 409 and nothing dropped unless `content_rev` still equals it. Bumps `content_rev`, clears the baseline and sets `differs`, so an unfinished re-import reads `conflict`. `content_hash = ''` marks it until a sync state is recorded; every push, "Push mine" included, is refused on it. Returns the token `reimport` for the writes that follow. The following `POST /api/import/custom-field-defs` also replaces the `.amc` header columns |
| `POST /api/catalog/:id/supersede` | after a cloud re-pull, drop older catalogs sharing this `source_ref` |
| `POST /api/catalog/:id/gc-posters?cursor=` | reclaim unreferenced poster blobs, one R2 list page per request; 409 while an import is unfinished (`content_hash = ''`) |

Every paging route returns `next` and the browser loops it (`browser/sweep.ts`
`sweepAll`) — a Worker has ~10 ms of CPU, so no unbounded sweep may live server
side.
