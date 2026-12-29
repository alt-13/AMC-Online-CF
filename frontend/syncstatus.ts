// Sync status derivation — PURE. No DOM, no fetch, no megajs.
//
// Its only dependency is CatalogRow, so it is trivially unit-testable, and both
// UI surfaces (the catalogs list chip and the workspace sync button) read the
// same function rather than each re-deriving state. Mirrors the cloudref.ts
// pattern.
//
// The guiding asymmetry: a false "changed externally" is SAFE (it prompts a
// re-import, which is idempotent), a false "synced" is not (it loses data). So
// every ambiguity resolves away from "synced".

import type { CatalogRow } from "./api";

/** A transfer currently running for a catalog. */
export interface TransferState {
  phase: string;
  done: number;
  total: number;
  /** The library's contents are being replaced or deleted by an import, so an
   *  edit made now would be lost. A push does not set this: edits are safe there. */
  replacing?: boolean;
  /** Set for an import: what the user must know before closing the tab. */
  notice?: string;
}

export type SyncStatus =
  /** No cloud origin — never pushed anywhere, so there is nothing to compare. */
  | { kind: "local-only" }
  /** A push or pull is running right now. */
  | { kind: "syncing"; phase: string; done: number; total: number }
  /** The remote has never been checked (no credential, or not checked yet). */
  | { kind: "unknown"; localDirty: boolean; pending: number }
  /** The remote file is gone (deleted, or its folder handle no longer resolves). */
  | { kind: "remote-gone" }
  /** DB and .amc agree. */
  | { kind: "synced"; at: number }
  /** Local edits are pending; the remote is still the file we pushed. */
  | { kind: "not-synced"; pending: number }
  /** No local edits, but the .amc changed underneath us. */
  | { kind: "changed-externally" }
  /** Both sides moved. Needs an explicit user choice. */
  | { kind: "conflict"; pending: number };

/** Kinds for which the workspace shows its one-click sync button. Every one of
 *  these has content_rev !== synced_rev, so the button's presence always means
 *  real pending work. `changed-externally` is deliberately absent: revs are
 *  equal there, so there is nothing to push and a sync button would be a lie. */
export const SHOWS_SYNC_BUTTON: ReadonlySet<SyncStatus["kind"]> = new Set([
  "not-synced",
  "syncing",
  "conflict",
] as const);

export function deriveStatus(cat: CatalogRow, inFlight?: TransferState): SyncStatus {
  // Order matters. Each check below assumes the ones above it did not fire.
  if (!cat.source_ref) return { kind: "local-only" };
  if (inFlight) {
    return { kind: "syncing", phase: inFlight.phase, done: inFlight.done, total: inFlight.total };
  }

  const pending = Math.max(0, cat.content_rev - cat.synced_rev);

  // Never checked: report the local half only. Claiming "synced" here would be
  // the one unsafe guess.
  if (cat.remote_checked_at == null) {
    return { kind: "unknown", localDirty: pending > 0, pending };
  }
  if (cat.remote_state === "missing") return { kind: "remote-gone" };
  if (cat.remote_state === "differs") {
    return pending > 0 ? { kind: "conflict", pending } : { kind: "changed-externally" };
  }
  if (cat.remote_state === "match") {
    return pending > 0
      ? { kind: "not-synced", pending }
      : { kind: "synced", at: cat.last_sync_at ?? 0 };
  }
  // Unrecognized remote_state. remote_state is a plain TEXT column, so nothing
  // stops a future writer storing something new here — and the one thing this
  // module must never do is guess "synced". Fall back to unknown, which prompts
  // a re-check rather than asserting the cloud file is current.
  return { kind: "unknown", localDirty: pending > 0, pending };
}

/**
 * Human label for a transfer in flight, shared by the list chip, the row button
 * and the workspace tooltip so all three read the same.
 *
 * Byte-counting phases ("uploading", "download") read as a percentage — a raw
 * `12345678/500000000` is noise; the row/poster-counting phases keep done/total.
 */
export function formatTransfer(phase: string, done: number, total: number): string {
  if (!total) return `${phase}…`;
  if (phase === "uploading" || phase === "download") {
    return `${phase} ${Math.round((done / total) * 100)}%`;
  }
  return `${phase} ${done}/${total}`;
}

/** What the user must know before a cloud file replaces `cat`: its codepage may
 *  lack letters the library holds (CLAUDE.md rule 5). "" for a UTF-8 library. */
export function replacedLetters(cat: CatalogRow): string {
  return cat.text_encoding === "utf-8"
    ? ""
    : 'Letters that the .amc file can\'t store come back as their replacement (such as "a" for "ā").';
}

/**
 * May a push skip the upload because the rebuilt bytes are what is already up
 * there? Only when the remote file is KNOWN to exist. Byte-equality alone is
 * not enough: delete the .amc on the provider and press Sync, and the hash
 * still matches the last push, so the upload was skipped and setSyncState then
 * recorded remote_state='match' — the app claimed synced with nothing in the
 * cloud. Anything but a confirmed 'match' re-uploads, which also re-creates a
 * deleted file.
 */
export function canSkipUpload(cat: CatalogRow, hash: string): boolean {
  return (
    cat.remote_checked_at != null &&
    cat.remote_state === "match" &&
    !!cat.remote_fingerprint &&
    !!cat.content_hash &&
    cat.content_hash === hash
  );
}
