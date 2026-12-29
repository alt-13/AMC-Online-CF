// The real Worker behind the real browser import/export, on in-memory SQLite
// (schema.sql + every migration, as a fresh deploy applies them) and a Map for
// R2. Covers what stubbed fetchers cannot: the stored state between requests.

import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index";
import { createAccessToken, createRefreshToken, hashPassword } from "./auth";
import type { Env } from "./db";
import { importAmcFile, type AuthedFetch } from "../browser/import";
import { buildAmcFile, exportAmcFile, UnfinishedReimportError } from "../browser/export";
import { parseCatalog, serializeCatalog } from "../amc/parser";
import { deriveStatus } from "../frontend/syncstatus";
import { MAX_INT32, type AMCCatalog, type AMCMovie } from "../amc/types";

const T = "tenant";
let sql: DatabaseSync;
let env: Env;
let store: Map<string, Uint8Array>;
let token: string;
/** Makes the next matching request answer 500 without reaching the Worker. */
let failOn: string | null;
/** Objects per R2 list page. */
let r2Page: number;
/** Upload time R2 reports for every object. */
let uploaded: Date;
/** Runs once, right after the next R2 listing was read. */
let afterList: (() => Promise<unknown>) | null;

beforeEach(async () => {
  sql = new DatabaseSync(":memory:");
  sql.exec(readFileSync("schema.sql", "utf8"));
  for (const f of readdirSync("migrations").sort()) sql.exec(readFileSync(`migrations/${f}`, "utf8"));
  sql.exec(`INSERT INTO users VALUES ('${T}','a','a','x',0)`);
  const prepare = (q: string, b: never[] = []) => ({
    bind: (...x: never[]) => prepare(q, x),
    first: async () => sql.prepare(q).get(...b) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...b) }),
    run: async () => ({
      results: sql.prepare(q).all(...b), // like D1, also for RETURNING
      meta: { changes: Number(sql.prepare("SELECT changes() AS n").get()!.n) },
    }),
  });
  store = new Map();
  env = {
    AUTH_SECRET: "s3cret",
    DB: {
      prepare,
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => {
        sql.exec("BEGIN");
        try {
          const results = [];
          for (const s of stmts) results.push(await s.run());
          sql.exec("COMMIT");
          return results;
        } catch (e) {
          sql.exec("ROLLBACK");
          throw e;
        }
      },
    },
    R2: {
      put: async (k: string, v: Uint8Array) => void store.set(k, v),
      get: async (k: string) => (store.has(k) ? { body: store.get(k), httpEtag: '"x"' } : null),
      delete: async (k: string | string[]) => [k].flat().forEach((x) => store.delete(x)),
      list: async ({ prefix, cursor = "" }: { prefix: string; cursor?: string }) => {
        const keys = [...store.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
        const page = keys.slice(0, r2Page);
        const act = afterList;
        afterList = null;
        await act?.();
        return {
          objects: page.map((key) => ({ key, uploaded })),
          truncated: keys.length > page.length, cursor: page.at(-1),
        };
      },
    },
  } as unknown as Env;
  token = await createAccessToken("s3cret", T, Math.floor(Date.now() / 1000));
  failOn = null;
  r2Page = 1000;
  uploaded = new Date();
  afterList = null;
});

const send: AuthedFetch = async (path, init = {}, extra = {}) => {
  if (failOn && path.startsWith(failOn)) return new Response("boom", { status: 500 });
  const { cache: _, ...rest } = init;
  return worker.fetch(
    new Request(`http://x${path}`, { ...rest, headers: { ...extra, authorization: `Bearer ${token}` } }),
    env,
  );
};
const api = async (path: string, method = "GET", body?: unknown) =>
  (await (await send(path, { method, body: body && JSON.stringify(body) } as RequestInit)).json()) as any;

const film = (number: number, title: string, over: Partial<AMCMovie> = {}): AMCMovie => ({
  number, date: 1, dateWatched: 0, userRating: -1, rating: -1, year: 2000,
  length: 1, videoBitrate: -1, audioBitrate: -1, disks: 1, colorTag: 0,
  checked: false, media: "", mediaType: "", source: "", borrower: "",
  originalTitle: title, translatedTitle: "", director: "", producer: "",
  writer: "", composer: "", country: "", category: "", certification: "",
  actors: "", url: "", description: "", comments: "", filePath: "",
  videoFormat: "", audioFormat: "", resolution: "", framerate: "",
  languages: "", subtitles: "", size: "",
  picture: { picPath: "", picData: new Uint8Array(0) },
  customFieldValues: [], extras: [], ...over,
});
const pic = (...bytes: number[]) => ({ picPath: ".jpg", picData: new Uint8Array(bytes) });
const library = (movies: AMCMovie[], over: Partial<AMCCatalog> = {}): AMCCatalog => ({
  version: 42, name: "N", mail: "", site: "", description: "", cfpColumnSettings: "",
  cfpGuiProperties: "", customFieldDefs: [], movies, ...over,
});
const amc = (c: AMCCatalog) => serializeCatalog(c);
const importBytes = (bytes: Uint8Array, over = {}) =>
  importAmcFile(new Blob([bytes as BlobPart]), { tenantId: T, fetcher: send, ...over });
/** The stored rows as a file, also while a re-import's sync state is not recorded yet. */
const exported = async (id: string, pageSize?: number) =>
  (await buildAmcFile(id, { tenantId: T, fetcher: send, pageSize })).bytes;
const downloaded = async (id: string, fetcher = send, pageSize?: number, allowIncomplete?: boolean) =>
  new Uint8Array(await (await exportAmcFile(id, { tenantId: T, fetcher, pageSize, allowIncomplete })).arrayBuffer());
const listed = async (id: string) => (await api("/api/catalogs")).find((c: { id: string }) => c.id === id);
const movies = async (id: string) => (await api(`/api/catalog/${id}/movies`)).movies;

describe("shared poster blobs (rule 15)", () => {
  const extra = {
    checked: false, tag: "", title: "x", category: "", url: "", description: "",
    comments: "", createdBy: "", picture: pic(1, 2, 3),
  };

  it("survive deleting one of the films using them", async () => {
    const id = await importBytes(amc(library([
      film(1, "A", { picture: pic(1, 2, 3) }), film(2, "B", { picture: pic(1, 2, 3), extras: [extra] }),
    ])));
    await api(`/api/movies/${(await movies(id))[0].id}`, "DELETE");
    expect(Array.from(parseCatalog(await exported(id)).movies[0].picture.picData)).toEqual([1, 2, 3]);
  });

  it("survive removing an extra using them", async () => {
    const id = await importBytes(amc(library([film(1, "A", { picture: pic(1, 2, 3), extras: [extra] })])));
    await api(`/api/movies/${(await movies(id))[0].id}`, "PUT", { extras: [] });
    expect(parseCatalog(await exported(id)).movies[0].extras).toEqual([]);
  });

  it("but a legacy per-movie key is still deleted with its film", async () => {
    const id = await importBytes(amc(library([film(1, "A")])));
    const movieId = (await movies(id))[0].id;
    const key = `${T}/${id}/${movieId}.jpg`;
    store.set(key, new Uint8Array([1]));
    await api(`/api/movies/${movieId}`, "PUT", { poster_key: key, pic_path: ".jpg" });
    await api(`/api/movies/${movieId}`, "DELETE");
    expect(store.has(key)).toBe(false);
  });
});

