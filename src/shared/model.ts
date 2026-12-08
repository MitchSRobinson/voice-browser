/**
 * The browser's primitives: a Group holds one root Layout, Layouts nest,
 * and Pages are the leaves. Everything here is plain data so it can cross
 * IPC, be persisted and be read by agents through the control API.
 */

export const BROWSING_KINDS = ["web", "document"] as const;
export type BrowsingKind = (typeof BROWSING_KINDS)[number];

export const WIDGET_TYPES = ["notes", "transcript"] as const;
export type WidgetType = (typeof WIDGET_TYPES)[number];

export const SPLIT_DIRECTIONS = ["row", "column"] as const;
export type SplitDirection = (typeof SPLIT_DIRECTIONS)[number];

/** "auto" names follow page titles; anything else came from the naming model or an agent. */
export const NAME_SOURCES = ["auto", "agent"] as const;
export type NameSource = (typeof NAME_SOURCES)[number];

type Named = { name: string; nameSource: NameSource };

export type BrowsingPage = Named & {
  id: string;
  kind: BrowsingKind;
  url: string;
  title: string;
  faviconUrl: string | undefined;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
};

export type TranscriptLine = { speaker: string | undefined; text: string; atMs: number };

export type NotesPage = Named & { id: string; kind: "widget"; widget: "notes"; text: string };
export type TranscriptPage = Named & { id: string; kind: "widget"; widget: "transcript"; lines: TranscriptLine[] };
export type WidgetPage = NotesPage | TranscriptPage;

export type Page = BrowsingPage | WidgetPage;

export type PageRef = { type: "page"; pageId: string };

export type SplitLayout = Named & {
  type: "split";
  id: string;
  direction: SplitDirection;
  children: LayoutChild[];
  /** Fractions of the available space, one per child, summing to 1. */
  sizes: number[];
};

export type TabsLayout = Named & {
  type: "tabs";
  id: string;
  children: LayoutChild[];
  activeIndex: number;
};

export type Layout = SplitLayout | TabsLayout;
export type LayoutChild = Layout | PageRef;

export type Group = Named & {
  id: string;
  /** Pinned groups survive restarts; dynamic groups close when their task is done. */
  isPinned: boolean;
  root: Layout;
  focusedPageId: string | undefined;
  lastFocusedAtMs: number;
};

export type BrowserState = {
  groups: Group[];
  pages: Record<string, Page>;
  focusedGroupId: string | undefined;
};

export const VOICE_STATES = ["idle", "listening", "thinking", "speaking"] as const;
export type VoiceState = (typeof VOICE_STATES)[number];
export type VoiceStatus = { state: VoiceState; text: string };

/** What the chrome renderer receives on every change. */
export type AppSnapshot = { browser: BrowserState; voice: VoiceStatus; apiUrl: string };

export function isBrowsingPage(page: Page): page is BrowsingPage {
  return page.kind !== "widget";
}

export function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${JSON.stringify(value)}`);
}
