// The sync workflow's data-loss guards, against an in-memory provider and server:
// what may overwrite a remote file, which bytes a baseline may be recorded for,
// and who may tear down a provider session.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogRow } from "./api";
import type { CloudAmcFile, RemoteStat } from "./connector";

const bytesOf = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

const h = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  verdicts: [] as Array<Record<string, unknown>>,
  /** remote files by name; the content doubles as the fingerprint */
  remote: new Map<string, string>(),
  cache: new Map<string, { bytes: Uint8Array; stat: { fingerprint: string; size: number } }>(),
  logins: 0,
  refreshes: 0,
  loginError: null as Error | null,
  /** sessions whose refresh fails */
  dead: new Set<unknown>(),
  onCredentials: null as null | ((c: Record<string, string>) => void),
  credentialSaves: [] as unknown[],
  saveGate: null as Promise<void> | null,
  loginGate: null as Promise<void> | null,
  lookupError: null as Error | null,
  built: "local",
  onBuild: null as null | (() => void | Promise<void>),
  onDownload: null as null | (() => void),
  importMode: "ok" as "ok" | "unparsable" | "network" | "edited",
  agreedRevs: [] as unknown[],
  /** a re-import on another device overtook what is being recorded */
  overtaken: false,
  states: [] as Array<Record<string, unknown>>,
  imported: [] as string[],
  uploads: [] as Array<{ session: unknown; content: string }>,
}));

vi.mock("./wakelock", () => ({ withWakeLock: (fn: () => unknown) => fn() }));

vi.mock("./amccache", () => ({
  getCachedAmc: async (key: string, isFresh: (s: RemoteStat) => boolean) => {
    const e = h.cache.get(key);
    return e && isFresh(e.stat) ? e.bytes : null;
  },
  putCachedAmc: async (key: string, bytes: Uint8Array, stat: RemoteStat) => {
    h.cache.set(key, { bytes, stat });
  },
  dropCachedAmc: async (key: string) => { h.cache.delete(key); },
}));

vi.mock("../browser/export", () => ({
  buildAmcFile: async () => {
    await h.onBuild?.();
    return { bytes: new TextEncoder().encode(h.built), contentRev: h.row.content_rev };
  },
}));

vi.mock("./api", () => ({
  session: () => ({}),
  importAmcFile: async (blob: Blob, opts: {
    agreedRev?: number; reimportInto?: string; onProgress?: (d: number, t: number, p: string) => void;
    onCommitted: (s: object) => void;
  }) => {
    h.agreedRevs.push(opts.agreedRev);
    opts.onProgress?.(0, 0, "reading");
    if (h.importMode === "unparsable") throw new Error("not an .amc");
    opts.onProgress?.(0, 1, "rows");
    if (h.importMode === "network") throw new Error("offline");
    if (h.importMode === "edited") throw Object.assign(new Error("POST /x -> 409"), { status: 409 });
    h.imported.push(await blob.text());
    opts.onCommitted({ synced_rev: 9, reimport: opts.reimportInto && 7 });
    return "c1";
  },
  cloud: {
    get: async () => [
      { provider: "p1", path: "", hasCredential: true, updatedAt: 2 },
      { provider: "p2", path: "", hasCredential: true, updatedAt: 1 },
    ],
    connect: async () => ({ credential: "{}" }),
    save: async (p: { credential?: unknown }) => {
      await h.saveGate;
      h.credentialSaves.push(p.credential);
      return { path: "", hasCredential: true };
    },
  },
  cf: {
    catalogInfo: async () => ({ ...h.row }),
    listCatalogs: async () => [{ ...h.row }],
    setSyncState: async (_id: string, s: Record<string, unknown>) => {
      h.states.push(s);
      if (h.overtaken) throw new Error("re-imported on another device");
      Object.assign(h.row, s, { remote_state: "match", remote_checked_at: 1 });
    },
    setRemoteStates: async (v: Array<Record<string, unknown>>) => {
      h.verdicts.push(...v);
      for (const s of v) h.row.remote_state = s.state;
    },
    gcPosters: async () => 0,
  },
}));

