import { systemPreferences } from "electron";
import type { UiEvent } from "../../shared/ipc";
import type { VoiceState } from "../../shared/model";
import type { Command } from "../../shared/schemas";
import { type Agent, type AgentReply, describeCommand } from "../agent/agent";
import type { System1, System1Decision } from "../agent/system1";
import type { Env } from "../env";
import type { Store } from "../store";
import { DeepgramTranscriber } from "./deepgram";
import type { TranscriptEvent } from "./utterances";

const STOP_WORDS = /^(stop|cancel|never ?mind|forget it)[.!]?$/i;
/** After the assistant asks a question, a short reply is an answer, not chatter. */
const AWAIT_ANSWER_MS = 2 * 60_000;
/** How long to wait for the rest of a sentence Deepgram cut at a pause. */
const UNFINISHED_HOLD_MS = 1_200;

export type VoiceControl = {
  setListening(on: boolean | undefined): Promise<{ isListening: boolean }>;
  ask(text: string): Promise<AgentReply>;
};

/**
 * Microphone → Deepgram → assistant → browser commands. The renderer records
 * the mic; this side holds the API keys and the conversation. The browser
 * acts rather than talks back: the reply only shows when hovering the voice dot.
 */
export class VoiceController implements VoiceControl {
  #transcriber: DeepgramTranscriber | undefined;
  #isListening = false;
  /** Changes on every start and stop, so a slow start or an old connection can't undo a newer toggle. */
  #session = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #turn: AbortController | undefined;
  #lastRequestId = 0;
  /** Requests with this id or lower are dropped if they haven't started yet. */
  #dropUpToRequestId = 0;
  #lastQuestionAtMs: number | undefined;
  #unfinished: { text: string; timer: NodeJS.Timeout } | undefined;

  constructor(
    private readonly options: {
      store: Store;
      env: Env;
      agent: Agent | undefined;
      sendUi: (event: UiEvent) => void;
      /** Fast first pass (Jev). Leave out to send every request straight to the assistant. */
      system1?: System1;
      execute?: (command: Command) => Promise<unknown>;
    },
  ) {}

