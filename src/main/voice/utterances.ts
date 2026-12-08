import { z } from "zod";

/** The parts of Deepgram's live transcription messages we use. */
export const DeepgramMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("Results"),
    is_final: z.boolean().optional(),
    speech_final: z.boolean().optional(),
    channel: z.object({ alternatives: z.array(z.object({ transcript: z.string() })) }),
  }),
  z.object({ type: z.literal("UtteranceEnd") }),
  z.object({ type: z.literal("SpeechStarted") }),
  z.object({ type: z.literal("Metadata") }),
]);
export type DeepgramMessage = z.infer<typeof DeepgramMessage>;

export type TranscriptEvent = { type: "interim"; text: string } | { type: "utterance"; text: string };

/**
 * Turns Deepgram's stream of partial and final results into whole utterances.
 * Final results arrive in pieces; an utterance ends at `speech_final` (a pause)
 * or, as a fallback when background noise hides the pause, at `UtteranceEnd`.
 */
export class UtteranceAssembler {
  #finals: string[] = [];

  push(message: DeepgramMessage): TranscriptEvent[] {
    switch (message.type) {
      case "Results": {
        const transcript = message.channel.alternatives[0]?.transcript.trim() ?? "";
        if (!message.is_final) {
          const text = [...this.#finals, transcript].join(" ").trim();
          return text ? [{ type: "interim", text }] : [];
        }
        if (transcript) this.#finals = [...this.#finals, transcript];
        return message.speech_final ? this.#flush() : [];
      }
      case "UtteranceEnd":
        return this.#flush();
      case "SpeechStarted":
      case "Metadata":
        return [];
    }
  }

  #flush(): TranscriptEvent[] {
    const text = this.#finals.join(" ").trim();
    this.#finals = [];
    return text ? [{ type: "utterance", text }] : [];
  }
}