vi.mock("./connector", () => {
  const file = (name: string): CloudAmcFile | null => {
    if (h.lookupError) throw h.lookupError;
    const content = h.remote.get(name);
    return content === undefined ? null : { name, fingerprint: content, size: content.length, node: content };
  };
  const connector = (provider: string) => ({
    refresh: async (s: unknown) => {
      h.refreshes++;
      if (h.dead.has(s)) throw new Error("session revoked");
      return s;
    },
    login: async (_c: unknown, onCredentials: (c: Record<string, string>) => void) => {
      const n = ++h.logins;
      await h.loginGate;
      if (h.loginError) throw h.loginError;
      h.onCredentials = onCredentials;
      return { session: `${provider}#${n}`, email: provider };
    },
    listAmc: async (_s: unknown, path: string) => [file(path.slice(1))].filter(Boolean),
    sourceRefOf: (f: CloudAmcFile) => `${provider}:dir:${f.name}`,
    resolveLocator: async (_s: unknown, locator: string) => file(locator.split(":")[1]),
    sameContent: (a: RemoteStat, b: RemoteStat) =>
      !!a.fingerprint && a.fingerprint === b.fingerprint && a.size === b.size,
    download: async (_s: unknown, f: CloudAmcFile) => {
      h.onDownload?.();
      return new TextEncoder().encode(f.node as string);
    },
    pushToLocator: async (session: unknown, locator: string, bytes: Uint8Array) => {
      const content = new TextDecoder().decode(bytes);
      if (!session) throw new Error("no session");
      h.uploads.push({ session, content });
      h.remote.set(locator.split(":")[1], content);
      return { fingerprint: content, size: bytes.byteLength };
    },
    pushToPath: async (session: unknown, path: string, bytes: Uint8Array) => {
      const content = new TextDecoder().decode(bytes);
      h.uploads.push({ session, content });
      h.remote.set(path.slice(1), content);
      return { sourceRef: `${provider}:dir:${path.slice(1)}`, stat: { fingerprint: content, size: content.length } };
    },
  });
  const all: Record<string, unknown> = { p1: connector("p1"), p2: connector("p2") };
  return { connectorFor: (p: string) => all[p], providerLabel: (p: string) => p };
});

const REF = "p1:dir:a.amc";
const row = () => ({ ...h.row }) as unknown as CatalogRow;
let cloud: typeof import("./cloud");

beforeEach(async () => {
  Object.assign(h, {
    row: {
      id: "c1", name: "A", source_ref: REF, content_rev: 2, synced_rev: 1, content_hash: "x",
      remote_state: "match", remote_checked_at: 1, last_sync_at: 1, remote_fingerprint: "base", remote_size: 4,
    },
    verdicts: [], remote: new Map([["a.amc", "base"]]), cache: new Map(), logins: 0, refreshes: 0, loginGate: null,
    lookupError: null, built: "local", onBuild: null, onDownload: null, importMode: "ok", agreedRevs: [], overtaken: false, states: [], imported: [], uploads: [],
    loginError: null, dead: new Set(), onCredentials: null, credentialSaves: [], saveGate: null,
  });
  vi.resetModules();
  cloud = await import("./cloud");
});

const moved = (kind: string) => expect.objectContaining({ name: "RemoteMovedError", kind });

