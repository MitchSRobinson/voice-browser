import type { AppSnapshot } from "./model";
import type { Command } from "./schemas";

export const IPC = {
  snapshot: "vb:snapshot",
  ui: "vb:ui",
  command: "vb:command",
  slots: "vb:slots",
  suspendViews: "vb:suspend-views",
  ready: "vb:ready",
  audio: "vb:audio",
} as const;

/** Where the chrome renderer has laid out a page, in window coordinates. */
export type Slot = { pageId: string; x: number; y: number; width: number; height: number };

export type UiEvent =
  | { type: "omnibox"; mode: "navigate" | "new-tab" }
  | { type: "notes.find"; pageId: string; text: string }
  | { type: "mic"; isOn: boolean }
  | { type: "toast"; message: string };

export type CommandResult = { ok: true; result: unknown } | { ok: false; error: string };

export type PreloadApi = {
  onSnapshot(listener: (snapshot: AppSnapshot) => void): void;
  onUiEvent(listener: (event: UiEvent) => void): void;
  command(command: Command): Promise<CommandResult>;
  reportSlots(slots: Slot[]): void;
  setViewsSuspended(isSuspended: boolean): void;
  ready(): void;
  sendAudio(chunk: ArrayBuffer): void;
};
