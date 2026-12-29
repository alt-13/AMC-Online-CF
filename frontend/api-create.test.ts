// Date Added is the user's day, not the UTC day.
import { it, expect, vi, afterEach } from "vitest";
import { cf } from "./api";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("dates a new film by the local day unless the caller gives a date", async () => {
  vi.stubEnv("TZ", "Europe/Vienna");
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1, 23, 30) }); // 2 January, 00:30 in Vienna
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  await cf.createMovie("c");
  await cf.createMovie("c", { date: undefined });
  await cf.createMovie("c", { date: 1000 });
  const second = (Date.UTC(2026, 0, 2) - Date.UTC(1899, 11, 30)) / 86_400_000;
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string).date)).toEqual([second, second, 1000]);
});