describe("syncCatalogToOrigin", () => {
  it("pushes while the remote is still the baseline", async () => {
    expect(await cloud.syncCatalogToOrigin(row())).toEqual({ uploaded: true });
    expect(h.remote.get("a.amc")).toBe("local");
    expect(h.row).toMatchObject({ synced_rev: 2, remote_fingerprint: "local" });
  });

  it("refuses when the remote moved after the last check, even during the build", async () => {
    h.onBuild = () => { h.remote.set("a.amc", "external"); };
    await expect(cloud.syncCatalogToOrigin(row())).rejects.toEqual(moved("conflict"));
    expect(h.uploads).toEqual([]);
    expect(h.verdicts).toEqual([{ id: "c1", state: "differs" }]);
    expect(h.row.remote_fingerprint).toBe("base");
    expect(cloud.anyTransferActive()).toBe(false);
  });

  it("does not claim a match by skipping the upload over a moved remote", async () => {
    h.row.content_rev = 1;
    h.row.content_hash = await (await import("../amc/posterkey")).sha256Hex(bytesOf("local"));
    h.remote.set("a.amc", "external");
    await expect(cloud.syncCatalogToOrigin(row())).rejects.toEqual(moved("changed-externally"));
    expect(h.row.remote_state).toBe("differs");
  });

  it("skips the upload when the confirmed remote already holds these bytes", async () => {
    h.row.content_hash = await (await import("../amc/posterkey")).sha256Hex(bytesOf("local"));
    expect(await cloud.syncCatalogToOrigin(row())).toEqual({ uploaded: false });
    expect(h.row).toMatchObject({ synced_rev: 2, remote_fingerprint: "base" });
  });

  it("refuses without a baseline, and judges on the server's row, not the one passed", async () => {
    const stale = row();
    Object.assign(h.row, { remote_fingerprint: null, remote_size: null });
    await expect(cloud.syncCatalogToOrigin(stale)).rejects.toEqual(moved("conflict"));
    expect(h.uploads).toEqual([]);
  });

  it("re-creates a missing remote but fails when the lookup fails", async () => {
    h.lookupError = new Error("503");
    await expect(cloud.syncCatalogToOrigin(row())).rejects.toThrow("503");
    expect(h.uploads).toEqual([]);
    h.lookupError = null;
    h.remote.clear();
    await cloud.syncCatalogToOrigin(row());
    expect(h.remote.get("a.amc")).toBe("local");
  });

  it("overwrites a moved remote when forced", async () => {
    h.remote.set("a.amc", "external");
    await cloud.syncCatalogToOrigin(row(), undefined, { force: true });
    expect(h.remote.get("a.amc")).toBe("local");
  });

  describe.each([false, true])("with force: %s", (force) => {
    const push = (r = row()) => cloud.syncCatalogToOrigin(r, undefined, { force });
    /** What reimport-begin does to the row. */
    const beginReimport = () => Object.assign(h.row, {
      content_rev: 3, content_hash: "", remote_state: "differs", remote_fingerprint: null, remote_size: null,
    });

    it("refuses an unfinished re-import, whatever the passed row and the remote verdict say", async () => {
      const stale = row();
      beginReimport();
      h.row.remote_state = "missing";
      await expect(push(stale)).rejects.toEqual(moved("unfinished"));
      expect(h.uploads).toEqual([]);
      expect(h.row.content_hash).toBe("");
    });

    it("refuses when a re-import starts during the build", async () => {
      h.onBuild = () => { beginReimport(); };
      await expect(push()).rejects.toEqual(moved("unfinished"));
      expect(h.uploads).toEqual([]);
      expect(h.row.content_hash).toBe("");
    });

    it("refuses when one runs start to finish during the build", async () => {
      h.onBuild = () => { Object.assign(h.row, { content_rev: 3, synced_rev: 3, last_sync_at: 2 }); };
      await expect(push()).rejects.toThrow(/another device/);
      expect(h.uploads).toEqual([]);
    });

    it("still pushes when a film was merely edited during the build", async () => {
      h.onBuild = () => { h.row.updated_at = 5; };
      expect(await push()).toEqual({ uploaded: true });
    });
  });

  it("says so when a re-import or another push overtook the finished upload", async () => {
    h.overtaken = true;
    await expect(cloud.syncCatalogToOrigin(row())).rejects.toThrow(/another device/);
    expect(cloud.anyTransferActive()).toBe(false);
  });

  it("refuses a second transfer of the same library", async () => {
    let release!: () => void;
    h.onBuild = () => new Promise<void>((r) => { release = r; });
    const first = cloud.syncCatalogToOrigin(row());
    await expect(cloud.reimportFromOrigin(row())).rejects.toThrow(/already running/);
    await vi.waitFor(() => release());
    await first;
  });
});

describe("checkRemoteStates", () => {
  it("loads the cloud config first and never moves the baseline", async () => {
    h.remote.set("a.amc", "external");
    await cloud.checkRemoteStates([row()]);
    await cloud.checkRemoteStates([row()]);
    expect(h.verdicts).toEqual([{ id: "c1", state: "differs" }, { id: "c1", state: "differs" }]);
  });

  it("discards a verdict that a transfer overtook", async () => {
    let release!: () => void;
    h.loginGate = new Promise<void>((r) => { release = r; });
    const check = cloud.checkRemoteStates([row()]);
    await vi.waitFor(() => expect(h.logins).toBe(1));
    cloud.beginTransfer("c1", "download").end();
    release();
    await check;
    expect(h.verdicts).toEqual([]);
  });
});

