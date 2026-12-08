import {
  activatePage,
  addTab,
  containsPage,
  emptyTabs,
  findLayout,
  insertBeside,
  layoutPathTo,
  newId,
  normalizeRoot,
  normalizeSizes,
  pageIdsIn,
  removePageRef,
  visiblePageIdsIn,
  wrapPageInTabs,
} from "./layout";
import type { BrowserState, BrowsingPage, Group, Layout, LayoutChild, NameSource, Page, TranscriptLine } from "./model";
import type { LayoutSpec, Placement } from "./schemas";
import { hostLabel, inferBrowsingKind, reuseKey, toUrl } from "./urls";

export function emptyState(): BrowserState {
  return { groups: [], pages: {}, focusedGroupId: undefined };
}

export function getGroup(state: BrowserState, groupId: string): Group {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) throw new Error(`No group with id ${groupId}`);
  return group;
}

export function getPage(state: BrowserState, pageId: string): Page {
  const page = state.pages[pageId];
  if (!page) throw new Error(`No page with id ${pageId}`);
  return page;
}

export function groupOfPage(state: BrowserState, pageId: string): Group | undefined {
  return state.groups.find((g) => containsPage(g.root, pageId));
}

export function focusedGroup(state: BrowserState): Group | undefined {
  return state.groups.find((g) => g.id === state.focusedGroupId);
}

export function focusedPage(state: BrowserState): Page | undefined {
  const pageId = focusedGroup(state)?.focusedPageId;
  return pageId ? state.pages[pageId] : undefined;
}

export function newBrowsingPage(input: string, options: { kind?: BrowsingPage["kind"]; name?: string } = {}): BrowsingPage {
  const url = toUrl(input);
  return {
    id: newId("p"),
    kind: options.kind ?? inferBrowsingKind(url),
    url,
    title: "",
    name: options.name ?? hostLabel(url),
    nameSource: options.name ? "agent" : "auto",
    faviconUrl: undefined,
    isLoading: true,
    canGoBack: false,
    canGoForward: false,
  };
}

export function newWidgetPage(widget: "notes" | "transcript", options: { text?: string; name?: string } = {}): Page {
  const named = { id: newId("p"), name: options.name ?? defaultWidgetName(widget), nameSource: nameSourceFor(options.name) };
  if (widget === "notes") return { ...named, kind: "widget", widget, text: options.text ?? "" };
  return { ...named, kind: "widget", widget, lines: [] };
}

/** Turns a layout spec (as sent by an agent or a workflow) into a layout tree and the pages it opens. */
export function buildLayout(spec: LayoutSpec): { root: Layout; pages: Page[] } {
  const pages: Page[] = [];
  const build = (node: LayoutSpec): LayoutChild => {
    if ("url" in node) {
      const page = newBrowsingPage(node.url, { kind: node.kind, name: node.name });
      pages.push(page);
      return { type: "page", pageId: page.id };
    }
    if ("widget" in node) {
      const page = newWidgetPage(node.widget, { text: node.text, name: node.name });
      pages.push(page);
      return { type: "page", pageId: page.id };
    }
    const named = { id: newId("l"), name: node.name ?? "", nameSource: nameSourceFor(node.name) };
    if ("split" in node) {
      const children = node.children.map(build);
      const sizes = node.sizes?.length === children.length ? normalizeSizes(node.sizes) : children.map(() => 1 / children.length);
      return { ...named, type: "split", direction: node.split, children, sizes };
    }
    const children = node.tabs.map(build);
    return { ...named, type: "tabs", children, activeIndex: Math.min(node.active ?? 0, children.length - 1) };
  };
  const built = build(spec);
  const root = built.type === "page" ? { ...emptyTabs(), children: [built] } : built;
  return { root: normalizeRoot(root), pages };
}

export function addGroup(
  state: BrowserState,
  options: { name?: string; isPinned: boolean; root: Layout; pages: Page[]; nowMs: number; shouldFocus: boolean },
): { state: BrowserState; groupId: string } {
  const group: Group = {
    id: newId("g"),
    name: options.name ?? "",
    nameSource: nameSourceFor(options.name),
    isPinned: options.isPinned,
    root: options.root,
    focusedPageId: visiblePageIdsIn(options.root)[0],
    lastFocusedAtMs: options.shouldFocus ? options.nowMs : 0,
  };
  const pages = { ...state.pages, ...Object.fromEntries(options.pages.map((p) => [p.id, p])) };
  const next: BrowserState = {
    groups: [...state.groups, group],
    pages,
    focusedGroupId: options.shouldFocus ? group.id : state.focusedGroupId,
  };
  return { state: refreshAutoNames(next), groupId: group.id };
}

