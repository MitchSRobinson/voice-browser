import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { pageIdsIn } from "../shared/layout";
import {
  BROWSING_KINDS,
  type BrowserState,
  type Group,
  type LayoutChild,
  NAME_SOURCES,
  type Page,
  SPLIT_DIRECTIONS,
} from "../shared/model";

const STATE_VERSION = 1;

const Named = { name: z.string(), nameSource: z.enum(NAME_SOURCES) };
const PageRef = z.object({ type: z.literal("page"), pageId: z.string() });
const LayoutChildSchema: z.ZodType<LayoutChild> = z.lazy(() => z.union([PageRef, SplitLayout, TabsLayout]));
const SplitLayout = z.object({
  ...Named,
  type: z.literal("split"),
  id: z.string(),
  direction: z.enum(SPLIT_DIRECTIONS),
  children: z.array(LayoutChildSchema),
  sizes: z.array(z.number()),
});
const TabsLayout = z.object({
  ...Named,
  type: z.literal("tabs"),
  id: z.string(),
  children: z.array(LayoutChildSchema),
  activeIndex: z.number().int(),
});
const SavedPage = z.discriminatedUnion("kind", [
  z.object({ ...Named, id: z.string(), kind: z.enum(BROWSING_KINDS), url: z.string() }),
  z.object({
    ...Named,
    id: z.string(),
    kind: z.literal("widget"),
    widget: z.enum(["notes", "transcript"]),
    text: z.string().optional(),
  }),
]);
const SavedState = z.object({
  version: z.literal(STATE_VERSION),
  focusedGroupId: z.string().optional(),
  groups: z.array(
    z.object({
      ...Named,
      id: z.string(),
      root: z.union([SplitLayout, TabsLayout]),
      focusedPageId: z.string().optional(),
      lastFocusedAtMs: z.number(),
    }),
  ),
  pages: z.array(SavedPage),
});
type SavedState = z.infer<typeof SavedState>;

/** Pinned groups survive restarts; dynamic groups and runtime page state do not. */
export async function loadPinnedGroups(directory: string): Promise<BrowserState | undefined> {
  const file = path.join(directory, "state.json");
  const raw = await readFile(file, "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw new Error(`Couldn't read ${file}`, { cause: err });
  });
  if (raw === undefined) return undefined;
  const parsed = SavedState.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    const aside = `${file}.invalid-${Date.now()}`;
    await rename(file, aside);
    console.warn(`Saved state didn't match the schema, moved it to ${aside}: ${parsed.error.message}`);
    return undefined;
  }
  return toState(parsed.data);
}

export async function savePinnedGroups(directory: string, state: BrowserState): Promise<void> {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "state.json");
  const temporary = `${file}.tmp`;
  await writeFile(temporary, JSON.stringify(fromState(state), null, 2));
  await rename(temporary, file);
}

function fromState(state: BrowserState): SavedState {
  const pinned = state.groups.filter((g) => g.isPinned);
  const pages = pinned
    .flatMap((g) => pageIdsIn(g.root))
    .map((id) => state.pages[id])
    .filter((page): page is Page => page !== undefined)
    .map((page) => {
      const named = { id: page.id, name: page.name, nameSource: page.nameSource };
      if (page.kind !== "widget") return { ...named, kind: page.kind, url: page.url };
      return { ...named, kind: "widget" as const, widget: page.widget, ...(page.widget === "notes" ? { text: page.text } : {}) };
    });
  return {
    version: STATE_VERSION,
    focusedGroupId: pinned.some((g) => g.id === state.focusedGroupId) ? state.focusedGroupId : undefined,
    groups: pinned.map((g) => ({
      id: g.id,
      name: g.name,
      nameSource: g.nameSource,
      root: g.root,
      focusedPageId: g.focusedPageId,
      lastFocusedAtMs: g.lastFocusedAtMs,
    })),
    pages,
  };
}

function toState(saved: SavedState): BrowserState {
  const pages: Record<string, Page> = {};
  for (const page of saved.pages) {
    const named = { id: page.id, name: page.name, nameSource: page.nameSource };
    if (page.kind !== "widget") {
      pages[page.id] = {
        ...named,
        kind: page.kind,
        url: page.url,
        title: "",
        faviconUrl: undefined,
        isLoading: true,
        canGoBack: false,
        canGoForward: false,
      };
    } else if (page.widget === "notes") {
      pages[page.id] = { ...named, kind: "widget", widget: "notes", text: page.text ?? "" };
    } else {
      pages[page.id] = { ...named, kind: "widget", widget: "transcript", lines: [] };
    }
  }
  const groups: Group[] = saved.groups.map((g) => ({
    id: g.id,
    name: g.name,
    nameSource: g.nameSource,
    isPinned: true,
    root: g.root,
    focusedPageId: g.focusedPageId,
    lastFocusedAtMs: g.lastFocusedAtMs,
  }));
  return { groups, pages, focusedGroupId: saved.focusedGroupId ?? groups[0]?.id };
}