describe("sessions", () => {
  it("does not refresh a login made just now, but does for whoever joins it later", async () => {
    await cloud.connect("p1", {});
    expect(cloud.cloudSession.connected).toBe(true);
    expect([h.logins, h.refreshes]).toEqual([1, 0]);
    await cloud.downloadOriginBytes(row());
    expect([h.logins, h.refreshes]).toEqual([1, 1]);
  });

  it("shares one login and leaves the panel connected after a check", async () => {
    await cloud.loadCloudConfig();
    await Promise.all([cloud.autoConnect("p1"), cloud.checkRemoteStates([row()])]);
    expect(h.logins).toBe(1);
    expect(cloud.cloudSession.connected).toBe(true);
    expect(await cloud.listAmc("/a.amc")).toHaveLength(1);
  });

  it("keeps a push's session through a check, a provider switch and a disconnect", async () => {
    await cloud.loadCloudConfig();
    await cloud.autoConnect("p1");
    h.onBuild = async () => {
      await cloud.checkRemoteStates([row()]);
      await cloud.switchProvider("p2");
      cloud.disconnect();
    };
    await cloud.syncCatalogToOrigin(row());
    expect(h.uploads).toEqual([{ session: "p1#1", content: "local" }]);
  });

  it("lets a later provider choice win over a slow login", async () => {
    await cloud.loadCloudConfig();
    let release!: () => void;
    h.loginGate = new Promise<void>((r) => { release = r; });
    const slow = cloud.switchProvider("p1");
    const next = cloud.switchProvider("p2");
    release();
    await Promise.all([slow, next]);
    expect(cloud.cloudSession.provider).toBe("p2");
  });
});

describe("a dead shared session", () => {
  beforeEach(async () => {
    await cloud.loadCloudConfig();
    await cloud.autoConnect("p1");
    h.dead.add("p1#1");
  });

  it("is replaced by a new login from the stored credential", async () => {
    await cloud.syncCatalogToOrigin(row());
    expect(h.uploads).toEqual([{ session: "p1#2", content: "local" }]);
    expect(cloud.cloudSession.connected).toBe(true);
  });

  it("stays shared, with its own error, when no new login is possible", async () => {
    h.loginError = new Error("nothing stored");
    await expect(cloud.syncCatalogToOrigin(row())).rejects.toThrow("session revoked");
    h.dead.clear();
    await cloud.syncCatalogToOrigin(row());
    expect(h.uploads).toEqual([{ session: "p1#1", content: "local" }]);
  });

  it("gives up after one new login", async () => {
    h.dead.add("p1#2");
    const both = [cloud.downloadOriginBytes(row()), cloud.downloadOriginBytes(row())];
    const settled = await Promise.allSettled(both);
    expect(h.logins).toBe(2);
    expect(settled.some((s) => s.status === "fulfilled")).toBe(true);
  });
});

describe("forgetCredential", () => {
  it("is not undone by a save in flight or a later token renewal", async () => {
    await cloud.loadCloudConfig();
    await cloud.autoConnect("p1");
    let release!: () => void;
    h.saveGate = new Promise<void>((r) => { release = r; });
    h.onCredentials!({ refreshToken: "rt-2" });
    const forgotten = cloud.forgetCredential("p1");
    release();
    await forgotten;
    h.onCredentials!({ refreshToken: "rt-3" });
    await new Promise((r) => setTimeout(r));
    expect(h.credentialSaves.at(-1)).toBeNull();
    expect(cloud.cloudSettings.providers.p1.hasCredential).toBe(false);
  });
});

describe("cached downloads", () => {
  it("does not serve bytes of an older remote version", async () => {
    await cloud.downloadOriginBytes(row());
    expect(text(h.cache.get(REF)!.bytes)).toBe("base");
    h.remote.set("a.amc", "external");
    await cloud.reimportFromOrigin(row());
    expect(h.imported).toEqual(["external"]);
    expect(h.row).toMatchObject({ remote_fingerprint: "external", remote_state: "match" });
  });

  it("reuses the compare download while the remote is unchanged", async () => {
    await cloud.downloadOriginBytes(row());
    h.onDownload = () => { throw new Error("downloaded again"); };
    await cloud.reimportFromOrigin(row());
    expect(h.imported).toEqual(["base"]);
  });

  it("refuses bytes whose file changed during the download", async () => {
    h.onDownload = () => { h.remote.set("a.amc", "external"); };
    await expect(cloud.reimportFromOrigin(row())).rejects.toThrow(/changed while/);
    expect(h.imported).toEqual([]);
    expect(h.cache.size).toBe(0);
  });

  it("drops the entry when it does not parse, keeps it for a retry otherwise", async () => {
    h.importMode = "network";
    await expect(cloud.reimportFromOrigin(row())).rejects.toThrow("offline");
    expect(h.cache.size).toBe(1);
    h.importMode = "unparsable";
    await expect(cloud.reimportFromOrigin(row())).rejects.toThrow("not an .amc");
    expect(h.cache.size).toBe(0);
    expect(h.row.remote_fingerprint).toBe("base");
  });
});

