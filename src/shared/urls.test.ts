import { describe, expect, it } from "vitest";
import { inferBrowsingKind, toUrl } from "./urls";

describe("toUrl", () => {
  it.each([
    ["https://example.com/a", "https://example.com/a"],
    ["example.com", "https://example.com"],
    ["news.bbc.co.uk/sport", "https://news.bbc.co.uk/sport"],
    ["localhost:3000", "http://localhost:3000"],
    ["accessible browsers", "https://www.google.com/search?q=accessible%20browsers"],
    ["about:blank", "about:blank"],
  ])("turns %s into %s", (input, expected) => {
    expect(toUrl(input)).toBe(expected);
  });
});

describe("inferBrowsingKind", () => {
  it("treats PDFs and Google Docs as documents", () => {
    expect(inferBrowsingKind("https://example.com/report.PDF")).toBe("document");
    expect(inferBrowsingKind("https://docs.google.com/spreadsheets/d/1")).toBe("document");
    expect(inferBrowsingKind("https://mail.google.com")).toBe("web");
  });
});
