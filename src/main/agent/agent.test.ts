import { describe, expect, it } from "vitest";
import type { Command } from "../../shared/schemas";
import { Agent } from "./agent";
import type { AssistantMessage, Chat, ChatRequest } from "./openrouter";
import { buildToolCatalog } from "./tools";

const toolCall = (id: string, name: string, args: object): AssistantMessage => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const say = (text: string): AssistantMessage => ({ role: "assistant", content: text });

function scriptedChat(responses: AssistantMessage[]): { chat: Chat; requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  const queue = [...responses];
  const chat: Chat = async (request) => {
    requests.push(request);
    const next = queue.shift();
    if (!next) throw new Error("The script ran out of responses");
    return next;
  };
  return { chat, requests };
}

function makeAgent(responses: AssistantMessage[], execute: (command: Command) => Promise<unknown>) {
  const { chat, requests } = scriptedChat(responses);
  const agent = new Agent({ chat, catalog: buildToolCatalog(), execute, describeState: () => "Browser state: test" });
  return { agent, requests };
}

describe("buildToolCatalog", () => {
  const catalog = buildToolCatalog();

  it("makes a tool per command, without the command type or the assistant's own commands", () => {
    const names = catalog.tools.map((tool) => tool.function.name);
    expect(names).toContain("page_open");
    expect(names).not.toContain("agent_ask");
    expect(names).not.toContain("voice_status");
    for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    const pageOpen = catalog.tools.find((tool) => tool.function.name === "page_open");
    expect(pageOpen?.function.parameters.properties).not.toHaveProperty("type");
    expect(pageOpen?.function.parameters.required).toEqual(["url"]);
  });

  it("turns a tool call back into a validated command", () => {
    expect(catalog.toCommand("page_open", '{"url":"bbc.co.uk"}')).toEqual({ type: "page.open", url: "bbc.co.uk" });
    expect(catalog.toCommand("window_screenshot", "")).toEqual({ type: "window.screenshot", maxWidth: 1280 });
    expect(() => catalog.toCommand("page_open", "{}")).toThrow(/Invalid arguments for page_open/);
    expect(() => catalog.toCommand("agent_ask", '{"text":"hi"}')).toThrow(/no tool called/);
  });
});

describe("Agent", () => {
  it("runs the tools the model asks for and returns its reply", async () => {
    const executed: Command[] = [];
    const { agent, requests } = makeAgent(
      [toolCall("1", "page_open", { url: "mail.google.com" }), say("Your inbox is open.")],
      async (command) => {
        executed.push(command);
        return { pageId: "p_1", isReused: true };
      },
    );
    const result = await agent.ask("open my inbox");
    expect(executed).toEqual([{ type: "page.open", url: "mail.google.com" }]);
    expect(result).toEqual({ reply: "Your inbox is open.", steps: [{ command: "page.open", ok: true }], isIgnored: false });
    expect(requests[0]?.messages.at(-1)).toEqual({ role: "user", content: 'Browser state: test\n\nThe user said: "open my inbox"' });
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "1", content: '{"pageId":"p_1","isReused":true}' });
  });

  it("gives command errors back to the model so it can recover", async () => {
    const { agent, requests } = makeAgent(
      [toolCall("1", "page_focus", { pageId: "p_missing" }), say("I couldn't find that page.")],
      async () => {
        throw new Error("Page p_missing is not in any group");
      },
    );
    const result = await agent.ask("go to the notes");
    expect(result.steps).toEqual([{ command: "page.focus", ok: false, error: "Page p_missing is not in any group" }]);
    expect(requests[1]?.messages.at(-1)).toMatchObject({ role: "tool", content: "Error: Page p_missing is not in any group" });
  });

  it("attaches screenshots as images rather than text", async () => {
    const { agent, requests } = makeAgent([toolCall("1", "page_screenshot", {}), say("It's a sign-in page.")], async () => ({
      pageId: "p_1",
      mimeType: "image/png",
      base64: "AAAA",
      width: 10,
      height: 10,
    }));
    await agent.ask("what's on screen?");
    const [toolResult, images] = requests[1]?.messages.slice(-2) ?? [];
    expect(toolResult).toMatchObject({ role: "tool", content: expect.not.stringContaining("AAAA") });
    expect(images).toEqual({
      role: "user",
      content: [
        { type: "text", text: "Screenshots from those tools:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
  });

  it("remembers the last turn so a follow-up makes sense", async () => {
    const { agent, requests } = makeAgent([say("Shall I send it?"), say("Sent.")], async () => undefined);
    await agent.ask("reply to Sam saying Thursday works");
    await agent.ask("yes");
    const contents = requests[1]?.messages.map((message) => message.content) ?? [];
    expect(contents).toContain('The user said: "reply to Sam saying Thursday works"');
    expect(contents).toContain("Shall I send it?");
  });

  it("does nothing with speech that wasn't meant for it, and forgets it", async () => {
    const { agent, requests } = makeAgent([say("Shall I send it?"), say("IGNORE"), say("Sent.")], async () => undefined);
    await agent.ask("reply to Sam saying Thursday works");
    expect(await agent.ask("did you see the match last night")).toEqual({ reply: "", steps: [], isIgnored: true });
    await agent.ask("yes");
    const contents = requests[2]?.messages.map((message) => message.content) ?? [];
    expect(contents).toContain("Shall I send it?");
    expect(contents).not.toContain('The user said: "did you see the match last night"');
  });

  it("stops after too many steps", async () => {
    const loop = Array.from({ length: 12 }, (_, i) => toolCall(String(i), "page_snapshot", {}));
    const { agent } = makeAgent(loop, async () => ({ text: "" }));
    const result = await agent.ask("keep going");
    expect(result.reply).toMatch(/too many steps/);
    expect(result.steps).toHaveLength(12);
  });
});
