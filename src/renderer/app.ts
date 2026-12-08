import { focusedGroup, focusedPage } from "../shared/browser-state";
import type { PreloadApi, Slot, UiEvent } from "../shared/ipc";
import { pageIdsIn } from "../shared/layout";
import {
  type AppSnapshot,
  type BrowserState,
  type Group,
  isBrowsingPage,
  type LayoutChild,
  type NotesPage,
  type Page,
  type SplitLayout,
  type TabsLayout,
  type TranscriptPage,
  type VoiceState,
  type WidgetPage,
} from "../shared/model";
import type { Command } from "../shared/schemas";

declare global {
  interface Window {
    vb: PreloadApi;
  }
}

const MIN_PANE_FRACTION = 0.1;
const TOAST_MS = 5_000;
const HIGHLIGHT_MS = 2_000;
const MIC_CHUNK_MS = 250;
const VOICE_LABELS: Record<VoiceState, string> = {
  idle: "Voice off",
  listening: "Listening",
  thinking: "Working",
  speaking: "Speaking",
};

const vb = window.vb;
const sidebar = byId("sidebar");
const stage = byId("stage");
const omnibox = byId("omnibox") as HTMLInputElement;
const omniboxForm = byId("omnibox-form") as HTMLFormElement;
const voiceButton = byId("voice");
const voiceStatus = byId("voice-status");
const backButton = byId("back") as HTMLButtonElement;
const forwardButton = byId("forward") as HTMLButtonElement;
const reloadButton = byId("reload") as HTMLButtonElement;

let snapshot: AppSnapshot | undefined;
let omniboxMode: "navigate" | "new-tab" = "navigate";
let isSlotReportQueued = false;
/** A find can arrive before the snapshot that shows its page, so it waits for that render. */
let pendingNotesFind: { pageId: string; text: string } | undefined;
/** Widgets keep their DOM across renders so scroll position and edits survive. */
const widgetElements = new Map<string, HTMLElement>();
const editingNotes = new Set<string>();
const notesDrafts = new Map<string, string>();
let micSession = 0;
let stopMic: (() => void) | undefined;

function send(command: Command): void {
  vb.command(command)
    .then((result) => {
      if (!result.ok) showToast(result.error);
    })
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : String(err)));
}

function render(): void {
  if (!snapshot) return;
  for (const pageId of widgetElements.keys()) {
    if (snapshot.browser.pages[pageId]) continue;
    widgetElements.delete(pageId);
    editingNotes.delete(pageId);
    notesDrafts.delete(pageId);
  }
  renderTopbar(snapshot);
  renderSidebar(snapshot);
  renderStage(snapshot.browser);
  scheduleSlotReport();
  if (pendingNotesFind) findInNotes(pendingNotesFind.pageId, pendingNotesFind.text);
}

// ---- Top bar ----

function renderTopbar({ browser, voice }: AppSnapshot): void {
  const page = focusedPage(browser);
  const browsing = page && isBrowsingPage(page) ? page : undefined;
  backButton.disabled = !browsing?.canGoBack;
  forwardButton.disabled = !browsing?.canGoForward;
  reloadButton.disabled = !browsing;
  if (document.activeElement !== omnibox) omnibox.value = browsing?.url ?? "";
  omnibox.classList.toggle("new-tab", omniboxMode === "new-tab");
  omnibox.placeholder = omniboxMode === "new-tab" ? "Open in a new tab: type a URL or search" : "Type a URL or search";
  const label = VOICE_LABELS[voice.state];
  voiceButton.dataset.state = voice.state;
  voiceButton.setAttribute("aria-label", label);
  // The latest status or question stays out of sight until hovered.
  voiceButton.title = `${voice.text ? `${label}: ${voice.text}` : label} (⌥Space)`;
  if (voiceStatus.textContent !== label) voiceStatus.textContent = label;
}

function setOmniboxMode(mode: "navigate" | "new-tab"): void {
  omniboxMode = mode;
  if (snapshot) renderTopbar(snapshot);
}

omniboxForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = omnibox.value.trim();
  if (!value || !snapshot) return;
  const page = focusedPage(snapshot.browser);
  if (omniboxMode === "new-tab" || !page || !isBrowsingPage(page)) send({ type: "page.open", url: value });
  else send({ type: "page.navigate", pageId: page.id, url: value });
  omnibox.blur();
});
omnibox.addEventListener("focus", () => omnibox.select());
omnibox.addEventListener("blur", () => setOmniboxMode("navigate"));
omnibox.addEventListener("keydown", (event) => {
  if (event.key === "Escape") omnibox.blur();
});
backButton.addEventListener("click", () => send({ type: "page.back" }));
voiceButton.addEventListener("click", () => send({ type: "voice.listen" }));
forwardButton.addEventListener("click", () => send({ type: "page.forward" }));
reloadButton.addEventListener("click", () => send({ type: "page.reload" }));

