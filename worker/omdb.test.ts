import { describe, it, expect, vi, afterEach } from "vitest";
import { fetchOmdb, parseSuggestions, parseOmdb, parseRatings, extractTt } from "./omdb";
import { newMovieRow, todayDelphi } from "./movie-new";

describe("extractTt", () => {
  it("pulls a tt-id from a URL, a bare id, and a number", () => {
    expect(extractTt("https://www.imdb.com/title/tt0133093/")).toBe("tt0133093");
    expect(extractTt("tt0133093")).toBe("tt0133093");
    expect(extractTt("0133093")).toBe("tt0133093");
  });
  it("returns null for a plain title query", () => {
    expect(extractTt("The Matrix")).toBeNull();
  });
});

describe("parseSuggestions", () => {
  it("keeps only tt-prefixed movie/series picks and labels them", () => {
    const picks = parseSuggestions({
      d: [
        { id: "tt0133093", l: "The Matrix", y: 1999, qid: "movie" },
        { id: "tt0234215", l: "The Matrix Reloaded", y: 2003, qid: "tvSeries" },
        { id: "nm0000206", l: "Keanu Reeves", qid: "name" }, // person -> dropped
        { l: "no id" }, // no id -> dropped
      ],
    });
    expect(picks).toHaveLength(2);
    expect(picks[0]).toEqual({
      label: "The Matrix (1999)",
      tt: "tt0133093",
      url: "https://www.imdb.com/title/tt0133093/",
      year: 1999,
      kind: "movie",
    });
    // non-"movie" qid is appended in brackets
    expect(picks[1].label).toBe("The Matrix Reloaded (2003) [tvSeries]");
  });
  it("caps at 15 and tolerates junk", () => {
    expect(parseSuggestions({})).toEqual([]);
    expect(parseSuggestions(null)).toEqual([]);
    const many = { d: Array.from({ length: 30 }, (_, i) => ({ id: `tt${i}`, l: `T${i}` })) };
    expect(parseSuggestions(many)).toHaveLength(15);
  });
});

describe("parseOmdb", () => {
  it("maps OMDb fields to AMC columns, N/A -> empty, rating ×10", () => {
    const { patch, poster_url } = parseOmdb("tt0133093", {
      Response: "True",
      Title: "The Matrix",
      Year: "1999",
      Rated: "R",
      Runtime: "136 min",
      Genre: "Action, Sci-Fi",
      Director: "Lana Wachowski, Lilly Wachowski",
      Writer: "Lilly Wachowski",
      Actors: "Keanu Reeves, Laurence Fishburne",
      Plot: "A hacker learns the truth.",
      Language: "English",
      Country: "United States",
      imdbRating: "8.7",
      Poster: "https://example.com/matrix.jpg",
    });
    expect(patch.original_title).toBe("The Matrix");
    expect(patch.year).toBe(1999);
    expect(patch.length).toBe(136);
    expect(patch.category).toBe("Action, Sci-Fi");
    expect(patch.rating).toBe(87);
    expect(patch.certification).toBe("R");
    expect(patch.url).toBe("https://www.imdb.com/title/tt0133093/");
    expect(patch.languages).toBe("English");
    expect(poster_url).toBe("https://example.com/matrix.jpg");
  });

  it("treats N/A as absent and takes the start year of a TV range", () => {
    const { patch, poster_url } = parseOmdb("tt0903747", {
      Title: "Breaking Bad",
      Year: "2008–2013",
      Runtime: "N/A",
      imdbRating: "N/A",
      Poster: "N/A",
    });
    expect(patch.year).toBe(2008);
    expect("length" in patch).toBe(false);
    expect("rating" in patch).toBe(false);
    expect(poster_url).toBe("");
  });
});

