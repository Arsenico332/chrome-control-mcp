#!/usr/bin/env node
// MCP server (stdio) + WebSocket bridge to the "Chrome Control MCP" extension.
// The server listens on 127.0.0.1 only; the extension authenticates with a token.
//
//   node server.mjs           start the MCP server
//   node server.mjs --token   print the token to paste into the extension
//
// Env: CHROME_BRIDGE_PORT (default 8765), CHROME_BRIDGE_TOKEN_FILE

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PORT = Number(process.env.CHROME_BRIDGE_PORT) || 8765;
const TOKEN_FILE =
  process.env.CHROME_BRIDGE_TOKEN_FILE || path.join(os.homedir(), ".chrome-control-mcp", "token");
const TIMEOUT_MS = 45000;

function loadToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    const t = crypto.randomBytes(24).toString("hex");
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
    return t;
  }
}
const TOKEN = loadToken();

if (process.argv.includes("--token")) {
  console.log(TOKEN);
  process.exit(0);
}

const sameToken = (a) => {
  const x = Buffer.from(String(a)), y = Buffer.from(TOKEN);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- bridge ----------
// Several MCP sessions can run at the same time. The first process that gets the
// port is the "hub": it talks to the extension. The others find the port taken and
// connect to the hub as "peers" (same token); the hub forwards their commands to
// the extension. If the hub exits, a peer takes its place.
//
//   extension ──ws──> hub <──ws── peer, peer, …
//
// Every process has a client id: the extension keeps one "current tab" per client.

const CLIENT_ID = `mcp-${process.pid}`;
const send_ = (sock, obj) => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify(obj));

let mode = null;        // "hub" | "peer" | null (starting / reconnecting)
let bridgeError = null; // last startup error, surfaced to the tools
let ext = null;         // hub: authenticated extension socket
let upstream = null;    // peer: socket to the hub
let wss = null;
const pending = new Map(); // this process's commands: id -> { resolve, reject, timer }
const routed = new Map();  // hub: id sent to the extension -> { sock, id } of the peer
let nextId = 1;
let retryTimer = null;
const peers = new Set();   // hub: client ids of the connected peers
const STARTED = Date.now();
let VERSION = "?";
try { VERSION = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")).version; } catch {}

// Live status sent to the extension, shown in its popup.
const hubStatus = () => ({
  type: "status",
  server: { pid: process.pid, version: VERSION, port: PORT, startedAt: STARTED, sessions: peers.size + 1 },
});
const pushStatus = () => ext && send_(ext, hubStatus());

function failPending(reason) {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); pending.delete(id); }
}

function settle(msg) {
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  clearTimeout(p.timer);
  msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error));
}

function scheduleStart(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(start, ms);
}

function start() {
  mode = null;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: PORT,
    // extension: Origin chrome-extension://… ; peer (Node): no Origin.
    // Web pages always send an http(s) Origin and are rejected.
    verifyClient: ({ origin }) => origin === undefined || origin.startsWith("chrome-extension://"),
  });
  server.once("listening", () => {
    wss = server;
    mode = "hub";
    bridgeError = null;
    console.error(`[bridge] hub on 127.0.0.1:${PORT}`);
  });
  server.on("error", (e) => {
    if (mode === "hub") return console.error("[bridge]", e.message);
    server.close();
    if (e.code === "EADDRINUSE") connectAsPeer();
    else { bridgeError = e.message; scheduleStart(3000); }
  });
  server.on("connection", onHubConnection);
}

function onHubConnection(sock, req) {
  const isExt = typeof req.headers.origin === "string";
  let authed = false;
  let peerId = null;
  const timer = setTimeout(() => !authed && sock.close(4001, "auth timeout"), 5000);

  sock.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!authed) {
      const role = msg.role === "peer" ? "peer" : "ext";
      if (msg.type !== "hello" || !sameToken(msg.token) || (role === "peer") === isExt) {
        return sock.close(4003, "invalid token");
      }
      authed = true;
      clearTimeout(timer);
      if (role === "ext") {
        if (ext && ext !== sock) ext.close(4002, "replaced");
        ext = sock;
        console.error("[bridge] extension connected");
      } else {
        peerId = String(msg.client || "peer");
        peers.add(peerId);
        pushStatus();
        console.error(`[bridge] peer connected: ${peerId}`);
      }
      return send_(sock, role === "ext" ? { ...hubStatus(), type: "ready" } : { type: "ready" });
    }

    if (sock === ext && msg.type === "ping") {
      send_(sock, { ...hubStatus(), type: "pong" });
    } else if (sock === ext && msg.type === "result") {
      const r = routed.get(msg.id);
      if (r) { routed.delete(msg.id); send_(r.sock, { ...msg, id: r.id }); }
      else settle(msg);
    } else if (peerId && msg.type === "cmd") {
      if (!ext) return send_(sock, { type: "result", id: msg.id, ok: false, error: EXT_MISSING });
      const id = nextId++;
      routed.set(id, { sock, id: msg.id });
      send_(ext, { type: "cmd", id, name: msg.name, args: msg.args, client: peerId });
    }
  });

  sock.on("close", () => {
    clearTimeout(timer);
    if (sock === ext) {
      ext = null;
      failPending("Extension disconnected");
      for (const [id, r] of routed) { send_(r.sock, { type: "result", id: r.id, ok: false, error: "Extension disconnected" }); routed.delete(id); }
      console.error("[bridge] extension disconnected");
    } else if (peerId) {
      for (const [id, r] of routed) if (r.sock === sock) routed.delete(id);
      peers.delete(peerId);
      pushStatus();
      console.error(`[bridge] peer disconnected: ${peerId}`);
    }
  });
}