export function focusGroup(state: BrowserState, groupId: string, nowMs: number): BrowserState {
  getGroup(state, groupId);
  return {
    ...state,
    focusedGroupId: groupId,
    groups: state.groups.map((g) => (g.id === groupId ? { ...g, lastFocusedAtMs: nowMs } : g)),
  };
}

export function focusPage(state: BrowserState, pageId: string, nowMs: number): BrowserState {
  const group = groupOfPage(state, pageId);
  if (!group) throw new Error(`Page ${pageId} is not in any group`);
  return {
    ...state,
    focusedGroupId: group.id,
    groups: state.groups.map((g) =>
      g.id === group.id ? { ...g, root: activatePage(g.root, pageId), focusedPageId: pageId, lastFocusedAtMs: nowMs } : g,
    ),
  };
}

/** Adds a page where the placement says, creating a dynamic group when there is nowhere to put it. */
export function insertPage(
  state: BrowserState,
  page: Page,
  placement: Placement,
  options: { nowMs: number; shouldFocus: boolean },
): { state: BrowserState; groupId: string } {
  const withPage: BrowserState = { ...state, pages: { ...state.pages, [page.id]: page } };
  const ref: LayoutChild = { type: "page", pageId: page.id };

  if (placement.type === "group") {
    const created = addGroup(state, {
      name: placement.name,
      isPinned: placement.pinned ?? false,
      root: { ...emptyTabs(), children: [ref] },
      pages: [page],
      nowMs: options.nowMs,
      shouldFocus: options.shouldFocus,
    });
    return created;
  }

  if (placement.type === "split") {
    const besidePageId = placement.besidePageId ?? focusedGroup(state)?.focusedPageId;
    const group = besidePageId ? groupOfPage(state, besidePageId) : undefined;
    if (!besidePageId || !group) return insertPage(state, page, { type: "tab" }, options);
    const root = insertBeside(group.root, besidePageId, ref, placement.side);
    return finishInsert(replaceRoot(withPage, group.id, root), page.id, group.id, options);
  }

  const groupId = placement.groupId ?? state.focusedGroupId;
  if (!groupId) return insertPage(state, page, { type: "group" }, options);
  const group = getGroup(state, groupId);
  const { root, tabsId } = tabsTarget(group, placement.layoutId);
  const withTab = addTab(root, tabsId, ref, options.shouldFocus);
  return finishInsert(replaceRoot(withPage, group.id, withTab), page.id, group.id, options);
}

/** Removes a page; a dynamic group left empty closes. */
export function removePage(state: BrowserState, pageId: string, nowMs: number): BrowserState {
  const group = groupOfPage(state, pageId);
  const pages = Object.fromEntries(Object.entries(state.pages).filter(([id]) => id !== pageId));
  if (!group) return { ...state, pages };
  const detached = detachPage({ ...state, pages }, group.id, pageId);
  return pruneEmptyGroups(detached, nowMs, new Set());
}

export function movePage(state: BrowserState, pageId: string, placement: Placement, nowMs: number): BrowserState {
  const page = getPage(state, pageId);
  if (placement.type === "split" && placement.besidePageId === pageId) throw new Error("A page cannot be split beside itself");
  const group = groupOfPage(state, pageId);
  // Once detached, the group's focus has moved to a neighbour, so a split with no target lands beside it.
  const detached = group ? detachPage(state, group.id, pageId) : state;
  const { state: inserted, groupId } = insertPage(detached, page, placement, { nowMs, shouldFocus: true });
  return pruneEmptyGroups(inserted, nowMs, new Set([groupId]));
}

/** Closes a group and moves to `returnToGroupId`, or else the most recently used group. */
export function closeGroup(state: BrowserState, groupId: string, nowMs: number, returnToGroupId?: string): BrowserState {
  const group = getGroup(state, groupId);
  if (returnToGroupId) getGroup(state, returnToGroupId);
  const closingPageIds = new Set(pageIdsIn(group.root));
  const remaining = state.groups.filter((g) => g.id !== groupId);
  const next: BrowserState = {
    groups: remaining,
    pages: Object.fromEntries(Object.entries(state.pages).filter(([id]) => !closingPageIds.has(id))),
    focusedGroupId: state.focusedGroupId === groupId ? undefined : state.focusedGroupId,
  };
  const nextGroupId = returnToGroupId ?? next.focusedGroupId ?? mostRecentGroup(remaining)?.id;
  return nextGroupId ? focusGroup(next, nextGroupId, nowMs) : next;
}