describe("newMovieRow", () => {
  const epochMs = Date.UTC(2026, 0, 1); // 2026-01-01

  it("assigns identity/number and fills schema defaults", () => {
    const row = newMovieRow("uuid-1", "cat-1", 42, {}, epochMs);
    expect(row.id).toBe("uuid-1");
    expect(row.catalog_id).toBe("cat-1");
    expect(row.number).toBe(42);
    expect(row.rating).toBe(-1);
    expect(row.year).toBe(-1);
    expect(row.poster_key).toBeNull();
    expect(row.custom_values).toBe("{}");
    expect(row.date).toBe(todayDelphi(epochMs)); // defaults to "today"
  });

  it("overlays the patch", () => {
    const row = newMovieRow("id", "cat", 1, {
      original_title: "Inception",
      translated_title: "Inception (DE)",
      year: 2010,
    }, epochMs);
    expect(row.year).toBe(2010);
    expect(row.translated_title).toBe("Inception (DE)");
  });

  it("respects an explicit date in the patch", () => {
    const row = newMovieRow("id", "cat", 1, { date: 1000 }, epochMs);
    expect(row.date).toBe(1000);
  });

  it("fits whole numbers to int32 and keeps the default for an unusable one", () => {
    const row = newMovieRow("id", "cat", 1, {
      disks: 99999999999, length: -99999999999, year: 1999.9, rating: -1,
      date: null, video_bitrate: "abc", color_tag: null,
    } as never, epochMs);
    expect(row).toMatchObject({
      disks: 2147483647, length: -2147483648, year: 1999, rating: -1,
      date: todayDelphi(epochMs), video_bitrate: -1, color_tag: 0,
    });
  });
});

describe("todayDelphi", () => {
  it("counts whole days from the 1899-12-30 Delphi epoch", () => {
    // 1899-12-31 is day 1.
    expect(todayDelphi(Date.UTC(1899, 11, 31))).toBe(1);
    expect(todayDelphi(Date.UTC(1900, 0, 1))).toBe(2);
  });
});

describe("parseRatings — every source on the stored 0–100 scale", () => {
  const data = {
    imdbRating: "8.7",
    Metascore: "73",
    Ratings: [
      { Source: "Internet Movie Database", Value: "8.7/10" },
      { Source: "Rotten Tomatoes", Value: "93%" },
      { Source: "Metacritic", Value: "74/100" },
    ],
  };
  it("scales IMDb ×10, RT and Metacritic ×1", () => {
    expect(parseRatings(data)).toEqual({ imdb: 87, rt: 93, metacritic: 74 });
  });
  it("uses Metascore when the Ratings array has no Metacritic entry", () => {
    expect(parseRatings({ Metascore: "9", Ratings: [] }).metacritic).toBe(9);
  });
  it("N/A and missing values are null, not 0", () => {
    expect(parseRatings({ imdbRating: "N/A", Metascore: "N/A" })).toEqual({
      imdb: null, rt: null, metacritic: null,
    });
  });
});

describe("parseOmdb rating source", () => {
  const data = {
    Title: "X",
    imdbRating: "8.7",
    Ratings: [{ Source: "Rotten Tomatoes", Value: "93%" }],
  };
  it("fills Rating from the chosen source", () => {
    expect(parseOmdb("tt1", data, "rt").patch.rating).toBe(93);
    expect(parseOmdb("tt1", data, "imdb").patch.rating).toBe(87);
  });
  it("leaves Rating out when the chosen source has no value (no IMDb fallback)", () => {
    expect("rating" in parseOmdb("tt1", data, "metacritic").patch).toBe(false);
  });
  it("always returns all ratings for the header", () => {
    expect(parseOmdb("tt1", data, "metacritic").ratings).toEqual({ imdb: 87, rt: 93, metacritic: null });
  });
});

describe("fetchOmdb errors", () => {
  afterEach(() => vi.unstubAllGlobals());
  const failure = async (reply: () => Response, key = "k3y") => {
    vi.stubGlobal("fetch", vi.fn(async () => reply()));
    return fetchOmdb("tt1", key).then(() => "no error", (e: Error) => e.message);
  };

  it.each(["Request limit reached!", "Invalid API key!"])("passes on OMDb's 401 text %j", async (Error) => {
    expect(await failure(() => Response.json({ Response: "False", Error }, { status: 401 }))).toBe(`OMDb: ${Error}`);
  });
  it("falls back to the status for a non-JSON body", async () => {
    expect(await failure(() => new Response("<html>", { status: 503 }))).toBe("upstream 503");
  });
  it("never lets the API key into the message, raw or URL-encoded", async () => {
    const message = await failure(() => {
      throw new Error("Too many redirects: https://www.omdbapi.com/?apikey=s%2Fcret (s/cret)");
    }, "s/cret");
    expect(message).toBe("Too many redirects: https://www.omdbapi.com/?apikey=*** (***)");
  });
});
