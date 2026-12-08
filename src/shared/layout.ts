import type { Layout, LayoutChild, SplitDirection, TabsLayout } from "./model";

export type SplitSide = "left" | "right" | "top" | "bottom";

export function newId(prefix: "g" | "l" | "p"): string {
  return `${prefix}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

export function isLayout(node: LayoutChild): node is Layout {
  return node.type !== "page";
}

export function emptyTabs(id = newId("l")): TabsLayout {
  return { type: "tabs", id, name: "Tabs", nameSource: "auto", children: [], activeIndex: 0 };
}

export function pageIdsIn(node: LayoutChild): string[] {
  if (node.type === "page") return [node.pageId];
  return node.children.flatMap(pageIdsIn);
}

/** Pages on screen: every child of a split, only the active child of tabs. */
export function visiblePageIdsIn(node: LayoutChild): string[] {
  if (node.type === "page") return [node.pageId];
  if (node.type === "split") return node.children.flatMap(visiblePageIdsIn);
  const active = node.children[node.activeIndex];
  return active ? visiblePageIdsIn(active) : [];
}

export function containsPage(node: LayoutChild, pageId: string): boolean {
  return pageIdsIn(node).includes(pageId);
}

export function findLayout(node: LayoutChild, layoutId: string): Layout | undefined {
  if (node.type === "page") return undefined;
  if (node.id === layoutId) return node;
  for (const child of node.children) {
    const found = findLayout(child, layoutId);
    if (found) return found;
  }
  return undefined;
}

/** Layouts from the root down to the one directly holding the page. */
export function layoutPathTo(root: Layout, pageId: string): Layout[] | undefined {
  if (root.children.some((child) => child.type === "page" && child.pageId === pageId)) return [root];
  for (const child of root.children) {
    if (child.type === "page") continue;
    const path = layoutPathTo(child, pageId);
    if (path) return [root, ...path];
  }
  return undefined;
}

/** Applies `fn` to every layout, children first, rebuilding the tree immutably. */
export function transformLayouts(layout: Layout, fn: (layout: Layout) => Layout): Layout {
  const children = layout.children.map((child) => (child.type === "page" ? child : transformLayouts(child, fn)));
  return fn({ ...layout, children } as Layout);
}

/** Makes every tabs layout on the way to the page show it. */
export function activatePage(root: Layout, pageId: string): Layout {
  return transformLayouts(root, (layout) => {
    if (layout.type !== "tabs") return layout;
    const index = layout.children.findIndex((child) => containsPage(child, pageId));
    return index === -1 ? layout : { ...layout, activeIndex: index };
  });
}

export function removePageRef(root: Layout, pageId: string): Layout {
  const pruned = transformLayouts(root, (layout) => {
    const index = layout.children.findIndex((child) => child.type === "page" && child.pageId === pageId);
    if (index === -1) return layout;
    return withoutChild(layout, index);
  });
  return normalizeRoot(pruned);
}

/** Puts `child` beside the page, reusing the parent split when it already runs the same way. */
export function insertBeside(root: Layout, besidePageId: string, child: LayoutChild, side: SplitSide): Layout {
  const direction: SplitDirection = side === "left" || side === "right" ? "row" : "column";
  const isBefore = side === "left" || side === "top";
  if (!layoutPathTo(root, besidePageId)) throw new Error(`Page ${besidePageId} is not in this layout`);
  const result = transformLayouts(root, (layout) => {
    const index = layout.children.findIndex((c) => c.type === "page" && c.pageId === besidePageId);
    if (index === -1) return layout;
    if (layout.type === "split" && layout.direction === direction) {
      const at = isBefore ? index : index + 1;
      const half = (layout.sizes[index] ?? 1 / layout.children.length) / 2;
      const sizes = layout.sizes.map((size, i) => (i === index ? half : size));
      return {
        ...layout,
        children: [...layout.children.slice(0, at), child, ...layout.children.slice(at)],
        sizes: [...sizes.slice(0, at), half, ...sizes.slice(at)],
      };
    }
    const beside = layout.children[index];
    if (!beside) return layout;
    const split: Layout = {
      type: "split",
      id: newId("l"),
      name: "Split",
      nameSource: "auto",
      direction,
      children: isBefore ? [child, beside] : [beside, child],
      sizes: [0.5, 0.5],
    };
    return { ...layout, children: layout.children.map((c, i) => (i === index ? split : c)) } as Layout;
  });
  return normalizeRoot(result);
}

/** Wraps the page in a tabs layout in place, so new tabs can open beside it. */
export function wrapPageInTabs(root: Layout, pageId: string): { root: Layout; tabsId: string } {
  const tabs = emptyTabs();
  const result = transformLayouts(root, (layout) => {
    const index = layout.children.findIndex((c) => c.type === "page" && c.pageId === pageId);
    if (index === -1) return layout;
    const wrapped: TabsLayout = { ...tabs, children: [{ type: "page", pageId }] };
    return { ...layout, children: layout.children.map((c, i) => (i === index ? wrapped : c)) } as Layout;
  });
  return { root: result, tabsId: tabs.id };
}

export function addTab(root: Layout, tabsId: string, child: LayoutChild, shouldActivate: boolean): Layout {
  return transformLayouts(root, (layout) => {
    if (layout.id !== tabsId || layout.type !== "tabs") return layout;
    const at = layout.children.length === 0 ? 0 : layout.activeIndex + 1;
    return {
      ...layout,
      children: [...layout.children.slice(0, at), child, ...layout.children.slice(at)],
      activeIndex: shouldActivate || layout.children.length === 0 ? at : layout.activeIndex,
    };
  });
}

/** Drops empty layouts, collapses single-child layouts and keeps sizes and the active tab consistent. */
export function normalizeRoot(root: Layout): Layout {
  const normalized = normalizeChild(root);
  if (!normalized) return { ...emptyTabs(root.id), name: root.name, nameSource: root.nameSource };
  if (normalized.type === "page") return { ...emptyTabs(root.id), children: [normalized] };
  return normalized;
}

function normalizeChild(node: LayoutChild): LayoutChild | undefined {
  if (node.type === "page") return node;
  const kept: Array<{ child: LayoutChild; index: number }> = [];
  node.children.forEach((child, index) => {
    const normalized = normalizeChild(child);
    if (normalized) kept.push({ child: normalized, index });
  });
  const [only] = kept;
  if (!only) return undefined;
  if (kept.length === 1) return only.child;
  const children = kept.map((k) => k.child);
  if (node.type === "split") {
    const sizes = kept.map((k) => node.sizes[k.index] ?? 1 / kept.length);
    return { ...node, children, sizes: normalizeSizes(sizes) };
  }
  const activeAt = kept.findIndex((k) => k.index === node.activeIndex);
  const activeIndex = activeAt === -1 ? Math.min(node.activeIndex, children.length - 1) : activeAt;
  return { ...node, children, activeIndex: Math.max(0, activeIndex) };
}

export function normalizeSizes(sizes: number[]): number[] {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= 0) return sizes.map(() => 1 / sizes.length);
  return sizes.map((size) => size / total);
}

function withoutChild(layout: Layout, index: number): Layout {
  const children = layout.children.filter((_, i) => i !== index);
  if (layout.type === "split") {
    return { ...layout, children, sizes: normalizeSizes(layout.sizes.filter((_, i) => i !== index)) };
  }
  const activeIndex = index < layout.activeIndex ? layout.activeIndex - 1 : Math.min(layout.activeIndex, children.length - 1);
  return { ...layout, children, activeIndex: Math.max(0, activeIndex) };
}
