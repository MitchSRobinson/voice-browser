import { describe, expect, it } from "vitest";
import {
  addGroup,
  buildLayout,
  closeGroup,
  emptyState,
  findReusablePage,
  focusPage,
  getGroup,
  insertPage,
  movePage,
  newBrowsingPage,
  removePage,
  rename,
  resizeSplit,
  updateBrowsingPage,
} from "./browser-state";
import { findLayout, pageIdsIn, visiblePageIdsIn } from "./layout";
import type { BrowserState, Layout } from "./model";
import { LayoutSpec } from "./schemas";

const NOW_MS = 1_000;

function withGroup(state: BrowserState, spec: LayoutSpec, options: { isPinned?: boolean; nowMs?: number } = {}) {
  const { root, pages } = buildLayout(LayoutSpec.parse(spec));
  return addGroup(state, {
    isPinned: options.isPinned ?? false,
    root,
    pages,
    nowMs: options.nowMs ?? NOW_MS,
    shouldFocus: true,
  });
}

function shape(state: BrowserState, layout: Layout): unknown {
  const describe = (node: Layout["children"][number]): unknown => {
    if (node.type === "page") {
      const page = state.pages[node.pageId];
      return page?.kind === "widget" ? page.widget : page?.url;
    }
    if (node.type === "split") return { split: node.direction, children: node.children.map(describe) };
    return { tabs: node.children.map(describe), active: node.activeIndex };
  };
  return describe(layout);
}

describe("buildLayout", () => {
  it("builds the meeting layout: a call beside tabs of documents", () => {
    const { state, groupId } = withGroup(emptyState(), {
      split: "row",
      sizes: [3, 2],
      children: [
        { url: "https://meet.google.com/abc-defg-hij" },
        { tabs: [{ widget: "notes", text: "# Agenda" }, { url: "example.com/board.pdf" }, { widget: "transcript" }] },
      ],
    });
    const group = getGroup(state, groupId);
    expect(shape(state, group.root)).toEqual({
      split: "row",
      children: ["https://meet.google.com/abc-defg-hij", { tabs: ["notes", "https://example.com/board.pdf", "transcript"], active: 0 }],
    });
    expect(group.root.type === "split" && group.root.sizes).toEqual([0.6, 0.4]);
    expect(visiblePageIdsIn(group.root)).toHaveLength(2);
    const pdf = Object.values(state.pages).find((p) => p.kind !== "widget" && p.url.endsWith(".pdf"));
    expect(pdf?.kind).toBe("document");
  });

  it("wraps a single page in tabs so the root is always a layout", () => {
    const { root } = buildLayout(LayoutSpec.parse({ url: "https://example.com" }));
    expect(root.type).toBe("tabs");
    expect(root.children).toHaveLength(1);
  });
});

describe("insertPage", () => {
  it("opens a tab beside the focused page and focuses it", () => {
    const created = withGroup(emptyState(), { tabs: [{ url: "a.com" }, { url: "b.com" }] });
    const page = newBrowsingPage("c.com");
    const { state } = insertPage(created.state, page, { type: "tab" }, { nowMs: NOW_MS, shouldFocus: true });
    const group = getGroup(state, created.groupId);
    expect(shape(state, group.root)).toEqual({ tabs: ["https://a.com", "https://c.com", "https://b.com"], active: 1 });
    expect(group.focusedPageId).toBe(page.id);
  });

  it("splits beside the focused page, reusing a split that runs the same way", () => {
    const created = withGroup(emptyState(), { url: "a.com" });
    const b = newBrowsingPage("b.com");
    const c = newBrowsingPage("c.com");
    const once = insertPage(created.state, b, { type: "split", side: "right" }, { nowMs: NOW_MS, shouldFocus: true });
    const twice = insertPage(once.state, c, { type: "split", side: "right" }, { nowMs: NOW_MS, shouldFocus: true });
    const root = getGroup(twice.state, created.groupId).root;
    expect(shape(twice.state, root)).toEqual({ split: "row", children: ["https://a.com", "https://b.com", "https://c.com"] });
    expect(root.type === "split" && root.sizes).toEqual([0.5, 0.25, 0.25]);
  });

  it("nests tabs inside a split when opening a tab next to a split page", () => {
    const created = withGroup(emptyState(), { split: "row", children: [{ url: "meet.google.com" }, { url: "docs.google.com/document/d/1" }] });
    const docsId = pageIdsIn(getGroup(created.state, created.groupId).root)[1] ?? "";
    const focused = focusPage(created.state, docsId, NOW_MS);
    const { state } = insertPage(focused, newBrowsingPage("example.com"), { type: "tab" }, { nowMs: NOW_MS, shouldFocus: true });
    expect(shape(state, getGroup(state, created.groupId).root)).toEqual({
      split: "row",
      children: ["https://meet.google.com", { tabs: ["https://docs.google.com/document/d/1", "https://example.com"], active: 1 }],
    });
  });

  it("creates a dynamic group when no group exists", () => {
    const { state, groupId } = insertPage(emptyState(), newBrowsingPage("a.com"), { type: "tab" }, { nowMs: NOW_MS, shouldFocus: true });
    expect(getGroup(state, groupId).isPinned).toBe(false);
    expect(state.focusedGroupId).toBe(groupId);
  });
});

