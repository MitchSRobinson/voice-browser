import { app, Menu, type MenuItemConstructorOptions } from "electron";
import type { UiEvent } from "../shared/ipc";
import type { Command } from "../shared/schemas";
import { DEMO_MEETING_LAYOUT } from "./seed";

type MenuActions = {
  run: (command: Command) => void;
  sendUi: (event: UiEvent) => void;
  focusedPageDevTools: () => void;
  chromeDevTools: () => void;
};

/** Keyboard shortcuts live in the menu so they work whichever page has focus. */
export function installMenu(actions: MenuActions): void {
  const { run, sendUi } = actions;
  const template: MenuItemConstructorOptions[] = [
    { role: "appMenu" },
    { role: "editMenu" },
    {
      label: "Page",
      submenu: [
        { label: "Open in new tab…", accelerator: "CmdOrCtrl+T", click: () => sendUi({ type: "omnibox", mode: "new-tab" }) },
        { label: "Go to…", accelerator: "CmdOrCtrl+L", click: () => sendUi({ type: "omnibox", mode: "navigate" }) },
        { label: "Close page", accelerator: "CmdOrCtrl+W", click: () => run({ type: "page.close" }) },
        { type: "separator" },
        { label: "Back", accelerator: "CmdOrCtrl+[", click: () => run({ type: "page.back" }) },
        { label: "Forward", accelerator: "CmdOrCtrl+]", click: () => run({ type: "page.forward" }) },
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => run({ type: "page.reload" }) },
        { type: "separator" },
        {
          label: "Split to the right",
          accelerator: "CmdOrCtrl+\\",
          click: () => run({ type: "page.move", placement: { type: "split", side: "right" } }),
        },
        {
          label: "Split below",
          accelerator: "CmdOrCtrl+Shift+\\",
          click: () => run({ type: "page.move", placement: { type: "split", side: "bottom" } }),
        },
        { type: "separator" },
        { label: "Zoom in", accelerator: "CmdOrCtrl+=", click: () => run({ type: "page.zoom", zoom: "in" }) },
        { label: "Zoom in", accelerator: "CmdOrCtrl+Plus", visible: false, click: () => run({ type: "page.zoom", zoom: "in" }) },
        { label: "Zoom out", accelerator: "CmdOrCtrl+-", click: () => run({ type: "page.zoom", zoom: "out" }) },
        { label: "Actual size", accelerator: "CmdOrCtrl+0", click: () => run({ type: "page.zoom", zoom: "reset" }) },
        { type: "separator" },
        { label: "Developer tools for page", accelerator: "Alt+CmdOrCtrl+I", click: actions.focusedPageDevTools },
        { label: "Developer tools for browser", accelerator: "Alt+Shift+CmdOrCtrl+I", click: actions.chromeDevTools },
      ],
    },
    {
      label: "Group",
      submenu: [
        { label: "New group", accelerator: "CmdOrCtrl+Shift+N", click: () => run({ type: "group.create" }) },
        { label: "Done with this group", accelerator: "CmdOrCtrl+Shift+D", click: () => run({ type: "group.close" }) },
        { label: "Pin this group", click: () => run({ type: "group.pin", pinned: true }) },
        { label: "Unpin this group", click: () => run({ type: "group.pin", pinned: false }) },
        { type: "separator" },
        {
          label: "Demo: set up a meeting",
          accelerator: "CmdOrCtrl+Shift+M",
          click: () => run({ type: "group.create", name: "Partner call", layout: DEMO_MEETING_LAYOUT }),
        },
      ],
    },
    {
      label: "Voice",
      submenu: [{ label: "Start or stop listening", accelerator: "Alt+Space", click: () => run({ type: "voice.listen" }) }],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  app.setAboutPanelOptions({ applicationName: "Voice Browser", applicationVersion: app.getVersion() });
}