describe("byte identity through the Worker (rule 1)", () => {
  it("keeps the film order of the file, across pages, with posters and extras", async () => {
    const extra = (title: string) => ({
      checked: false, tag: "", title, category: "", url: "", description: "",
      comments: "", createdBy: "", picture: pic(9),
    });
    const source = amc(library([
      film(5, "Z", { extras: [extra("e1"), extra("e2")] }), film(1, "B", { picture: pic(4) }),
      film(1, "A"), film(9, "C", { extras: [extra("e3")] }), film(0, "D"),
    ]));
    const id = await importBytes(source, { chunkSize: 2 });
    expect(await exported(id, 2)).toEqual(source);
    // The listing keeps its own order.
    expect((await movies(id)).map((m: { original_title: string }) => m.original_title)).toEqual(["C", "Z", "A", "B", "D"]);
  });

  it("shows the filename of an unnamed file but does not write it into the export", async () => {
    const source = amc(library([film(1, "A")], { name: "" }));
    const id = await importBytes(source, { fallbackName: "Filme" });
    expect((await listed(id)).name).toBe("Filme");
    expect((await api(`/api/catalog/${id}/info`)).name).toBe("Filme");
    expect(await exported(id)).toEqual(source);
  });

  it("shows the file's own name when it has one", async () => {
    const id = await importBytes(amc(library([film(1, "A")])), { fallbackName: "Filme" });
    expect((await listed(id)).name).toBe("N");
  });
});

describe("export version", () => {
  it("writes v4.2 once an old library holds v4.2 data", async () => {
    const source = amc(library([film(1, "A")], { version: 40 }));
    const id = await importBytes(source);
    expect(await exported(id)).toEqual(source);
    await api(`/api/movies/${(await movies(id))[0].id}`, "PUT", { user_rating: 90 });
    const out = parseCatalog(await exported(id));
    expect([out.version, out.movies[0].userRating]).toEqual([42, 90]);
  });
});

describe("a new import", () => {
  const source = amc(library([film(1, "A"), film(2, "B"), film(3, "C")]));
  const REF = "drive:f:x.amc";
  const sync = { content_hash: "h", remote_fingerprint: "F", remote_size: 1 };
  /** Runs `act` once, right before the nth batch of films. */
  const beforeBatch = (nth: number, act: () => Promise<unknown>): AuthedFetch => {
    let batches = 0;
    return async (path, ...rest) => {
      if (path.startsWith("/api/import/movies") && ++batches === nth) await act();
      return send(path, ...rest);
    };
  };
  const withPosters = amc(library([film(1, "A", { picture: pic(1) }), film(2, "B", { picture: pic(2) })]));
  /** The tab dies after the first request to `last`: nothing is sent any more, not even the rollback. */
  const killed = async (over = {}, last = "/api/import/movies", file = source) => {
    let dead = false;
    const fetcher: AuthedFetch = async (path, ...rest) => {
      if (dead) throw new Error("tab closed");
      const res = await send(path, ...rest);
      dead ||= path.startsWith(last);
      return res;
    };
    const before = new Set((await api("/api/catalogs")).map((c: { id: string }) => c.id));
    await expect(importBytes(file, { chunkSize: 1, fetcher, ...over })).rejects.toThrow("tab closed");
    return (await api("/api/catalogs")).find((c: { id: string }) => !before.has(c.id)).id as string;
  };

  it("killed between its batches is refused by the export, and can be deleted", async () => {
    const id = await killed();
    expect((await listed(id)).content_hash).toBe("");
    await expect(downloaded(id)).rejects.toMatchObject({ name: "UnfinishedReimportError", films: 1 });
    await api(`/api/catalog/${id}`, "DELETE");
    expect(await downloaded(await importBytes(source))).toEqual(source);
    expect(await api("/api/catalogs")).toHaveLength(1);
  });

  it("killed during the poster upload leaves an unfinished library, deleted with every poster", async () => {
    const id = await killed({}, "/api/import/poster", withPosters);
    expect(store.size).toBeGreaterThan(0);
    expect((await listed(id)).content_hash).toBe("");
    await expect(downloaded(id)).rejects.toMatchObject({ name: "UnfinishedReimportError", films: 0 });
    await api(`/api/catalog/${id}`, "DELETE");
    expect(await api("/api/catalogs")).toEqual([]);
    expect(store.size).toBe(0);
  });

  /** Runs `act` before the second poster is stored, which then fails if `act` returns a response. */
  const atSecondPoster = (act: () => Promise<Response | void>): AuthedFetch => {
    let posters = 0;
    return async (path, ...rest) =>
      (path === "/api/import/poster" && ++posters === 2 && (await act())) || send(path, ...rest);
  };

  it("whose poster upload fails is rolled back, posters included", async () => {
    const fetcher = atSecondPoster(async () => new Response("boom", { status: 503 }));
    await expect(importBytes(withPosters, { fetcher })).rejects.toThrow(/poster upload failed \(503\)/);
    expect(await api("/api/catalogs")).toEqual([]);
    expect(store.size).toBe(0);
  });

  it("deleted elsewhere during the poster upload leaves no posters", async () => {
    const fetcher = atSecondPoster(async () => {
      await api(`/api/catalog/${(await api("/api/catalogs"))[0].id}`, "DELETE");
    });
    await expect(importBytes(withPosters, { fetcher })).rejects.toThrow("catalog not found");
    expect(await api("/api/catalogs")).toEqual([]);
    expect(store.size).toBe(0);
  });

  it.each([
    ["fails", new Response("boom", { status: 503 }), /poster upload failed/],
    ["goes on", undefined, /Another re-import/],
  ])("overtaken by a re-import during the poster upload, which then %s, keeps the re-import's posters", async (_n, reply, message) => {
    let id = "";
    const fetcher = atSecondPoster(async () => {
      id = (await api("/api/catalogs"))[0].id;
      await importBytes(withPosters, { reimportInto: id });
      return reply;
    });
    await expect(importBytes(withPosters, { fetcher })).rejects.toThrow(message);
    expect(await exported(id)).toEqual(withPosters);
    expect(store.size).toBe(2);
  });

  it.each([3, 0])("that finished with %i films is not marked", async (n) => {
    const file = amc(library([film(1, "A"), film(2, "B"), film(3, "C")].slice(0, n)));
    const onCommitted = vi.fn();
    const id = await importBytes(file, { chunkSize: 1, sourceRef: REF, onCommitted });
    expect(await listed(id)).toMatchObject({ content_hash: null, content_rev: n, synced_rev: 0 });
    expect(onCommitted).toHaveBeenCalledWith({ synced_rev: n });
    expect(await downloaded(id)).toEqual(file);
    await api(`/api/catalog/${id}/sync-state`, "POST", { ...sync, synced_rev: n });
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
  });

  it("of a cloud file drops the older copy only once it is complete, and an unfinished one then too", async () => {
    const old = await importBytes(source, { sourceRef: REF });
    const half = await killed({ sourceRef: REF });
    expect(await downloaded(old)).toEqual(source);
    const id = await importBytes(source, { sourceRef: REF });
    expect((await api("/api/catalogs")).map((c: { id: string }) => c.id)).toEqual([id]);
    expect([old, half]).not.toContain(id);
  });

  it("can be completed by a re-import into it", async () => {
    const id = await killed({ sourceRef: REF });
    let done = {};
    await importBytes(source, {
      reimportInto: id, agreedRev: (await listed(id)).content_rev, onCommitted: (s: object) => { done = s; },
    });
    await api(`/api/catalog/${id}/sync-state`, "POST", { ...sync, ...done });
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
    expect(await downloaded(id)).toEqual(source);
  });

  it.each([1, 2])("overtaken by a re-import before batch %i adds no films and does not roll the library back", async (nth) => {
    const next = amc(library([film(7, "New")]));
    let id = "";
    const fetcher = beforeBatch(nth, async () => {
      id = (await api("/api/catalogs"))[0].id;
      await importBytes(next, { reimportInto: id });
    });
    await expect(importBytes(source, { chunkSize: 1, fetcher })).rejects.toThrow(/Another re-import/);
    expect(await exported(id)).toEqual(next);
    expect((await listed(id)).content_hash).toBe(""); // until the re-import records its sync state
    expect((await send(`/api/import/finish?catalogId=${id}`, { method: "POST" })).status).toBe(409);
  });

  it("overtaken by a finished re-import is not rolled back when its own request fails", async () => {
    let id = "";
    const fetcher = beforeBatch(1, async () => {
      id = (await api("/api/catalogs"))[0].id;
      let done = {};
      await importBytes(source, { reimportInto: id, onCommitted: (s: object) => { done = s; } });
      await api(`/api/catalog/${id}/sync-state`, "POST", { ...sync, ...done });
      throw new Error("Failed to fetch");
    });
    await expect(importBytes(source, { chunkSize: 1, fetcher })).rejects.toThrow("Failed to fetch");
    expect(await downloaded(id)).toEqual(source);
  });

  it("can be finished twice, as a repeated request does", async () => {
    const id = await importBytes(source);
    expect((await send(`/api/import/finish?catalogId=${id}`, { method: "POST" })).status).toBe(200);
  });

  it("works without the mark for a client that does not ask for it", async () => {
    const fetcher: AuthedFetch = (path, init = {}, ...rest) =>
      send(path, { ...init, body: typeof init.body === "string" ? init.body.replace(',"unfinished":true', "") : init.body }, ...rest);
    const paths: string[] = [];
    const id = await importBytes(source, { fetcher: (p: string, ...rest: []) => { paths.push(p); return fetcher(p, ...rest); } });
    expect(paths.some((p) => p.includes("finish") || p.includes("reimport"))).toBe(false);
    expect(await listed(id)).toMatchObject({ content_hash: null, content_rev: 1, synced_rev: 0 });
  });
});