describe("removePage and closeGroup", () => {
  it("closes an emptied dynamic group and returns to the most recently used group", () => {
    const inbox = withGroup(emptyState(), { url: "mail.google.com" }, { isPinned: true, nowMs: 1 });
    const other = withGroup(inbox.state, { url: "example.com" }, { isPinned: true, nowMs: 2 });
    const reply = withGroup(other.state, { url: "mail.google.com/mail/u/0/#inbox/123" }, { nowMs: 3 });
    const replyPageId = pageIdsIn(getGroup(reply.state, reply.groupId).root)[0] ?? "";
    const state = removePage(reply.state, replyPageId, 4);
    expect(state.groups.map((g) => g.id)).toEqual([inbox.groupId, other.groupId]);
    expect(state.focusedGroupId).toBe(other.groupId);
    expect(state.pages[replyPageId]).toBeUndefined();
  });

  it("keeps an emptied pinned group", () => {
    const pinned = withGroup(emptyState(), { url: "a.com" }, { isPinned: true });
    const pageId = pageIdsIn(getGroup(pinned.state, pinned.groupId).root)[0] ?? "";
    const state = removePage(pinned.state, pageId, NOW_MS);
    expect(getGroup(state, pinned.groupId).root.children).toEqual([]);
  });

  it("collapses a split when one side closes", () => {
    const created = withGroup(emptyState(), { split: "row", children: [{ url: "a.com" }, { url: "b.com" }] });
    const [a] = pageIdsIn(getGroup(created.state, created.groupId).root);
    const state = removePage(created.state, a ?? "", NOW_MS);
    expect(shape(state, getGroup(state, created.groupId).root)).toEqual({ tabs: ["https://b.com"], active: 0 });
  });

  it("closes a group when its task is done and goes where it is told", () => {
    const inbox = withGroup(emptyState(), { url: "mail.google.com" }, { isPinned: true, nowMs: 1 });
    const other = withGroup(inbox.state, { url: "example.com" }, { isPinned: true, nowMs: 2 });
    const reply = withGroup(other.state, { url: "docs.google.com/document/d/2" }, { nowMs: 3 });
    const state = closeGroup(reply.state, reply.groupId, 4, inbox.groupId);
    expect(state.focusedGroupId).toBe(inbox.groupId);
    expect(Object.keys(state.pages)).toHaveLength(2);
  });
});

describe("movePage", () => {
  it("moves a page into another group and closes the emptied dynamic group", () => {
    const meeting = withGroup(emptyState(), { url: "meet.google.com" }, { isPinned: true });
    const scratch = withGroup(meeting.state, { url: "example.com" });
    const pageId = pageIdsIn(getGroup(scratch.state, scratch.groupId).root)[0] ?? "";
    const state = movePage(scratch.state, pageId, { type: "tab", groupId: meeting.groupId }, NOW_MS);
    expect(state.groups.map((g) => g.id)).toEqual([meeting.groupId]);
    expect(pageIdsIn(getGroup(state, meeting.groupId).root)).toContain(pageId);
  });

  it("splits a tab out beside its neighbour", () => {
    const created = withGroup(emptyState(), { tabs: [{ url: "a.com" }, { url: "b.com" }], active: 1 });
    const pageId = pageIdsIn(getGroup(created.state, created.groupId).root)[1] ?? "";
    const state = movePage(created.state, pageId, { type: "split", side: "right" }, NOW_MS);
    expect(shape(state, getGroup(state, created.groupId).root)).toEqual({ split: "row", children: ["https://a.com", "https://b.com"] });
  });
});

describe("naming", () => {
  it("names pages from titles until an agent renames them", () => {
    const created = withGroup(emptyState(), { url: "example.com" });
    const pageId = pageIdsIn(getGroup(created.state, created.groupId).root)[0] ?? "";
    const titled = updateBrowsingPage(created.state, pageId, { title: "Example Domain" });
    expect(titled.pages[pageId]?.name).toBe("Example Domain");
    expect(getGroup(titled, created.groupId).name).toBe("Example Domain");
    const renamed = rename(titled, pageId, "The example");
    const retitled = updateBrowsingPage(renamed, pageId, { title: "Something else" });
    expect(retitled.pages[pageId]?.name).toBe("The example");
  });

  it("renames layouts by id", () => {
    const created = withGroup(emptyState(), { split: "row", children: [{ url: "a.com" }, { url: "b.com" }] });
    const layoutId = getGroup(created.state, created.groupId).root.id;
    const state = rename(created.state, layoutId, "Call and notes");
    expect(findLayout(getGroup(state, created.groupId).root, layoutId)?.name).toBe("Call and notes");
  });
});

describe("findReusablePage", () => {
  it("sends any Gmail URL to the page that already has Gmail open", () => {
    const inbox = withGroup(emptyState(), { url: "https://mail.google.com/mail/u/0/#inbox" }, { isPinned: true });
    expect(findReusablePage(inbox.state, "https://mail.google.com/mail/u/0/#inbox/FMfcg")?.url).toContain("mail.google.com");
    expect(findReusablePage(inbox.state, "https://docs.google.com/document/d/9")).toBeUndefined();
  });

  it("only reuses other sites on the same URL", () => {
    const docs = withGroup(emptyState(), { url: "https://docs.google.com/document/d/1/" });
    expect(findReusablePage(docs.state, "https://docs.google.com/document/d/1")).toBeDefined();
    expect(findReusablePage(docs.state, "https://docs.google.com/document/d/2")).toBeUndefined();
  });
});

describe("resizeSplit", () => {
  it("normalises sizes and rejects the wrong count", () => {
    const created = withGroup(emptyState(), { split: "row", children: [{ url: "a.com" }, { url: "b.com" }] });
    const layoutId = getGroup(created.state, created.groupId).root.id;
    const state = resizeSplit(created.state, layoutId, [1, 3]);
    const root = getGroup(state, created.groupId).root;
    expect(root.type === "split" && root.sizes).toEqual([0.25, 0.75]);
    expect(() => resizeSplit(created.state, layoutId, [1, 2, 3])).toThrow(/2 children but got 3/);
  });
});
