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
  #queue: Promise<unknown> = Promise.resolve();
  #turn: AbortController | undefined;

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
    if (shouldListen === this.#isListening) return { isListening: this.#isListening };
    if (!shouldListen) {
      this.#stopListening();
      return { isListening: false };
    }
    // The ⌥Space shortcut has nowhere else to show a failure, so the voice dot says why.
    return this.#startListening().catch((err: unknown) => {
      this.#setVoice("idle", err instanceof Error ? err.message : String(err));
      throw err;
    });
  }

  async #startListening(): Promise<{ isListening: boolean }> {
    const apiKey = this.options.env.DEEPGRAM_API_KEY;
    if (!apiKey) throw new Error("Add DEEPGRAM_API_KEY to .env to use voice");
    if (process.platform === "darwin" && !(await systemPreferences.askForMediaAccess("microphone"))) {
      throw new Error("Voice Browser can't use the microphone. Allow it in System Settings → Privacy & Security → Microphone.");
    }
    this.#transcriber = await DeepgramTranscriber.open({
      apiKey,
      model: this.options.env.VB_STT_MODEL,
      language: this.options.env.VB_STT_LANGUAGE,
      onEvent: (event) => this.#onTranscript(event),
      onError: (error) => {
        this.#stopListening();
        this.#setVoice("idle", error.message);
      },
    });
    this.#isListening = true;
    this.options.sendUi({ type: "mic", isOn: true });
    if (!this.#turn) this.#setVoice("listening", "");
    return { isListening: true };
  }

  receiveAudio(chunk: unknown): void {
    const bytes = chunk instanceof ArrayBuffer || chunk instanceof Uint8Array ? new Uint8Array(chunk) : undefined;
    if (bytes) this.#transcriber?.send(bytes);
  }

  /** Requests run one at a time, in the order they were spoken. */
  ask(text: string): Promise<AgentReply> {
    const run = this.#queue.then(() => this.#runTurn(text));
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
      this.#setVoice(this.#restingState(), result.reply);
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

  #stopListening(): void {
    this.#transcriber?.close();
    this.#transcriber = undefined;
    this.#isListening = false;
    this.options.sendUi({ type: "mic", isOn: false });
    if (!this.#turn) this.#setVoice("idle", "");
  }

  #restingState(): "listening" | "idle" {
    return this.#isListening ? "listening" : "idle";
  }

  #setVoice(state: VoiceState, text: string): void {
    this.options.store.setVoice({ state, text });
  }
}