describe("re-import", () => {
  const synced = async (c: AMCCatalog) => {
    const id = await importBytes(amc(c), { sourceRef: "drive:f:x.amc" });
    await api(`/api/catalog/${id}/sync-state`, "POST", {
      synced_rev: (await listed(id)).content_rev, content_hash: "h", remote_fingerprint: "OLD", remote_size: 5,
    });
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
    return id;
  };

  it("takes over the new file's header", async () => {
    const id = await synced(library([film(1, "A")], { version: 40 }));
    const cyrillic = "\uDCCF\uDCF0\uDCE8\uDCE2\uDCE5\uDCF2 \uDCEC\uDCE8\uDCF0";
    const next = amc(library([film(1, cyrillic, { writer: cyrillic, userRating: 80 })], {
      name: "New", mail: "m", site: "s", description: "d", cfpColumnSettings: "c", cfpGuiProperties: "g",
    }));
    await importBytes(next, { reimportInto: id });
    expect(await exported(id)).toEqual(next);
    expect((await listed(id)).source_ref).toBe("drive:f:x.amc");
  });

  it.each(["/api/import/custom-field-defs", "/api/import/movies"])(
    "reads as a conflict, not as synced or pushable, when %s fails", async (step) => {
      const id = await synced(library([film(1, "A")]));
      failOn = step;
      await expect(importBytes(amc(library([film(1, "B")])), { reimportInto: id })).rejects.toThrow();
      expect(deriveStatus(await listed(id)).kind).toBe("conflict");
      expect((await listed(id)).content_hash).toBe(""); // what blocks "Push mine"

      // A check pass that was already running must not revive the old baseline.
      await api("/api/catalogs/remote-state", "POST", {
        states: [{ id, state: "match", remote_fingerprint: "OLD", remote_size: 5 }],
      });
      expect(deriveStatus(await listed(id)).kind).toBe("conflict");
    });

  it("drops nothing, and says 409, when the library moved past the agreed revision", async () => {
    const extra = {
      checked: false, tag: "", title: "x", category: "", url: "", description: "",
      comments: "", createdBy: "", picture: pic(1),
    };
    const source = library([film(1, "A", { customFieldValues: ["v"], extras: [extra] })], {
      customFieldDefs: [{
        tag: "T", name: "T", fieldExt: "", fieldType: "ftString", defaultValue: "", mediaInfo: "",
        multiValues: false, multiValuesSep: 44, multiValuesRmp: false, multiValuesPatch: false,
        excludedInScripts: false, guiProperties: "", listValues: [],
        listAutoAdd: false, listSort: false, listAutoComplete: false, listUseCatalogValues: false,
      }],
    });
    const id = await synced(source);
    const before = await listed(id);
    await expect(importBytes(amc(library([film(1, "B")])), { reimportInto: id, agreedRev: before.content_rev - 1 }))
      .rejects.toMatchObject({ status: 409 });
    expect(await listed(id)).toEqual(before);
    expect(await exported(id)).toEqual(amc(source));
    expect((await send(`/api/catalog/${id}/reimport-begin?rev=x`, { method: "POST" })).status).toBe(400);
    expect(await listed(id)).toEqual(before);
  });

  it("replaces it at the agreed revision, without checking the sweep's continuations", async () => {
    const id = await synced(library([film(1, "A")]));
    const old = Array.from({ length: 9 }, (_, i) => `${T}/${id}/old${i}.jpg`);
    for (const k of old) store.set(k, new Uint8Array([1]));
    r2Page = 1; // 4 pages per request, so two continuations
    const { content_rev } = await listed(id);
    const begins: string[] = [];
    const fetcher: AuthedFetch = (path, ...rest) => {
      if (path.includes("reimport-begin")) begins.push(path);
      return send(path, ...rest);
    };
    const next = amc(library([film(1, "B")]));
    await importBytes(next, { reimportInto: id, agreedRev: content_rev, fetcher });
    expect(begins.length).toBeGreaterThan(1);
    expect(begins.every((p) => p.includes(`rev=${content_rev}`))).toBe(true);
    expect(old.some((k) => store.has(k))).toBe(false);
    expect(await exported(id)).toEqual(next);
  });

  const state = (id: string, body: object) =>
    send(`/api/catalog/${id}/sync-state`, {
      method: "POST", body: JSON.stringify({ content_hash: "p", remote_fingerprint: "P", remote_size: 1, ...body }),
    });
  const titles = async (id: string) => parseCatalog(await exported(id)).movies.map((m) => m.originalTitle);
  /** Runs `act` once, right before the nth request to `path`. */
  const before = (path: string, nth: number, act: () => Promise<unknown>): AuthedFetch => async (p, ...rest) => {
    if (p.startsWith(path) && --nth === 0) await act();
    return send(p, ...rest);
  };
  const three = (t: string) => library([film(1, `${t}1`), film(2, `${t}2`), film(3, `${t}3`)]);

  describe("downloading the library", () => {
    it("is refused after a re-import that failed halfway, until one finishes", async () => {
      const id = await synced(library([film(1, "A")]));
      const next = amc(three("B"));
      const fetcher = before("/api/import/movies", 2, async () => { failOn = "/api/import/movies"; });
      await expect(importBytes(next, { reimportInto: id, chunkSize: 1, fetcher })).rejects.toThrow();
      failOn = null;
      expect(await titles(id)).toEqual(["B1"]); // what the file would have held
      await expect(downloaded(id)).rejects.toThrow(/import of this library has not finished, so films may be missing/);
      await expect(downloaded(id)).rejects.toBeInstanceOf(UnfinishedReimportError);
      await expect(downloaded(id)).rejects.toMatchObject({ films: 1 });

      // The deliberate choice: the films present, and the library stays marked.
      const row = await listed(id);
      expect(parseCatalog(await downloaded(id, send, undefined, true)).movies.map((m) => m.originalTitle)).toEqual(["B1"]);
      expect(row.content_hash).toBe("");
      expect(await listed(id)).toEqual(row);

      let done = {};
      await importBytes(next, { reimportInto: id, onCommitted: (s: object) => { done = s; } });
      expect((await state(id, done)).status).toBe(200);
      expect(await downloaded(id)).toEqual(next);
    });

    it.each(["a finished", "a failed"])("is refused when %s re-import ran between its pages", async (kind) => {
      const id = await synced(three("A"));
      const reimport = async () => {
        let done = {};
        if (kind === "a failed") failOn = "/api/import/movies";
        await importBytes(amc(three("B")), { reimportInto: id, onCommitted: (s: object) => { done = s; } })
          .then(() => state(id, done), () => {});
      };
      // Request 1 is the meta, 2 the first page of films.
      const fetcher = before(`/api/catalog/${id}/export`, 3, reimport);
      await expect(downloaded(id, fetcher, 1)).rejects.toThrow(/changed while it was being read/);
    });

    it("is refused even as an incomplete copy when no films are left", async () => {
      const id = await synced(three("A"));
      failOn = "/api/import/movies";
      await expect(importBytes(amc(three("B")), { reimportInto: id })).rejects.toThrow();
      await expect(downloaded(id, send, undefined, true)).rejects.toThrow(/no films to export/);
    });

    it("is refused even as an incomplete copy when a re-import still writes between its pages", async () => {
      const id = await synced(library([film(1, "A")]));
      const next = amc(three("B"));
      const failing = before("/api/import/movies", 3, async () => { failOn = "/api/import/movies"; });
      await expect(importBytes(next, { reimportInto: id, chunkSize: 1, fetcher: failing })).rejects.toThrow();
      failOn = null;
      const fetcher = before(`/api/catalog/${id}/export`, 3, () => importBytes(next, { reimportInto: id }));
      await expect(downloaded(id, fetcher, 1, true)).rejects.toThrow(/changed while it was being read/);
      expect((await listed(id)).content_hash).toBe("");
    });

    it("works for a healthy one: never synced, edited, synced", async () => {
      const source = amc(library([film(1, "A")]));
      const id = await importBytes(source);
      expect((await listed(id)).content_hash).toBeNull();
      expect(await downloaded(id)).toEqual(source);
      await api(`/api/catalog/${id}/movies`, "POST", { original_title: "mine" });
      expect(parseCatalog(await downloaded(id)).movies).toHaveLength(2);
      const agreed = await synced(library([film(1, "A")]));
      expect(await downloaded(agreed)).toEqual(source);
    });
  });

  it("a push that ends after a re-import began does not clear its marker", async () => {
    const id = await synced(library([film(1, "A")]));
    const { content_rev } = await listed(id);
    failOn = "/api/import/movies";
    await expect(importBytes(amc(three("B")), { reimportInto: id })).rejects.toThrow();
    const row = await listed(id);
    expect((await state(id, { synced_rev: content_rev })).status).toBe(409);
    expect(await listed(id)).toEqual(row);
    expect(row.content_hash).toBe("");
  });

  describe("two overlapping pushes, the older one ending last", () => {
    /** Library with an edit that device B pushed while A was uploading `older`. */
    const overlapped = async () => {
      const id = await synced(library([film(1, "A")]));
      const older = { synced_rev: (await listed(id)).content_rev };
      await api(`/api/catalog/${id}/movies`, "POST", { original_title: "mine" });
      const newer = { synced_rev: (await listed(id)).content_rev, content_hash: "b", remote_fingerprint: "B" };
      expect((await state(id, newer)).status).toBe(200);
      return { id, older, newer };
    };

    it("leaves the newer edits pending, in conflict with the older file", async () => {
      const { id, older, newer } = await overlapped();
      const agreed = await listed(id);
      expect(deriveStatus(agreed).kind).toBe("synced");
      expect((await state(id, older)).status).toBe(409);
      expect((await state(id, older)).status).toBe(409); // resent
      const row = await listed(id);
      expect(deriveStatus(row)).toEqual({ kind: "conflict", pending: 1 });
      expect(row).toMatchObject({ content_hash: "b", remote_fingerprint: "B", updated_at: agreed.updated_at });
      // "No unsynced changes" was agreed to in a dialog opened before.
      await expect(importBytes(amc(three("B")), { reimportInto: id, agreedRev: agreed.content_rev }))
        .rejects.toMatchObject({ status: 409 });
      expect(await titles(id)).toEqual(["A", "mine"]);
      // "Push mine" settles it.
      expect((await state(id, { ...newer, synced_rev: row.content_rev })).status).toBe(200);
      expect(deriveStatus(await listed(id)).kind).toBe("synced");
    });

    it("a repeated report of the newer one is no conflict", async () => {
      const { id, newer } = await overlapped();
      expect((await state(id, newer)).status).toBe(200);
      expect(deriveStatus(await listed(id)).kind).toBe("synced");
    });

    it("adds no revision when edits are pending anyway", async () => {
      const { id, older } = await overlapped();
      await api(`/api/catalog/${id}/movies`, "POST", {});
      const { content_rev } = await listed(id);
      expect((await state(id, older)).status).toBe(409);
      expect(await listed(id)).toMatchObject({ content_rev, remote_state: "differs" });
    });
  });

  it("a push refused by an unfinished re-import reads as a conflict, not as a missing file", async () => {
    const id = await synced(library([film(1, "A")]));
    const { content_rev } = await listed(id);
    failOn = "/api/import/movies";
    await expect(importBytes(amc(three("B")), { reimportInto: id })).rejects.toThrow();
    await api("/api/catalogs/remote-state", "POST", { states: [{ id, state: "missing" }] });
    expect((await state(id, { synced_rev: content_rev })).status).toBe(409);
    expect(deriveStatus(await listed(id)).kind).toBe("conflict");
  });

  it("accepts its own resent sync state, without reviving an old verdict", async () => {
    const id = await synced(library([film(1, "A")]));
    let done = {};
    await importBytes(amc(three("B")), { reimportInto: id, onCommitted: (s: object) => { done = s; } });
    expect((await state(id, done)).status).toBe(200);
    await api("/api/catalogs/remote-state", "POST", { states: [{ id, state: "differs" }] });
    const row = await listed(id);
    expect((await state(id, done)).status).toBe(200);
    expect((await state(id, { ...done, content_hash: "other" })).status).toBe(409);
    expect((await state(id, { ...done, remote_fingerprint: "other" })).status).toBe(409);
    expect(await listed(id)).toEqual(row);
  });

  it("nor replaces the baseline of one that finished meanwhile", async () => {
    const id = await synced(library([film(1, "A")]));
    const { content_rev } = await listed(id);
    let done = {};
    await importBytes(amc(three("B")), { reimportInto: id, onCommitted: (s: object) => { done = s; } });
    expect((await state(id, { ...done, remote_fingerprint: "R" })).status).toBe(200);
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
    expect((await state(id, { synced_rev: content_rev })).status).toBe(409);
    expect((await listed(id)).remote_fingerprint).toBe("R");
    // Pushing the re-imported rows is an ordinary push, also when repeated.
    const now = { synced_rev: (await listed(id)).content_rev };
    expect([(await state(id, now)).status, (await state(id, now)).status]).toEqual([200, 200]);
  });

  it.each([
    ["the defs", "/api/import/custom-field-defs", 1],
    ["the first films", "/api/import/movies", 1],
    ["the last films", "/api/import/movies", 3],
  ])("one overtaken before %s writes nothing more and records nothing", async (_n, path, nth) => {
    const id = await synced(library([film(1, "A")]));
    const newer = amc(library([film(7, "B")], { name: "Newer" }));
    const committed: object[] = [];
    const onCommitted = (s: object) => { committed.push(s); };
    const fetcher = before(path, nth, () => importBytes(newer, { reimportInto: id, onCommitted }));
    const older = vi.fn();
    await expect(importBytes(amc(three("A")), { reimportInto: id, chunkSize: 1, fetcher, onCommitted: older }))
      .rejects.toThrow(/Another re-import/);
    expect(older).not.toHaveBeenCalled();
    expect(await exported(id)).toEqual(newer);
    expect((await state(id, committed[0])).status).toBe(200);
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
  });

  it("one overtaken after its last film cannot record its state over the newer one's marker", async () => {
    const id = await synced(library([film(1, "A")]));
    let done = {};
    await importBytes(amc(three("A")), { reimportInto: id, onCommitted: (s: object) => { done = s; } });
    failOn = "/api/import/movies";
    await expect(importBytes(amc(three("B")), { reimportInto: id })).rejects.toThrow();
    expect((await state(id, done)).status).toBe(409);
    expect((await listed(id)).content_hash).toBe("");
  });

  it("a newer one interleaved with the older one's films keeps only its own", async () => {
    const id = await synced(library([film(1, "A")]));
    let older!: Promise<unknown>;
    let resume!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { resume = r; });
    older = importBytes(amc(three("A")), {
      reimportInto: id, chunkSize: 1, fetcher: before("/api/import/movies", 2, () => { reached(); return gate; }),
    }).catch((e) => e);
    await paused;
    const fetcher = before("/api/import/movies", 2, async () => { resume(); await older; });
    await importBytes(amc(three("B")), { reimportInto: id, chunkSize: 1, fetcher });
    expect(await older).toBeInstanceOf(Error);
    expect(await titles(id)).toEqual(["B1", "B2", "B3"]);
  });

  it("an edit made elsewhere while it runs does not stop it, and stays pending", async () => {
    const id = await synced(library([film(1, "A")]));
    let done = {};
    await importBytes(amc(three("B")), {
      reimportInto: id, chunkSize: 1, onCommitted: (s: object) => { done = s; },
      fetcher: before("/api/import/movies", 2, () => api(`/api/catalog/${id}/movies`, "POST", { original_title: "mine" })),
    });
    expect((await state(id, done)).status).toBe(200);
    expect((await titles(id)).sort()).toEqual(["B1", "B2", "B3", "mine"]);
    expect(deriveStatus(await listed(id))).toEqual({ kind: "not-synced", pending: 1 });
  });

  it.each(["/api/import/custom-field-defs", "/api/import/movies"])(
    "a %s request resent after a lost reply duplicates nothing", async (path) => {
      const id = await synced(library([film(1, "A")]));
      const lost: AuthedFetch = async (p, ...rest) => {
        if (p.startsWith(path)) await send(p, ...rest);
        return send(p, ...rest);
      };
      await importBytes(amc(three("B")), { reimportInto: id, fetcher: lost }).catch(() => {});
      expect(new Set(await titles(id)).size).toBe((await titles(id)).length);
    });

  it("still works for a client that sends no token", async () => {
    const id = await synced(library([film(1, "A")]));
    const next = amc(three("B"));
    const fetcher: AuthedFetch = (p, init = {}, ...rest) => {
      const body = typeof init.body === "string" ? init.body.replace(/,"reimport":\d+/, "") : init.body;
      return send(p.replace(/&reimport=\d+/, ""), { ...init, body }, ...rest);
    };
    await importBytes(next, { reimportInto: id, fetcher });
    expect(await exported(id)).toEqual(next);
    expect((await state(id, { synced_rev: (await listed(id)).content_rev })).status).toBe(200);
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
  });

  it("rejects a junk token instead of ignoring it", async () => {
    const id = await synced(library([film(1, "A")]));
    const post = (path: string, body: object) => send(path, { method: "POST", body: JSON.stringify(body) });
    expect((await post(`/api/import/movies?catalogId=${id}&reimport=x`, { movies: [] })).status).toBe(400);
    expect((await post("/api/import/custom-field-defs", { catalogId: id, reimport: "x" })).status).toBe(400);
    expect((await state(id, { synced_rev: 99, reimport: "x" })).status).toBe(400);
  });

  describe("and the poster cleanup", () => {
    const withPosters = library([film(1, "A", { picture: pic(1) }), film(2, "B", { picture: pic(2) })]);
    const gc = (id: string) => send(`/api/catalog/${id}/gc-posters`, { method: "POST" });
    /** A synced library whose posters, and one orphan (the poster `pic(3)`), are old. */
    const aged = async () => {
      const id = await synced(library([...withPosters.movies, film(3, "C", { picture: pic(3) })]));
      await api(`/api/movies/${(await movies(id)).find((m: { number: number }) => m.number === 3).id}`, "DELETE");
      uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
      return id;
    };

    it.each([
      ["before the films", "/api/import/movies", 1],
      ["between the films", "/api/import/movies", 2],
      ["between the poster check and the start", "/api/catalog/", 1],
    ])("keeps every poster when it runs %s", async (_n, path, nth) => {
      const id = await aged();
      const next = amc(library([...withPosters.movies, film(3, "D", { picture: pic(3) })]));
      let done = {};
      await importBytes(next, {
        reimportInto: id, chunkSize: 1, fetcher: before(path, nth, () => gc(id)),
        onCommitted: (s: object) => { done = s; },
      });
      expect(store.size).toBe(3);
      expect((await state(id, done)).status).toBe(200);
      expect(deriveStatus(await listed(id)).kind).toBe("synced");
      expect(await exported(id)).toEqual(next);
    });

    it("keeps the films, marked unfinished, when the second poster check and an upload fail", async () => {
      const id = await aged();
      let checks = 0;
      const fetcher: AuthedFetch = async (p, ...rest) => {
        if (p.startsWith("/api/import/existing-blobs") && ++checks === 2) return new Response("boom", { status: 500 });
        if (p === "/api/import/poster") return new Response("boom", { status: 503 });
        return send(p, ...rest);
      };
      const onCommitted = vi.fn();
      await expect(importBytes(amc(withPosters), { reimportInto: id, chunkSize: 1, fetcher, onCommitted }))
        .rejects.toThrow(/poster upload failed \(503\)/);
      expect(onCommitted).not.toHaveBeenCalled();
      expect(await movies(id)).toHaveLength(2);
      expect((await listed(id)).content_hash).toBe("");
      expect((await gc(id)).status).toBe(409);
    });

    it("still deletes only the orphan of a library that was never synced", async () => {
      const id = await importBytes(amc(withPosters));
      const [gone, kept] = await movies(id);
      await api(`/api/movies/${gone.id}`, "DELETE");
      uploaded = new Date(Date.now() - 2 * 60 * 60 * 1000);
      expect((await listed(id)).content_hash).toBeNull();
      expect(await (await gc(id)).json()).toMatchObject({ deleted: 1 });
      expect([...store.keys()]).toEqual([kept.poster_key]);
    });

    it("keeps every poster when the re-import begins during the sweep", async () => {
      const id = await aged();
      afterList = () => send(`/api/catalog/${id}/reimport-begin`, { method: "POST" });
      expect((await gc(id)).status).toBe(409);
      expect(store.size).toBe(3);
    });

    it("deletes nothing after a failed one, and only orphans once a retry finished", async () => {
      const id = await aged();
      failOn = "/api/import/movies";
      await expect(importBytes(amc(withPosters), { reimportInto: id })).rejects.toThrow();
      failOn = null;
      expect((await gc(id)).status).toBe(409);
      expect(store.size).toBe(3);
      let done = {};
      await importBytes(amc(withPosters), { reimportInto: id, onCommitted: (s: object) => { done = s; } });
      expect((await state(id, done)).status).toBe(200);
      expect(await (await gc(id)).json()).toMatchObject({ deleted: 1, next: null });
      expect(await exported(id)).toEqual(amc(withPosters));
    });
  });

  it("leaves the library alone when the new file is damaged", async () => {
    const source = library([film(1, "A")]);
    const id = await synced(source);
    await expect(importBytes(amc(source).slice(0, -3), { reimportInto: id })).rejects.toThrow(/damaged/);
    expect(await exported(id)).toEqual(amc(source));
    expect(deriveStatus(await listed(id)).kind).toBe("synced");
  });
});

