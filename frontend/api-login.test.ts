// LoginView picks its message by status, so a login error must carry both.
import { it, expect, vi, afterEach } from "vitest";
import { auth } from "./api";

afterEach(() => vi.unstubAllGlobals());

it("a refused login rejects with the status and the server's text", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Too many login attempts." }, { status: 429 })));
  await expect(auth.login("a", "b")).rejects.toMatchObject({ status: 429, message: "Too many login attempts." });
});
