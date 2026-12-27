// A poster upload must survive an expired access token like every other call.
import { it, expect, vi, afterEach } from "vitest";
import { cf, setSession, type MovieRow } from "./api";
import { sha256Hex } from "../amc/posterkey";

afterEach(() => vi.unstubAllGlobals());

it("putPoster refreshes the token on a 401 and retries", async () => {
  setSession("t", "Bearer old");
  const puts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    if (path === "/api/auth/refresh") return Response.json({ access_token: "new", tenant_id: "t" });
    const h = init.headers as Record<string, string>;
    expect(h["x-poster-key"]).toBe("k");
    puts.push(h.authorization);
    return new Response(null, { status: h.authorization === "Bearer new" ? 200 : 401 });
  }));
  await cf.putPoster("k", new Uint8Array([1]));
  expect(puts).toEqual(["Bearer old", "Bearer new"]);
});

it("setPictureFromUrl stores the JPEG before the row, and an offline legacy delete does not fail it", async () => {
  setSession("t", "Bearer a");
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close() {} }));
  vi.stubGlobal("OffscreenCanvas", class {
    getContext() { return { drawImage() {} }; }
    async convertToBlob() { return new Blob(["x"]); }
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    calls.push(`${init.method ?? "GET"} ${path.split("?")[0]}`);
    if (init.method === "DELETE") throw new TypeError("offline");
    return init.body && path.startsWith("/api/movies/") ? new Response(init.body) : new Response("img");
  }));
  const updated = await cf.setPictureFromUrl({ id: "m", catalog_id: "c", poster_key: "t/c/m.jpg" } as MovieRow, "http://x/a.png");
  expect(updated).toEqual({ poster_key: `t/c/blobs/${await sha256Hex(new TextEncoder().encode("x"))}.jpg`, pic_path: ".jpg" });
  expect(calls).toEqual(["GET /api/proxy-image", "PUT /api/import/poster", "PUT /api/movies/m", "DELETE /api/poster"]);
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();
});