it("an edit and its revision are stored together or not at all", async () => {
  const extra = {
    checked: false, tag: "", title: "x", category: "", url: "", description: "",
    comments: "", createdBy: "", picture: pic(1),
  };
  const source = amc(library([film(1, "A", { picture: pic(7), extras: [extra] })]));
  const id = await importBytes(source);
  const movie = `/api/movies/${(await movies(id))[0].id}`;
  const legacy = `${T}/${id}/old.jpg`; // posters of a failed delete must survive too
  store.set(legacy, new Uint8Array([7]));
  await api(movie, "PUT", { poster_key: legacy });
  sql.exec("CREATE TRIGGER no_bump BEFORE UPDATE OF content_rev ON catalogs BEGIN SELECT RAISE(ABORT, 'x'); END");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const edit = async (path: string, method: string, body?: object) =>
    (await send(path, { method, body: body && JSON.stringify(body) } as RequestInit)).status;
  expect(await edit(`/api/catalog/${id}/movies`, "POST", {})).toBe(500);
  expect(await edit(movie, "PUT", { original_title: "B", extras: [{ title: "y" }] })).toBe(500);
  expect(await edit(movie, "DELETE")).toBe(500);
  log.mockRestore();
  expect(await exported(id)).toEqual(source);
  sql.exec("DROP TRIGGER no_bump");
  const { content_rev } = await listed(id);
  expect(await api(movie, "PUT", { original_title: "B", extras: [{ title: "y" }, { title: "z" }] }))
    .toMatchObject({ original_title: "B", extras: [{ title: "y" }, { title: "z" }], content_rev: content_rev + 1 });
  expect(await api(movie, "DELETE")).toEqual({ content_rev: content_rev + 2 });
  expect(store.has(legacy)).toBe(false);
});

