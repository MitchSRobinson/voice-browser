import { z } from "zod";
import { type BrowserState, isBrowsingPage, type LayoutChild, type Page } from "../../shared/model";
import { Command, type Placement } from "../../shared/schemas";

/**
 * System 1: a fast decision before the assistant (System 2). Jev, TypeSafe's "System One"
 * decision model on OpenRouter, answers a few multiple-choice questions about the spoken request
 * in one call (~0.2 s). When it is sure the request is one plain browser command, that command
 * runs directly. Anything else (searching, reading, writing, several steps, unsure) is deferred
 * and the request goes to the assistant unchanged.
 */

const DECISIONS_URL = "https://openrouter.ai/api/v1/systemone";
const REQUEST_TIMEOUT_MS = 3_000;
/** Below this, Jev's pick of action isn't trusted. */
const MIN_CONFIDENCE = 0.6;
/** Above this chance that the request needs reasoning, it goes to System 2. */
const MAX_NEEDS_REASONING = 0.5;
const DEFER = "defer";

const ACTIONS = {
  "page.open": "Open a website, app or search in the browser (open X, bring up X, put X on the left, new tab, google X)",
  "page.back": "Go back to the previous page",
  "page.forward": "Go forward a page",
  "page.close": "Close the current page or tab (close that, close this)",
  "page.reload": "Reload or refresh the page",
  "page.scroll": "Scroll the page up or down",
  "page.zoom": "Zoom in or out, make text bigger or smaller",
  "page.key": "Press a key such as Enter, Escape or Tab",
  "page.find": "Show or jump to a section or heading of the current page (show me the pricing section)",
  "page.move": "Move the current page to another side or a new tab",
  "page.focus": "Focus or switch to a page that is already open",
  "group.focus": "Switch to an existing group, such as emails, calendar or Slack",
  "group.pin": "Pin the current group so it is kept",
  "group.close": "Close the whole current group because the task is done",
  rename: "Rename the current group",
  "widget.open": "Open a notes or live transcript widget",
  ignore:
    "Not a request to the browser: chit-chat, talking to someone else in the room, filler such as sorry, okay or hmm, or half a sentence",
  [DEFER]:
    "Defer to System 2. Anything else: needs searching, reading, writing, replying, booking, several steps, a question, answering yes or no, or is unclear",
} as const;
type Action = keyof typeof ACTIONS;
const ALL_THE_WAY_PX = 100_000;
const TO_TOP = /\b(top|all the way up|beginning)\b/;
const TO_BOTTOM = /\b(bottom|all the way down|end of the page)\b/;
const IN_PAGE_TARGET = /\b(tab|group)\b/;
const IN_PAGE = /\b(article|link|result|story|stories|video|button|post|first|second|third|last)\b/;
const GO_THERE: ReadonlySet<string> = new Set(["page.open", "group.focus", "page.focus"]);

const SIDES = {
  left: "on the left side",
  right: "on the right side or next to it",
  top: "above",
  bottom: "below or underneath",
  new_tab: "in a new tab",
  current: "no place is mentioned",
} as const;
const DIRECTIONS = {
  up: "scroll up",
  down: "scroll down or lower",
  in: "zoom in or bigger",
  out: "zoom out or smaller",
  none: "not about scrolling or zooming",
} as const;
/** Apps the user is likely to name, with the address to open. */
const APPS: Record<string, { label: string; url: string }> = {
  gmail: { label: "gmail, email, inbox", url: "mail.google.com" },
  calendar: { label: "calendar", url: "calendar.google.com" },
  slack: { label: "slack", url: "app.slack.com" },
  notion: { label: "notion", url: "notion.so" },
  google_meet: { label: "google meet, the meeting", url: "meet.google.com" },
  google_docs: { label: "google docs", url: "docs.google.com" },
  youtube: { label: "youtube", url: "youtube.com" },
  github: { label: "github", url: "github.com" },
  linear: { label: "linear", url: "linear.app" },
  figma: { label: "figma", url: "figma.com" },
  bbc_news: { label: "bbc news", url: "bbc.co.uk/news" },
};
const KEYS: Record<string, string> = { enter: "Enter", return: "Enter", escape: "Escape", tab: "Tab", space: " ", backspace: "Backspace" };

