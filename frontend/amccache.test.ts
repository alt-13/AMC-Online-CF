// Cached .amc bytes are only as good as the remote version they came from.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropCachedAmc, getCachedAmc, putCachedAmc } from "./amccache";

const store = new Map<string, unknown>();

/** Just enough IndexedDB for the module: one store, requests that succeed. */
function request(result: unknown) {
  const req = { result, onsuccess: null as null | (() => void) };
  queueMicrotask(() => req.onsuccess?.());
  return req;
}
const objectStore = () => ({
  get: (k: string) => request(store.get(k)),
  put: (e: { key: string }) => request(void store.set(e.key, structuredClone(e))),
  delete: (k: string) => request(void store.delete(k)),
});

beforeEach(() => {
  store.clear();
  vi.stubGlobal("indexedDB", {
    open: () => request({ transaction: () => ({ objectStore }), close() {} }),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("amccache", () => {
  it("returns bytes only while the caller calls their version fresh", async () => {
    // A connector's node is not cloneable, so it must not reach the store.
    const file = { fingerprint: "f1", size: 2, node: () => {} };
    await putCachedAmc("k", new Uint8Array([1, 2]), file);
    expect(await getCachedAmc("k", (s) => s.fingerprint === "f1" && s.size === 2)).toEqual(new Uint8Array([1, 2]));
    expect(await getCachedAmc("k", (s) => s.fingerprint === "f2")).toBeNull();
    await dropCachedAmc("k");
    expect(await getCachedAmc("k", () => true)).toBeNull();
  });

  it("treats an entry without a recorded version as a miss", async () => {
    store.set("k", { key: "k", bytes: new ArrayBuffer(2), cachedAt: Date.now() });
    expect(await getCachedAmc("k", () => true)).toBeNull();
  });
});