// ---- Sidebar ----

function renderSidebar({ browser, apiUrl }: AppSnapshot): void {
  const pinned = browser.groups.filter((g) => g.isPinned);
  const working = browser.groups.filter((g) => !g.isPinned);
  const newGroup = el("button", { class: "new-group", text: "+ New group" });
  newGroup.addEventListener("click", () => send({ type: "group.create" }));
  const footer = el("div", { class: "sidebar-footer" }, [
    el("div", { attrs: { id: "toast", role: "alert" } }),
    el("div", { text: `Agent API: ${apiUrl}` }),
  ]);
  const previousToast = document.getElementById("toast")?.textContent ?? "";
  sidebar.replaceChildren(
    groupSection("Pinned", pinned, browser),
    groupSection("Working on", working, browser, newGroup),
    footer,
  );
  const toast = document.getElementById("toast");
  if (toast) toast.textContent = previousToast;
}

function groupSection(title: string, groups: Group[], state: BrowserState, extra?: HTMLElement): HTMLElement {
  const list = el("ul", { class: "group-list" }, groups.map((g) => groupItem(g, state)));
  return el("section", { class: "sidebar-section" }, [el("h2", { text: title }), list, ...(extra ? [extra] : [])]);
}

function groupItem(group: Group, state: BrowserState): HTMLElement {
  const isFocused = group.id === state.focusedGroupId;
  const pageIds = pageIdsIn(group.root);
  const firstPage = pageIds[0] ? state.pages[pageIds[0]] : undefined;
  const nameButton = el("button", { class: "group-name", attrs: { "aria-current": String(isFocused) } }, [
    favicon(firstPage),
    el("span", { text: group.name || "New group" }),
    el("span", { class: "group-count", text: String(pageIds.length) }),
  ]);
  nameButton.addEventListener("click", () => send({ type: "group.focus", groupId: group.id }));

  const pinButton = iconButton(group.isPinned ? "★" : "☆", group.isPinned ? "Unpin group" : "Pin group", () =>
    send({ type: "group.pin", groupId: group.id, pinned: !group.isPinned }),
  );
  const actions = [pinButton];
  if (!group.isPinned) {
    const done = iconButton("✓", "Done: close this group", () => send({ type: "group.close", groupId: group.id }));
    done.classList.add("done-button");
    actions.push(done);
  }
  const row = el("div", { class: "group-row" }, [nameButton, el("div", { class: "group-actions" }, actions)]);
  const item = el("li", { class: `group${isFocused ? " is-focused" : ""}` }, [row]);
  if (isFocused && pageIds.length > 0) {
    const pages = pageIds.flatMap((id) => {
      const page = state.pages[id];
      if (!page) return [];
      const button = el("button", { class: `page-item${id === group.focusedPageId ? " is-focused" : ""}` }, [
        favicon(page),
        el("span", { text: page.name }),
      ]);
      button.addEventListener("click", () => send({ type: "page.focus", pageId: id }));
      return [el("li", {}, [button])];
    });
    item.append(el("ul", { class: "page-list" }, pages));
  }
  return item;
}

// ---- Stage: the focused group's layout tree ----

function renderStage(state: BrowserState): void {
  const group = focusedGroup(state);
  const restoreFocus = captureWidgetFocus();
  if (!group) {
    stage.replaceChildren(emptyMessage("No group open", "Pick a group on the left, or open something."));
  } else if (pageIdsIn(group.root).length === 0) {
    stage.replaceChildren(emptyMessage("This group is empty", "Type a URL above, or ask the assistant to open something."));
  } else {
    stage.replaceChildren(renderNode(group.root, group, state, "root"));
  }
  restoreFocus();
}

function renderNode(node: LayoutChild, group: Group, state: BrowserState, parent: "root" | "split" | "tabs"): HTMLElement {
  if (node.type === "page") {
    const page = state.pages[node.pageId];
    return page ? renderSlot(page, group, parent !== "tabs") : el("div");
  }
  if (node.type === "split") return renderSplit(node, group, state);
  return renderTabs(node, group, state);
}

