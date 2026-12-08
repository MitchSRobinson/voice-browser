import type { NativeImage, WebContents } from "electron";

/**
 * Agent-facing page interaction. In-page functions are serialised with
 * toString(), so each must be self-contained: no imports, no outer helpers.
 */

const SCRIPT_TIMEOUT_MS = 10_000;
const DEFAULT_TEXT_CHARS = 20_000;
const MAX_HTML_CHARS = 500_000;
const MAX_ELEMENTS = 400;
const NATIVE_FIND_HIGHLIGHT_MS = 2_000;
const CAPTURE_RETRY_DELAY_MS = 250;

export type SnapshotElement = { ref: string; role: string; name: string; isInViewport: boolean; href?: string; value?: string };
export type PageSnapshot = {
  url: string;
  title: string;
  headings: Array<{ level: number; text: string }>;
  elements: SnapshotElement[];
  text: string;
  html?: string;
};

export async function snapshot(
  webContents: WebContents,
  options: { includeHtml: boolean; maxTextChars: number | undefined },
): Promise<PageSnapshot> {
  const args = {
    includeHtml: options.includeHtml,
    maxTextChars: options.maxTextChars ?? DEFAULT_TEXT_CHARS,
    maxHtmlChars: MAX_HTML_CHARS,
    maxElements: MAX_ELEMENTS,
  };
  return runInPage<PageSnapshot>(webContents, snapshotInPage, args);
}

export async function click(webContents: WebContents, target: { ref: string } | { x: number; y: number }): Promise<void> {
  const point = "ref" in target ? await pointForRef(webContents, target.ref, false) : target;
  const zoom = webContents.getZoomFactor();
  const x = Math.round(point.x * zoom);
  const y = Math.round(point.y * zoom);
  webContents.sendInputEvent({ type: "mouseMove", x, y });
  webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
}

export async function typeText(
  webContents: WebContents,
  options: { ref: string | undefined; text: string; shouldClear: boolean; shouldSubmit: boolean },
): Promise<void> {
  if (options.ref) await pointForRef(webContents, options.ref, true, options.shouldClear);
  await webContents.insertText(options.text);
  if (options.shouldSubmit) pressKey(webContents, "Enter", []);
}

const KEY_CODES: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Esc: "Escape",
  " ": "Space",
};

type Modifier = "shift" | "control" | "alt" | "meta";

export function pressKey(webContents: WebContents, key: string, modifiers: Modifier[]): void {
  const keyCode = KEY_CODES[key] ?? key;
  webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  const char = keyCode === "Enter" || keyCode === "Return" ? "\r" : key.length === 1 ? key : undefined;
  if (char && modifiers.every((m) => m === "shift")) webContents.sendInputEvent({ type: "char", keyCode: char, modifiers });
  webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
}

/** Amounts this big mean "all the way" to the top or bottom. */
export const ALL_THE_WAY_PX = 100_000;

export async function scroll(
  webContents: WebContents,
  options: { ref: string | undefined; direction: "up" | "down"; amount: number | undefined },
): Promise<void> {
  if (options.ref) {
    await pointForRef(webContents, options.ref, false);
    return;
  }
  if ((options.amount ?? 0) >= ALL_THE_WAY_PX) {
    // A wheel event only moves a screen or so, so jump: the page itself and its biggest scrolling panel (Gmail, Slack).
    await webContents.executeJavaScript(`(() => {
      const toEnd = ${options.direction === "down"};
      const panels = [document.scrollingElement, ...document.querySelectorAll("*")].filter(
        (el) => el && el.scrollHeight > el.clientHeight + 50 && (el === document.scrollingElement || /auto|scroll/.test(getComputedStyle(el).overflowY)));
      const biggest = panels.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth).slice(0, 2);
      for (const el of biggest) el.scrollTo({ top: toEnd ? el.scrollHeight : 0 });
    })()`);
    return;
  }
  const viewport = await runInPage<{ width: number; height: number }>(webContents, viewportInPage, {});
  const zoom = webContents.getZoomFactor();
  const amount = options.amount ?? Math.round(viewport.height * 0.8);
  const x = Math.round((viewport.width / 2) * zoom);
  const y = Math.round((viewport.height / 2) * zoom);
  webContents.sendInputEvent({ type: "mouseMove", x, y });
  // Chromium wheel events use positive deltaY to scroll up.
  webContents.sendInputEvent({ type: "mouseWheel", x, y, deltaX: 0, deltaY: options.direction === "down" ? -amount : amount });
}

