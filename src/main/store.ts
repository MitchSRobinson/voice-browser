import { pageIdsIn } from "../shared/layout";
import type { BrowserState, VoiceStatus } from "../shared/model";

/** Events for agents and the naming model. Major actions (open, navigate) are the cue to rename things. */
export type BrowserEvent =
  | { type: "group.created"; groupId: string; isPinned: boolean }
  | { type: "group.closed"; groupId: string }
  | { type: "page.opened"; pageId: string; groupId: string | undefined }
  | { type: "page.closed"; pageId: string }
  | { type: "page.navigated"; pageId: string; url: string; isInPage: boolean }
  | { type: "focus.changed"; groupId: string | undefined; pageId: string | undefined }
  | { type: "voice.status"; status: VoiceStatus };

type Listener<T> = (value: T) => void;

export class Store {
  #state: BrowserState;
  #voice: VoiceStatus = { state: "idle", text: "" };
  readonly #stateListeners = new Set<Listener<Store>>();
  readonly #eventListeners = new Set<Listener<BrowserEvent>>();

  constructor(initial: BrowserState) {
    this.#state = initial;
  }

  get state(): BrowserState {
    return this.#state;
  }

  get voice(): VoiceStatus {
    return this.#voice;
  }

  update(fn: (state: BrowserState) => BrowserState): void {
    this.replace(fn(this.#state));
  }

  replace(next: BrowserState): void {
    const previous = this.#state;
    if (next === previous) return;
    this.#state = next;
    for (const event of diffEvents(previous, next)) this.emit(event);
    this.#notify();
  }

  setVoice(voice: VoiceStatus): void {
    this.#voice = voice;
    this.emit({ type: "voice.status", status: voice });
    this.#notify();
  }

  emit(event: BrowserEvent): void {
    for (const listener of this.#eventListeners) listener(event);
  }

  onChange(listener: Listener<Store>): () => void {
    this.#stateListeners.add(listener);
    return () => this.#stateListeners.delete(listener);
  }

  onEvent(listener: Listener<BrowserEvent>): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  #notify(): void {
    for (const listener of this.#stateListeners) listener(this);
  }
}

function diffEvents(previous: BrowserState, next: BrowserState): BrowserEvent[] {
  const events: BrowserEvent[] = [];
  const previousGroupIds = new Set(previous.groups.map((g) => g.id));
  const nextGroupIds = new Set(next.groups.map((g) => g.id));
  for (const group of next.groups) {
    if (!previousGroupIds.has(group.id)) events.push({ type: "group.created", groupId: group.id, isPinned: group.isPinned });
  }
  for (const id of previousGroupIds) if (!nextGroupIds.has(id)) events.push({ type: "group.closed", groupId: id });
  for (const id of Object.keys(next.pages)) {
    if (previous.pages[id]) continue;
    const group = next.groups.find((g) => pageIdsIn(g.root).includes(id));
    events.push({ type: "page.opened", pageId: id, groupId: group?.id });
  }
  for (const id of Object.keys(previous.pages)) if (!next.pages[id]) events.push({ type: "page.closed", pageId: id });

  const focusOf = (state: BrowserState) => state.groups.find((g) => g.id === state.focusedGroupId)?.focusedPageId;
  if (previous.focusedGroupId !== next.focusedGroupId || focusOf(previous) !== focusOf(next)) {
    events.push({ type: "focus.changed", groupId: next.focusedGroupId, pageId: focusOf(next) });
  }
  return events;
}
