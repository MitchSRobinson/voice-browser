import type { WebContents } from "electron";
import {
  addGroup,
  appendTranscriptLine,
  buildLayout,
  closeGroup,
  findReusablePage,
  focusedGroup,
  focusGroup,
  focusPage,
  getPage,
  insertPage,
  movePage,
  newBrowsingPage,
  newWidgetPage,
  removePage,
  rename,
  resizeSplit,
  setNotesText,
  setPinned,
  updateBrowsingPage,
} from "../shared/browser-state";
import type { UiEvent } from "../shared/ipc";
import { emptyTabs } from "../shared/layout";
import { assertNever, type Page } from "../shared/model";
import type { Command, Placement } from "../shared/schemas";
import { toUrl } from "../shared/urls";
import * as automation from "./automation";
import type { Store } from "./store";
import type { ViewManager } from "./views";
import type { VoiceControl } from "./voice/voice-controller";

const REPEAT_TYPE_MS = 10_000;
let lastTyped: { key: string; atMs: number } | undefined;

const ZOOM_STEP = 0.5;

export type CommandContext = {
  store: Store;
  views: ViewManager;
  sendUi: (event: UiEvent) => void;
  voice: VoiceControl;
};

const DEFAULT_PLACEMENT: Placement = { type: "tab" };

/** Runs one command from the API, the CLI or the chrome UI. Everything that changes the browser goes through here. */
export async function runCommand(command: Command, context: CommandContext): Promise<unknown> {
  const { store, views } = context;
  const nowMs = Date.now();

  switch (command.type) {
    case "group.create": {
      const built = command.layout ? buildLayout(command.layout) : { root: emptyTabs(), pages: [] };
      const created = addGroup(store.state, {
        name: command.name,
        isPinned: command.pinned ?? false,
        root: built.root,
        pages: built.pages,
        nowMs,
        shouldFocus: command.focus ?? true,
      });
      store.replace(created.state);
      return { groupId: created.groupId, pageIds: built.pages.map((p) => p.id) };
    }
    case "group.focus":
      store.update((s) => focusGroup(s, command.groupId, nowMs));
      return { groupId: command.groupId };
    case "group.close": {
      const groupId = command.groupId ?? requireFocusedGroupId(store);
      store.update((s) => closeGroup(s, groupId, nowMs, command.returnTo));
      return { closedGroupId: groupId, focusedGroupId: store.state.focusedGroupId };
    }
    case "group.pin": {
      const groupId = command.groupId ?? requireFocusedGroupId(store);
      store.update((s) => setPinned(s, groupId, command.pinned));
      return { groupId, isPinned: command.pinned };
    }
    case "page.open":
      return openPage(command, context, nowMs);
    case "widget.open": {
      const page = newWidgetPage(command.widget, { text: command.text, name: command.name });
      return insert(store, page, command.placement, command.focus, nowMs);
    }
    case "page.navigate": {
      const pageId = resolvePageId(store, command.pageId);
      const url = toUrl(command.url);
      store.update((s) => updateBrowsingPage(s, pageId, { url }));
      await loadUrl(views.webContentsFor(pageId), url);
      return { pageId, url };
    }
    case "page.back": {
      const pageId = resolvePageId(store, command.pageId);
      views.webContentsFor(pageId).navigationHistory.goBack();
      return { pageId };
    }
    case "page.forward": {
      const pageId = resolvePageId(store, command.pageId);
      views.webContentsFor(pageId).navigationHistory.goForward();
      return { pageId };
    }
    case "page.reload": {
      const pageId = resolvePageId(store, command.pageId);
      views.webContentsFor(pageId).reload();
      return { pageId };
    }
    case "page.close": {
      const pageId = resolvePageId(store, command.pageId);
      store.update((s) => removePage(s, pageId, nowMs));
      return { pageId, focusedGroupId: store.state.focusedGroupId };
    }
    case "page.focus": {
      store.update((s) => focusPage(s, command.pageId, nowMs));
      if (getPage(store.state, command.pageId).kind !== "widget") views.webContentsFor(command.pageId).focus();
      return { pageId: command.pageId };
    }
    case "page.move": {
      const pageId = resolvePageId(store, command.pageId);
      store.update((s) => movePage(s, pageId, command.placement, nowMs));
      return { pageId, focusedGroupId: store.state.focusedGroupId };
    }
    case "page.zoom": {
      const pageId = resolvePageId(store, command.pageId);
      const webContents = views.webContentsFor(pageId);
      const level = command.zoom === "reset" ? 0 : webContents.getZoomLevel() + (command.zoom === "in" ? ZOOM_STEP : -ZOOM_STEP);
      webContents.setZoomLevel(level);
      return { pageId, zoomLevel: level };
    }
    case "layout.resize":
      store.update((s) => resizeSplit(s, command.layoutId, command.sizes));
      return { layoutId: command.layoutId };
    case "rename":
      store.update((s) => rename(s, command.id, command.name));
      return { id: command.id, name: command.name };
    case "page.snapshot": {
      const pageId = resolvePageId(store, command.pageId);
      const page = getPage(store.state, pageId);
      if (page.kind === "widget") return { pageId, ...widgetContent(page) };
      const result = await automation.snapshot(views.webContentsFor(pageId), {
        includeHtml: command.includeHtml ?? false,
        maxTextChars: command.maxTextChars,
      });
      return { pageId, ...result };
    }
    case "page.screenshot": {
      const pageId = resolvePageId(store, command.pageId);
      return { pageId, ...(await automation.screenshot(views.webContentsFor(pageId), command.maxWidth)) };
    }
    case "window.screenshot":
      return automation.encodePng(await views.captureWindow(), command.maxWidth);
    case "page.click": {
      const pageId = resolvePageId(store, command.pageId);
      const target = command.ref !== undefined ? { ref: command.ref } : { x: command.x ?? 0, y: command.y ?? 0 };
      await automation.click(views.webContentsFor(pageId), target);
      return { pageId };
    }
    case "page.type": {
      const pageId = resolvePageId(store, command.pageId);
      // Models sometimes repeat a type call in one turn, doubling the text ("a@b.aia@b.ai").
      const key = `${pageId}|${command.ref ?? ""}|${command.text}`;
      if (key === lastTyped?.key && Date.now() - lastTyped.atMs < REPEAT_TYPE_MS) return { pageId, note: "Already typed; not typed again." };
      lastTyped = { key, atMs: Date.now() };
      await automation.typeText(views.webContentsFor(pageId), {
        ref: command.ref,
        text: command.text,
        shouldClear: command.clear ?? false,
        shouldSubmit: command.submit ?? false,
      });
      return { pageId };
    }
    case "page.key": {
      const pageId = resolvePageId(store, command.pageId);
      automation.pressKey(views.webContentsFor(pageId), command.key, command.modifiers ?? []);
      return { pageId };
    }
    case "page.scroll": {
      const pageId = resolvePageId(store, command.pageId);
      await automation.scroll(views.webContentsFor(pageId), {
        ref: command.ref,
        direction: command.direction ?? "down",
        amount: command.amount,
      });
      return { pageId };
    }
    case "page.find": {
      const pageId = resolvePageId(store, command.pageId);
      const page = getPage(store.state, pageId);
      store.update((s) => focusPage(s, pageId, nowMs));
      if (page.kind === "widget") return { pageId, ...findInNotes(page, command.text, context) };
      return { pageId, ...(await automation.find(views.webContentsFor(pageId), command.text)) };
    }
    case "page.evaluate": {
      const pageId = resolvePageId(store, command.pageId);
      return { pageId, value: await automation.evaluate(views.webContentsFor(pageId), command.expression) };
    }
    case "notes.set":
      store.update((s) => setNotesText(s, command.pageId, command.text));
      return { pageId: command.pageId };
    case "transcript.append":
      store.update((s) =>
        appendTranscriptLine(s, command.pageId, { speaker: command.speaker, text: command.text, atMs: nowMs }),
      );
      return { pageId: command.pageId };
    case "voice.status":
      store.setVoice({ state: command.state, text: command.text ?? "" });
      return { state: command.state };
    case "voice.listen":
      return context.voice.setListening(command.on);
    case "agent.ask":
      return context.voice.ask(command.text);
    default:
      return assertNever(command);
  }
}