export function setPinned(state: BrowserState, groupId: string, isPinned: boolean): BrowserState {
  getGroup(state, groupId);
  return { ...state, groups: state.groups.map((g) => (g.id === groupId ? { ...g, isPinned } : g)) };
}

export function resizeSplit(state: BrowserState, layoutId: string, sizes: number[]): BrowserState {
  const group = state.groups.find((g) => findLayout(g.root, layoutId));
  const layout = group ? findLayout(group.root, layoutId) : undefined;
  if (!group || layout?.type !== "split") throw new Error(`No split layout with id ${layoutId}`);
  if (sizes.length !== layout.children.length) {
    throw new Error(`Split ${layoutId} has ${layout.children.length} children but got ${sizes.length} sizes`);
  }
  const root = mapLayout(group.root, layoutId, (l) => ({ ...l, sizes: normalizeSizes(sizes) }));
  return replaceRoot(state, group.id, root);
}

/** Names a group, layout or page; agent names stick until the next rename. */
export function rename(state: BrowserState, id: string, name: string): BrowserState {
  const named = { name, nameSource: "agent" as const };
  if (state.groups.some((g) => g.id === id)) {
    return { ...state, groups: state.groups.map((g) => (g.id === id ? { ...g, ...named } : g)) };
  }
  if (state.pages[id]) return { ...state, pages: { ...state.pages, [id]: { ...getPage(state, id), ...named } } };
  const group = state.groups.find((g) => findLayout(g.root, id));
  if (!group) throw new Error(`Nothing named ${id}: not a group, layout or page id`);
  return replaceRoot(state, group.id, mapLayout(group.root, id, (l) => ({ ...l, ...named })));
}

export type BrowsingPatch = Partial<Pick<BrowsingPage, "url" | "title" | "faviconUrl" | "isLoading" | "canGoBack" | "canGoForward">>;

export function updateBrowsingPage(state: BrowserState, pageId: string, patch: BrowsingPatch): BrowserState {
  const page = state.pages[pageId];
  if (!page || page.kind === "widget") return state;
  return refreshAutoNames({ ...state, pages: { ...state.pages, [pageId]: { ...page, ...patch } } });
}

export function setNotesText(state: BrowserState, pageId: string, text: string): BrowserState {
  const page = getPage(state, pageId);
  if (page.kind !== "widget" || page.widget !== "notes") throw new Error(`Page ${pageId} is not a notes widget`);
  return { ...state, pages: { ...state.pages, [pageId]: { ...page, text } } };
}

export function appendTranscriptLine(state: BrowserState, pageId: string, line: TranscriptLine): BrowserState {
  const page = getPage(state, pageId);
  if (page.kind !== "widget" || page.widget !== "transcript") throw new Error(`Page ${pageId} is not a transcript widget`);
  return { ...state, pages: { ...state.pages, [pageId]: { ...page, lines: [...page.lines, line] } } };
}

/** The page already holding this URL's work, preferring the most recently used group. */
export function findReusablePage(state: BrowserState, url: string): BrowsingPage | undefined {
  const key = reuseKey(toUrl(url));
  if (!key) return undefined;
  const byRecency = [...state.groups].sort((a, b) => b.lastFocusedAtMs - a.lastFocusedAtMs);
  for (const group of byRecency) {
    for (const pageId of pageIdsIn(group.root)) {
      const page = state.pages[pageId];
      if (page && page.kind !== "widget" && reuseKey(page.url) === key) return page;
    }
  }
  return undefined;
}

/** Keeps "auto" names in step with what the pages show. */
export function refreshAutoNames(state: BrowserState): BrowserState {
  const pages = Object.fromEntries(
    Object.entries(state.pages).map(([id, page]) => {
      if (page.nameSource !== "auto" || page.kind === "widget") return [id, page];
      const name = page.title.trim() || hostLabel(page.url);
      return [id, name === page.name ? page : { ...page, name }];
    }),
  );
  const nameOf = (node: LayoutChild): string => {
    if (node.type === "page") return pages[node.pageId]?.name ?? "";
    return node.name;
  };
  const groups = state.groups.map((group) => {
    const root = autoNameLayouts(group.root, nameOf);
    const firstPageId = pageIdsIn(root)[0];
    const autoName = (firstPageId ? pages[firstPageId]?.name : undefined) ?? "Empty group";
    const name = group.nameSource === "auto" ? autoName : group.name;
    return name === group.name && root === group.root ? group : { ...group, name, root };
  });
  return { ...state, pages, groups };
}

