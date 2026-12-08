import { z } from "zod";
import { BROWSING_KINDS, SPLIT_DIRECTIONS, VOICE_STATES, WIDGET_TYPES } from "./model";

export const SPLIT_SIDES = ["left", "right", "top", "bottom"] as const;

const pageId = z.string().describe("Page id. Leave out to use the focused page.");

export const Placement = z
  .discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("tab"),
      groupId: z.string().optional().describe("Group to add the tab to. Defaults to the focused group."),
      layoutId: z.string().optional().describe("Tabs layout to add to. Defaults to the tabs holding the focused page."),
    }),
    z.strictObject({
      type: z.literal("split"),
      besidePageId: z.string().optional().describe("Page to split beside. Defaults to the focused page."),
      side: z.enum(SPLIT_SIDES),
    }),
    z.strictObject({
      type: z.literal("group"),
      name: z.string().optional(),
      pinned: z.boolean().optional().describe("Pinned groups survive restarts. Defaults to a dynamic group."),
    }),
  ])
  .describe("Where a page goes. Defaults to a new tab beside the focused page.");
export type Placement = z.infer<typeof Placement>;

const PageSpec = z.strictObject({
  url: z.string().min(1).describe("A URL, a bare domain or search words."),
  kind: z.enum(BROWSING_KINDS).optional(),
  name: z.string().optional(),
});
const WidgetSpec = z.strictObject({
  widget: z.enum(WIDGET_TYPES),
  name: z.string().optional(),
  text: z.string().optional().describe("Starting text for a notes widget. Markdown headings become jump targets."),
});
const SplitSpec = z.strictObject({
  split: z.enum(SPLIT_DIRECTIONS).describe("row puts children side by side, column stacks them."),
  get children() {
    return z.array(LayoutSpec).min(1);
  },
  sizes: z.array(z.number().positive()).optional().describe("Relative sizes, one per child."),
  name: z.string().optional(),
});
const TabsSpec = z.strictObject({
  get tabs() {
    return z.array(LayoutSpec).min(1);
  },
  active: z.number().int().min(0).optional(),
  name: z.string().optional(),
});
export const LayoutSpec = z
  .union([PageSpec, WidgetSpec, SplitSpec, TabsSpec])
  .describe("A page ({url}), a widget ({widget}), a split ({split, children}) or tabs ({tabs}). Nests freely.");
export type LayoutSpec = z.infer<typeof LayoutSpec>;

