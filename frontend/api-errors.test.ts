// A failed request must show the server's own explanation when there is one.
import { it, expect, vi, afterEach } from "vitest";
import { auth, cf, omdb } from "./api";

afterEach(() => vi.unstubAllGlobals());

const reply = (status: number, body: BodyInit | null) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));

it("shows the server's text", async () => {
  const error = "no OMDb API key — add a free key in Settings";
  reply(400, JSON.stringify({ error }));
  await expect(omdb.fetch("tt1")).rejects.toThrow(new Error(error));
  await expect(cf.updateMovie("m", {})).rejects.toThrow(new Error(error));
  await expect(auth.login("a", "b")).rejects.toMatchObject({ message: error, status: 400 });
});

it.each([["<html>", "non-JSON"], [null, "empty"], ["null", "JSON null"], ['{"error":{}}', "non-text error"]])(
  "names the action and status for the body %j (%s)",
  async (body) => {
    reply(502, body);
    await expect(omdb.fetch("tt1")).rejects.toThrow(new Error("/api/omdb/fetch?i=tt1 -> 502"));
    await expect(cf.updateMovie("m", {})).rejects.toThrow(new Error("update movie -> 502"));
    await expect(auth.login("a", "b")).rejects.toMatchObject({ message: "/api/auth/login -> 502", status: 502 });
  },
);

it("still names the action when the server's text is generic", async () => {
  reply(500, '{"error":"internal error"}');
  await expect(cf.updateMovie("m", {})).rejects.toThrow(new Error("update movie -> 500 (internal error)"));
});

it("keeps the friendlier text for a sync-state 409", async () => {
  reply(409, '{"error":"the catalog was re-imported or synced meanwhile"}');
  const state = { synced_rev: 1, content_hash: "h", remote_fingerprint: "f", remote_size: 1 };
  await expect(cf.setSyncState("c", state)).rejects.toThrow(/on another device meanwhile/);
});
