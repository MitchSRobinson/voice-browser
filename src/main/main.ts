import path from "node:path";
import { app, BrowserWindow, ipcMain, nativeTheme, session } from "electron";
import { focusedGroup } from "../shared/browser-state";
import { IPC, type Slot, type UiEvent } from "../shared/ipc";
import type { AppSnapshot } from "../shared/model";
import { Command } from "../shared/schemas";
import { Agent } from "./agent/agent";
import { createOpenRouterChat } from "./agent/openrouter";
import { describeState } from "./agent/prompt";
import { createJev } from "./agent/system1";
import { buildToolCatalog } from "./agent/tools";
import { startApiServer } from "./api-server";
import { runCommand } from "./commands";
import { loadEnv } from "./env";
import { installMenu } from "./menu";
import { loadPinnedGroups, savePinnedGroups } from "./persistence";
import { seedState } from "./seed";
import { CHROME_USER_AGENT, configureSession } from "./session";
import { Store } from "./store";
import { ViewManager } from "./views";
import { VoiceController } from "./voice/voice-controller";

const SAVE_DEBOUNCE_MS = 500;
const PARTITION = "persist:voice-browser";

app.setName("Voice Browser");
app.userAgentFallback = CHROME_USER_AGENT;
// The agent reads and captures pages while the user is in another app, so pages keep rendering when the window is covered.
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-renderer-backgrounding");

async function start(): Promise<void> {
  await app.whenReady();
  const env = loadEnv(app.getAppPath());
  const dataDirectory = app.getPath("userData");
  const store = new Store((await loadPinnedGroups(dataDirectory)) ?? seedState(Date.now()));
  const browserSession = session.fromPartition(PARTITION);
  configureSession(browserSession);

  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 18 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#18181b" : "#f4f4f5",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true },
  });

  const sendUi = (event: UiEvent) => window.webContents.send(IPC.ui, event);
  const execute = (command: Command): Promise<unknown> => runCommand(command, { store, views, sendUi, voice });
  const agent = env.OPENROUTER_API_KEY
    ? new Agent({
        chat: createOpenRouterChat({
          apiKey: env.OPENROUTER_API_KEY,
          model: env.VB_AGENT_MODEL,
          reasoningEffort: env.VB_AGENT_REASONING_EFFORT,
        }),
        catalog: buildToolCatalog(),
        execute,
        describeState: () => `Now: ${new Date().toString()}\n${describeState(store.state)}`,
        onProgress: (text) => store.setVoice({ state: "thinking", text }),
      })
    : undefined;
  const system1 =
    env.OPENROUTER_API_KEY && env.VB_SYSTEM1 === "jev" ? createJev({ apiKey: env.OPENROUTER_API_KEY, model: env.VB_JEV_MODEL }) : undefined;
  console.log(`System 1: ${system1 ? env.VB_JEV_MODEL : "off"}; System 2: ${agent ? env.VB_AGENT_MODEL : "off"}`);
  const voice = new VoiceController({ store, env, agent, sendUi, system1, execute });
  const views: ViewManager = new ViewManager(window, browserSession, store, (url, openerPageId) => {
    const group = store.state.groups.find((g) => g.id === store.state.focusedGroupId);
    void execute({
      type: "page.open",
      url,
      reuse: false,
      placement: { type: "tab", groupId: group?.id },
      focus: true,
    }).catch((err: unknown) => console.warn(`Couldn't open ${url} from ${openerPageId}: ${errorMessage(err)}`));
  });

  const connection = await startApiServer(store, execute);
  let isSnapshotQueued = false;
  const sendSnapshot = () => {
    if (isSnapshotQueued) return;
    isSnapshotQueued = true;
    setImmediate(() => {
      isSnapshotQueued = false;
      const snapshot: AppSnapshot = { browser: store.state, voice: store.voice, apiUrl: connection.url };
      if (!window.isDestroyed()) window.webContents.send(IPC.snapshot, snapshot);
    });
  };

  let saveTimer: NodeJS.Timeout | undefined;
  store.onChange(() => {
    views.sync(store.state);
    sendSnapshot();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      savePinnedGroups(dataDirectory, store.state).catch((err: unknown) =>
        console.error(`Couldn't save pinned groups: ${errorMessage(err)}`),
      );
    }, SAVE_DEBOUNCE_MS);
  });

  ipcMain.handle(IPC.command, async (_event, raw: unknown) => {
    const parsed = Command.safeParse(raw);
    if (!parsed.success) return { ok: false, error: parsed.error.message };
    try {
      return { ok: true, result: await execute(parsed.data) };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  });
  ipcMain.on(IPC.slots, (_event, slots: Slot[]) => views.setSlots(slots));
  ipcMain.on(IPC.suspendViews, (_event, isSuspended: boolean) => views.setSuspended(isSuspended));
  ipcMain.on(IPC.ready, () => sendSnapshot());
  ipcMain.on(IPC.audio, (_event, chunk: unknown) => voice.receiveAudio(chunk));

  installMenu({
    run: (command) => {
      execute(command).catch((err: unknown) => console.warn(`${command.type} failed: ${errorMessage(err)}`));
    },
    sendUi: (event) => {
      window.webContents.focus();
      sendUi(event);
    },
    focusedPageDevTools: () => {
      const pageId = focusedGroup(store.state)?.focusedPageId;
      if (pageId && store.state.pages[pageId]?.kind !== "widget") views.webContentsFor(pageId).openDevTools({ mode: "detach" });
    },
    chromeDevTools: () => window.webContents.openDevTools({ mode: "detach" }),
  });

  views.sync(store.state);
  await window.loadFile(path.join(__dirname, "renderer", "index.html"));
  window.show();
  console.log(`Voice Browser control API on ${connection.url} (token in ~/.voice-browser/api.json)`);

  app.on("window-all-closed", () => app.quit());
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

start().catch((err: unknown) => {
  console.error(err);
  app.exit(1);
});