const Answers = z.object({
  answers: z.object({
    action: z.object({ choice: z.string(), confidence: z.number(), probabilities: z.record(z.string(), z.number()).optional() }),
    side: z.object({ choice: z.string() }),
    target: z.object({ choice: z.string() }),
    direction: z.object({ choice: z.string() }),
    needs_reasoning: z.object({ noul: z.number() }),
  }),
});
export type JevAnswers = z.infer<typeof Answers>["answers"];

export type System1Decision = {
  /** Commands to run now. Empty means deferred to System 2. */
  commands: Command[];
  /** Why it deferred, for the log. */
  reason?: string;
  /** Not meant for the browser at all (chatter, filler): do nothing. */
  ignore?: boolean;
  action: string;
  confidence: number;
  needsReasoning: number;
  ms: number;
};
export type System1 = (text: string, state: BrowserState, signal?: AbortSignal) => Promise<System1Decision>;

/** Places Jev can pick as the target: known apps, plus every group and page that's open now. */
export type Targets = Record<string, { label: string; groupId?: string; pageId?: string; url?: string }>;

const GENERIC_WORDS = new Set(["the", "and", "page", "group", "news", "home", "new", "tab", "google", "app", "website"]);
const SPOKEN_NAMES: Record<string, RegExp> = {
  "mail.google.com": /\b(g ?mail|e-?mails?|inbox|mail)\b/,
  "bbc.co.uk/news": /\bbbc\b/,
  "meet.google.com": /\bmeet(ing)?\b/,
  "docs.google.com": /\bdocs?\b/,
};

/** Whether the user's words actually name this target. */
export function isNamed(target: Targets[string], lower: string): boolean {
  const spoken = target.url ? SPOKEN_NAMES[target.url] : undefined;
  if (spoken) return spoken.test(lower);
  const words = (target.label.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !GENERIC_WORDS.has(w));
  return words.some((w) => new RegExp(`\\b${w}`).test(lower));
}

export function buildTargets(state: BrowserState): Targets {
  const targets: Targets = Object.fromEntries(Object.entries(APPS).map(([key, app]) => [key, { label: app.label, url: app.url }]));
  state.groups.forEach((group, i) => {
    targets[`group_${i + 1}`] = { label: `the "${group.name}" group`, groupId: group.id };
  });
  Object.values(state.pages).forEach((page, i) => {
    targets[`page_${i + 1}`] = { label: `the "${page.name}" page`, pageId: page.id };
  });
  targets.other = { label: "something else, or nothing named" };
  return targets;
}

export function createJev(options: { apiKey: string; model: string; fetchImpl?: typeof fetch }): System1 {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (text, state, signal) => {
    const startedMs = performance.now();
    const parts = splitCommands(text);
    const decisions = await Promise.all(
      parts.map(async (part) => {
        const targets = buildTargets(state);
        const answers = await askJev(fetchImpl, options, part, state, targets, signal);
        return decideFromAnswers(answers, part, state, targets);
      }),
    );
    const ms = Math.round(performance.now() - startedMs);
    // Filler around a request ("um, and open slack") doesn't count; only all-chatter is ignored.
    const meant = decisions.filter((d) => !d.ignore);
    if (!meant.length) return { ...decisions[0]!, ms };
    const deferred = meant.find((d) => d.commands.length === 0);
    if (deferred) return { ...deferred, commands: [], ms };
    return { ...meant[0]!, action: meant.map((d) => d.action).join(" + "), commands: meant.flatMap((d) => d.commands), ms };
  };
}

