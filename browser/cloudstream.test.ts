import { expect, it } from "vitest";
import type { File as MegaFile } from "megajs";
import { streamToBytes } from "./cloudstream";
import { downloadFromMega } from "./mega";

const CHUNKS = [new Uint8Array([1, 2]), new Uint8Array([3, 4])];

type Report = (loaded: number, total: number) => void;

const viaFetch = (size: number, onProgress: Report) =>
  streamToBytes(
    new Response(new ReadableStream({
      start(c) { CHUNKS.forEach((x) => c.enqueue(x)); c.close(); },
    })),
    size, onProgress,
  );

const viaMega = async (size: number, onProgress: Report) => {
  const stream = {
    on(ev: string, cb: (chunk?: Uint8Array) => void) {
      if (ev === "data") CHUNKS.forEach((x) => cb(x));
      if (ev === "end") cb();
    },
  };
  const file = { name: "a.amc", size, download: () => stream } as unknown as MegaFile;
  return (await downloadFromMega(file, onProgress)).bytes;
};

it.each([
  ["exact", 4, [1, 2, 3, 4], [[2, 4], [4, 4]]],
  ["short", 9, [1, 2, 3, 4], [[2, 9], [4, 9]]],
  ["too long", 3, [1, 2, 3], [[2, 3], [3, 3]]],
  ["of unknown size", 0, [1, 2, 3, 4], [[2, 2], [4, 4]]],
])("collects a download that is %s", async (_label, size, bytes, progress) => {
  const rest: number[][] = [];
  const mega: number[][] = [];
  expect([...(await viaFetch(size, (...p) => rest.push(p)))]).toEqual(bytes);
  expect([...(await viaMega(size, (...p) => mega.push(p)))]).toEqual(bytes);
  expect(rest).toEqual([[0, size], ...progress]); // only fetch reports the start
  expect(mega).toEqual(progress);
});
