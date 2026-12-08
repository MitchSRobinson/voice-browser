import { type BrowserWindow, type NativeImage, nativeImage, type Session, type WebContents, WebContentsView } from "electron";
import { type BrowsingPatch, focusPage, updateBrowsingPage } from "../shared/browser-state";
import type { Slot } from "../shared/ipc";
import { type BrowserState, isBrowsingPage } from "../shared/model";
import { capture } from "./automation";
import type { Store } from "./store";

const VIEW_CORNER_RADIUS_PX = 6;
/** Chromium's code for a navigation cancelled by a newer one; not a failure. */
const ERR_ABORTED = -3;

type OpenInNewTab = (url: string, openerPageId: string) => void;

/** One WebContentsView per web or document page, placed over the slots the chrome renderer lays out. */
export class ViewManager {
  readonly #views = new Map<string, WebContentsView>();
  #slots = new Map<string, Slot>();
  #isSuspended = false;

  constructor(
    private readonly window: BrowserWindow,
    private readonly session: Session,
    private readonly store: Store,
    private readonly openInNewTab: OpenInNewTab,
  ) {}

  /** Creates views for new pages and destroys views for closed ones. */
  sync(state: BrowserState): void {
    for (const page of Object.values(state.pages)) {
      if (isBrowsingPage(page) && !this.#views.has(page.id)) this.#create(page.id, page.url);
    }
    for (const [pageId, view] of this.#views) {
      if (state.pages[pageId]) continue;
      this.window.contentView.removeChildView(view);
      view.webContents.close();
      this.#views.delete(pageId);
    }
    this.#applyBounds();
  }

  setSlots(slots: Slot[]): void {
    this.#slots = new Map(slots.map((slot) => [slot.pageId, slot]));
    this.#applyBounds();
  }

  /** Hides every page while the chrome needs the mouse, such as while dragging a split divider. */
  setSuspended(isSuspended: boolean): void {
    this.#isSuspended = isSuspended;
    this.#applyBounds();
  }

  webContentsFor(pageId: string): WebContents {
    const view = this.#views.get(pageId);
    if (!view) throw new Error(`Page ${pageId} has no browser view; widgets can't do this`);
    return view.webContents;
  }

  /** Composites the chrome and every visible page, since the window's own capture leaves the page views out. */
  async captureWindow(): Promise<NativeImage> {
    const chrome = await capture(this.window.webContents);
    const { width, height } = chrome.getSize();
    const scale = width / this.window.getContentBounds().width;
    const canvas = chrome.toBitmap();
    const visible = [...this.#views].filter(([pageId]) => this.#isVisible(pageId)).map(([, view]) => view);
    const captures = await Promise.all(
      visible.map(async (view) => ({ bounds: view.getBounds(), image: await capture(view.webContents) })),
    );
    for (const { bounds, image } of captures) {
      if (image.isEmpty()) continue;
      const left = Math.round(bounds.x * scale);
      const top = Math.round(bounds.y * scale);
      const viewWidth = Math.round(bounds.width * scale);
      const viewHeight = Math.round(bounds.height * scale);
      const pixels = image.resize({ width: viewWidth, height: viewHeight }).toBitmap();
      const startX = Math.max(0, left);
      const endX = Math.min(width, left + viewWidth);
      if (endX <= startX) continue;
      for (let row = Math.max(0, -top); row < viewHeight && top + row < height; row++) {
        const source = row * viewWidth;
        pixels.copy(canvas, ((top + row) * width + startX) * 4, (source + startX - left) * 4, (source + endX - left) * 4);
      }
    }
    return nativeImage.createFromBitmap(canvas, { width, height });
  }

  #isVisible(pageId: string): boolean {
    const slot = this.#slots.get(pageId);
    return !this.#isSuspended && slot !== undefined && slot.width > 0 && slot.height > 0;
  }

  #applyBounds(): void {
    for (const [pageId, view] of this.#views) {
      const slot = this.#slots.get(pageId);
      const isVisible = this.#isVisible(pageId);
      if (isVisible && slot) {
        view.setBounds({
          x: Math.round(slot.x),
          y: Math.round(slot.y),
          width: Math.round(slot.width),
          height: Math.round(slot.height),
        });
      }
      view.setVisible(isVisible);
    }
  }

  #create(pageId: string, url: string): void {
    const view = new WebContentsView({
      webPreferences: { session: this.session, sandbox: true, contextIsolation: true, plugins: true },
    });
    view.setBorderRadius(VIEW_CORNER_RADIUS_PX);
    view.setVisible(false);
    this.window.contentView.addChildView(view);
    this.#views.set(pageId, view);
    this.#wire(pageId, view.webContents);
    view.webContents.loadURL(url).catch((err: unknown) => this.#onLoadError(pageId, err));
  }

  #wire(pageId: string, webContents: WebContents): void {
    const patch = (values: BrowsingPatch) => this.store.update((s) => updateBrowsingPage(s, pageId, values));
    const navigationState = () => ({
      canGoBack: webContents.navigationHistory.canGoBack(),
      canGoForward: webContents.navigationHistory.canGoForward(),
    });

    webContents.on("did-start-loading", () => patch({ isLoading: true }));
    webContents.on("did-stop-loading", () => patch({ isLoading: false, ...navigationState() }));
    webContents.on("page-title-updated", (_event, title) => patch({ title }));
    webContents.on("page-favicon-updated", (_event, favicons) => patch({ faviconUrl: favicons[0] }));
    webContents.on("did-navigate", (_event, url) => {
      patch({ url, ...navigationState() });
      this.store.emit({ type: "page.navigated", pageId, url, isInPage: false });
    });
    webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      patch({ url, ...navigationState() });
      this.store.emit({ type: "page.navigated", pageId, url, isInPage: true });
    });
    webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== ERR_ABORTED) patch({ title: `Couldn't load: ${description}`, isLoading: false });
    });
    webContents.on("focus", () => {
      const group = this.store.state.groups.find((g) => g.id === this.store.state.focusedGroupId);
      if (group?.focusedPageId !== pageId) this.store.update((s) => focusPage(s, pageId, Date.now()));
    });
    webContents.setWindowOpenHandler(({ url, disposition }) => {
      // Sign-in flows open sized popups and expect window.opener, so those stay real windows.
      if (disposition === "new-window") return { action: "allow", overrideBrowserWindowOptions: { width: 520, height: 720 } };
      this.openInNewTab(url, pageId);
      return { action: "deny" };
    });
  }

  #onLoadError(pageId: string, err: unknown): void {
    const code = (err as { errno?: number } | undefined)?.errno;
    if (code === ERR_ABORTED) return;
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`Page ${pageId} failed to load: ${message}`);
  }
}