it("a remote check moves the stored fingerprint only on a match", async () => {
  const id = await importBytes(amc(library([film(1, "A")])), { sourceRef: "drive:f:x.amc" });
  await api(`/api/catalog/${id}/sync-state`, "POST", {
    synced_rev: 1, content_hash: "h", remote_fingerprint: "OLD", remote_size: 5,
  });
  const check = async (state: string) => {
    await api("/api/catalogs/remote-state", "POST", {
      states: [{ id, state, remote_fingerprint: "NEW", remote_size: 6 }],
    });
    const c = await listed(id);
    return [c.remote_state, c.remote_fingerprint, c.remote_size];
  };
  expect(await check("differs")).toEqual(["differs", "OLD", 5]);
  expect(await check("missing")).toEqual(["missing", "OLD", 5]);
  expect(await check("match")).toEqual(["match", "NEW", 6]);
});

it("caps a new film's number at what the file can hold", async () => {
  const id = await importBytes(amc(library([film(MAX_INT32, "A")])));
  expect((await api(`/api/catalog/${id}/movies`, "POST", {})).number).toBe(MAX_INT32);
});

it("exports an oversized whole number as the largest one the file can hold", async () => {
  const id = await importBytes(amc(library([film(1, "A")])));
  const big = { disks: 99999999999, year: -99999999999, video_bitrate: -7, length: null };
  await api(`/api/movies/${(await movies(id))[0].id}`, "PUT", big);
  await api(`/api/catalog/${id}/movies`, "POST", big);
  const fits = { disks: MAX_INT32, year: -MAX_INT32 - 1, videoBitrate: -7 };
  expect(parseCatalog(await exported(id)).movies)
    .toMatchObject([{ ...fits, length: 1 }, { ...fits, length: -1 }]);
});