function autoNameLayouts(root: Layout, nameOf: (node: LayoutChild) => string): Layout {
  return transformLayoutsKeepingIdentity(root, (layout) => {
    if (layout.nameSource !== "auto") return layout;
    const name =
      layout.type === "split"
        ? layout.children.map(nameOf).join(" | ")
        : `${layout.children.length} ${layout.children.length === 1 ? "tab" : "tabs"}`;
    return name === layout.name ? layout : { ...layout, name };
  });
}

/** Like transformLayouts, but returns the same objects when nothing changed so callers can compare by identity. */
function transformLayoutsKeepingIdentity(layout: Layout, fn: (layout: Layout) => Layout): Layout {
  const children = layout.children.map((child) => (child.type === "page" ? child : transformLayoutsKeepingIdentity(child, fn)));
  const isSame = children.every((child, i) => child === layout.children[i]);
  return fn(isSame ? layout : ({ ...layout, children } as Layout));
}

function tabsTarget(group: Group, layoutId: string | undefined): { root: Layout; tabsId: string } {
  if (layoutId) {
    const layout = findLayout(group.root, layoutId);
    if (layout?.type !== "tabs") throw new Error(`No tabs layout with id ${layoutId} in group ${group.id}`);
    return { root: group.root, tabsId: layoutId };
  }
  const focusedPageId = group.focusedPageId;
  const path = focusedPageId ? layoutPathTo(group.root, focusedPageId) : undefined;
  const nearestTabs = path?.findLast((layout) => layout.type === "tabs");
  if (nearestTabs) return { root: group.root, tabsId: nearestTabs.id };
  if (focusedPageId && path) return wrapPageInTabs(group.root, focusedPageId);
  if (group.root.type === "tabs") return { root: group.root, tabsId: group.root.id };
  const wrapper = { ...emptyTabs(), children: [group.root] };
  return { root: wrapper, tabsId: wrapper.id };
}

function finishInsert(
  state: BrowserState,
  pageId: string,
  groupId: string,
  options: { nowMs: number; shouldFocus: boolean },
): { state: BrowserState; groupId: string } {
  const named = refreshAutoNames(state);
  return { state: options.shouldFocus ? focusPage(named, pageId, options.nowMs) : named, groupId };
}

function detachPage(state: BrowserState, groupId: string, pageId: string): BrowserState {
  const group = getGroup(state, groupId);
  const root = removePageRef(group.root, pageId);
  const focusedPageId =
    group.focusedPageId === pageId ? (visiblePageIdsIn(root)[0] ?? pageIdsIn(root)[0]) : group.focusedPageId;
  return refreshAutoNames({
    ...state,
    groups: state.groups.map((g) => (g.id === groupId ? { ...g, root, focusedPageId } : g)),
  });
}

function pruneEmptyGroups(state: BrowserState, nowMs: number, keepGroupIds: Set<string>): BrowserState {
  const emptyDynamic = state.groups.filter((g) => !g.isPinned && !keepGroupIds.has(g.id) && pageIdsIn(g.root).length === 0);
  return emptyDynamic.reduce((next, group) => closeGroup(next, group.id, nowMs), state);
}

function replaceRoot(state: BrowserState, groupId: string, root: Layout): BrowserState {
  return { ...state, groups: state.groups.map((g) => (g.id === groupId ? { ...g, root } : g)) };
}

function mapLayout(root: Layout, layoutId: string, fn: (layout: Layout) => Layout): Layout {
  if (root.id === layoutId) return fn(root);
  return { ...root, children: root.children.map((c) => (c.type === "page" ? c : mapLayout(c, layoutId, fn))) } as Layout;
}

function mostRecentGroup(groups: Group[]): Group | undefined {
  return groups.reduce<Group | undefined>((best, g) => (!best || g.lastFocusedAtMs > best.lastFocusedAtMs ? g : best), undefined);
}

function nameSourceFor(name: string | undefined): NameSource {
  return name ? "agent" : "auto";
}

function defaultWidgetName(widget: "notes" | "transcript"): string {
  return widget === "notes" ? "Notes" : "Live transcript";
}