function connectAsPeer() {
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}`);
  let ready = false;
  sock.on("open", () => send_(sock, { type: "hello", role: "peer", token: TOKEN, client: CLIENT_ID }));
  sock.on("message", (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.type === "ready") {
      ready = true;
      upstream = sock;
      mode = "peer";
      bridgeError = null;
      console.error(`[bridge] peer attached to the hub on ${PORT}`);
    } else if (msg.type === "result") settle(msg);
  });
  sock.on("unexpected-response", (_req, res) => {
    bridgeError = `Port ${PORT} is served by something that does not accept peers (HTTP ${res.statusCode}): probably an older version of chrome-control-mcp. Restart that session or stop the process.`;
    sock.terminate();
  });
  sock.on("error", (e) => { if (!bridgeError) bridgeError = e.message; });
  sock.on("close", (code) => {
    if (upstream === sock) upstream = null;
    if (ready) {
      failPending("Hub disconnected, try again");
      bridgeError = null;
      scheduleStart(200 + Math.random() * 300); // the hub exited: try to take its place
    } else {
      if (code === 4003) bridgeError = `Token rejected by the hub on port ${PORT}.`;
      scheduleStart(3000);
    }
    mode = null;
  });
}

const EXT_MISSING = "Chrome extension not connected. Open Chrome and check that the extension is loaded and that it has the token (run `npm run setup`, or paste the output of `node server.mjs --token` into the popup).";

async function waitBridge(ms = 4000) {
  const end = Date.now() + ms;
  while (!mode && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
}

async function send(name, args) {
  await waitBridge();
  if (mode === "hub" && !ext) {
    // the extension reconnects every few seconds: give it a moment
    const end = Date.now() + 5000;
    while (!ext && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
    if (!ext) throw new Error(EXT_MISSING);
  }
  const target = mode === "hub" ? ext : mode === "peer" ? upstream : null;
  if (!target) throw new Error(bridgeError || "Bridge not ready");
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout on ${name}`)); }, TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    send_(target, { type: "cmd", id, name, args, client: CLIENT_ID });
  });
}

start();

// When the MCP client closes stdio, exit: this frees the port for a peer.
const quit = () => process.exit(0);
process.stdin.on("end", quit);
process.stdin.on("close", quit);
process.on("SIGTERM", quit);
process.on("SIGINT", quit);

// ---------- MCP ----------
const server = new McpServer({ name: "chrome-control", version: "2.0.0" });
const tab_id = z.number().int().optional().describe("Tab ID (default: current tab)");

function def(name, description, shape) {
  server.tool(name, description, shape, async (args) => {
    try {
      const r = await send(name, args);
      return { content: [r.type === "image" ? { type: "image", data: r.data, mimeType: r.mimeType } : { type: "text", text: r.text }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Error: ${e.message}` }] };
    }
  });
}

def("list_tabs", "List all open Chrome tabs (id, title, URL). * marks the current tab.", {});
def("new_tab", "Open a new tab (optional URL) and make it the current tab.", { url: z.string().optional() });
def("select_tab", "Bring a tab to the front and make it the current tab.", { tab_id: z.number().int() });
def("close_tab", "Close a tab (default: current tab).", { tab_id });
def("navigate", "Go to a URL, or 'back' / 'forward' / 'reload'.", { url: z.string(), tab_id });
def("get_page_text", "Visible text of the page.", { max_chars: z.number().int().positive().optional(), tab_id });
def("snapshot", "Interactive elements with a CSS selector to use in click/type.", { limit: z.number().int().positive().optional(), tab_id });
def("click", "Click a CSS selector or x,y coordinates.", { selector: z.string().optional(), x: z.number().optional(), y: z.number().optional(), tab_id });
def("type", "Type text into a field. clear empties it first, submit presses Enter afterwards.", { selector: z.string(), text: z.string(), clear: z.boolean().optional(), submit: z.boolean().optional(), tab_id });
def("press_key", "Press a key (Enter, Tab, Escape, ArrowDown, Control+A…).", { key: z.string(), tab_id });
def("scroll", "Scroll vertically by N pixels (negative = up).", { pixels: z.number(), tab_id });
def("wait_for", "Wait for a CSS selector or for N milliseconds.", { selector: z.string().optional(), ms: z.number().int().min(0).max(30000).optional(), tab_id });
def("screenshot", "PNG screenshot of the tab.", { full_page: z.boolean().optional(), tab_id });
def("evaluate", "Run JavaScript in the page and return the JSON result.", { script: z.string(), tab_id });
def("console_logs", "Latest console messages/errors (captured from the first use on that tab).", { clear: z.boolean().optional(), tab_id });

await server.connect(new StdioServerTransport());
