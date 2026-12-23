// refresh() leans on megajs internals (fromJSON + reload), so it runs against the
// real library with only the API gateway faked.

import { createCipheriv, randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Storage } from "megajs";
import { megaConnector as mega } from "./connector-mega";

const master = randomBytes(16);
const b64 = (b: Buffer) => b.toString("base64url");

function encrypt(mode: string, key: Buffer, iv: Buffer | null, data: Buffer): Buffer {
  const c = createCipheriv(mode, key, iv).setAutoPadding(false);
  return Buffer.concat([c.update(data), c.final()]);
}

function node(h: string, p: string, t: 0 | 1, name: string) {
  const key = randomBytes(t ? 16 : 32);
  const aes = t ? key : Buffer.from(key.subarray(0, 16).map((x, i) => x ^ key[16 + i]));
  const plain = Buffer.from(`MEGA${JSON.stringify({ n: name })}`);
  const at = Buffer.concat([plain, Buffer.alloc((16 - (plain.length % 16)) % 16)]);
  return {
    h, p, t, s: 5, ts: 1, u: "me",
    k: `me:${b64(encrypt("aes-128-ecb", master, null, key))}`,
    a: b64(encrypt("aes-128-cbc", aes, Buffer.alloc(16), at)),
  };
}

const ROOT = { h: "ROOT", p: "", t: 2, a: "", k: "", u: "me", ts: 1 };
const FOLDER = node("DIR", "ROOT", 1, "Backups");
let tree: unknown[] | null = []; // null = the API answers with an error code
let events: unknown[] = []; // replies to the "what changed since" requests, in order
const CURRENT = { w: "https://wait.example/" };

async function connected(): Promise<Storage> {
  vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(
    url.includes("/sc?") ? (events.shift() ?? CURRENT) : [tree ? { f: tree, ok: [], sn: "sn0" } : -15],
  )));
  const s = Storage.fromJSON({ key: b64(master), sid: "sid", name: "", user: "me", options: { keepalive: false } } as never);
  return (await mega.refresh!(s)) as Storage;
}

afterEach(() => vi.unstubAllGlobals());

describe("megaConnector", () => {
  it("sees a replaced and a deleted file only after refresh", async () => {
    tree = [ROOT, FOLDER, node("OLD", "DIR", 0, "movies.amc")];
    const s = await connected();
    const idOf = async (session: unknown) =>
      ((await mega.resolveLocator(session, "DIR:movies.amc"))?.node as { nodeId?: string } | undefined)?.nodeId;
    expect(await idOf(s)).toBe("OLD");

    tree = [ROOT, FOLDER, node("NEW", "DIR", 0, "movies.amc")];
    expect(await idOf(s)).toBe("OLD");
    expect(await idOf(await mega.refresh!(s))).toBe("NEW");

    tree = [ROOT, FOLDER];
    expect(await idOf(await mega.refresh!(s))).toBeUndefined();
  });

  it("applies the changes made since an outdated listing", async () => {
    tree = [ROOT, FOLDER, node("OLD", "DIR", 0, "movies.amc"), node("KEEP", "DIR", 0, "other.amc")];
    const s = await connected();
    events = [
      -3, // busy, try again
      { a: [{ a: "t", t: { f: [node("NEW", "DIR", 0, "movies.amc")] } }, { a: "d", n: "GONE" }], sn: "sn1" },
      { a: [{ a: "d", n: "OLD" }], ...CURRENT },
    ];
    const next = await mega.refresh!(s);
    expect(events).toEqual([]);
    const files = await mega.listAmc(next, "/Backups", false);
    expect(files.map((f) => (f.node as { nodeId?: string }).nodeId)).toEqual(["KEEP", "NEW"]);
  });

  it("follows a move", async () => {
    const file = node("F", "DIR", 0, "movies.amc");
    tree = [ROOT, FOLDER, file, node("KEEP", "DIR", 0, "other.amc")];
    const s = await connected();
    events = [{ a: [{ a: "d", n: "F", m: 1 }, { a: "t", t: { f: [{ ...file, p: "ROOT" }] } }], ...CURRENT }];
    const next = await mega.refresh!(s);
    expect((await mega.listAmc(next, "/", false)).map((f) => f.name)).toEqual(["movies.amc"]);
    expect((await mega.listAmc(next, "/Backups", false)).map((f) => f.name)).toEqual(["other.amc"]);
  });

  it("rejects rather than use a listing it could not bring up to date", async () => {
    tree = [ROOT, FOLDER];
    const s = await connected();
    events = [-15];
    await expect(mega.refresh!(s)).rejects.toThrow("-15");
  });

  it("rejects when the tree cannot be read", async () => {
    tree = [ROOT];
    const s = await connected();
    tree = null;
    await expect(mega.refresh!(s)).rejects.toThrow();
  });

  it("matches a file path exactly unless searching subfolders", async () => {
    tree = [ROOT, FOLDER, node("F", "DIR", 0, "movies.amc")];
    const s = await connected();
    expect(await mega.listAmc(s, "/movies.amc", false)).toEqual([]);
    expect(await mega.listAmc(s, "/Backups/movies.amc", false)).toHaveLength(1);
    expect(await mega.listAmc(s, "/movies.amc", true)).toHaveLength(1);
  });
});
