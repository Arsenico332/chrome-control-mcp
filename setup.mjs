#!/usr/bin/env node
// One-time setup for chrome-control-mcp. Afterwards you only need to load the extension in Chrome.
//
//   npm run setup                    install everything (token, native host, Claude Code registration)
//   npm run setup -- --codex         also register the server in Codex (~/.codex/config.toml)
//   npm run setup -- --all-browsers  native host for Brave, Edge, Arc, Chromium, Vivaldi too
//   npm run setup -- --uninstall     remove the native host and the registrations
//
// What it does:
//  1. npm dependencies (if missing)
//  2. token in ~/.chrome-control-mcp/token (mode 600), if there is none yet
//  3. native messaging host: the extension reads token and port by itself, no copy/paste
//  4. registers the MCP server in Claude Code (user scope), if not registered yet
//  5. with --codex: registers it in Codex as well

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const CONF_DIR = path.join(HOME, ".chrome-control-mcp");
const TOKEN_FILE = path.join(CONF_DIR, "token");
const HOST_NAME = "com.chrome_control_mcp.host";
const WRAPPER = path.join(CONF_DIR, "native-host.sh");
const SERVER = path.join(ROOT, "server.mjs");
const args = new Set(process.argv.slice(2));

// NativeMessagingHosts folders of the Chromium browsers on macOS / Linux.
const APP_SUPPORT = process.platform === "darwin" ? path.join(HOME, "Library", "Application Support") : path.join(HOME, ".config");
const BROWSERS = process.platform === "darwin"
  ? {
      "Google Chrome": "Google/Chrome", "Chrome Beta": "Google/Chrome Beta", "Chrome Canary": "Google/Chrome Canary",
      Chromium: "Chromium", Brave: "BraveSoftware/Brave-Browser", "Microsoft Edge": "Microsoft Edge",
      Vivaldi: "Vivaldi", Arc: "Arc/User Data",
    }
  : { "Google Chrome": "google-chrome", Chromium: "chromium", Brave: "BraveSoftware/Brave-Browser", "Microsoft Edge": "microsoft-edge" };

const ok = (m) => console.log(`  ✓ ${m}`);
const info = (m) => console.log(`  · ${m}`);
const warn = (m) => console.log(`  ! ${m}`);

// Extension ID: derived from the "key" field of the manifest (the same on every computer).
function extensionId() {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, "extension", "manifest.json"), "utf8"));
  if (!m.key) throw new Error("extension/manifest.json has no key field");
  const hex = crypto.createHash("sha256").update(Buffer.from(m.key, "base64")).digest("hex").slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join("");
}

// Chrome only by default; --all-browsers adds the other installed Chromium browsers.
function hostDirs(all = args.has("--all-browsers")) {
  return Object.entries(BROWSERS)
    .map(([name, rel]) => ({ name, base: path.join(APP_SUPPORT, rel) }))
    .filter(({ name, base }) => name === "Google Chrome" || (all && fs.existsSync(base)))
    .map(({ name, base }) => ({ name, dir: path.join(base, "NativeMessagingHosts") }));
}

function has(cmd) {
  try { execFileSync("/usr/bin/which", [cmd], { stdio: "ignore" }); return true; } catch { return false; }
}

function claudeRegistered() {
  try { execFileSync("claude", ["mcp", "get", "chrome-control"], { stdio: "ignore" }); return true; } catch { return false; }
}

const CODEX_CONFIG = path.join(HOME, ".codex", "config.toml");
const CODEX_BLOCK_START = "# >>> chrome-control-mcp (setup.mjs)";
const CODEX_BLOCK_END = "# <<< chrome-control-mcp";

