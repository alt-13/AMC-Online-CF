// Single-byte legacy codepage codecs (Windows-125x) for legacy .amc strings.
//
// Files written by the Delphi desktop app store text in a Windows ANSI codepage,
// not UTF-8 (see CLAUDE.md rule 5). The parser preserves those raw bytes as lone
// surrogates so a no-edit round-trip is byte-exact — but lone surrogates cannot
// be stored in D1 (SQLite TEXT is UTF-8; they become U+FFFD "�") and never
// display as the intended umlaut. This module re-interprets the raw bytes through
// the correct codepage: decode makes them readable + D1-safe, encode reverses it.
//
// Each Windows-125x page is a TOTAL, BIJECTIVE single-byte mapping (verified: all
// 256 byte values decode to distinct code points, none to U+FFFD), so
// decodeCp/encodeCp is a lossless round-trip — the byte-exact export hard gate
// depends on that.
//
// NOTE: decode uses the platform TextDecoder, which supports these encodings in
// browsers and Node. All transcoding runs in the BROWSER (import.ts / export.ts),
// never in the Worker, so the Worker's limited TextDecoder is never involved.

export type LegacyEncoding = "windows-1252" | "windows-1250" | "windows-1251";
export type TextEncoding = "utf-8" | LegacyEncoding;

const decoders = new Map<LegacyEncoding, TextDecoder>();
const reverseMaps = new Map<LegacyEncoding, Map<string, number>>();

function decoderFor(cp: LegacyEncoding): TextDecoder {
  let d = decoders.get(cp);
  if (!d) {
    d = new TextDecoder(cp);
    decoders.set(cp, d);
  }
  return d;
}

/** char -> byte, built once per codepage by decoding every byte value. */
function reverseFor(cp: LegacyEncoding): Map<string, number> {
  let rev = reverseMaps.get(cp);
  if (!rev) {
    rev = new Map();
    const d = decoderFor(cp);
    const one = new Uint8Array(1);
    for (let b = 0; b < 256; b++) {
      one[0] = b;
      rev.set(d.decode(one), b);
    }
    reverseMaps.set(cp, rev);
  }
  return rev;
}

/** Decode raw legacy bytes to readable Unicode. */
export function decodeCp(bytes: Uint8Array, cp: LegacyEncoding): string {
  return decoderFor(cp).decode(bytes);
}

// Characters that Unicode does not decompose to their plain form.
const PLAIN: Record<string, string> = {
  ł: "l", Ł: "L", đ: "d", Đ: "D", ø: "o", Ø: "O", ı: "i", ħ: "h", Ħ: "H", ŧ: "t", Ŧ: "T",
  ð: "d", Ð: "D", þ: "th", Þ: "Th", æ: "ae", Æ: "Ae", œ: "oe", Œ: "Oe", ß: "ss", ẞ: "SS",
  "\u0326": "\u0327", // comma below -> cedilla, the only form Windows-1250 has for Romanian ș ț
  "\u2010": "-", "\u2012": "-", "\u2015": "-", "\u2212": "-", // hyphen, figure dash, bar, minus
  "\u2032": "'", "\u02b9": "'", "\u02bb": "'", "\u02bc": "'", "\u201b": "'", "\u00b4": "'",
  "\u2033": '"', "\u201f": '"', "\u2044": "/", "×": "x", "¡": "!", "★": "*",
  "\u02da": "°", "\u03bc": "\u00b5", // ring above, Greek mu -> micro sign
  "≠": "?", "≮": "?", "≯": "?", // without the stroke they would say the opposite
};

// One emoji (flag, or pictures joined into one), or else one character with the
// combining marks that follow it.
const SYMBOLS =
  /\p{RI}{2}|\p{Extended_Pictographic}(?:\p{M}|\p{Emoji_Modifier}|\u200d\p{Extended_Pictographic})*|.\p{M}*/gsu;

function fits(s: string, rev: Map<string, number>): boolean {
  let i = 0; // ASCII is the same in every page; skipping it keeps a big export fast
  while (i < s.length && (s.charCodeAt(i) < 0x80 || rev.has(s[i]))) i++;
  return i === s.length;
}

/** The closest text the page can hold for one character and its marks. Contains
 *  "?" where there is none; empty for a lone mark or an invisible character. */
function closest(unit: string, rev: Map<string, number>): string {
  if (rev.has(unit)) return unit;
  const each = (s: string) => Array.from(s, (c) => closest(c, rev)).join("");
  if (PLAIN[unit]) return each(PLAIN[unit]);
  const [base, ...marks] = unit.normalize("NFD");
  if (marks.length) {
    // Keep every mark the page has a letter for: "ế" is "ê", not "e".
    let near = closest(base, rev);
    for (const m of marks) {
      const composed = (near + (PLAIN[m] ?? m)).normalize("NFC");
      if (rev.has(composed)) near = composed;
    }
    return near;
  }
  if (/[\p{M}\p{Cf}]/u.test(unit)) return "";
  const plain = unit.normalize("NFKC");
  return plain === unit ? "?" : each(plain);
}

/**
 * `s` as the codepage can hold it. Text that fits is returned as is, which covers
 * everything decodeCp produced. A character without a byte (typed or fetched
 * later) becomes its closest equivalent, or one "?" if there is none. One with a
 * byte only changes when a combining mark was added to it.
 */
function fitCp(s: string, cp: LegacyEncoding): string {
  const rev = reverseFor(cp);
  if (fits(s, rev)) return s;
  let out = "";
  // NFC first: "e" + combining accent is the page's own "é".
  for (const symbol of s.normalize("NFC").match(SYMBOLS) ?? []) {
    let lost = false;
    for (const unit of symbol.match(/.\p{M}*/gsu)!) {
      const near = closest(unit, rev);
      if (near.includes("?")) {
        if (!lost) out += "?";
        lost = true;
        continue;
      }
      // "8½" must not become "81/2".
      if (near.length > 1 && near.includes("/") && /\d$/.test(out)) out += " ";
      out += near;
    }
  }
  return out;
}

/** Whether encodeCp has to replace anything in `s`. Composing an accent doesn't count. */
export function isInexactCp(s: string, cp: LegacyEncoding): boolean {
  const rev = reverseFor(cp);
  return !fits(s, rev) && !fits(s.normalize("NFC"), rev);
}

/**
 * Encode readable Unicode back to the codepage's raw bytes. Every char that came
 * from decodeCp maps back to exactly one byte (bijection); any other is replaced
 * first, see fitCp.
 */
export function encodeCp(s: string, cp: LegacyEncoding): Uint8Array {
  const rev = reverseFor(cp);
  return Uint8Array.from(Array.from(fitCp(s, cp), (ch) => rev.get(ch)!));
}
