import { z } from "zod";
import type { Command } from "../../shared/schemas";
import type { Chat, ChatMessage, ContentPart, ToolCall } from "./openrouter";
import { IGNORE_REPLY, SYSTEM_PROMPT } from "./prompt";
import type { ToolCatalog } from "./tools";

const MAX_STEPS = 12;
const MAX_TOOL_RESULT_CHARS = 12_000;
/** Earlier turns keep a short trace of what was done, not whole page snapshots. */
const HISTORY_TOOL_RESULT_CHARS = 300;
const MAX_HISTORY_TURNS = 6;
/** After a pause this long, a new request starts a fresh conversation. */
const CONVERSATION_TTL_MS = 10 * 60_000;
const MAX_PROGRESS_CHARS = 40;

export type AgentStep = { command: string; ok: boolean; error?: string };
/** `isIgnored`: the request was speech not meant for the browser, so nothing was done. */
export type AgentReply = { reply: string; steps: AgentStep[]; isIgnored: boolean };

export type AgentOptions = {
  chat: Chat;
  catalog: ToolCatalog;
  execute: (command: Command) => Promise<unknown>;
  describeState: () => string;
  onProgress?: (text: string) => void;
  nowMs?: () => number;
};

type Turn = { messages: ChatMessage[]; atMs: number };
type ToolOutcome = { step: AgentStep; content: string; imageUrl?: string };

const Screenshot = z.looseObject({ base64: z.string(), mimeType: z.string() });

/** Turns one spoken request into browser commands, keeping a short conversation so follow-ups like "send it" work. */
export class Agent {
  #history: Turn[] = [];

  constructor(private readonly options: AgentOptions) {}

  /** Records a request that System 1 handled, so a follow-up ("now click the first one") has the context. */
  remember(text: string, did: string): void {
    const nowMs = this.options.nowMs?.() ?? Date.now();
    const turn: Turn = {
      messages: [
        { role: "user", content: `The user said: "${text}"` },
        { role: "assistant", content: `(Handled by the quick path: ${did}.)` },
      ],
      atMs: nowMs,
    };
    this.#history = [...this.#history, turn].slice(-MAX_HISTORY_TURNS);
  }

  async ask(text: string, signal?: AbortSignal): Promise<AgentReply> {
    const { chat, catalog, describeState } = this.options;
    const nowMs = this.options.nowMs?.() ?? Date.now();
    const lastTurn = this.#history.at(-1);
    const history = lastTurn && nowMs - lastTurn.atMs > CONVERSATION_TTL_MS ? [] : this.#history;

    const spoken: ChatMessage = { role: "user", content: `The user said: "${text}"` };
    const prefix: ChatMessage[] = [
      { role: "system", content: SYSTEM_PROMPT },
      ...history.flatMap((turn) => compact(turn.messages)),
      { role: "user", content: `${describeState()}\n\nThe user said: "${text}"` },
    ];
    const turnMessages: ChatMessage[] = [];
    const steps: AgentStep[] = [];
    let reply: string | undefined;

    for (let step = 0; step < MAX_STEPS; step++) {
      signal?.throwIfAborted();
      const message = await chat({ messages: [...prefix, ...turnMessages], tools: catalog.tools, signal });
      turnMessages.push(message);
      if (!message.tool_calls?.length) {
        reply = message.content?.trim() || "Done.";
        break;
      }
      const images: ContentPart[] = [];
      for (const call of message.tool_calls) {
        signal?.throwIfAborted();
        const outcome = await this.#runTool(call);
        steps.push(outcome.step);
        turnMessages.push({ role: "tool", tool_call_id: call.id, content: outcome.content });
        if (outcome.imageUrl) images.push({ type: "image_url", image_url: { url: outcome.imageUrl } });
      }
      if (images.length) turnMessages.push({ role: "user", content: [{ type: "text", text: "Screenshots from those tools:" }, ...images] });
    }

    // Overheard speech stays out of the conversation so a follow-up still refers to the last real request.
    if (reply === IGNORE_REPLY && !steps.length) return { reply: "", steps, isIgnored: true };
    const finalReply = reply ?? "Sorry, that took too many steps, so I stopped.";
    const finalMessages = reply === undefined ? [...turnMessages, { role: "assistant" as const, content: finalReply }] : turnMessages;
    this.#history = [...history, { messages: [spoken, ...finalMessages], atMs: nowMs }].slice(-MAX_HISTORY_TURNS);
    return { reply: finalReply, steps, isIgnored: false };
  }

  async #runTool(call: ToolCall): Promise<ToolOutcome> {
    const parsed = await settle(() => this.options.catalog.toCommand(call.function.name, call.function.arguments));
    if (!parsed.ok) return failure(call.function.name, parsed.error);
    const command = parsed.value;
    this.options.onProgress?.(describeCommand(command));
    const result = await settle(() => this.options.execute(command));
    if (!result.ok) return failure(command.type, result.error);

    const screenshot = Screenshot.safeParse(result.value);
    if (screenshot.success) {
      const { base64, ...rest } = screenshot.data;
      return {
        step: { command: command.type, ok: true },
        content: JSON.stringify({ ...rest, image: "attached below" }),
        imageUrl: `data:${screenshot.data.mimeType};base64,${base64}`,
      };
    }
    return { step: { command: command.type, ok: true }, content: truncate(JSON.stringify(result.value ?? null), MAX_TOOL_RESULT_CHARS) };
  }
}

/** Short words for the voice dot's tooltip while a command runs. */
export function describeCommand(command: Command): string {
  switch (command.type) {
    case "page.open":
      return `Opening ${truncate(command.url, MAX_PROGRESS_CHARS)}`;
    case "page.navigate":
      return `Going to ${truncate(command.url, MAX_PROGRESS_CHARS)}`;
    case "page.snapshot":
      return "Reading the page";
    case "page.screenshot":
    case "window.screenshot":
      return "Looking at the screen";
    case "page.click":
      return "Clicking";
    case "page.type":
      return "Typing";
    case "page.find":
      return `Finding “${truncate(command.text, MAX_PROGRESS_CHARS)}”`;
    case "group.create":
      return command.name ? `Setting up ${command.name}` : "Making a new group";
    case "group.close":
      return "Closing the group";
    default:
      return "Working…";
  }
}

function compact(messages: ChatMessage[]): ChatMessage[] {
  return messages.flatMap((message): ChatMessage[] => {
    if (message.role === "tool") return [{ ...message, content: truncate(message.content, HISTORY_TOOL_RESULT_CHARS) }];
    if (message.role === "user" && typeof message.content !== "string") return [];
    return [message];
  });
}

function failure(command: string, error: string): ToolOutcome {
  return { step: { command, ok: false, error }, content: `Error: ${error}` };
}

/** Tool failures go back to the model as results so it can correct itself. */
async function settle<T>(fn: () => T | Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function truncate(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