/** Jumps to the heading or text that best matches, and briefly highlights it. */
export async function find(
  webContents: WebContents,
  text: string,
): Promise<{ isFound: boolean; match?: string; matchCount?: number }> {
  const inDom = await runInPage<{ isFound: boolean; match?: string }>(webContents, findInPage, { text });
  return inDom.isFound ? inDom : findNatively(webContents, text);
}

/** The PDF viewer keeps its text out of the page DOM; Chromium's own find can still see and highlight it. */
async function findNatively(webContents: WebContents, text: string): Promise<{ isFound: boolean; matchCount: number }> {
  let onFound: ((event: Electron.Event, result: Electron.Result) => void) | undefined;
  const matchCount = new Promise<number>((resolve) => {
    onFound = (_event, result) => {
      if (result.finalUpdate) resolve(result.matches);
    };
    webContents.on("found-in-page", onFound);
    webContents.findInPage(text);
  });
  try {
    const count = await withTimeout(matchCount, `find "${text}" in ${webContents.getURL()}`);
    setTimeout(() => webContents.stopFindInPage("keepSelection"), NATIVE_FIND_HIGHLIGHT_MS);
    return { isFound: count > 0, matchCount: count };
  } finally {
    if (onFound) webContents.off("found-in-page", onFound);
  }
}

export async function evaluate(webContents: WebContents, expression: string): Promise<unknown> {
  return withTimeout(webContents.executeJavaScript(expression, true), `evaluate in ${webContents.getURL()}`);
}

export async function screenshot(
  webContents: WebContents,
  maxWidth: number | undefined,
): Promise<{ mimeType: "image/png"; base64: string; width: number; height: number }> {
  const captured = await capture(webContents);
  if (captured.isEmpty()) throw new Error("The page is not on screen, so it can't be captured. Focus it first.");
  return encodePng(captured, maxWidth);
}

/** Chromium can't copy a view's surface while it's being resized, which happens right after a layout change. */
export async function capture(webContents: WebContents): Promise<NativeImage> {
  return webContents.capturePage().catch(async () => {
    await new Promise((resolve) => setTimeout(resolve, CAPTURE_RETRY_DELAY_MS));
    return webContents.capturePage().catch((err: unknown) => {
      throw new Error(`Couldn't capture ${webContents.getURL()}`, { cause: err });
    });
  });
}

export function encodePng(
  captured: NativeImage,
  maxWidth: number | undefined,
): { mimeType: "image/png"; base64: string; width: number; height: number } {
  const image = maxWidth && captured.getSize().width > maxWidth ? captured.resize({ width: maxWidth }) : captured;
  const { width, height } = image.getSize();
  return { mimeType: "image/png", base64: image.toPNG().toString("base64"), width, height };
}

async function pointForRef(webContents: WebContents, ref: string, shouldFocus: boolean, shouldSelect = false) {
  const point = await runInPage<{ x: number; y: number } | null>(webContents, locateInPage, { ref, shouldFocus, shouldSelect });
  if (!point) throw new Error(`No element with ref ${ref}. Take a fresh snapshot; refs change when the page does.`);
  return point;
}

async function runInPage<T>(webContents: WebContents, fn: (args: never) => unknown, args: object): Promise<T> {
  const source = `(${fn.toString()})(${JSON.stringify(args)})`;
  const result: T = await withTimeout(webContents.executeJavaScript(source, true), `${fn.name} in ${webContents.getURL()}`);
  return result;
}

