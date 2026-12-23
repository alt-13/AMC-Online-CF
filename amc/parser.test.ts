import { describe, it, expect } from "vitest";
import {
  decodeAmcString,
  encodeAmcString,
  exportVersion,
  parseCatalog,
  serializeCatalog,
} from "./parser";
import { HEADER_LEN, HEADERS, type AMCCatalog, type AMCMovie } from "./types";

// Legacy .amc files written by the Delphi desktop app store strings as
// Windows-1252 (ANSI) bytes, not UTF-8. The codec must round-trip those bytes
// byte-for-byte (mirroring Python's errors="surrogateescape") or export would
// corrupt the file. Oracle code points below were produced by CPython:
//   bytes.decode("utf-8", "surrogateescape")  /  str.encode("utf-8", "surrogateescape")

const cp = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

describe("legacy non-UTF-8 (ANSI) string codec", () => {
  it("decodes clean UTF-8 to readable text (fast path)", () => {
    const bytes = new TextEncoder().encode("café — Über"); // valid UTF-8
    expect(decodeAmcString(bytes)).toBe("café — Über");
  });

  it("preserves Windows-1252 bytes as surrogate escapes", () => {
    // "Fußball": ß = 0xDF, a single high byte, invalid standalone UTF-8.
    const ansi = Uint8Array.from([0x46, 0x75, 0xdf, 0x62, 0x61, 0x6c, 0x6c]);
    const s = decodeAmcString(ansi);
    expect(cp(s)).toEqual([0x46, 0x75, 0xdcdf, 0x62, 0x61, 0x6c, 0x6c]);
    expect(encodeAmcString(s)).toEqual(ansi); // byte-exact round-trip
  });

  it("matches CPython surrogateescape on the tricky maximal-subpart cases", () => {
    const cases: Array<[number[], number[]]> = [
      // input bytes            -> expected code points
      [[0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72], [0x4d, 0xdcfc, 0x6c, 0x6c, 0x65, 0x72]], // Müller (ü=0xFC)
      [[0xe4, 0x80, 0x41], [0xdce4, 0xdc80, 0x41]], // 2-byte maximal subpart, then 'A'
      [[0xe4, 0x41], [0xdce4, 0x41]], // truncated lead, then 'A'
      [[0xff], [0xdcff]], // lone invalid byte
      [[0xed, 0xa0, 0x80], [0xdced, 0xdca0, 0xdc80]], // UTF-16 surrogate lead, all escaped
      [[0xf0, 0x28, 0x8c, 0x28], [0xdcf0, 0x28, 0xdc8c, 0x28]], // bad 4-byte start
    ];
    for (const [input, expected] of cases) {
      const bytes = Uint8Array.from(input);
      const s = decodeAmcString(bytes);
      expect(cp(s)).toEqual(expected);
      expect(encodeAmcString(s)).toEqual(bytes);
    }
  });

  it("round-trips a mix of clean UTF-8 and escaped bytes", () => {
    // "café" (valid UTF-8) followed by a raw 0xDF (ANSI ß).
    const mixed = Uint8Array.from([0x63, 0x61, 0x66, 0xc3, 0xa9, 0xdf]);
    const s = decodeAmcString(mixed);
    expect(s.slice(0, 4)).toBe("café");
    expect(encodeAmcString(s)).toEqual(mixed);
  });
});

describe("catalog round-trip with a legacy ANSI string", () => {
  it("is byte-identical through parse → serialize and writes real 1252 bytes", () => {
    // v3.5: header + name/mail/site/description, no custom fields, no movies —
    // the smallest complete catalog, enough to carry a legacy string on disk.
    const name = decodeAmcString(Uint8Array.from([0x46, 0x75, 0xdf, 0x62, 0x61, 0x6c, 0x6c])); // "Fußball"
    const catalog: AMCCatalog = {
      version: 35,
      name,
      mail: "",
      site: "",
      description: "",
      cfpColumnSettings: "",
      cfpGuiProperties: "",
      customFieldDefs: [],
      movies: [],
    };

    const bytes = serializeCatalog(catalog);

    // The name must hit the disk as the raw ANSI byte 0xDF — never UTF-8 (0xC3 0x9F)
    // and never the U+FFFD replacement (0xEF 0xBF 0xBD).
    expect(Array.from(bytes)).toContain(0xdf);
    expect(bytes).not.toContain(0xc3);

    const parsed = parseCatalog(bytes);
    expect(parsed.name).toBe(name);
    expect(serializeCatalog(parsed)).toEqual(bytes); // byte-exact
  });

  it("still round-trips a clean UTF-8 catalog name unchanged", () => {
    const catalog: AMCCatalog = {
      version: 35,
      name: "Æther café",
      mail: "",
      site: "",
      description: "",
      cfpColumnSettings: "",
      cfpGuiProperties: "",
      customFieldDefs: [],
      movies: [],
    };
    const bytes = serializeCatalog(catalog);
    const parsed = parseCatalog(bytes);
    expect(parsed.name).toBe("Æther café");
    expect(serializeCatalog(parsed)).toEqual(bytes);
  });
});

