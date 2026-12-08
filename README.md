# Voice Browser

A browser built to be driven by voice. The user talks to an agent; the agent drives the browser through a local API. This repo is the browser side: an Electron app with groups, nested layouts, widgets and an automation API.

## Run it

```sh
npm install
npm start          # builds, then opens the app
```

On first launch the sidebar has three pinned groups: Daily emails (Gmail), Calendar and Slack. Sign in to Google once and it sticks.

Press **⌘⇧M** to set up the demo meeting: Meet on the left, and agenda notes, a live transcript and a board deck in tabs on the right.

```sh
npm test           # layout and state logic
npm run typecheck
```

## Driving it from the agent

The app serves a control API on `http://127.0.0.1:7777`. Its token is in `~/.voice-browser/api.json`. The quickest way in is the CLI:

```sh
npm link           # once, puts `vb` on your path
vb state
vb page.open url=bbc.co.uk placement='{"type":"split","side":"right"}'
vb page.snapshot
vb page.click ref=e12
vb run - < examples/meeting.json
vb events
```

[docs/API.md](docs/API.md) covers every command, the events stream and how naming fits in. `GET /v1/schema` returns JSON Schema for every command, ready to turn into agent tools.

## How it's built

| Path | What's there |
| --- | --- |
| `src/shared/model.ts` | Groups, layouts and pages. |
| `src/shared/browser-state.ts`, `layout.ts` | Pure functions that change the state: open, move, close, split, tab. Unit tested. |
| `src/shared/schemas.ts` | Zod schemas for every command. The single source for validation, the API schema and the CLI. |
| `src/main/commands.ts` | Runs a command. The UI, menu, CLI and API all go through it. |
| `src/main/views.ts` | One Chromium view per web page, placed over the slots the UI lays out. |
| `src/main/automation.ts` | Snapshot, click, type, keys, scroll, find and screenshots for the agent. |
| `src/main/api-server.ts` | The local HTTP API and event stream. |
| `src/renderer/` | The browser chrome: sidebar, top bar, layouts, tabs, notes and transcript widgets. |
| `src/cli/cli.ts` | The `vb` CLI. |

Pinned groups are saved to `~/Library/Application Support/Voice Browser/state.json`. Dynamic groups are gone after a restart, by design.

## Shortcuts

| Keys | Does |
| --- | --- |
| ⌘L / ⌘T | Go to a URL / open one in a new tab |
| ⌘W | Close page |
| ⌘[ / ⌘] / ⌘R | Back / forward / reload |
| ⌘\ / ⌘⇧\ | Move the page into a split on the right / below |
| ⌘= / ⌘- / ⌘0 | Zoom |
| ⌘⇧N / ⌘⇧D | New group / done with this group |
| ⌘⇧M | Demo: set up a meeting |
| ⌥⌘I / ⌥⇧⌘I | Developer tools for the page / the browser |