async function askJev(
  fetchImpl: typeof fetch,
  options: { apiKey: string; model: string },
  text: string,
  state: BrowserState,
  targets: Targets,
  signal: AbortSignal | undefined,
): Promise<JevAnswers> {
  const choice = (instructions: string, criteria: Record<string, string>) => ({ type: "choice", instructions, criteria });
  const body = {
    model: options.model,
    state: { spoken_command: text, browser: outline(state) },
    questions: {
      action: choice("Which single browser action does the spoken command ask for?", ACTIONS),
      side: choice("Where does the command want the page to go?", SIDES),
      target: choice(
        "Which app, site, group or open page is the command about?",
        Object.fromEntries(Object.entries(targets).map(([key, t]) => [key, t.label])),
      ),
      direction: choice("Which way should the page scroll or zoom?", DIRECTIONS),
      needs_reasoning: {
        type: "noul",
        instructions:
          "Does this need more than browser controls: searching inside a site, reading a page, writing text, or answering a question? Opening, switching to or arranging apps and pages, closing, scrolling, zooming, pinning and renaming are just browser controls.",
      },
    },
  };
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetchImpl(DECISIONS_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json", "X-Title": "Voice Browser" },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const json: unknown = await response.json();
  if (!response.ok) throw new Error(`Jev returned ${response.status}: ${JSON.stringify(json).slice(0, 300)}`);
  const parsed = Answers.safeParse(json);
  if (!parsed.success) throw new Error(`Unexpected Jev response: ${JSON.stringify(json).slice(0, 300)}`);
  return parsed.data.answers;
}

/** Turns Jev's answers into commands, or defers when anything needed is missing. Pure, so it's unit tested. */
export function decideFromAnswers(answers: JevAnswers, text: string, state: BrowserState, targets: Targets): Omit<System1Decision, "ms"> {
  const action = answers.action.choice as Action;
  const base = { action, confidence: answers.action.confidence, needsReasoning: answers.needs_reasoning.noul };
  const defer = (reason: string) => ({ ...base, commands: [], reason });
  if (action === DEFER) return defer("Jev chose defer");
  if (action === "ignore") return base.confidence >= MIN_CONFIDENCE ? { ...defer("chatter"), ignore: true } : defer("unsure if chatter");
  if (!(action in ACTIONS)) return defer(`unknown action ${action}`);
  // "Open my inbox" splits Jev between opening, switching group and focusing a page. They all mean "go there",
  // and the target decides which command runs, so their combined confidence counts.
  if (GO_THERE.has(action)) {
    const together = [...GO_THERE].reduce((sum, a) => sum + (answers.action.probabilities?.[a] ?? 0), 0);
    base.confidence = Math.max(base.confidence, together);
  }
  if (base.confidence < MIN_CONFIDENCE) return defer(`low confidence ${base.confidence.toFixed(2)}`);
  if (base.needsReasoning > MAX_NEEDS_REASONING) return defer(`needs reasoning ${base.needsReasoning.toFixed(2)}`);

  const lower = text.toLowerCase();
  const chosen = targets[answers.target.choice];
  // Jev sometimes picks a target the user never named ("go to news and events" → BBC News). Only trust one that was said.
  const target = chosen && (answers.target.choice === "other" || isNamed(chosen, lower)) ? chosen : undefined;
  const side = answers.side.choice;
  const placement: Placement | undefined =
    side === "left" || side === "right" || side === "top" || side === "bottom"
      ? { type: "split", side }
      : side === "new_tab"
        ? { type: "tab" }
        : undefined;
  const direction = answers.direction.choice;
  const focusedGroup = state.groups.find((g) => g.id === state.focusedGroupId);

  const command = ((): unknown => {
    switch (action) {
      case "page.open": {
        // Something inside the page ("the article about…", "the first result") needs System 2 to find and click it.
        if (IN_PAGE.test(lower)) return undefined;
        if (target?.pageId) return { type: "page.focus", pageId: target.pageId };
        if (target?.groupId) return { type: "group.focus", groupId: target.groupId };
        // Only a site we know or an address actually spoken. Never the user's sentence as a search: that's for System 2.
        const url = target?.url ?? (answers.target.choice === "other" ? spokenAddress(text) : undefined);
        if (!url) return undefined;
        return { type: "page.open", url, ...(placement ? { placement } : {}) };
      }
      case "group.focus": {
        if (IN_PAGE.test(lower) && !IN_PAGE_TARGET.test(lower)) return undefined;
        const groupId = target?.groupId ?? (target?.url ? groupShowing(state, target.url) : undefined);
        return groupId ? { type: "group.focus", groupId } : target?.url ? { type: "page.open", url: target.url } : undefined;
      }
      case "page.focus": {
        if (IN_PAGE.test(lower) && !IN_PAGE_TARGET.test(lower)) return undefined;
        const pageId = target?.pageId ?? (target?.url ? pageShowing(state, target.url) : undefined);
        return pageId ? { type: "page.focus", pageId } : undefined;
      }
      case "page.move":
        return placement ? { type: "page.move", placement } : undefined;
      case "page.scroll":
        if (TO_TOP.test(lower)) return { type: "page.scroll", direction: "up", amount: ALL_THE_WAY_PX };
        if (TO_BOTTOM.test(lower)) return { type: "page.scroll", direction: "down", amount: ALL_THE_WAY_PX };
        // "Scroll" alone is often half-heard ("scroll … up"): wait for the direction.
        if (!/\b(up|down|lower|higher|further|more|back)\b/.test(lower)) return undefined;
        return direction === "up" || direction === "down" ? { type: "page.scroll", direction } : { type: "page.scroll", direction: "down" };
      case "page.zoom":
        return { type: "page.zoom", zoom: direction === "out" ? "out" : "in" };
      case "page.key": {
        const key = Object.keys(KEYS).find((name) => new RegExp(`\\b${name}\\b`).test(lower));
        return key ? { type: "page.key", key: KEYS[key] } : undefined;
      }
      case "page.find": {
        const match = /(?:show me|jump to|find|go to|scroll to|about)\s+(?:the\s+)?(?:part about\s+)?(.+?)(?:\s+section)?$/.exec(lower);
        return match?.[1] ? { type: "page.find", text: match[1] } : undefined;
      }
      case "group.pin":
        return { type: "group.pin", pinned: true };
      case "group.close":
        return { type: "group.close" };
      case "rename": {
        const name = /\b(?:to|as)\s+(.+)$/.exec(text)?.[1]?.trim();
        return name && focusedGroup ? { type: "rename", id: focusedGroup.id, name } : undefined;
      }
      case "widget.open":
        return { type: "widget.open", widget: lower.includes("transcript") ? "transcript" : "notes", ...(placement ? { placement } : {}) };
      case "page.back":
      case "page.forward":
      case "page.close":
      case "page.reload":
        return { type: action };
    }
  })();
  if (command === undefined) return defer(`couldn't fill in ${action}`);
  const parsed = Command.safeParse(command);
  if (!parsed.success) return defer(`invalid ${action}`);
  return { ...base, commands: [parsed.data] };
}

/** "open gmail and slack" becomes two requests, the verb carried over. */
export function splitCommands(text: string): string[] {
  // "open a new tab and go to the BBC website" is one request: open the BBC in a new tab.
  const newTab = /^\s*(?:open\s+)?(?:a\s+)?new tab,?\s+(?:and\s+)?(?:go (?:on|to)|open)\s+(.+?)[.!]?$/i.exec(text);
  if (newTab?.[1]) return [`open ${newTab[1]} in a new tab`];
  const parts = text.trim().split(/\s+(?:and then|and|then)\s+/i).filter(Boolean);
  if (parts.length < 2) return [text.trim()];
  const verb = /^\s*(\w+)/.exec(parts[0]!)?.[1];
  return parts.map((part, i) =>
    i === 0 || !verb || /^\s*(open|close|go|put|show|move|scroll|pin|switch|take|zoom|reload)\b/i.test(part) ? part : `${verb} ${part}`,
  );
}

/** A web address said out loud, such as "nasa.gov" or "bbc dot co dot uk". One short request only. */
export function spokenAddress(text: string): string | undefined {
  const sentences = text.split(/[.?!]\s+(?=\S)/).filter((part) => part.trim());
  if (sentences.length > 1 || text.includes("?")) return undefined;
  const spoken = text.toLowerCase().replace(/\s+dot\s+/g, ".");
  return /\b((?:[a-z0-9-]+\.)+(?:com|org|net|gov|io|ai|app|dev|co|uk|edu|news|tv|me))(\/\S*)?\b/.exec(spoken)?.[0];
}

/** A short outline of the browser: group and page names only. Jev decides better without URLs and ids. */
function outline(state: BrowserState): string {
  const pagesIn = (child: LayoutChild): string[] =>
    child.type === "page" ? [state.pages[child.pageId]?.name ?? ""] : child.children.flatMap(pagesIn);
  const groups = state.groups.map((group) => {
    const flags = [group.isPinned ? "pinned" : "", group.id === state.focusedGroupId ? "on screen" : ""].filter(Boolean).join(", ");
    return `${group.name}${flags ? ` (${flags})` : ""}: ${pagesIn(group.root).filter(Boolean).join(", ")}`;
  });
  return groups.length ? `Groups: ${groups.join("; ")}` : "No groups open.";
}

function pageShowing(state: BrowserState, url: string): string | undefined {
  return Object.values(state.pages).find((page: Page) => isBrowsingPage(page) && page.url.includes(url.split("/")[0]!))?.id;
}

function groupShowing(state: BrowserState, url: string): string | undefined {
  const pageId = pageShowing(state, url);
  if (!pageId) return undefined;
  const contains = (child: LayoutChild): boolean =>
    child.type === "page" ? child.pageId === pageId : child.children.some(contains);
  return state.groups.find((group) => contains(group.root))?.id;
}
