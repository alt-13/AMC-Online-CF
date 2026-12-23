import { describe, it, expect } from "vitest";
import { parseSourceRef, splitLocator, formatSourceRef, pickActiveProvider, suggestPath, targetPath } from "./cloudref";

describe("source_ref helpers", () => {
  it("parses provider + locator (locator keeps its own colons)", () => {
    expect(parseSourceRef("mega:ABC123:movies.amc")).toEqual({
      provider: "mega",
      locator: "ABC123:movies.amc",
    });
  });

  it("splits a mega locator into handle + name, preserving spaces", () => {
    expect(splitLocator("ABC123:Filme (Bewertungen).amc")).toEqual({
      handle: "ABC123",
      name: "Filme (Bewertungen).amc",
    });
  });

  it("formats a mega source_ref", () => {
    expect(formatSourceRef("mega", "ABC123", "movies.amc")).toBe("mega:ABC123:movies.amc");
  });
});

describe("pickActiveProvider", () => {
  it("defaults to mega when nothing is credentialed", () => {
    expect(pickActiveProvider([{ provider: "mega", hasCredential: false, updatedAt: 5 }])).toBe("mega");
    expect(pickActiveProvider([])).toBe("mega");
  });

  it("picks the newest credentialed provider", () => {
    expect(
      pickActiveProvider([
        { provider: "mega", hasCredential: true, updatedAt: 10 },
        { provider: "drive", hasCredential: true, updatedAt: 20 },
        { provider: "dropbox", hasCredential: false, updatedAt: 99 },
      ]),
    ).toBe("drive");
  });
});

describe("push paths", () => {
  it("spells out the file a folder or file path writes", () => {
    expect(targetPath("/Backups", "Films")).toBe("/Backups/Films.amc");
    expect(targetPath("", "Sci-Fi/Horror")).toBe("/Sci-Fi-Horror.amc");
    expect(targetPath("Backups/movies.amc", "Films")).toBe("/Backups/movies.amc");
  });

  it("suggests the library's own name, never the saved file or a linked one", () => {
    expect(suggestPath("/Backups/movies.amc", "Films", ["movies.amc"])).toBe("/Backups/Films.amc");
    expect(suggestPath("/Backups/movies.amc", "Movies", ["movies.amc", "movies (2).amc"])).toBe(
      "/Backups/Movies (3).amc",
    );
  });
});
