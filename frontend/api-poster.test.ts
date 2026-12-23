// A poster upload must survive an expired access token like every other call.
import { it, expect, vi, afterEach } from "vitest";
import { cf, setSession } from "./api";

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