const film = (over: Partial<AMCMovie> = {}): AMCMovie => ({
  number: 1, date: 0, dateWatched: 0, userRating: -1, rating: -1, year: -1,
  length: -1, videoBitrate: -1, audioBitrate: -1, disks: 1, colorTag: 0,
  checked: false, media: "", mediaType: "", source: "", borrower: "",
  originalTitle: "Solaris", translatedTitle: "", director: "", producer: "",
  writer: "", composer: "", country: "", category: "", certification: "",
  actors: "", url: "", description: "", comments: "", filePath: "",
  videoFormat: "", audioFormat: "", resolution: "", framerate: "",
  languages: "", subtitles: "", size: "",
  picture: { picPath: "", picData: new Uint8Array(0) },
  customFieldValues: [], extras: [], ...over,
});
const library = (version: number, movies: AMCMovie[], over: Partial<AMCCatalog> = {}): AMCCatalog => ({
  version, name: "", mail: "", site: "", description: "", cfpColumnSettings: "",
  cfpGuiProperties: "", customFieldDefs: [], movies, ...over,
});

it("keeps a leading BOM in a string", () => {
  const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0x41);
  expect(encodeAmcString(decodeAmcString(bytes))).toEqual(bytes);
});

describe("damaged files", () => {
  const whole = serializeCatalog(library(42, [film(), film({ number: 2 })]));
  const oneFilm = serializeCatalog(library(42, [film()])).length;

  it("rejects a file cut anywhere inside a film instead of dropping films", () => {
    for (let end = oneFilm + 1; end < whole.length; end++) {
      expect(() => parseCatalog(whole.slice(0, end))).toThrow(/damaged or incomplete/);
    }
    expect(parseCatalog(whole).movies).toHaveLength(2);
  });

  it("gives the same error for a cut header", () => {
    expect(() => parseCatalog(whole.slice(0, 70))).toThrow(/damaged or incomplete/);
  });
});

describe("exportVersion", () => {
  it.each([35, 40, 41, 42])("keeps v%i for a file straight from the parser", (v) => {
    const cat = parseCatalog(serializeCatalog(library(v, [film()])));
    expect(exportVersion(cat)).toBe(v);
  });

  it.each([31, 33])("upgrades read-only v%i", (v) => {
    expect(exportVersion(library(v, [film()]))).toBe(42);
  });

  it.each<[string, Partial<AMCMovie>]>([
    ["dateWatched", { dateWatched: 40000 }],
    ["userRating", { userRating: 0 }],
    ["writer", { writer: "x" }],
    ["composer", { composer: "x" }],
    ["certification", { certification: "x" }],
    ["filePath", { filePath: "x" }],
    ["extras", { extras: [{
      checked: true, tag: "", title: "t", category: "", url: "", description: "",
      comments: "", createdBy: "", picture: { picPath: "", picData: new Uint8Array(0) },
    }] }],
  ])("upgrades v4.1 when a film uses %s, and the value survives", (key, over) => {
    const cat = library(41, [film(), film(over)]);
    cat.version = exportVersion(cat);
    const bytes = serializeCatalog(cat);
    expect(new TextDecoder().decode(bytes.slice(0, HEADER_LEN))).toBe(HEADERS[42]);
    const back = parseCatalog(bytes).movies[1];
    expect(back[key as keyof AMCMovie]).toEqual(over[key as keyof AMCMovie]);
  });

  it("upgrades for a colour tag below v4.1 only", () => {
    expect(exportVersion(library(40, [film({ colorTag: 3 })]))).toBe(42);
    expect(exportVersion(library(41, [film({ colorTag: 3 })]))).toBe(41);
  });

  it("judges custom fields by what each version stores", () => {
    const def = {
      tag: "T", name: "N", fieldExt: "", fieldType: "ftList", defaultValue: "", mediaInfo: "",
      multiValues: false, multiValuesSep: 44, multiValuesRmp: false, multiValuesPatch: false,
      excludedInScripts: false, guiProperties: "", listValues: ["a"], listAutoAdd: false,
      listSort: false, listAutoComplete: false, listUseCatalogValues: false,
    };
    const films = [film({ customFieldValues: ["a"] })];
    const at40 = library(40, films, { customFieldDefs: [def] });
    expect(exportVersion(parseCatalog(serializeCatalog(at40)))).toBe(40);
    expect(exportVersion(library(35, films, { customFieldDefs: [def] }))).toBe(42);
    expect(exportVersion(library(40, films, { customFieldDefs: [{ ...def, listSort: true }] }))).toBe(42);
  });
});

// Sanity: the header table the test relies on exists for v3.5.
it("has a v3.5 header", () => expect(HEADERS[35]).toBeDefined());