  async setListening(on: boolean | undefined): Promise<{ isListening: boolean }> {
    const shouldListen = on ?? !this.#isListening;
    if (shouldListen === this.#isListening) return { isListening: shouldListen };
    if (!shouldListen) {
      this.#dropUpToRequestId = this.#lastRequestId;
      this.#turn?.abort();
      this.#stopListening("");
      return { isListening: false };
    }
    this.#isListening = true;
    const session = ++this.#session;
    try {
      await this.#startListening(session);
    } catch (err) {
      // The ⌥Space shortcut has nowhere else to show a failure, so the voice dot says why.
      if (session === this.#session) this.#stopListening(err instanceof Error ? err.message : String(err));
      throw err;
    }
    return { isListening: this.#isListening };
  }

  async #startListening(session: number): Promise<void> {
    const apiKey = this.options.env.DEEPGRAM_API_KEY;
    if (!apiKey) throw new Error("Add DEEPGRAM_API_KEY to .env to use voice");
    if (process.platform === "darwin" && !(await systemPreferences.askForMediaAccess("microphone"))) {
      throw new Error("Voice Browser can't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.");
    }
    const transcriber = await DeepgramTranscriber.open({
      apiKey,
      model: this.options.env.VB_STT_MODEL,
      language: this.options.env.VB_STT_LANGUAGE,
      onEvent: (event) => {
        if (session === this.#session) this.#onTranscript(event);
      },
      onError: (error) => {
        if (session === this.#session) this.#stopListening(error.message);
      },
    });
    if (session !== this.#session) {
      transcriber.close();
      return;
    }
    this.#transcriber = transcriber;
    this.options.sendUi({ type: "mic", isOn: true });
    if (!this.#turn) this.#setVoice("listening", "");
  }

  receiveAudio(chunk: unknown): void {
    const bytes = chunk instanceof ArrayBuffer || chunk instanceof Uint8Array ? new Uint8Array(chunk) : undefined;
    if (bytes) this.#transcriber?.send(bytes);
  }

  /**
   * Requests run one at a time. A new one replaces any still waiting, so overheard speech can't pile up.
   * System 1 (Jev) decides as soon as a request is heard: chatter is dropped without touching the queue,
   * and a real request also stops a slow one still running, since the user has moved on.
   */
  ask(text: string): Promise<AgentReply> {
    const heardMs = performance.now();
    return this.#decide(text).then((decision) => {
      if (decision?.ignore) {
        console.log(`[S1] “${text}” → ignored as chatter (${decision.confidence.toFixed(2)}, ${decision.ms} ms)`);
        return { reply: "", steps: [], isIgnored: true };
      }
      const requestId = ++this.#lastRequestId;
      this.#dropUpToRequestId = requestId - 1;
      if (this.options.system1) this.#turn?.abort();
      const run = this.#queue.then(() => {
        if (requestId <= this.#dropUpToRequestId) throw new Error(`Dropped “${text}”: a newer request or stop came first`);
        return this.#runTurn(text, decision, heardMs);
      });
      this.#queue = run.catch(() => undefined);
      return run;
    });
  }

  /** Jev's decision, or undefined when System 1 is off or failed (the request then goes to System 2). */
  async #decide(text: string): Promise<System1Decision | undefined> {
    const { system1, execute } = this.options;
    if (!system1 || !execute) return undefined;
    try {
      const decision = await system1(text, this.options.store.state);
      // "yes" or "send it" answers the assistant's question, so it is never chatter.
      return decision.ignore && this.#isAwaitingAnswer() ? { ...decision, ignore: false, reason: "answering a question" } : decision;
    } catch (err) {
      console.warn(`[S1] “${text}” → error, deferring: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  #isAwaitingAnswer(): boolean {
    return this.#lastQuestionAtMs !== undefined && Date.now() - this.#lastQuestionAtMs < AWAIT_ANSWER_MS;
  }

  async #runTurn(text: string, decision: System1Decision | undefined, heardMs: number): Promise<AgentReply> {
    const { agent } = this.options;
    if (!agent) throw new Error("Add OPENROUTER_API_KEY to .env to use the assistant");
    const turn = new AbortController();
    this.#turn = turn;
    this.#setVoice("thinking", `“${text}”`);
    try {
      const fast = decision ? await this.#runSystem1(text, decision, turn.signal, heardMs) : undefined;
      if (fast) {
        this.#setVoice(this.#restingState(), fast.reply);
        return fast;
      }
      const result = await agent.ask(text, turn.signal);
      const what = result.isIgnored ? "ignored" : result.steps.map((s) => s.command).join(", ") || "reply";
      console.log(`[S2] “${text}” → ${what} in ${Math.round(performance.now() - heardMs)} ms`);
      if (!result.isIgnored) this.#lastQuestionAtMs = result.reply.trim().endsWith("?") ? Date.now() : undefined;
      const reply = result.isIgnored ? "" : this.options.system1 ? `S2 · ${result.reply}` : result.reply;
      this.#setVoice(this.#restingState(), reply);
      return { ...result, reply };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.#turn === turn) this.#setVoice(this.#restingState(), turn.signal.aborted ? "Stopped" : `Sorry, something went wrong: ${message}`);
      throw new Error(`The assistant couldn't finish “${text}”`, { cause: err });
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  /**
   * System 1: if Jev is sure this is plain browser commands, run them and skip the assistant.
   * Returns undefined to hand the request to System 2 unchanged: when Jev defers or a command fails.
   */
  async #runSystem1(text: string, decision: System1Decision, signal: AbortSignal, heardMs: number): Promise<AgentReply | undefined> {
    const { execute } = this.options;
    const facts = `${decision.action} ${decision.confidence.toFixed(2)}, needs reasoning ${decision.needsReasoning.toFixed(2)}, Jev ${decision.ms} ms`;
    if (!execute || !decision.commands.length) {
      console.log(`[S1] “${text}” → defer to S2 (${decision.reason}; ${facts})`);
      return undefined;
    }
    const steps: AgentReply["steps"] = [];
    for (const command of decision.commands) {
      signal.throwIfAborted();
      try {
        await execute(command);
        steps.push({ command: command.type, ok: true });
      } catch (err) {
        // System 2 starts from the browser as it is now, so it can finish what was left.
        console.warn(`[S1] “${text}” → ${command.type} failed, deferring: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    }
    this.#lastQuestionAtMs = undefined;
    console.log(`[S1] “${text}” → ${decision.commands.map((c) => c.type).join(", ")} (${facts}; done in ${Math.round(performance.now() - heardMs)} ms)`);
    return { reply: `S1 · ${describeCommand(decision.commands.at(-1)!)}`, steps, isIgnored: false };
  }

  #onTranscript(event: TranscriptEvent): void {
    if (event.type === "interim") {
      if (this.#unfinished) this.#holdUnfinished(this.#unfinished.text); // still talking: keep waiting
      if (!this.#turn) this.#setVoice("listening", event.text);
      return;
    }
    if (STOP_WORDS.test(event.text.trim())) {
      this.#clearUnfinished();
      this.#turn?.abort();
      return;
    }
    // Deepgram ends an utterance at a pause, even mid-sentence ("Can you" … "take the cross in the" … "Notion pop up.").
    // Its punctuation shows when a sentence is finished, so hold unfinished pieces briefly and join them up.
    const text = this.#unfinished ? `${this.#unfinished.text} ${event.text}` : event.text;
    this.#clearUnfinished();
    if (!/[.?!]["”']?$/.test(text.trim())) {
      this.#holdUnfinished(text);
      return;
    }
    this.#send(text);
  }

  #holdUnfinished(text: string): void {
    if (this.#unfinished) clearTimeout(this.#unfinished.timer);
    this.#unfinished = { text, timer: setTimeout(() => this.#send(text), UNFINISHED_HOLD_MS) };
  }

  #clearUnfinished(): void {
    if (this.#unfinished) clearTimeout(this.#unfinished.timer);
    this.#unfinished = undefined;
  }

  #send(text: string): void {
    this.#clearUnfinished();
    this.ask(text).catch((err: unknown) => {
      // The voice dot already shows the failure; this keeps the cause in the log.
      console.warn(err instanceof Error ? `${err.message}: ${String(err.cause)}` : err);
    });
  }

  #stopListening(reason: string): void {
    this.#clearUnfinished();
    this.#session++;
    this.#isListening = false;
    this.#transcriber?.close();
    this.#transcriber = undefined;
    this.options.sendUi({ type: "mic", isOn: false });
    this.#setVoice("idle", reason);
  }

  #restingState(): "listening" | "idle" {
    return this.#isListening ? "listening" : "idle";
  }

  #setVoice(state: VoiceState, text: string): void {
    this.options.store.setVoice({ state, text });
  }
}