function renderSplit(split: SplitLayout, group: Group, state: BrowserState): HTMLElement {
  const container = el("div", { class: "node split", attrs: { "data-direction": split.direction } });
  split.children.forEach((child, index) => {
    if (index > 0) {
      const divider = el("div", { class: "divider", attrs: { role: "separator", "aria-label": "Resize" } });
      divider.addEventListener("pointerdown", (event) => startDividerDrag(event, split, index - 1, container));
      container.append(divider);
    }
    const pane = el("div", { class: "pane" }, [renderNode(child, group, state, "split")]);
    pane.style.flex = `${split.sizes[index] ?? 1} 1 0px`;
    container.append(pane);
  });
  return container;
}

function renderTabs(tabs: TabsLayout, group: Group, state: BrowserState): HTMLElement {
  const strip = el(
    "div",
    { class: "tab-strip", attrs: { role: "tablist" } },
    tabs.children.map((child, index) => tabButton(child, index === tabs.activeIndex, group, state)),
  );
  const active = tabs.children[tabs.activeIndex];
  const body = el("div", { class: "tab-body" }, active ? [renderNode(active, group, state, "tabs")] : []);
  return el("div", { class: "node tabs" }, [strip, body]);
}

function tabButton(child: LayoutChild, isActive: boolean, group: Group, state: BrowserState): HTMLElement {
  const page = child.type === "page" ? state.pages[child.pageId] : undefined;
  const label = page ? page.name : child.type === "page" ? "" : child.name;
  const firstPageId = pageIdsIn(child)[0];
  const isFocused = firstPageId !== undefined && child.type === "page" && group.focusedPageId === firstPageId;
  const button = el(
    "div",
    {
      class: `tab${isActive ? " is-active" : ""}${isFocused ? " is-focused" : ""}`,
      attrs: { role: "tab", tabindex: "0", "aria-selected": String(isActive), title: label },
    },
    [favicon(page), el("span", { class: "tab-label", text: label }), ...loadingIndicator(page)],
  );
  if (page) button.append(closeButton(page));
  const focusTab = () => {
    if (firstPageId) send({ type: "page.focus", pageId: firstPageId });
  };
  button.addEventListener("click", focusTab);
  button.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") focusTab();
  });
  return button;
}

function renderSlot(page: Page, group: Group, shouldShowHeader: boolean): HTMLElement {
  const isFocused = group.focusedPageId === page.id;
  const slot = el("div", { class: `slot${isFocused ? " is-focused" : ""}` });
  if (shouldShowHeader) {
    const header = el("div", { class: "slot-header" }, [
      favicon(page),
      el("span", { class: "tab-label", text: page.name }),
      ...loadingIndicator(page),
      closeButton(page),
    ]);
    header.addEventListener("click", () => send({ type: "page.focus", pageId: page.id }));
    slot.append(header);
  }
  const isLoading = isBrowsingPage(page) && page.isLoading;
  const body = el("div", { class: `slot-body${isLoading ? " is-loading" : ""}` });
  if (isBrowsingPage(page)) {
    body.dataset.slot = page.id;
  } else {
    body.append(widgetElement(page));
    body.addEventListener("mousedown", () => {
      if (!isFocused) send({ type: "page.focus", pageId: page.id });
    });
  }
  slot.append(body);
  return slot;
}

function startDividerDrag(event: PointerEvent, split: SplitLayout, index: number, container: HTMLElement): void {
  const before = split.sizes[index];
  const after = split.sizes[index + 1];
  if (before === undefined || after === undefined) return;
  event.preventDefault();
  const divider = event.currentTarget as HTMLElement;
  divider.setPointerCapture(event.pointerId);
  divider.classList.add("is-dragging");
  vb.setViewsSuspended(true);
  const panes = [...container.children].filter((c): c is HTMLElement => c.classList.contains("pane"));
  const rect = container.getBoundingClientRect();
  const isRow = split.direction === "row";
  const total = isRow ? rect.width : rect.height;
  const start = isRow ? event.clientX : event.clientY;
  let sizes = split.sizes;

  const onMove = (move: PointerEvent) => {
    const delta = ((isRow ? move.clientX : move.clientY) - start) / total;
    const nextBefore = Math.min(Math.max(before + delta, MIN_PANE_FRACTION), before + after - MIN_PANE_FRACTION);
    sizes = split.sizes.map((size, i) => (i === index ? nextBefore : i === index + 1 ? before + after - nextBefore : size));
    panes.forEach((pane, i) => {
      pane.style.flex = `${sizes[i] ?? 1} 1 0px`;
    });
  };
  const onEnd = () => {
    divider.removeEventListener("pointermove", onMove);
    divider.classList.remove("is-dragging");
    vb.setViewsSuspended(false);
    send({ type: "layout.resize", layoutId: split.id, sizes });
    scheduleSlotReport();
  };
  divider.addEventListener("pointermove", onMove);
  divider.addEventListener("pointerup", onEnd, { once: true });
  divider.addEventListener("pointercancel", onEnd, { once: true });
}