export const Command = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("group.create"),
      name: z.string().optional(),
      pinned: z.boolean().optional(),
      layout: LayoutSpec.optional(),
      focus: z.boolean().optional(),
    })
    .describe("Create a group, optionally with a whole layout of pages in one go (how a workflow sets up a meeting)."),
  z.strictObject({ type: z.literal("group.focus"), groupId: z.string() }).describe("Switch to a group."),
  z
    .strictObject({
      type: z.literal("group.close"),
      groupId: z.string().optional(),
      returnTo: z.string().optional().describe("Group to show next. Defaults to the most recently used group."),
    })
    .describe("Close a group because its task is done, and move to the next sensible group."),
  z
    .strictObject({ type: z.literal("group.pin"), groupId: z.string().optional(), pinned: z.boolean() })
    .describe("Pin a group so it survives restarts, or unpin it."),
  z
    .strictObject({
      type: z.literal("page.open"),
      url: z.string().min(1).describe("A URL, a bare domain or search words."),
      kind: z.enum(BROWSING_KINDS).optional(),
      name: z.string().optional(),
      placement: Placement.optional(),
      reuse: z
        .boolean()
        .optional()
        .describe("If the URL already has a page somewhere (such as Gmail in Daily emails), go there instead. Defaults to true."),
      focus: z.boolean().optional(),
    })
    .describe("Open a web page or document."),
  z
    .strictObject({
      type: z.literal("widget.open"),
      widget: z.enum(WIDGET_TYPES),
      text: z.string().optional(),
      name: z.string().optional(),
      placement: Placement.optional(),
      focus: z.boolean().optional(),
    })
    .describe("Open a widget page: notes or a live transcript."),
  z.strictObject({ type: z.literal("page.navigate"), pageId: pageId.optional(), url: z.string().min(1) }).describe("Load a URL or search in a page."),
  z.strictObject({ type: z.literal("page.back"), pageId: pageId.optional() }),
  z.strictObject({ type: z.literal("page.forward"), pageId: pageId.optional() }),
  z.strictObject({ type: z.literal("page.reload"), pageId: pageId.optional() }),
  z.strictObject({ type: z.literal("page.close"), pageId: pageId.optional() }).describe("Close a page. An emptied dynamic group closes too."),
  z.strictObject({ type: z.literal("page.focus"), pageId: z.string() }).describe("Show and focus a page, switching group and tab as needed."),
  z.strictObject({ type: z.literal("page.move"), pageId: pageId.optional(), placement: Placement }).describe("Move a page to a new tab, split or group."),
  z.strictObject({ type: z.literal("page.zoom"), pageId: pageId.optional(), zoom: z.enum(["in", "out", "reset"]) }),
  z
    .strictObject({ type: z.literal("layout.resize"), layoutId: z.string(), sizes: z.array(z.number().positive()).min(2) })
    .describe("Set the relative sizes of a split's children."),
  z
    .strictObject({ type: z.literal("rename"), id: z.string(), name: z.string().min(1) })
    .describe("Name a group, layout or page. Used by the naming model after major actions."),
  z
    .strictObject({
      type: z.literal("page.snapshot"),
      pageId: pageId.optional(),
      includeHtml: z.boolean().optional(),
      maxTextChars: z.number().int().positive().optional(),
    })
    .describe("Read a page: its text, headings and interactive elements, each with a ref to click or type into."),
  z
    .strictObject({ type: z.literal("page.screenshot"), pageId: pageId.optional(), maxWidth: z.number().int().positive().optional() })
    .describe("Capture a visible page as a base64 PNG."),
  z
    .strictObject({ type: z.literal("window.screenshot"), maxWidth: z.number().int().positive().optional() })
    .describe("Capture what the user sees: the whole window, sidebar and every visible page, as a base64 PNG."),
  z
    .strictObject({
      type: z.literal("page.click"),
      pageId: pageId.optional(),
      ref: z.string().optional().describe("Element ref from the latest snapshot."),
      x: z.number().optional(),
      y: z.number().optional(),
    })
    .refine((c) => c.ref !== undefined || (c.x !== undefined && c.y !== undefined), "Give a ref, or both x and y")
    .describe("Click an element by ref, or a point in page coordinates."),
  z
    .strictObject({
      type: z.literal("page.type"),
      pageId: pageId.optional(),
      ref: z.string().optional().describe("Element to type into. Defaults to whatever has focus."),
      text: z.string(),
      clear: z.boolean().optional().describe("Replace the field's current text."),
      submit: z.boolean().optional().describe("Press Enter afterwards."),
    })
    .describe("Type text into a page."),
  z
    .strictObject({
      type: z.literal("page.key"),
      pageId: pageId.optional(),
      key: z.string().describe("Enter, Tab, Escape, Backspace, ArrowUp, ArrowDown, PageDown, a single character, ..."),
      modifiers: z.array(z.enum(["shift", "control", "alt", "meta"])).optional(),
    })
    .describe("Press a key in a page."),
  z
    .strictObject({
      type: z.literal("page.scroll"),
      pageId: pageId.optional(),
      ref: z.string().optional().describe("Scroll this element into view."),
      direction: z.enum(["up", "down"]).optional(),
      amount: z.number().positive().optional().describe("Pixels. Defaults to most of a screen."),
    })
    .describe("Scroll a page, or bring an element into view."),
  z
    .strictObject({ type: z.literal("page.find"), pageId: pageId.optional(), text: z.string().min(1) })
    .describe("Show the user the part of a page about something, such as a heading or section. Focuses the page."),
  z
    .strictObject({ type: z.literal("page.evaluate"), pageId: pageId.optional(), expression: z.string().min(1) })
    .describe("Run JavaScript in a page and return the result."),
  z
    .strictObject({ type: z.literal("notes.set"), pageId: z.string(), text: z.string() })
    .describe("Replace the text of a notes widget."),
  z
    .strictObject({ type: z.literal("transcript.append"), pageId: z.string(), text: z.string().min(1), speaker: z.string().optional() })
    .describe("Add a line to a live transcript widget."),
  z
    .strictObject({ type: z.literal("voice.status"), state: z.enum(VOICE_STATES), text: z.string().optional() })
    .describe("Show what the voice side is doing in the browser's status pill."),
  z
    .strictObject({
      type: z.literal("voice.listen"),
      on: z.boolean().optional().describe("Leave out to toggle."),
    })
    .describe("Start or stop listening to the microphone."),
  z
    .strictObject({ type: z.literal("agent.ask"), text: z.string().min(1) })
    .describe("Ask the built-in assistant to do something, as if the user had said it. Returns its reply and the steps it took."),
]);
export type Command = z.infer<typeof Command>;
export type CommandType = Command["type"];