async function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${SCRIPT_TIMEOUT_MS}ms: ${label}`)), SCRIPT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- In-page functions: these run inside the web page, not in Node. ----

function snapshotInPage(args: { includeHtml: boolean; maxTextChars: number; maxHtmlChars: number; maxElements: number }) {
  const selector = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "textarea",
    "select",
    "summary",
    "[contenteditable='']",
    "[contenteditable='true']",
    "[role=button]",
    "[role=link]",
    "[role=tab]",
    "[role=menuitem]",
    "[role=option]",
    "[role=checkbox]",
    "[role=radio]",
    "[role=switch]",
    "[role=textbox]",
    "[role=combobox]",
    "[role=searchbox]",
    "[role=row]",
  ].join(",");
  const implicitRole = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el as HTMLInputElement).type;
      if (type === "checkbox" || type === "radio") return type;
      if (type === "submit" || type === "button") return "button";
      return "textbox";
    }
    if (el.getAttribute("contenteditable") !== null) return "textbox";
    return tag;
  };
  const clean = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 120);

  for (const el of document.querySelectorAll("[data-vb-ref]")) el.removeAttribute("data-vb-ref");
  const elements: Array<Record<string, unknown>> = [];
  for (const el of document.querySelectorAll(selector)) {
    if (elements.length >= args.maxElements) break;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") continue;
    const ref = `e${elements.length + 1}`;
    el.setAttribute("data-vb-ref", ref);
    const html = el as HTMLInputElement;
    const name = clean(
      el.getAttribute("aria-label") ||
        el.getAttribute("title") ||
        (el as HTMLElement).innerText ||
        html.placeholder ||
        el.getAttribute("alt") ||
        el.getAttribute("name"),
    );
    elements.push({
      ref,
      role: el.getAttribute("role") || implicitRole(el),
      name,
      isInViewport: rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth,
      ...(el instanceof HTMLAnchorElement ? { href: el.href } : {}),
      ...(typeof html.value === "string" && html.value ? { value: html.value.slice(0, 200) } : {}),
    });
  }
  const headings = [...document.querySelectorAll("h1,h2,h3,h4,[role=heading]")].slice(0, 80).map((h) => ({
    level: Number(h.getAttribute("aria-level") || h.tagName.slice(1)) || 2,
    text: clean((h as HTMLElement).innerText),
  }));
  return {
    url: location.href,
    title: document.title,
    headings: headings.filter((h) => h.text),
    elements,
    text: (document.body?.innerText ?? "").slice(0, args.maxTextChars),
    ...(args.includeHtml ? { html: document.documentElement.outerHTML.slice(0, args.maxHtmlChars) } : {}),
  };
}

function locateInPage(args: { ref: string; shouldFocus: boolean; shouldSelect: boolean }) {
  const el = document.querySelector(`[data-vb-ref="${CSS.escape(args.ref)}"]`) as HTMLElement | null;
  if (!el) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  if (args.shouldFocus) el.focus();
  if (args.shouldSelect) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
    else {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function viewportInPage() {
  return { width: innerWidth, height: innerHeight };
}

function findInPage(args: { text: string }) {
  const query = args.text.toLowerCase();
  const textOf = (el: Element) => ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim();
  const headings = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")];
  let target: Element | undefined = headings.find((h) => textOf(h).toLowerCase().includes(query));
  if (!target) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if ((node.textContent ?? "").toLowerCase().includes(query) && node.parentElement?.offsetParent !== null) {
        target = node.parentElement ?? undefined;
        break;
      }
    }
  }
  if (!target) return { isFound: false };
  const el = target as HTMLElement;
  el.scrollIntoView({ block: "start", behavior: "smooth" });
  const previous = el.style.outline;
  el.style.outline = "3px solid #f59e0b";
  setTimeout(() => {
    el.style.outline = previous;
  }, 2000);
  return { isFound: true, match: textOf(el).slice(0, 200) };
}
