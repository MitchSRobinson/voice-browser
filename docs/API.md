# Voice Browser control API

Everything the browser can do goes through one list of **commands**. The chrome UI, the menu shortcuts, the `vb` CLI and the agent all send the same commands, so anything the user can do by hand, the agent can do by voice.

The API listens on `http://127.0.0.1:7777` (set `VB_PORT` to change it) while the app runs. It only accepts connections from this machine.

## Connecting

The app writes its address and a bearer token to `~/.voice-browser/api.json` (readable only by you). The token stays the same across restarts.

```sh
TOKEN=$(node -p 'require(require("os").homedir() + "/.voice-browser/api.json").token')
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7777/v1/state
```

| Route | What it does |
| --- | --- |
| `GET /v1/health` | `{"ok":true}` when the app is up. No token needed. |
| `GET /v1/state` | Every group, layout and page, plus the voice status. |
| `GET /v1/schema` | JSON Schema for every command, with a description of each. Generate the agent's tools from this. |
| `GET /v1/events` | Server-sent events as the browser changes (see [Events](#events)). |
| `POST /v1/commands` | Run one command. The body is the command as JSON. |

Every response is `{"ok": true, "result": …}` or `{"ok": false, "error": "…"}`. A malformed command gets HTTP 400 with the validation errors; a command that fails while running (no such page, page not on screen) gets HTTP 422.

## The model

- **Group**: a collection of work in the sidebar. *Pinned* groups (Daily emails, Calendar, Slack) survive restarts. *Dynamic* groups are temporary: close them with `group.close` when their task is done and the browser moves to the `returnTo` group or the most recently used one.
- **Layout**: how a group arranges its pages. A `split` (`row` or `column`, with relative `sizes`) or `tabs` (with an `activeIndex`). Layouts nest: the meeting layout is a split with Meet on the left and tabs on the right.
- **Page**: a web page, a document (PDF), or a widget (`notes` or `transcript`).

Every group, layout and page has an `id`, a `name` and a `nameSource` (`auto` for names the browser derives from titles, `agent` once something has called `rename`).

Most `page.*` commands take an optional `pageId`. Leave it out to act on the focused page.

## Commands

Run `vb schema` (or `GET /v1/schema`) for the exact schema. In brief:

### Groups and layout

| Command | Fields | Notes |
| --- | --- | --- |
| `group.create` | `name?`, `pinned?`, `layout?`, `focus?` | `layout` builds a whole arrangement in one go. See [examples/meeting.json](../examples/meeting.json). Returns `groupId` and `pageIds` in layout order. |
| `group.focus` | `groupId` | |
| `group.close` | `groupId?`, `returnTo?` | "The task is done." Closes every page in the group. |
| `group.pin` | `groupId?`, `pinned` | |
| `layout.resize` | `layoutId`, `sizes` | Relative sizes, one per child of the split. |
| `rename` | `id`, `name` | Any group, layout or page. For the naming model. |

A `layout` is any of:

```jsonc
{ "url": "https://…", "name": "optional", "kind": "web" | "document" }   // a page
{ "widget": "notes" | "transcript", "name": "optional", "text": "notes only" }
{ "split": "row" | "column", "children": [ … ], "sizes": [3, 2] }
{ "tabs": [ … ], "active": 0 }
```

### Pages

| Command | Fields | Notes |
| --- | --- | --- |
| `page.open` | `url`, `placement?`, `reuse?`, `kind?`, `name?`, `focus?` | `url` can be a URL, a bare domain or search words. With `reuse` (the default), an app that already has a page (Gmail, Calendar, Slack, Outlook) is reused, so "open my inbox" goes to the Daily emails group. Returns `pageId`, `groupId`, `isReused`. |
| `widget.open` | `widget`, `text?`, `name?`, `placement?` | |
| `page.navigate` | `url` | |
| `page.back`, `page.forward`, `page.reload`, `page.close` | | Closing the last page of a dynamic group closes the group. |
| `page.focus` | `pageId` | Switches group and tab as needed. |
| `page.move` | `placement` | |
| `page.zoom` | `zoom`: `in`, `out` or `reset` | |

`placement` says where a page goes:

```jsonc
{ "type": "tab" }                                   // new tab next to the focused page (the default)
{ "type": "tab", "groupId": "g_…" }                 // new tab in another group
{ "type": "split", "side": "right" }                // split the focused page: left, right, top or bottom
{ "type": "split", "side": "bottom", "besidePageId": "p_…" }
{ "type": "group", "name": "Reply to Sam" }         // a new dynamic group
```

### Reading and driving pages

| Command | Returns |
| --- | --- |
| `page.snapshot` | `title`, `url`, `headings`, `text` and `elements`: the links, buttons and fields, each with a `ref` such as `e12`. Add `includeHtml: true` for the HTML. On a widget it returns the notes text or transcript lines. |
| `page.screenshot` | `{ base64, width, height, mimeType }` of one page. The page must be on screen. |
| `window.screenshot` | The whole window as the user sees it: sidebar and every visible page. |
| `page.click` | `ref` from the latest snapshot, or `x` and `y` in page coordinates. |
| `page.type` | `text`, optional `ref`, `clear`, `submit` (press Enter). |
| `page.key` | `key` (`Enter`, `Escape`, `ArrowDown`, `a`…) and `modifiers`. |
| `page.scroll` | `direction` and `amount` in pixels, or `ref` to scroll an element into view. |
| `page.find` | Scrolls to and highlights the first heading (then text) that matches, and focuses the page. Works in notes and PDFs too. |
| `page.evaluate` | Runs JavaScript in the page and returns the value. |

Refs come from the latest snapshot. Take a new snapshot after the page changes.

PDFs keep their text out of reach of `page.snapshot`; use `page.screenshot` to read them and `page.find` to jump around them.

### Widgets and voice

| Command | Fields |
| --- | --- |
| `notes.set` | `pageId`, `text` (Markdown headings, lists and paragraphs) |
| `transcript.append` | `pageId`, `text`, `speaker?` |
| `voice.status` | `state`: `idle`, `listening`, `thinking` or `speaking`; `text?` shown when hovering the voice dot |
| `voice.listen` | `on?`: start or stop listening to the microphone. Leave it out to toggle. Stopping also cancels whatever the assistant is doing. Needs `DEEPGRAM_API_KEY`. |
| `agent.ask` | `text`: give the built-in assistant a request as if it were spoken. Returns `reply`, the `steps` it took and `isIgnored` (the words weren't meant for the browser, so it did nothing). One request runs at a time; a newer one replaces any still waiting. Needs `OPENROUTER_API_KEY`. |

The built-in assistant's tools are these same commands, minus `agent.ask` and `voice.status`.

## Events

`GET /v1/events` streams server-sent events. Each has an `event:` line with its type and a `data:` line with JSON:

| Event | Data |
| --- | --- |
| `group.created` | `groupId`, `isPinned` |
| `group.closed` | `groupId` |
| `page.opened` | `pageId`, `groupId` |
| `page.closed` | `pageId` |
| `page.navigated` | `pageId`, `url`, `isInPage` (true for single-page-app navigation such as opening a Gmail thread) |
| `focus.changed` | `groupId`, `pageId` |
| `voice.status` | `status` |

### Naming pages, layouts and groups

The browser gives everything a working name from page titles. For better names, listen for `page.opened`, `page.navigated` and `group.created`, then take a `page.snapshot` or `page.screenshot`, ask the naming model, and send `rename`. Debounce `page.navigated`; single-page apps fire it often.

## The `vb` CLI

`npm run build` creates `dist/cli.js`; `npm link` puts it on your path as `vb`. Values are parsed as JSON when they can be, so numbers, booleans, arrays and objects work.

```sh
vb state
vb events
vb page.open url=bbc.co.uk placement='{"type":"split","side":"right"}'
vb page.snapshot
vb page.click ref=e12
vb page.type ref=e4 text="hello" submit=true
vb page.find text="pricing"
vb voice.status state=thinking text="Finding your next meeting…"
vb run - < examples/meeting.json
vb screenshot shot.png window=true
```