async function openPage(command: Extract<Command, { type: "page.open" }>, context: CommandContext, nowMs: number) {
  const { store, views } = context;
  const url = toUrl(command.url);
  const existing = command.reuse === false ? undefined : findReusablePage(store.state, url);
  if (existing) {
    store.update((s) => focusPage(s, existing.id, nowMs));
    if (isDeepLink(url) && url !== existing.url) await loadUrl(views.webContentsFor(existing.id), url);
    return { pageId: existing.id, groupId: store.state.focusedGroupId, isReused: true };
  }
  const page = newBrowsingPage(url, { kind: command.kind, name: command.name });
  return { ...insert(store, page, command.placement, command.focus, nowMs), isReused: false };
}

function insert(store: Store, page: Page, placement: Placement | undefined, focus: boolean | undefined, nowMs: number) {
  const inserted = insertPage(store.state, page, placement ?? DEFAULT_PLACEMENT, { nowMs, shouldFocus: focus ?? true });
  store.replace(inserted.state);
  return { pageId: page.id, groupId: inserted.groupId };
}

function findInNotes(page: Page, text: string, context: CommandContext): { isFound: boolean; match?: string } {
  if (page.kind !== "widget" || page.widget !== "notes") return { isFound: false };
  const query = text.toLowerCase();
  const lines = page.text.split("\n");
  const match = lines.find((line) => line.startsWith("#") && line.toLowerCase().includes(query)) ??
    lines.find((line) => line.toLowerCase().includes(query));
  if (!match) return { isFound: false };
  context.sendUi({ type: "notes.find", pageId: page.id, text });
  return { isFound: true, match: match.replace(/^#+\s*/, "") };
}

function widgetContent(page: Extract<Page, { kind: "widget" }>) {
  if (page.widget === "notes") return { kind: "widget", widget: "notes", name: page.name, text: page.text };
  return { kind: "widget", widget: "transcript", name: page.name, lines: page.lines };
}

/** A URL that points somewhere inside an app, rather than at its front page. */
function isDeepLink(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return parsed.pathname.replace(/\/$/, "") !== "" || parsed.search !== "" || parsed.hash !== "";
}

async function loadUrl(webContents: WebContents, url: string): Promise<void> {
  await webContents.loadURL(url).catch((err: unknown) => {
    // A newer navigation replacing this one (ERR_ABORTED) is normal in single-page apps.
    if ((err as { errno?: number } | undefined)?.errno === -3) return;
    throw new Error(`Couldn't load ${url}`, { cause: err });
  });
}

function resolvePageId(store: Store, pageId: string | undefined): string {
  if (pageId) {
    getPage(store.state, pageId);
    return pageId;
  }
  const focused = focusedGroup(store.state)?.focusedPageId;
  if (!focused) throw new Error("No page is focused; pass a pageId");
  return focused;
}

function requireFocusedGroupId(store: Store): string {
  const groupId = store.state.focusedGroupId;
  if (!groupId) throw new Error("No group is focused; pass a groupId");
  return groupId;
}