describe("pull", () => {
  it("imports the file as it is now and records that version", async () => {
    await cloud.loadCloudConfig();
    await cloud.autoConnect("p1");
    const [listed] = await cloud.listAmc("/a.amc");
    h.remote.set("a.amc", "external");
    await cloud.pull(listed, await cloud.linkedLibraries(listed));
    expect(h.imported).toEqual(["external"]);
    expect(h.row.remote_fingerprint).toBe("external");
    expect(cloud.cloudSession.connected).toBe(false);
  });

  it("locks the library it replaces, and spares it if it was edited meanwhile", async () => {
    await cloud.loadCloudConfig();
    await cloud.autoConnect("p1");
    const [listed] = await cloud.listAmc("/a.amc");
    const linked = await cloud.linkedLibraries(listed);
    expect(linked.map((c) => c.id)).toEqual(["c1"]);

    const pulling = cloud.pull(listed, linked);
    expect(cloud.transfers.c1.replacing).toBe(true); // before anything is awaited
    expect(cloud.importNotices()).toEqual([expect.stringContaining("the new library")]); // the old one stays whole
    h.onDownload = () => { h.row.content_rev = 3; };
    await expect(pulling).rejects.toThrow(/changed before/);
    expect(h.imported).toEqual([]);
    expect(cloud.anyTransferActive()).toBe(false);
  });
});

describe("reimportFromOrigin", () => {
  it("leaves a library alone that moved past the confirmed revision", async () => {
    h.onDownload = () => { h.row.content_rev = 3; };
    await expect(cloud.reimportFromOrigin(row(), undefined, 2)).rejects.toThrow(/changed before/);
    expect(h.imported).toEqual([]);
  });

  it("hands the confirmed revision on, and explains a refusal by the Worker", async () => {
    h.importMode = "edited";
    await expect(cloud.reimportFromOrigin(row(), undefined, 2)).rejects.toThrow(/changed before/);
    expect(h.agreedRevs).toEqual([2]);
    expect(h.row.content_hash).toBe("x");
  });

  it("records its own revision and token, and reports when a newer one overtook it", async () => {
    await cloud.reimportFromOrigin(row());
    expect(h.states).toEqual([expect.objectContaining({ synced_rev: 9, reimport: 7, remote_fingerprint: "base" })]);
    h.overtaken = true;
    await expect(cloud.reimportFromOrigin(row())).rejects.toThrow(/another device/);
  });

  it("blocks edits, which a push does not", async () => {
    const seen: unknown[] = [];
    h.onDownload = () => { seen.push(cloud.transfers.c1.replacing); };
    h.onBuild = () => { seen.push(cloud.transfers.c1.replacing); };
    await cloud.reimportFromOrigin(row());
    await cloud.syncCatalogToOrigin(row());
    expect(seen).toEqual([true, false]);
  });

  it("warns against closing the tab from the download on, which a push does not", async () => {
    const seen: string[][] = [];
    h.onDownload = () => { seen.push(cloud.importNotices()); };
    h.onBuild = () => { seen.push(cloud.importNotices()); };
    await cloud.reimportFromOrigin(row());
    await cloud.syncCatalogToOrigin(row());
    expect(seen).toEqual([[expect.stringContaining("until you run the re-import again")], []]);
  });
});

describe("first push to a path", () => {
  it("does not replace an existing file unless told to", async () => {
    await expect(cloud.pushAdoptingOrigin(row(), "p1", "/a.amc")).rejects.toThrow(/already exists/);
    expect(h.uploads).toEqual([]);
    expect(await cloud.pushAdoptingOrigin(row(), "p1", "/a.amc", undefined, { overwrite: true })).toBe(REF);
  });

  it("does not upload a library whose re-import is unfinished", async () => {
    h.onBuild = () => { h.row.content_hash = ""; };
    await expect(cloud.pushAdoptingOrigin(row(), "p1", "/b.amc")).rejects.toEqual(moved("unfinished"));
    expect(h.uploads).toEqual([]);
  });

  it("does not upload a library whose import finishes during the build", async () => {
    h.row.content_hash = "";
    h.onBuild = () => { h.row.content_hash = null; };
    await expect(cloud.pushAdoptingOrigin(row(), "p1", "/b.amc")).rejects.toEqual(moved("unfinished"));
    expect(h.uploads).toEqual([]);
  });

  it("tells a taken path from a free one, and neither from a failed lookup", async () => {
    expect(await cloud.findPushTarget("p1", "/a.amc")).toBe(REF);
    expect(await cloud.findPushTarget("p1", "/b.amc")).toBeNull();
    h.lookupError = new Error("503");
    await expect(cloud.findPushTarget("p1", "/b.amc")).rejects.toThrow("503");
  });
});
