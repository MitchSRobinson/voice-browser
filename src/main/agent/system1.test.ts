import { describe, expect, it } from "vitest";
import { seedState } from "../seed";
import { buildTargets, createJev, decideFromAnswers, type JevAnswers, splitCommands } from "./system1";

const state = seedState(0);
const targets = buildTargets(state);
const targetFor = (groupName: string) => Object.entries(targets).find(([, t]) => t.label === `the "${groupName}" group`)![0];

function answers(action: string, overrides: Partial<{ side: string; target: string; direction: string; confidence: number; reasoning: number }> = {}): JevAnswers {
  return {
    action: { choice: action, confidence: overrides.confidence ?? 0.95 },
    side: { choice: overrides.side ?? "current" },
    target: { choice: overrides.target ?? "other" },
    direction: { choice: overrides.direction ?? "none" },
    needs_reasoning: { noul: overrides.reasoning ?? 0.05 },
  };
}

describe("decideFromAnswers", () => {
  it("opens a known app in a split", () => {
    const decision = decideFromAnswers(answers("page.open", { target: "youtube", side: "left" }), "open youtube on the left", state, targets);
    expect(decision.commands).toEqual([{ type: "page.open", url: "youtube.com", placement: { type: "split", side: "left" } }]);
  });

  it("switches to a named app by opening it, and leaves groups to System 2", () => {
    expect(decideFromAnswers(answers("group.focus", { target: "slack" }), "switch to slack", state, targets).commands).toEqual([
      { type: "page.open", url: "app.slack.com" },
    ]);
    expect(decideFromAnswers(answers("group.focus", { target: targetFor("Slack") }), "switch to slack", state, targets).commands).toEqual([]);
  });

  it("runs plain page commands as they are", () => {
    expect(decideFromAnswers(answers("page.back"), "go back", state, targets).commands).toEqual([{ type: "page.back" }]);
  });

  it("scrolls all the way to the top or bottom, and waits for a direction", () => {
    const up = (text: string) => decideFromAnswers(answers("page.scroll", { direction: "up" }), text, state, targets).commands;
    expect(up("scroll all the way to the top")).toEqual([{ type: "page.scroll", direction: "up", amount: 100_000 }]);
    expect(up("scroll to the bottom of the page")).toEqual([{ type: "page.scroll", direction: "down", amount: 100_000 }]);
    expect(up("scroll up")).toEqual([{ type: "page.scroll", direction: "up" }]);
    expect(up("scroll")).toEqual([]);
    expect(up("on the bbc panel, scroll up")).toEqual([]);
    expect(up("scroll up on the page")).toEqual([{ type: "page.scroll", direction: "up" }]);
  });

  it("only goes to a target the user actually named", () => {
    expect(decideFromAnswers(answers("page.open", { target: "bbc_news" }), "go to news and events", state, targets).commands).toEqual([]);
    expect(decideFromAnswers(answers("page.open", { target: "bbc_news" }), "open the bbc", state, targets).commands).toEqual([
      { type: "page.open", url: "bbc.co.uk/news" },
    ]);
  });

  it("leaves things inside a page to System 2", () => {
    const decision = decideFromAnswers(answers("page.open", { target: "bbc_news" }), "open the article about pedro pascal", state, targets);
    expect(decision.commands).toEqual([]);
    expect(decideFromAnswers(answers("page.scroll", { direction: "up" }), "scroll up", state, targets).commands).toEqual([
      { type: "page.scroll", direction: "up" },
    ]);
  });

  it("defers when Jev says so, is unsure, or the request needs reasoning", () => {
    expect(decideFromAnswers(answers("defer"), "find sam's email", state, targets).commands).toEqual([]);
    expect(decideFromAnswers(answers("page.back", { confidence: 0.4 }), "back?", state, targets).commands).toEqual([]);
    expect(decideFromAnswers(answers("page.open", { reasoning: 0.9 }), "open the latest invoice", state, targets).commands).toEqual([]);
  });

  it("defers when a needed detail is missing", () => {
    expect(decideFromAnswers(answers("page.open"), "open a new tab", state, targets).commands).toEqual([]);
    expect(decideFromAnswers(answers("rename"), "rename this", state, targets).commands).toEqual([]);
    expect(decideFromAnswers(answers("page.key"), "press the thing", state, targets).commands).toEqual([]);
  });
});

describe("splitCommands", () => {
  it("carries the verb over to the next part", () => {
    expect(splitCommands("open gmail and slack")).toEqual(["open gmail", "open slack"]);
    expect(splitCommands("go back")).toEqual(["go back"]);
  });
});

describe("createJev", () => {
  it("asks once per part and defers the whole request if any part defers", async () => {
    const bodies: unknown[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      const action = body.state.spoken_command.includes("slack") ? "defer" : "page.back";
      return new Response(JSON.stringify({ answers: answers(action) }), { status: 200 });
    }) as typeof fetch;
    const jev = createJev({ apiKey: "test", model: "typesafe/jev-1.14", fetchImpl });
    const decision = await jev("go back and open slack", state);
    expect(bodies).toHaveLength(2);
    expect(decision.commands).toEqual([]);
  });
});

describe("ignore", () => {
  it("drops chatter, but not when unsure", () => {
    expect(decideFromAnswers(answers("ignore"), "oh sorry", state, targets)).toMatchObject({ commands: [], ignore: true });
    expect(decideFromAnswers(answers("ignore", { confidence: 0.4 }), "hmm open", state, targets).ignore).toBeUndefined();
  });
});

describe("splitCommands new tab", () => {
  it("keeps 'new tab and go to X' as one request", () => {
    expect(splitCommands("Open a new tab and go to the BBC website.")).toEqual(["open the BBC website in a new tab"]);
  });
});

describe("never searches the user's sentence", () => {
  it("opens only a spoken address, otherwise defers", () => {
    const open = (text: string) => decideFromAnswers(answers("page.open"), text, state, targets).commands;
    expect(open("go to nasa.gov")).toEqual([{ type: "page.open", url: "nasa.gov" }]);
    expect(open("open bbc dot co dot uk")).toEqual([{ type: "page.open", url: "bbc.co.uk" }]);
    expect(open("Go on the NASA website, please.")).toEqual([]);
    expect(open("I said NASA? Yeah. Nasa.gov?")).toEqual([]);
    expect(open("open the doc and add my instructions to it")).toEqual([]);
  });
});
