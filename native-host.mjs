#!/usr/bin/env node
// Chrome native messaging host: hands the token and port to the extension,
// so nothing has to be copied by hand into the popup.
//
// Chrome starts it for every request (chrome.runtime.sendNativeMessage) and passes
// the calling extension's origin as the first argument. Chrome only starts it for
// the extensions listed in allowed_origins of the host manifest written by
// setup.mjs; we check the origin again here anyway.
//
// Protocol: JSON messages prefixed with a 4-byte little-endian length.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CONF_DIR = path.join(os.homedir(), ".chrome-control-mcp");
const TOKEN_FILE = process.env.CHROME_BRIDGE_TOKEN_FILE || path.join(CONF_DIR, "token");
const PORT = Number(process.env.CHROME_BRIDGE_PORT) || 8765;

function reply(obj) {
  const body = Buffer.from(JSON.stringify(obj));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]), () => process.exit(0));
}

// Allowed extension IDs, written by setup.mjs (same as allowed_origins in the host manifest)
function allowedOrigins() {
  try {
    const ids = JSON.parse(fs.readFileSync(path.join(CONF_DIR, "extension-ids.json"), "utf8"));
    return new Set(ids.map((id) => `chrome-extension://${id}/`));
  } catch {
    return null; // file missing: Chrome's own allowed_origins check still applies
  }
}

const origin = process.argv[2] || "";
const allowed = allowedOrigins();
if (allowed && !allowed.has(origin)) {
  reply({ ok: false, error: "origin not allowed" });
} else {
  // read (and ignore) the incoming message, then answer
  let buf = Buffer.alloc(0);
  process.stdin.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) answer();
  });
  process.stdin.on("end", answer);
  let done = false;
  function answer() {
    if (done) return;
    done = true;
    try {
      const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
      reply({ ok: true, token, port: PORT });
    } catch {
      reply({ ok: false, error: "no token: run npm run setup" });
    }
  }
}
