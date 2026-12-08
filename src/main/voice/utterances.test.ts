import { describe, expect, it } from "vitest";
import { type DeepgramMessage, UtteranceAssembler } from "./utterances";

const result = (transcript: string, flags: { isFinal?: boolean; isSpeechFinal?: boolean } = {}): DeepgramMessage => ({
  type: "Results",
  is_final: flags.isFinal ?? false,
  speech_final: flags.isSpeechFinal ?? false,
  channel: { alternatives: [{ transcript }] },
});

describe("UtteranceAssembler", () => {
  it("shows interim text, then emits the utterance at the pause", () => {
    const assembler = new UtteranceAssembler();
    expect(assembler.push(result("open my"))).toEqual([{ type: "interim", text: "open my" }]);
    expect(assembler.push(result("Open my inbox.", { isFinal: true, isSpeechFinal: true }))).toEqual([
      { type: "utterance", text: "Open my inbox." },
    ]);
  });

  it("joins final pieces of one long utterance", () => {
    const assembler = new UtteranceAssembler();
    expect(assembler.push(result("Reply to Sam", { isFinal: true }))).toEqual([]);
    expect(assembler.push(result("saying Thursday"))).toEqual([{ type: "interim", text: "Reply to Sam saying Thursday" }]);
    expect(assembler.push(result("saying Thursday works.", { isFinal: true, isSpeechFinal: true }))).toEqual([
      { type: "utterance", text: "Reply to Sam saying Thursday works." },
    ]);
  });

  it("falls back to UtteranceEnd when no pause was detected", () => {
    const assembler = new UtteranceAssembler();
    assembler.push(result("Close this group.", { isFinal: true }));
    expect(assembler.push({ type: "UtteranceEnd" })).toEqual([{ type: "utterance", text: "Close this group." }]);
    expect(assembler.push({ type: "UtteranceEnd" })).toEqual([]);
  });

  it("ignores silence", () => {
    const assembler = new UtteranceAssembler();
    expect(assembler.push(result(""))).toEqual([]);
    expect(assembler.push(result("", { isFinal: true, isSpeechFinal: true }))).toEqual([]);
  });
});
