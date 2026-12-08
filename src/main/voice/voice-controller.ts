import { systemPreferences } from "electron";
import type { UiEvent } from "../../shared/ipc";
import type { VoiceState } from "../../shared/model";
import type { Agent, AgentReply } from "../agent/agent";
import type { Env } from "../env";
import type { Store } from "../store";
import { DeepgramTranscriber } from "./deepgram";
import type { TranscriptEvent } from "./utterances";

const STOP_WORDS = /^(stop|cancel|never ?mind|forget it)[.!]?$/i;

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

  constructor(
    private readonly options: {
      store: Store;
      env: Env;
      agent: Agent | undefined;
      sendUi: (event: UiEvent) => void;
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

  /** Requests run one at a time. A new one replaces any still waiting, so overheard speech can't pile up. */
  ask(text: string): Promise<AgentReply> {
    const requestId = ++this.#lastRequestId;
    this.#dropUpToRequestId = requestId - 1;
    const run = this.#queue.then(() => {
      if (requestId <= this.#dropUpToRequestId) throw new Error(`Dropped “${text}”: a newer request or stop came first`);
      return this.#runTurn(text);
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #runTurn(text: string): Promise<AgentReply> {
    const { agent } = this.options;
    if (!agent) throw new Error("Add OPENROUTER_API_KEY to .env to use the assistant");
    const turn = new AbortController();
    this.#turn = turn;
    this.#setVoice("thinking", `“${text}”`);
    try {
      const result = await agent.ask(text, turn.signal);
      this.#setVoice(this.#restingState(), result.isIgnored ? "" : result.reply);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.#setVoice(this.#restingState(), turn.signal.aborted ? "Stopped" : `Sorry, something went wrong: ${message}`);
      throw new Error(`The assistant couldn't finish “${text}”`, { cause: err });
    } finally {
      if (this.#turn === turn) this.#turn = undefined;
    }
  }

  #onTranscript(event: TranscriptEvent): void {
    if (event.type === "interim") {
      if (!this.#turn) this.#setVoice("listening", event.text);
      return;
    }
    if (STOP_WORDS.test(event.text.trim())) {
      this.#turn?.abort();
      return;
    }
    this.ask(event.text).catch((err: unknown) => {
      // The voice dot already shows the failure; this keeps the cause in the log.
      console.warn(err instanceof Error ? `${err.message}: ${String(err.cause)}` : err);
    });
  }

  #stopListening(reason: string): void {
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
