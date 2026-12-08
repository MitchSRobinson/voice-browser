import { DeepgramMessage, type TranscriptEvent, UtteranceAssembler } from "./utterances";

const LISTEN_URL = "wss://api.deepgram.com/v1/listen";
/** Silence that ends a spoken command. Mitch's original 500 ms: shorter cuts sentences up and hurts System 2's accuracy. Quick commands still act early on partial speech. */
const ENDPOINTING_MS = 500;
const KEY_TERMS = ["tab", "NASA", "BBC", "Slack", "Gmail", "Notion", "NHS", "Sanctuary"];
/** Fallback end of utterance when background noise hides the pause. */
const UTTERANCE_END_MS = 1_000;
const NORMAL_CLOSURE = 1_000;

export type TranscriberOptions = {
  apiKey: string;
  model: string;
  language: string;
  onEvent: (event: TranscriptEvent) => void;
  onError: (error: Error) => void;
};

/** One live transcription session. Audio is whatever MediaRecorder produces; Deepgram detects the container. */
export class DeepgramTranscriber {
  readonly #socket: WebSocket;
  #isClosing = false;

  private constructor(socket: WebSocket, options: TranscriberOptions) {
    this.#socket = socket;
    const assembler = new UtteranceAssembler();
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const parsed = DeepgramMessage.safeParse(JSON.parse(event.data));
      if (!parsed.success) return;
      for (const transcriptEvent of assembler.push(parsed.data)) options.onEvent(transcriptEvent);
    });
    socket.addEventListener("close", (event) => {
      if (this.#isClosing && event.code === NORMAL_CLOSURE) return;
      options.onError(new Error(`Deepgram closed the stream (${event.code}${event.reason ? `: ${event.reason}` : ""})`));
    });
  }

  static async open(options: TranscriberOptions): Promise<DeepgramTranscriber> {
    const params = new URLSearchParams({
      model: options.model,
      language: options.language,
      smart_format: "true",
      interim_results: "true",
      endpointing: String(ENDPOINTING_MS),
      utterance_end_ms: String(UTTERANCE_END_MS),
      vad_events: "true",
    });
    // Words Deepgram mishears in this app ("close the stub", "Nazah"): nova-3 listens out for key terms.
    if (options.model.startsWith("nova-3")) for (const term of KEY_TERMS) params.append("keyterm", term);
    // Deepgram accepts the key as a WebSocket subprotocol, which works where headers can't be set.
    const socket = new WebSocket(`${LISTEN_URL}?${params}`, ["token", options.apiKey]);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Couldn't connect to Deepgram. Check DEEPGRAM_API_KEY.")), {
        once: true,
      });
    });
    return new DeepgramTranscriber(socket, options);
  }

  send(audio: Uint8Array<ArrayBuffer>): void {
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(audio);
  }

  /** Asks Deepgram to finish transcribing what it has; it closes the socket when done. */
  close(): void {
    this.#isClosing = true;
    if (this.#socket.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify({ type: "CloseStream" }));
  }
}