// ---- Widgets ----

function widgetElement(page: WidgetPage): HTMLElement {
  const existing = widgetElements.get(page.id);
  const root = existing ?? el("div", { class: "widget" });
  if (!existing) widgetElements.set(page.id, root);
  if (page.widget === "notes") updateNotes(root, page);
  else updateTranscript(root, page);
  return root;
}

function updateNotes(root: HTMLElement, page: NotesPage): void {
  const isEditing = editingNotes.has(page.id);
  const key = `${isEditing}\u0000${page.text}`;
  if (root.dataset.key === key) return;
  root.dataset.key = key;
  const toggle = el("button", { text: isEditing ? "Save" : "Edit" });
  toggle.addEventListener("click", () => {
    if (isEditing) {
      send({ type: "notes.set", pageId: page.id, text: notesDrafts.get(page.id) ?? page.text });
      editingNotes.delete(page.id);
      notesDrafts.delete(page.id);
    } else {
      editingNotes.add(page.id);
    }
    updateNotes(root, page);
  });
  const toolbar = el("div", { class: "widget-toolbar" }, [toggle]);
  if (!isEditing) {
    root.replaceChildren(toolbar, renderNotesText(page.text));
    return;
  }
  const textarea = el("textarea", { class: "notes-edit", attrs: { "aria-label": `Edit ${page.name}` } });
  textarea.value = notesDrafts.get(page.id) ?? page.text;
  textarea.addEventListener("input", () => notesDrafts.set(page.id, textarea.value));
  root.replaceChildren(toolbar, textarea);
  textarea.focus();
}

/** A small Markdown subset: headings, bullet and numbered lists, paragraphs. */
function renderNotesText(text: string): HTMLElement {
  const view = el("div", { class: "notes-view" });
  let list: HTMLElement | undefined;
  for (const line of text.split("\n")) {
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const tag = bullet ? "ul" : "ol";
      if (list?.tagName.toLowerCase() !== tag) {
        list = el(tag);
        view.append(list);
      }
      list.append(el("li", { text: (bullet ?? numbered)?.[1] ?? "" }));
      continue;
    }
    list = undefined;
    if (heading) {
      const level = heading[1]?.length ?? 1;
      const tag = level === 1 ? "h1" : level === 2 ? "h2" : "h3";
      view.append(el(tag, { text: heading[2] ?? "" }));
    } else if (line.trim()) {
      view.append(el("p", { text: line }));
    }
  }
  return view;
}

function updateTranscript(root: HTMLElement, page: TranscriptPage): void {
  const existing = root.querySelector<HTMLElement>(".transcript");
  const list = existing ?? el("div", { class: "transcript", attrs: { "aria-live": "polite" } });
  if (!existing) root.replaceChildren(list);
  const renderedCount = Number(list.dataset.count ?? "0");
  if (page.lines.length === renderedCount && renderedCount > 0) return;
  const isAtBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  if (page.lines.length === 0) {
    list.replaceChildren(el("p", { class: "transcript-empty", text: "Waiting for the conversation…" }));
  } else {
    if (renderedCount === 0 || page.lines.length < renderedCount) list.replaceChildren();
    const start = page.lines.length < renderedCount ? 0 : renderedCount;
    for (const line of page.lines.slice(start)) {
      const speaker = line.speaker ? [el("span", { class: "transcript-speaker", text: `${line.speaker}:` })] : [];
      list.append(el("p", { class: "transcript-line" }, [...speaker, document.createTextNode(line.text)]));
    }
  }
  list.dataset.count = String(page.lines.length);
  if (isAtBottom) list.scrollTop = list.scrollHeight;
}

function findInNotes(pageId: string, text: string): void {
  const root = widgetElements.get(pageId);
  if (!root?.isConnected) {
    pendingNotesFind = { pageId, text };
    return;
  }
  pendingNotesFind = undefined;
  if (editingNotes.has(pageId)) return;
  const query = text.toLowerCase();
  const candidates = [...root.querySelectorAll<HTMLElement>("h1, h2, h3")];
  const target =
    candidates.find((h) => (h.textContent ?? "").toLowerCase().includes(query)) ??
    [...root.querySelectorAll<HTMLElement>("p, li")].find((n) => (n.textContent ?? "").toLowerCase().includes(query));
  if (!target) return;
  target.scrollIntoView({ block: "start", behavior: "smooth" });
  target.classList.add("is-highlighted");
  setTimeout(() => target.classList.remove("is-highlighted"), HIGHLIGHT_MS);
}