it.each(["a.b.!", "a.b.c", "!.!.!", "", "a.b"])("answers 401, not 500, to the token %j", async (bad) => {
  token = bad;
  expect((await send("/api/catalogs")).status).toBe(401);
});

it.each(["{oops", "null", "1"])("answers 401 to a signed token whose payload is %j", async (payload) => {
  const b64 = (b: string) => btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const data = `${b64("{}")}.${b64(payload)}`;
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode("s3cret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  token = `${data}.${b64(String.fromCharCode(...sig))}`;
  expect((await send("/api/catalogs")).status).toBe(401);
});

describe("login tokens", () => {
  const now = () => Math.floor(Date.now() / 1000);

  it("rejects an access token once its hour is over", async () => {
    token = await createAccessToken("s3cret", T, now() - 3500);
    expect((await send("/api/catalogs")).status).toBe(200);
    token = await createAccessToken("s3cret", T, now() - 3700);
    expect((await send("/api/catalogs")).status).toBe(401);
  });

  it("rejects a refresh token as access token, and the other way round", async () => {
    const [access, refresh] = [token, await createRefreshToken("s3cret", T, now())];
    token = refresh;
    expect((await send("/api/catalogs")).status).toBe(401);
    const renew = async (cookie: string) =>
      (await send("/api/auth/refresh", { method: "POST" }, { cookie: `amc_refresh=${cookie}` })).status;
    expect(await renew(refresh)).toBe(200);
    expect(await renew(access)).toBe(401);
  });
});

describe("a second account (rule 8)", () => {
  const REF = "drive:f:x.amc";
  let id: string;
  let movieId: string;
  let legacy: string;
  let ownerToken: string;
  let otherToken: string;

  beforeEach(async () => {
    const extra = {
      checked: false, tag: "", title: "x", category: "", url: "", description: "",
      comments: "", createdBy: "", picture: pic(2),
    };
    id = await importBytes(amc(library([film(1, "A", { picture: pic(1), extras: [extra] })])), { sourceRef: REF });
    movieId = (await movies(id))[0].id;
    legacy = `${T}/${id}/old.jpg`;
    store.set(legacy, new Uint8Array([3]));
    uploaded = new Date(0); // old enough for gc-posters
    sql.exec("INSERT INTO users VALUES ('other','b','b','x',0)");
    ownerToken = token;
    otherToken = await createAccessToken("s3cret", "other", Math.floor(Date.now() / 1000));
  });

  /** Everything stored, to show that a request changed nothing. */
  const stored = () => JSON.stringify([
    ...["catalogs", "custom_field_defs", "movies", "movie_extras"].map((t) => sql.prepare(`SELECT * FROM ${t}`).all()),
    [...store.keys()],
  ]);

  const SYNC = { synced_rev: 1, content_hash: "h", remote_fingerprint: "f", remote_size: 1 };
  // $C, $M and $P stand for the first account's library, film and poster.
  it.each<[string, string, number, unknown?]>([
    ["GET", "/api/catalog/$C/info", 404],
    ["GET", "/api/catalog/$C/movies", 404],
    ["POST", "/api/catalog/$C/movies", 404, { original_title: "x" }],
    ["GET", "/api/catalog/$C/export?part=meta", 404],
    ["GET", "/api/catalog/$C/export?part=movies", 404],
    ["GET", "/api/catalog/$C/export?part=extras", 404],
    ["DELETE", "/api/catalog/$C", 404],
    ["DELETE", "/api/catalog/$C?cursor=!", 200], // sweeps the caller's own prefix only
    ["POST", "/api/catalog/$C/supersede", 404],
    ["POST", "/api/catalog/$C/reimport-begin", 404],
    ["POST", "/api/catalog/$C/reimport-begin?cursor=!", 404],
    ["POST", "/api/catalog/$C/gc-posters", 404],
    ["POST", "/api/catalog/$C/source-ref", 404, { source_ref: "drive:f:y.amc" }],
    ["POST", "/api/catalog/$C/sync-state", 404, SYNC],
    ["GET", "/api/movies/$M", 404],
    ["PUT", "/api/movies/$M", 404, { original_title: "x", extras: [] }],
    ["DELETE", "/api/movies/$M", 404],
    ["GET", "/api/poster?key=$P", 403],
    ["DELETE", "/api/poster?key=$P", 403],
    ["GET", "/api/import/existing-blobs?catalogId=$C", 404],
    ["POST", "/api/import/movies?catalogId=$C", 404, { movies: [], extras: [] }],
    ["POST", "/api/import/custom-field-defs", 404, { catalogId: "$C", customFieldDefs: [] }],
    ["POST", "/api/import/finish?catalogId=$C", 404],
    ["POST", "/api/import/abort?catalogId=$C", 200], // sweeps the caller's own prefix only
    ["POST", "/api/catalogs/remote-state", 200, { states: [{ id: "$C", state: "differs" }] }],
  ])("%s %s reaches nothing of the first one's", async (method, path, status, body) => {
    const fill = (s: string) => s.replace("$C", id).replace("$M", movieId).replace("$P", legacy);
    const request = () => send(fill(path), { method, body: body ? fill(JSON.stringify(body)) : undefined });
    const before = stored();
    token = otherToken;
    expect((await request()).status).toBe(status);
    expect(stored()).toBe(before);
    // The same request does reach it for its owner, so the refusal is about the account.
    token = ownerToken;
    expect([403, 404]).not.toContain((await request()).status);
  });

  it("cannot upload a poster or create a library as the first one, nor list its libraries", async () => {
    const before = stored();
    token = otherToken;
    expect(await api("/api/catalogs")).toEqual([]);
    expect((await send("/api/import/poster", { method: "PUT", body: "x" }, { "x-poster-key": `${T}/a.jpg` })).status).toBe(400);
    expect((await send("/api/import/catalog", {
      method: "POST", body: JSON.stringify({ catalog: { tenant_id: T, id: "new" } }),
    })).status).toBe(403);
    expect(stored()).toBe(before);
  });

  it("cannot reach it through its own library either", async () => {
    token = otherToken;
    // Same cloud file: only the caller's own older copies are superseded.
    const own = await importBytes(amc(library([film(1, "B")])), { tenantId: "other", sourceRef: REF });
    const added = await api(`/api/catalog/${own}/movies`, "POST", { catalog_id: id });
    await api(`/api/movies/${added.id}`, "PUT", { catalog_id: id, id: movieId, poster_key: legacy });
    expect(await movies(own)).toHaveLength(2);
    await api(`/api/movies/${added.id}`, "DELETE");
    expect(store.has(legacy)).toBe(true);
    token = ownerToken;
    expect((await movies(id)).map((m: { id: string }) => m.id)).toEqual([movieId]);
  });
});

it("tells an unknown library from an unknown route", async () => {
  const id = await importBytes(amc(library([film(1, "A")])));
  const answer = async (method: string, path: string) => {
    const res = await send(path, { method });
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  for (const [method, path] of [
    ["GET", "/api/catalog"], ["GET", "/api/catalog/$C"], ["POST", "/api/catalog/$C"], ["GET", "/api/catalog/$C/nope"],
    ["PUT", "/api/catalog/$C/movies"], ["DELETE", "/api/catalog/$C/info"], ["GET", "/api/catalog/$C/supersede"],
    ["POST", "/api/catalog/$C/export"],
  ]) {
    for (const c of [id, "unknown"]) {
      expect([path, await answer(method, path.replace("$C", c))]).toEqual([path, [404, "not found"]]);
    }
  }
  expect(await answer("GET", "/api/catalog/unknown/info")).toEqual([404, "catalog not found"]);
  // The library is checked before the request itself.
  expect(await answer("GET", "/api/catalog/unknown/export")).toEqual([404, "catalog not found"]);
  expect((await answer("GET", `/api/catalog/${id}/export`))[0]).toBe(400);
  expect((await answer("GET", `/api/catalog/${id}/info/more`))[0]).toBe(200);
  expect(await answer("DELETE", "/api/catalog/unknown")).toEqual([404, "catalog not found"]);
  expect(await answer("DELETE", "/api/catalog/unknown?cursor=x")).toEqual([200, undefined]);
});

describe("login rate limit", () => {
  const login = (ip: string) =>
    worker.fetch(
      new Request("http://x/api/auth/login", {
        method: "POST",
        headers: { "cf-connecting-ip": ip },
        body: JSON.stringify({ email: "a", password: "right-password" }),
      }),
      env,
    );
  beforeEach(async () => {
    sql.prepare("UPDATE users SET password_hash = ?").run(await hashPassword("right-password"));
  });

  it("answers 429 over the limit, per IP, without a user lookup or password check", async () => {
    const seen = new Map<string, number>();
    env.LOGIN_LIMITER = {
      limit: async ({ key }) => {
        seen.set(key, (seen.get(key) ?? 0) + 1);
        return { success: seen.get(key)! <= 1 };
      },
    };
    expect((await login("1.1.1.1")).status).toBe(200);

    const lookup = vi.spyOn(env.DB, "prepare");
    const hash = vi.spyOn(crypto.subtle, "deriveBits");
    try {
      const res = await login("1.1.1.1");
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: expect.stringContaining("Too many login attempts") });
      expect(lookup).not.toHaveBeenCalled();
      expect(hash).not.toHaveBeenCalled();

      expect((await login("2.2.2.2")).status).toBe(200);
      expect(hash).toHaveBeenCalled(); // the spy does see a real check
    } finally {
      hash.mockRestore();
    }
  });

  it.each([
    ["2001:db8:1:2::1", "2001:db8:1:2:a:b:c:d", "2001:db8:1:3::1"],
    ["2001:db8:1::1", "2001:db8:1:0:a:b:c:d", "2001:db8:1:1::1"], // `::` hides part of the /64
    ["2001:db8::1", "2001:db8:0:0:1::", "2001:db8:0:1::1"],
    ["1.2.3.0", "1.2.3.0", "1.2.3.4"],
  ])("counts %s and %s together, %s apart", async (a, b, other) => {
    const keys: string[] = [];
    env.LOGIN_LIMITER = { limit: async ({ key }) => ({ success: keys.push(key) < 0 }) };
    for (const ip of [a, b, other]) await login(ip);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("works without the binding", async () => {
    expect((await login("1.1.1.1")).status).toBe(200);
  });
});

it("migration 0006 drops a baseline that an old check moved onto a changed file", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("schema.sql", "utf8"));
  const files = readdirSync("migrations").sort();
  const run = (fs: string[]) => fs.forEach((f) => db.exec(readFileSync(`migrations/${f}`, "utf8")));
  run(files.filter((f) => f < "0006"));
  db.exec(`INSERT INTO users VALUES ('u','a','a','x',0);
    INSERT INTO catalogs (id, tenant_id, version, name, created_at, updated_at, remote_state, remote_fingerprint)
    VALUES ('moved','u',42,'a',0,0,'differs','new'), ('ok','u',42,'b',0,0,'match','fp')`);
  run(files.filter((f) => f >= "0006"));
  expect(db.prepare("SELECT id, remote_fingerprint AS f FROM catalogs ORDER BY id").all().map((r) => ({ ...r })))
    .toEqual([{ id: "moved", f: null }, { id: "ok", f: "fp" }]);
});
