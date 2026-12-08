import type { BrowsingKind } from "./model";

const SEARCH_URL = "https://www.google.com/search?q=";

/**
 * Apps where the whole origin is one workspace, so any URL on it belongs in
 * the page that already has the app open (a Gmail thread goes to the inbox
 * page rather than a new copy). Other sites only reuse a page on an exact URL.
 */
export const SINGLE_APP_ORIGINS = new Set([
  "https://mail.google.com",
  "https://calendar.google.com",
  "https://app.slack.com",
  "https://outlook.office.com",
  "https://outlook.live.com",
]);

/** Turns what someone typed or said into a URL: a URL as-is, a bare domain with https, anything else a search. */
export function toUrl(input: string): string {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^(about|data|file):/i.test(trimmed)) return trimmed;
  const looksLikeHost = !/\s/.test(trimmed) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(trimmed);
  const isLocalhost = /^localhost(:\d+)?(\/.*)?$/i.test(trimmed);
  if (looksLikeHost) return `https://${trimmed}`;
  if (isLocalhost) return `http://${trimmed}`;
  return SEARCH_URL + encodeURIComponent(trimmed);
}

export function inferBrowsingKind(url: string): BrowsingKind {
  const parsed = parseUrl(url);
  if (!parsed) return "web";
  if (parsed.pathname.toLowerCase().endsWith(".pdf")) return "document";
  if (parsed.hostname === "docs.google.com") return "document";
  return "web";
}

/** The key two URLs share when they should be the same page. */
export function reuseKey(url: string): string | undefined {
  const parsed = parseUrl(url);
  if (!parsed || !parsed.protocol.startsWith("http")) return undefined;
  if (SINGLE_APP_ORIGINS.has(parsed.origin)) return parsed.origin;
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}${parsed.search}`;
}

export function hostLabel(url: string): string {
  return parseUrl(url)?.hostname.replace(/^www\./, "") ?? url;
}

function parseUrl(url: string): URL | undefined {
  return URL.canParse(url) ? new URL(url) : undefined;
}