function install() {
  console.log("chrome-control-mcp · setup\n");

  // 1. dependencies
  if (!fs.existsSync(path.join(ROOT, "node_modules", "ws"))) {
    info("installing npm dependencies…");
    execFileSync("npm", ["install", "--no-fund", "--no-audit"], { cwd: ROOT, stdio: "inherit" });
  }
  ok("npm dependencies");

  // 2. token
  fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(TOKEN_FILE)) {
    fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString("hex") + "\n", { mode: 0o600 });
    ok(`token created in ${TOKEN_FILE}`);
  } else ok(`token already present in ${TOKEN_FILE}`);
  fs.chmodSync(TOKEN_FILE, 0o600);

  // 3. native messaging host
  // Chrome starts the host with a minimal PATH: the wrapper uses the absolute path of node.
  const id = extensionId();
  fs.writeFileSync(WRAPPER, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, "native-host.mjs")}" "$@"\n`, { mode: 0o755 });
  fs.chmodSync(WRAPPER, 0o755);
  fs.writeFileSync(path.join(CONF_DIR, "extension-ids.json"), JSON.stringify([id]) + "\n", { mode: 0o600 });
  const manifest = {
    name: HOST_NAME,
    description: "chrome-control-mcp: hands the token and port to the extension",
    path: WRAPPER,
    type: "stdio",
    allowed_origins: [`chrome-extension://${id}/`],
  };
  for (const { name, dir } of hostDirs()) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${HOST_NAME}.json`), JSON.stringify(manifest, null, 2) + "\n");
    ok(`native host for ${name}`);
  }

  // 4. Claude Code
  if (!has("claude")) warn("Claude Code not found: register the server by hand (see README)");
  else if (claudeRegistered()) ok("Claude Code: chrome-control already registered");
  else {
    execFileSync("claude", ["mcp", "add", "--scope", "user", "chrome-control", "--", "node", SERVER], { stdio: "ignore" });
    ok("Claude Code: chrome-control registered (user scope)");
  }

  // 5. Codex (only on request)
  if (args.has("--codex")) {
    const cur = fs.existsSync(CODEX_CONFIG) ? fs.readFileSync(CODEX_CONFIG, "utf8") : "";
    if (/^\[mcp_servers\.(chrome-control|"chrome-control")\]/m.test(cur)) ok("Codex: chrome-control already registered");
    else {
      fs.mkdirSync(path.dirname(CODEX_CONFIG), { recursive: true });
      if (cur) fs.copyFileSync(CODEX_CONFIG, CODEX_CONFIG + ".bak-chrome-control");
      const block = `\n${CODEX_BLOCK_START}\n[mcp_servers.chrome-control]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(SERVER)}]\n${CODEX_BLOCK_END}\n`;
      fs.appendFileSync(CODEX_CONFIG, block);
      ok(`Codex: chrome-control registered in ${CODEX_CONFIG} (backup .bak-chrome-control)`);
    }
  } else info("Codex: not registered (add --codex to do it)");

  console.log(`
Done. Last step, only once:
  1. Chrome → chrome://extensions → turn on "Developer mode"
  2. "Load unpacked" → ${path.join(ROOT, "extension")}
     (if it was already loaded: remove the old one and load it again)
  3. The ID must be ${id}. The token arrives by itself: the badge turns ON as soon as an MCP session starts.
`);
}

function uninstall() {
  console.log("chrome-control-mcp · uninstall\n");
  for (const { name, dir } of hostDirs(true)) {
    const f = path.join(dir, `${HOST_NAME}.json`);
    if (fs.existsSync(f)) { fs.rmSync(f); ok(`native host removed from ${name}`); }
  }
  for (const f of [WRAPPER, path.join(CONF_DIR, "extension-ids.json")]) if (fs.existsSync(f)) fs.rmSync(f);
  if (has("claude") && claudeRegistered()) {
    try { execFileSync("claude", ["mcp", "remove", "--scope", "user", "chrome-control"], { stdio: "ignore" }); ok("Claude Code: registration removed"); }
    catch { warn("Claude Code: remove it by hand with `claude mcp remove chrome-control`"); }
  }
  if (fs.existsSync(CODEX_CONFIG)) {
    const cur = fs.readFileSync(CODEX_CONFIG, "utf8");
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\n?${esc(CODEX_BLOCK_START)}[\\s\\S]*?${esc(CODEX_BLOCK_END)}\\n?`);
    if (re.test(cur)) { fs.writeFileSync(CODEX_CONFIG, cur.replace(re, "\n")); ok("Codex: registration removed"); }
  }
  info(`token left in ${TOKEN_FILE} (delete it by hand if you want)`);
}

try {
  args.has("--uninstall") ? uninstall() : install();
} catch (e) {
  console.error(`\nError: ${e.message}`);
  process.exit(1);
}
