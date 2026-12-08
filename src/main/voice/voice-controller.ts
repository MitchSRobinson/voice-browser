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
const UNFINISHED_HOLD_MS = 2_000;
const CARRY_MS = 5_000;
/** Jev starts on the words heard so far once they've been steady this long, so its answer is ready when the sentence ends. */
const SPECULATE_AFTER_MS = 120;
const MAX_SPECULATIONS = 20;
/**
 * A few fixed phrases run as soon as they're heard, without waiting for Deepgram to decide the sentence is over
 * (which can take seconds in a noisy room). Acting early on anything else caused wrong turns on half-heard speech.
 */
const EARLY_PHRASE =
  /^(?:please )?(?:scroll (?:up|down)|scroll to the (?:top|bottom)|go back|go forward|close (?:this|the) tab|reload(?: the page)?|refresh(?: the page)?|zoom (?:in|out))(?: please)?$/;

/** Text compared without case, punctuation or extra spaces: "Scroll down." and "scroll down" are the same request. */
const speechKey = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").replace(/\s+/g, " ").trim();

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
  /** An unfinished piece that was ignored, joined onto the next thing said. */
  #carry: { text: string; atMs: number } | undefined;
  #lastRequestId = 0;
  /** Requests with this id or lower are dropped if they haven't started yet. */
  #dropUpToRequestId = 0;
  #lastQuestionAtMs: number | undefined;
  #unfinished: { text: string; timer: NodeJS.Timeout } | undefined;
  /** Jev decisions started on partial speech, by speechKey. */
  #speculations = new Map<string, Promise<System1Decision | undefined>>();
  #speculateTimer: NodeJS.Timeout | undefined;
  /** When the words last changed: roughly when the user stopped talking. */
  #lastWordsAtMs = 0;
  #lastWords = "";
  /** The words already acted on from partial speech, so the final sentence doesn't run them twice. */
  #actedEarlyKey: string | undefined;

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
   * System 1 (Jev) decides as soon as a request is heard: chatter is dropped without touching the queue.
   * A running request is never stopped by a new one, since follow-ups ("send it to Mitch") need it to finish.
   */
  ask(text: string, timing = ""): Promise<AgentReply> {
    const heardMs = performance.now();
    return this.#decide(text).then((decision) => {
      const jevWaitMs = Math.round(performance.now() - heardMs);
      const timings = `${timing}Jev wait ${jevWaitMs} ms${decision?.isSpeculative ? " (started early)" : ""}`;
      if (decision?.ignore) {
        console.log(`[S1] “${text}” → ignored as chatter (${decision.confidence.toFixed(2)}; ${timings})`);
        // Half a sentence ("In the to parameter,") is kept briefly in case the rest follows.
        if (!/[.?!]["”']?$/.test(text.trim())) this.#carry = { text, atMs: performance.now() };
        return { reply: "", steps: [], isIgnored: true };
      }
      const requestId = ++this.#lastRequestId;
      this.#dropUpToRequestId = requestId - 1;
      const run = this.#queue.then(() => {
        if (requestId <= this.#dropUpToRequestId) throw new Error(`Dropped “${text}”: a newer request or stop came first`);
        return this.#runTurn(text, decision, heardMs, timings);
      });
      this.#queue = run.catch(() => undefined);
      return run;
    });
  }

  /** Jev's decision, or undefined when System 1 is off or failed (the request then goes to System 2). */
  async #decide(text: string): Promise<(System1Decision & { isSpeculative?: boolean }) | undefined> {
    const early = this.#speculations.get(speechKey(text));
    const decision = early ? await early.then((d) => d && { ...d, isSpeculative: true }) : await this.#askJev(text);
    // "yes" or "send it" answers the assistant's question, so it is never chatter.
    return decision?.ignore && this.#isAwaitingAnswer() ? { ...decision, ignore: false, reason: "answering a question" } : decision;
  }

  /** Starts Jev on the words heard so far, keyed so the final sentence can reuse the answer. */
  #speculate(text: string): Promise<System1Decision | undefined> {
    const key = speechKey(text);
    const existing = this.#speculations.get(key);
    if (existing) return existing;
    const decision = this.#askJev(text);
    this.#speculations.set(key, decision);
    if (this.#speculations.size > MAX_SPECULATIONS) this.#speculations.delete(this.#speculations.keys().next().value!);
    return decision;
  }

  async #askJev(text: string): Promise<System1Decision | undefined> {
    const { system1, execute } = this.options;
    if (!system1 || !execute) return undefined;
    try {
      return await system1(text, this.options.store.state);
    } catch (err) {
      console.warn(`[S1] “${text}” → error, deferring: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  #isAwaitingAnswer(): boolean {
    return this.#lastQuestionAtMs !== undefined && Date.now() - this.#lastQuestionAtMs < AWAIT_ANSWER_MS;
  }

  async #runTurn(text: string, decision: System1Decision | undefined, heardMs: number, timings: string): Promise<AgentReply> {
    const { agent } = this.options;
    if (!agent) throw new Error("Add OPENROUTER_API_KEY to .env to use the assistant");
    const turn = new AbortController();
    this.#turn = turn;
    this.#setVoice("thinking", `“${text}”`);
    try {
      const fast = decision ? await this.#runSystem1(text, decision, turn.signal, heardMs, timings) : undefined;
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
      // A question would otherwise only show on hover, and the browser would seem not to be listening.
      if (!result.isIgnored && result.reply.trim().endsWith("?")) this.options.sendUi({ type: "toast", message: result.reply });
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
  async #runSystem1(text: string, decision: System1Decision, signal: AbortSignal, heardMs: number, timings: string): Promise<AgentReply | undefined> {
    const { execute } = this.options;
    const facts = `${decision.action} ${decision.confidence.toFixed(2)}, needs reasoning ${decision.needsReasoning.toFixed(2)}, Jev ${decision.ms} ms`;
    if (!execute || !decision.commands.length) {
      console.log(`[S1] “${text}” → defer to S2 (${decision.reason}; ${facts})`);
      return undefined;
    }
    const steps: AgentReply["steps"] = [];
    const executeStartMs = performance.now();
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
    const executeMs = Math.round(performance.now() - executeStartMs);
    console.log(
      `[S1] “${text}” → ${decision.commands.map((c) => c.type).join(", ")} (${facts}; ${timings}, execute ${executeMs} ms, after final text ${Math.round(performance.now() - heardMs)} ms)`,
    );
    this.options.agent?.remember(text, JSON.stringify(decision.commands));
    return { reply: `S1 · ${describeCommand(decision.commands.at(-1)!)}`, steps, isIgnored: false };
  }

  #onTranscript(event: TranscriptEvent): void {
    if (event.type === "interim") {
      if (event.text !== this.#lastWords) {
        this.#lastWords = event.text;
        this.#lastWordsAtMs = performance.now();
        if (this.#unfinished) this.#holdUnfinished(this.#unfinished.text); // still talking: keep waiting
        clearTimeout(this.#speculateTimer);
        if (this.options.system1) this.#speculateTimer = setTimeout(() => this.#speculateAndMaybeAct(event.text), SPECULATE_AFTER_MS);
      }
      if (!this.#turn) this.#setVoice("listening", event.text);
      return;
    }
    clearTimeout(this.#speculateTimer);
    const deepgramMs = this.#lastWordsAtMs ? Math.round(performance.now() - this.#lastWordsAtMs) : 0;
    this.#lastWords = "";
    const actedEarly = this.#actedEarlyKey;
    this.#actedEarlyKey = undefined;
    if (actedEarly && !this.#unfinished && speechKey(event.text) === actedEarly) {
      console.log(`[S1] “${event.text}” → already done from partial speech (Deepgram finished ${deepgramMs} ms after the words)`);
      return;
    }
    if (STOP_WORDS.test(event.text.trim())) {
      this.#clearUnfinished();
      this.#turn?.abort();
      return;
    }
    // Deepgram ends an utterance at a pause, even mid-sentence ("Can you" … "take the cross in the" … "Notion pop up.").
    // Its punctuation shows when a sentence is finished, so hold unfinished pieces briefly and join them up.
    const carry = this.#carry && performance.now() - this.#carry.atMs < CARRY_MS ? `${this.#carry.text} ` : "";
    this.#carry = undefined;
    const text = carry + (this.#unfinished ? `${this.#unfinished.text} ${event.text}` : event.text);
    this.#clearUnfinished();
    if (!/[.?!]["”']?$/.test(text.trim())) {
      this.#holdUnfinished(text, deepgramMs);
      return;
    }
    this.#send(text, `Deepgram ~${deepgramMs} ms, join 0 ms, `);
  }

  /** Starts Jev on partial speech; a short, harmless command it's sure of runs right away. */
  #speculateAndMaybeAct(text: string): void {
    const startedMs = performance.now();
    void this.#speculate(text).then((decision) => {
      const isStillTheWords = this.#lastWords === text;
      // Only exact, complete phrases ("scroll down", "go back"): anything else waits for the end of the sentence.
      const isFixedPhrase = EARLY_PHRASE.test(speechKey(text));
      if (!isStillTheWords || !isFixedPhrase || !decision?.commands.length || this.#unfinished) return;
      this.#actedEarlyKey = speechKey(text);
      this.#send(text, `from partial speech (Deepgram not finished), Jev ${Math.round(performance.now() - startedMs)} ms, `);
    });
  }

  /** Waits for the rest of a sentence, unless Jev is already sure the words so far are a complete command. */
  #holdUnfinished(text: string, deepgramMs = 0): void {
    if (this.#unfinished) clearTimeout(this.#unfinished.timer);
    const heldMs = performance.now();
    const timing = () => `Deepgram ~${deepgramMs} ms, join ${Math.round(performance.now() - heldMs)} ms, `;
    const unfinished = { text, timer: setTimeout(() => this.#send(text, timing()), UNFINISHED_HOLD_MS) };
    this.#unfinished = unfinished;
    if (!this.options.system1) return;
    void this.#speculate(text).then((decision) => {
      if (this.#unfinished === unfinished && decision?.commands.length) this.#send(text, timing());
    });
  }

  #clearUnfinished(): void {
    if (this.#unfinished) clearTimeout(this.#unfinished.timer);
    this.#unfinished = undefined;
  }

  #send(text: string, timing = ""): void {
    this.#clearUnfinished();
    this.ask(text, timing).catch((err: unknown) => {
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
