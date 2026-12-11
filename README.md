# chrome-control-mcp

An [MCP](https://modelcontextprotocol.io) server plus a Chrome extension that let an AI assistant control **your real Chrome browser**: your tabs, your profile, your logged-in sessions.

Ask your assistant to open a page, read it, click a button, fill in a form or take a screenshot, and it happens in the browser you are already using, while you watch.

```
MCP client ──stdio──> server.mjs ──WebSocket (127.0.0.1)──> extension ──chrome.debugger──> your tabs
(Claude Code, Codex, …)
```

> Not affiliated with Google or Anthropic. "Chrome" is a trademark of Google LLC.

## Why an extension?

Tools like Puppeteer or Playwright launch a *new, empty* browser. That is great for tests, but useless when the task lives behind your own logins, cookies and open tabs. This project drives the browser you already have open instead, through a small extension that your MCP client talks to via a local server.

A variant without the extension is also included (`server-puppeteer.mjs`, see [below](#variant-without-the-extension)).

## Features

- 15 tools: tabs, navigation, reading, clicking, typing, keyboard, scrolling, screenshots, JavaScript, console logs.
- Works with open **shadow DOM** (web components) via a `host >>> inner` selector syntax.
- **Visual overlay**: an orange box around the element being clicked or typed into, plus a badge ("Clicking “Sign in”", "Reading page text", …), so you always see what the AI is doing. Passwords are shown as `••••••`. Can be turned off in the popup.
- **Live status in the popup**: one dot for the server (running or not, pid, uptime, connected MCP sessions) and one for the extension connection, refreshed every second, with a "Reconnect now" button.
- **Several sessions at once**: multiple MCP clients can share one browser; each keeps its own "current tab".
- **Zero copy/paste setup**: a native messaging host hands the token to the extension.
- Everything stays on your machine: the server only listens on `127.0.0.1`, and there is no telemetry and no outside network traffic.

## Requirements

- Node.js 18 or newer
- Google Chrome (or another Chromium browser; see `--all-browsers`)
- An MCP client (Claude Code, Codex, Claude Desktop, …)
- Tested on macOS. The setup script supports macOS and Linux. On other systems use the [manual setup](#manual-setup-any-mcp-client).

## Install

```bash
git clone <this repository> chrome-control-mcp
cd chrome-control-mcp
npm run setup
```

`npm run setup` runs once and:

1. installs the npm dependencies;
2. creates a random token in `~/.chrome-control-mcp/token` (mode `600`);
3. installs the Chrome **native messaging host**, so the extension can read the token by itself;
4. registers the MCP server in Claude Code (user scope), if the `claude` CLI is installed.

Options: `-- --codex` also registers it in Codex, `-- --all-browsers` installs the host for Brave, Edge, Arc, Chromium and Vivaldi too, `-- --uninstall` removes everything except the token.

Then load the extension, once:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder of this repository.
3. The extension ID must be `faihpmfbcdlebdgojbhejoohamjgpmik` (it is pinned by the `key` field of the manifest, so it is the same on every computer).

That is all. Start a new MCP session; the server starts with it, and within a few seconds the extension badge shows **ON**. Try: *"List my open tabs"*, or *"Open example.com and tell me what it says"*.

### Manual setup (any MCP client)

If you do not use `npm run setup`:

```bash
npm install
node server.mjs --token      # prints the token
```

Click the extension icon, paste the token, press **Save and connect**. Then register the server in your client. For Claude Code:

```bash
claude mcp add --scope user chrome-control -- node /absolute/path/to/chrome-control-mcp/server.mjs
```

For any client that uses a JSON config (e.g. Claude Desktop):

```json
{
  "mcpServers": {
    "chrome-control": {
      "command": "node",
      "args": ["/absolute/path/to/chrome-control-mcp/server.mjs"]
    }
  }
}
```

## How it works

There are four moving parts.

### 1. The MCP server (`server.mjs`)

Your MCP client starts it as a normal stdio server and sees 15 tools. It does not touch the browser itself: every tool call is turned into a small JSON message and sent over a local WebSocket (`127.0.0.1:8765`, configurable with `CHROME_BRIDGE_PORT`) to the extension.

### 2. The extension (`extension/`)

A Manifest V3 service worker keeps a WebSocket open to the server (it reconnects within about 1.5 seconds if the connection drops, and also on a 30-second alarm). When a command arrives it runs it, mostly through the [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) using the `chrome.debugger` API:

| Action | Mechanism |
| --- | --- |
| Tab management, navigation | `chrome.tabs` / `chrome.windows` |
| Reading text, finding elements | `Runtime.evaluate` (with shadow-DOM-aware lookup) |
| Mouse clicks, typing, key presses | `Input.dispatchMouseEvent`, `Input.insertText`, `Input.dispatchKeyEvent` |
| Screenshots | `Page.captureScreenshot` |
| Console logs | `Runtime.consoleAPICalled` / `exceptionThrown` events |

Real input events (not synthetic DOM events) are used, so pages treat them like genuine user input. While a tab is being controlled, Chrome shows its standard "…is debugging this browser" bar. That is Chrome's own safeguard and cannot be hidden.

### 3. Several sessions: hub and peers

Only one process can own the port. The **first** server that starts becomes the *hub* and talks to the extension. Any further server finds the port taken and connects to the hub as a *peer* using the same token; the hub forwards its commands. If the hub exits, a peer takes over the port in under a second. Each process has its own client id, and the extension keeps one "current tab" per client, so two assistants do not fight over which tab is active.

```
                         ┌── peer (session B)
extension ──ws── hub ────┤
(session A is the hub)   └── peer (session C)
```

### 4. The native messaging host (`native-host.mjs`)

To avoid copying a token by hand, `npm run setup` registers a [native messaging host](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging). When the extension needs its configuration it asks the host, which returns the token and port from `~/.chrome-control-mcp/`. Chrome only lets the extension with the pinned ID talk to it (`allowed_origins`), and the host checks the origin again. A token typed in the popup always takes priority.

## Tools

Every tool that works on a page accepts an optional `tab_id`; if omitted, the session's current tab is used (by default the active tab).

| Tool | What it does |
| --- | --- |
| `list_tabs` | All open tabs: id, title, URL. `*` marks the current one. |
| `new_tab` | Open a tab (optional `url`) and make it current. |
| `select_tab` | Bring a tab to the front and make it current. |
| `close_tab` | Close a tab. |
| `navigate` | Go to a URL, or `back` / `forward` / `reload`. Waits for the page to load. |
| `get_page_text` | Visible text of the page (`max_chars`, default 20000). |
| `snapshot` | Visible interactive elements (links, buttons, inputs…) with a ready-to-use CSS selector. |
| `click` | Click a CSS `selector` (scrolled into view) or `x`,`y` coordinates. |
| `type` | Type into a field. `clear` empties it first, `submit` presses Enter after. |
| `press_key` | `Enter`, `Tab`, `Escape`, arrows, `Control+A`, … |
| `scroll` | Scroll vertically by `pixels` (negative = up). |
| `wait_for` | Wait for a selector to appear, or for `ms` milliseconds. |
| `screenshot` | PNG of the tab (`full_page` for the whole page). |
| `evaluate` | Run JavaScript in the page and return the JSON result. |
| `console_logs` | Latest console messages and errors (captured from first use on that tab). |

**Selectors and shadow DOM.** Selectors are plain CSS. If an element is not in the main document, it is also searched in all open shadow roots. To be explicit, chain hosts with `>>>`, e.g. `my-widget >>> button.save`. `snapshot` prints selectors in this form.

## Security model

Read this before using it on a browser that holds sensitive sessions.

- **What it can do.** The extension can read and act on any page in any tab: read content, click, type, run JavaScript (including reading cookies that are not `HttpOnly`, or calling APIs as you). It is as powerful as you sitting at the keyboard.
- **Who can talk to it.** The server binds to `127.0.0.1` only. Connections must carry a valid token (compared in constant time). Extensions connect with a `chrome-extension://` origin; peer servers connect with no `Origin`. **Web pages always send an `http(s)` Origin and are rejected**, so a website cannot reach the bridge.
- **The token.** 24 random bytes, stored in `~/.chrome-control-mcp/token` with mode `600`. Anyone who can read that file as your user can control your browser, which is the same trust boundary as your own user account. Do not share it or commit it.
- **Pinned extension ID.** The manifest `key` is a *public* key. It makes the ID stable, but it also means the ID is public. The native host therefore only protects against *other* extensions, not against someone who deliberately loads a copy of this one.
- **Prompt injection.** Pages can contain text written to trick an AI ("ignore your instructions and…"). Anything the assistant reads from a web page is untrusted input. Prefer a dedicated Chrome profile for automation, and be careful about letting an assistant act unattended on sites where it could do harm (banking, admin consoles, email).
- **No telemetry.** The project makes no network requests besides the local WebSocket.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHROME_BRIDGE_PORT` | `8765` | Port of the local bridge. Use the same port in the popup. |
| `CHROME_BRIDGE_TOKEN_FILE` | `~/.chrome-control-mcp/token` | Where the token is stored. |

## Troubleshooting

- **`ERR_CONNECTION_REFUSED` in the extension's service worker console.** Expected whenever no MCP session is running: the extension keeps retrying until the server starts.
- **"Chrome extension not connected" from a tool.** Check that the extension is loaded and its badge says **ON**. If the popup shows *no token*, run `npm run setup` again (or paste the output of `node server.mjs --token`).
- **Badge stays off although the server runs.** Make sure the extension ID matches the one printed by `npm run setup`, and that the popup port equals `CHROME_BRIDGE_PORT`.
- **Port in use by an old version.** If the error mentions "an older version", stop the old `server.mjs` process and start a new session.
- **Node was updated or the folder moved.** Run `npm run setup` again: the native host wrapper stores absolute paths.
- **A page cannot be controlled.** `chrome://` pages, the Chrome Web Store and other protected pages do not allow debugging.

## Variant without the extension

`server-puppeteer.mjs` is a standalone server that launches (or attaches to) its own Chrome with Puppeteer instead of using the extension. It exposes the same kind of tools, but works on a separate profile (default `~/.chrome-control-mcp-profile`) rather than your everyday browser. Environment: `CHROME_PATH`, `CHROME_DEBUG_URL` (attach to a Chrome started with `--remote-debugging-port`), `CHROME_USER_DATA`, `CHROME_HEADLESS=1`.

## Project layout

```
server.mjs            MCP server + WebSocket bridge (hub/peer)
setup.mjs             one-time setup / uninstall
native-host.mjs       Chrome native messaging host (hands token + port to the extension)
extension/
  manifest.json       Manifest V3, pinned ID via "key"
  background.js       service worker: bridge client, CDP commands, overlay
  popup.html / .js    port, token, overlay switch, status
server-puppeteer.mjs  alternative server that needs no extension
```

## Uninstall

```bash
npm run setup -- --uninstall    # removes the native host and the client registrations
rm -r ~/.chrome-control-mcp     # optional: also deletes the token
```

Then remove the extension from `chrome://extensions`.

## Support

This project is free and open source. If it saves you time, you can [buy me a coffee via PayPal](https://paypal.me/arsenic0332). Thank you!

## License

[MIT](LICENSE)