// ---- Voice ----

async function startMic(): Promise<void> {
  const session = micSession;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
  if (session !== micSession) return stopTracks();
  const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size === 0) return;
    event.data
      .arrayBuffer()
      .then((chunk) => vb.sendAudio(chunk))
      .catch((err: unknown) => showToast(`Microphone: ${err instanceof Error ? err.message : String(err)}`));
  });
  recorder.start(MIC_CHUNK_MS);
  stopMic = () => {
    recorder.stop();
    stopTracks();
  };
}

function setMic(isOn: boolean): void {
  voiceButton.setAttribute("aria-pressed", String(isOn));
  // A second recorder would keep the mic on after "off" and mix two audio streams into one transcription.
  micSession++;
  stopMic?.();
  stopMic = undefined;
  if (!isOn) return;
  startMic().catch((err: unknown) => {
    showToast(`Microphone: ${err instanceof Error ? err.message : String(err)}`);
    send({ type: "voice.listen", on: false });
  });
}

// ---- Shared bits ----

function scheduleSlotReport(): void {
  if (isSlotReportQueued) return;
  isSlotReportQueued = true;
  requestAnimationFrame(() => {
    isSlotReportQueued = false;
    const slots: Slot[] = [...document.querySelectorAll<HTMLElement>("[data-slot]")].map((node) => {
      const rect = node.getBoundingClientRect();
      return { pageId: node.dataset.slot ?? "", x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    });
    vb.reportSlots(slots.filter((slot) => slot.pageId));
  });
}

/** Re-attaching a widget blurs it; this puts the caret back. */
function captureWidgetFocus(): () => void {
  const active = document.activeElement;
  if (!(active instanceof HTMLTextAreaElement) || !stage.contains(active)) return () => undefined;
  const { selectionStart, selectionEnd } = active;
  return () => {
    if (!active.isConnected) return;
    active.focus();
    active.setSelectionRange(selectionStart, selectionEnd);
  };
}

function favicon(page: Page | undefined): HTMLElement {
  if (page && isBrowsingPage(page) && page.faviconUrl) {
    const img = el("img", { class: "favicon", attrs: { alt: "", src: page.faviconUrl } });
    img.addEventListener("error", () => img.replaceWith(el("span", { class: "favicon placeholder" })));
    return img;
  }
  if (page?.kind === "widget") return el("span", { class: "favicon", text: page.widget === "notes" ? "✎" : "❝" });
  return el("span", { class: "favicon placeholder" });
}

function loadingIndicator(page: Page | undefined): HTMLElement[] {
  return page && isBrowsingPage(page) && page.isLoading ? [el("span", { class: "spinner", attrs: { "aria-label": "Loading" } })] : [];
}

function closeButton(page: Page): HTMLElement {
  const button = el("button", { class: "close-x", text: "×", attrs: { "aria-label": `Close ${page.name}`, title: "Close (⌘W)" } });
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    send({ type: "page.close", pageId: page.id });
  });
  return button;
}

function iconButton(text: string, label: string, onClick: () => void): HTMLButtonElement {
  const button = el("button", { class: "icon-button", text, attrs: { "aria-label": label, title: label } });
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

function emptyMessage(title: string, body: string): HTMLElement {
  return el("div", { class: "empty" }, [el("h2", { text: title }), el("p", { text: body })]);
}

function showToast(message: string): void {
  console.warn(message);
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = message;
  setTimeout(() => {
    if (toast.textContent === message) toast.textContent = "";
  }, TOAST_MS);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: { class?: string; text?: string; attrs?: Record<string, string> } = {},
  children: Node[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing #${id} in index.html`);
  return node;
}

function handleUiEvent(event: UiEvent): void {
  switch (event.type) {
    case "omnibox":
      setOmniboxMode(event.mode);
      omnibox.focus();
      if (event.mode === "new-tab") omnibox.value = "";
      return;
    case "notes.find":
      findInNotes(event.pageId, event.text);
      return;
    case "mic":
      setMic(event.isOn);
      return;
    case "toast":
      showToast(event.message);
      return;
  }
}

new ResizeObserver(scheduleSlotReport).observe(stage);
vb.onSnapshot((next) => {
  snapshot = next;
  render();
});
vb.onUiEvent(handleUiEvent);
vb.ready();
