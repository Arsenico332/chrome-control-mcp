// Service worker: connects to the local MCP server over WebSocket and runs its commands in the browser.

let ws = null;
let keepalive = null;
// Current tab per client: every MCP session (client) has its own.
const currentTabs = new Map(); // client -> tabId
const curTab = (a) => currentTabs.get(a.__client) ?? null;
const setCurTab = (a, id) => currentTabs.set(a.__client, id);
let retryTimer = null;
const attached = new Set();
const consoleLogs = new Map(); // tabId -> string[]

// Token and port: values typed in the popup win; otherwise they are requested
// from the native host installed by `npm run setup` (no copy/paste).
const NATIVE_HOST = "com.chrome_control_mcp.host";
let autoCfg = null; // { token, port } from the native host, kept in memory

async function nativeCfg() {
  if (autoCfg) return autoCfg;
  try {
    const r = await chrome.runtime.sendNativeMessage(NATIVE_HOST, { type: "get-config" });
    if (r?.ok && r.token) autoCfg = { token: r.token, port: r.port };
  } catch {} // host not installed: the manual token remains
  return autoCfg;
}

async function cfg() {
  const s = await chrome.storage.local.get(["port", "token"]);
  if (s.token) return { port: s.port || 8765, token: s.token, source: "manual" };
  const n = await nativeCfg();
  return { port: s.port || n?.port || 8765, token: n?.token || "", source: n ? "auto" : null };
}

// Live status, read by the popup. Only the current socket may change it: a late
// "close" from an old or replaced socket must not overwrite a newer connection.
let live = { state: "disconnected", since: Date.now(), detail: "", server: null, lastSeen: 0, port: 8765 };

function setStatus(state, extra = {}) {
  live = { ...live, ...extra, state, since: state === live.state ? live.since : Date.now() };
  chrome.storage.local.set({ status: state, live });
  const badge = { connected: ["ON", "#1a7f37"], connecting: ["…", "#9a6700"] }[state] || ["OFF", "#cf222e"];
  chrome.action.setBadgeText({ text: badge[0] });
  chrome.action.setBadgeBackgroundColor({ color: badge[1] });
}

async function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const { port, token, source } = await cfg();
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  if (!token) return setStatus("no-token", { detail: "No token: run npm run setup", server: null, port });
  chrome.storage.local.set({ tokenSource: source });
  if (live.state !== "connected") setStatus("connecting", { port });
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch {
    return setStatus("error", { detail: "Cannot open the WebSocket", server: null, port });
  }
  const sock = ws;
  let opened = false;
  sock.onopen = () => { opened = true; sock.send(JSON.stringify({ type: "hello", token })); };
  sock.onmessage = async (ev) => {
    if (ws !== sock) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "ready" || msg.type === "pong" || msg.type === "status") {
      setStatus("connected", { detail: "", lastSeen: Date.now(), port, server: msg.server || live.server });
      if (msg.type === "ready") {
        clearInterval(keepalive);
        keepalive = setInterval(() => sock.readyState === WebSocket.OPEN && sock.send(JSON.stringify({ type: "ping" })), 20000);
      }
    } else if (msg.type === "cmd") {
      let reply;
      try {
        const args = { ...(msg.args || {}), __client: msg.client || "default" };
        reply = { type: "result", id: msg.id, ok: true, result: await handle(msg.name, args) };
      } catch (e) {
        reply = { type: "result", id: msg.id, ok: false, error: String(e?.message || e) };
      }
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
    }
  };
  sock.onclose = (ev) => {
    if (ev.code === 4003) autoCfg = null; // token rejected: read it again from the native host
    if (ws !== sock) return; // stale socket: a newer connection owns the status
    clearInterval(keepalive);
    ws = null;
    const detail = !opened ? `Server not running (nothing on port ${port})`
      : ev.code === 4003 ? "Token rejected by the server"
      : ev.code === 4002 ? "Replaced by another connection"
      : "Connection to the server lost";
    setStatus(opened ? "disconnected" : "server-down", { detail, server: null });
    // quick reconnect: if the hub exited, another server takes the port in <1 s
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, 1500);
  };
  sock.onerror = () => {};
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create("reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => a.name === "reconnect" && connect());
function reconnect() {
  const old = ws;
  ws = null;
  clearInterval(keepalive);
  if (old) old.close();
  setTimeout(connect, 200);
}
chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
  if (m?.type === "reconnect") reconnect();
  else if (m?.type === "get-status") {
    // The popup asks every second: check the socket for real, ping the server, retry if down.
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
    else if (!ws) connect();
    sendResponse({ ...live, socket: ws ? ws.readyState : -1, now: Date.now() });
  }
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.token || changes.port)) reconnect();
});
connect();

// ---------- CDP ----------
async function ensureAttached(tabId) {
  if (attached.has(tabId)) return;
  await chrome.debugger.attach({ tabId }, "1.3");
  attached.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
}
async function cdp(tabId, method, params = {}) {
  await ensureAttached(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}
chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId));
chrome.debugger.onEvent.addListener((src, method, params) => {
  const push = (line) => {
    const l = consoleLogs.get(src.tabId) || [];
    l.push(line);
    if (l.length > 500) l.shift();
    consoleLogs.set(src.tabId, l);
  };
  if (method === "Runtime.consoleAPICalled") {
    push(`[${params.type}] ${params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`);
  } else if (method === "Runtime.exceptionThrown") {
    push(`[pageerror] ${params.exceptionDetails.exception?.description || params.exceptionDetails.text}`);
  }
});
chrome.tabs.onRemoved.addListener((id) => {
  attached.delete(id);
  consoleLogs.delete(id);
  for (const [c, t] of currentTabs) if (t === id) currentTabs.delete(c);
});

// Finds an element inside shadow DOMs too (web components).
// "a >>> b" = look for b inside the shadow root of a. Without ">>>", if the selector
// is not in the document it is searched in every open shadow root.
function deepQuery(sel) {
  const find = (root, s) => {
    const hit = root.querySelector(s);
    if (hit) return hit;
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) { const h = find(el.shadowRoot, s); if (h) return h; }
    }
    return null;
  };
  let scope = document, el = null;
  for (const part of sel.split(">>>").map((x) => x.trim())) {
    el = find(scope, part);
    if (!el) return null;
    scope = el.shadowRoot || el;
  }
  return el;
}

// Runs fn(...args) in the page and returns the value. fn can use deepQuery().
async function run(tabId, fn, ...args) {
  const expression = `(() => { const deepQuery = ${deepQuery.toString()}; return (${fn.toString()})(...${JSON.stringify(args)}); })()`;
  const r = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

async function resolveTab(args) {
  if (args.tab_id != null) {
    const t = await chrome.tabs.get(args.tab_id);
    setCurTab(args, t.id);
    return t.id;
  }
  const cur = curTab(args);
  if (cur != null) {
    try { await chrome.tabs.get(cur); return cur; } catch { currentTabs.delete(args.__client); }
  }
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!t) throw new Error("No active tab");
  setCurTab(args, t.id);
  return t.id;
}

function waitLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeout);
    function listener(id, info) { if (id === tabId && info.status === "complete") done(); }
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

const text = (t) => ({ type: "text", text: String(t) });

async function pageInfo(tabId) {
  const t = await chrome.tabs.get(tabId);
  return `${t.title} — ${t.url}`;
}

async function waitSelector(tabId, selector, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await run(tabId, (s) => !!deepQuery(s), selector)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Selector not found: ${selector}`);
}

const KEYS = {
  Enter: [13, "\r"], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, " "],
  ArrowLeft: [37], ArrowUp: [38], ArrowRight: [39], ArrowDown: [40],
  Home: [36], End: [35], PageUp: [33], PageDown: [34],
};
const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Cmd: 4, Shift: 8 };

async function pressKey(tabId, combo) {
  const parts = combo.split("+");
  const main = parts.pop();
  const modifiers = parts.reduce((m, p) => m | (MODS[p] || 0), 0);
  let key = main, code = main, vk, txt;
  if (KEYS[main]) {
    [vk, txt] = KEYS[main];
    if (main === "Space") key = " ";
  } else if (main.length === 1) {
    vk = main.toUpperCase().charCodeAt(0);
    code = /[a-z]/i.test(main) ? `Key${main.toUpperCase()}` : main;
    txt = main;
  } else throw new Error(`Unsupported key: ${main}`);
  const base = { key, code, windowsVirtualKeyCode: vk, modifiers };
  const printable = txt && !(modifiers & (2 | 4));
  await cdp(tabId, "Input.dispatchKeyEvent", { type: printable ? "keyDown" : "rawKeyDown", ...base, ...(printable ? { text: txt } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

// ---------- visual overlay ----------
// A box around the element + a badge in the bottom right with the current action.
// It lives in a shadow DOM outside <body>: it does not show up in innerText or in
// snapshot, it receives no clicks (pointer-events: none) and it uses CSSOM, so no CSP issues.

let overlayOn = true;
chrome.storage.local.get("overlay").then((s) => { overlayOn = s.overlay !== false; });
chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && c.overlay) overlayOn = c.overlay.newValue !== false;
});

function pageOverlay(o) {
  const ID = "__claude_control_overlay";
  let host = document.getElementById(ID);
  if (o.hide) { host?.remove(); return; }
  if (!host) {
    host = document.createElement("div");
    host.id = ID;
    host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    const root = host.attachShadow({ mode: "open" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      .badge{position:fixed;right:16px;bottom:16px;max-width:440px;display:flex;align-items:center;gap:8px;
        padding:8px 12px;border-radius:10px;background:rgba(24,24,27,.94);color:#fafafa;
        font:500 13px/1.35 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;
        box-shadow:0 8px 28px rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.12);
        opacity:0;transform:translateY(6px);transition:opacity .18s,transform .18s}
      .badge.on{opacity:1;transform:none}
      .who{color:#e8a68c;font-weight:600;flex:none}
      .dot{width:7px;height:7px;border-radius:50%;background:#d97757;flex:none;animation:p .9s ease-in-out infinite alternate}
      @keyframes p{to{opacity:.3}}
      .txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
      .box{position:fixed;border:2px solid #d97757;border-radius:6px;background:rgba(217,119,87,.10);
        box-shadow:0 0 0 4px rgba(217,119,87,.22);opacity:0;transition:opacity .15s}
      .pt{position:fixed;width:18px;height:18px;margin:-11px 0 0 -11px;border-radius:50%;
        border:2px solid #d97757;background:rgba(217,119,87,.35);opacity:0;transition:opacity .15s}
      .on{opacity:1}`);
    root.adoptedStyleSheets = [sheet];
    const el = (cls, parent = root) => parent.appendChild(Object.assign(document.createElement("div"), { className: cls }));
    el("box"); el("pt");
    const badge = el("badge");
    el("dot", badge);
    Object.assign(el("who", badge), { textContent: "Claude" });
    el("txt", badge);
    document.documentElement.appendChild(host);
  }
  const root = host.shadowRoot;
  const box = root.querySelector(".box"), pt = root.querySelector(".pt"), badge = root.querySelector(".badge");
  root.querySelector(".txt").textContent = o.label || "";
  badge.classList.add("on");
  if (o.rect) {
    const p = 4;
    Object.assign(box.style, {
      left: `${o.rect.x - p}px`, top: `${o.rect.y - p}px`,
      width: `${o.rect.w + 2 * p}px`, height: `${o.rect.h + 2 * p}px`,
    });
    box.classList.add("on");
  } else box.classList.remove("on");
  if (o.point) {
    Object.assign(pt.style, { left: `${o.point.x}px`, top: `${o.point.y}px` });
    pt.classList.add("on");
  } else pt.classList.remove("on");
  clearTimeout(window.__claudeOverlayTimer);
  window.__claudeOverlayTimer = setTimeout(() => {
    badge.classList.remove("on"); box.classList.remove("on"); pt.classList.remove("on");
  }, o.hold || 2500);
}

// Shows the overlay; never makes the action fail (e.g. chrome:// pages cannot be scripted).
async function showOverlay(tabId, o) {
  if (!overlayOn) return;
  try { await run(tabId, pageOverlay, o); } catch {}
}
async function hideOverlay(tabId) {
  try { await run(tabId, pageOverlay, { hide: true }); } catch {}
}
const shorten = (s, n = 50) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Labels for actions that have no specific element.
const LABELS = {
  get_page_text: () => "Reading page text",
  snapshot: () => "Scanning page elements",
  scroll: (a) => `Scrolling ${a.pixels >= 0 ? "down" : "up"} ${Math.abs(a.pixels)} px`,
  press_key: (a) => `Pressing ${a.key}`,
  wait_for: (a) => (a.selector ? `Waiting for ${shorten(a.selector, 40)}` : `Waiting ${a.ms ?? 1000} ms`),
  evaluate: () => "Running a script on the page",
  console_logs: () => "Reading the console",
};

// ---------- comandi ----------
const handlers = {
  async list_tabs(args) {
    const tabs = await chrome.tabs.query({});
    const cur = curTab(args);
    return text(tabs.map((t) => `${t.id}${t.id === cur ? "*" : ""}\t${t.title}\t${t.url}`).join("\n") || "No tabs");
  },

  async new_tab(args) {
    const { url } = args;
    const t = await chrome.tabs.create({ url: url || "about:blank", active: true });
    setCurTab(args, t.id);
    if (url) {
      await waitLoad(t.id);
      await showOverlay(t.id, { label: `Opened ${new URL((await chrome.tabs.get(t.id)).url).hostname}` });
    }
    return text(`Tab ${t.id}: ${await pageInfo(t.id)}`);
  },

  async select_tab(args) {
    const t = await chrome.tabs.update(args.tab_id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    setCurTab(args, t.id);
    await showOverlay(t.id, { label: "Working on this tab" });
    return text(`Active: ${await pageInfo(t.id)}`);
  },

  async close_tab(args) {
    const id = await resolveTab(args);
    await chrome.tabs.remove(id);
    return text("Tab closed");
  },

  async navigate(args) {
    const id = await resolveTab(args);
    const wait = waitLoad(id);
    if (args.url === "back") await chrome.tabs.goBack(id);
    else if (args.url === "forward") await chrome.tabs.goForward(id);
    else if (args.url === "reload") await chrome.tabs.reload(id);
    else await chrome.tabs.update(id, { url: /^[a-z][a-z0-9+.-]*:/i.test(args.url) ? args.url : `https://${args.url}` });
    await wait;
    const where = { back: "Going back", forward: "Going forward", reload: "Reloading the page" }[args.url];
    await showOverlay(id, { label: where || `Opened ${new URL((await chrome.tabs.get(id)).url).hostname}` });
    return text(await pageInfo(id));
  },

  async get_page_text(args) {
    const id = await resolveTab(args);
    const max = args.max_chars || 20000;
    const t = await run(id, () => document.body?.innerText || "");
    return text(t.length > max ? t.slice(0, max) + "\n…[truncated]" : t);
  },

  async snapshot(args) {
    const id = await resolveTab(args);
    const items = await run(id, (limit) => {
      const SEL = "a[href],button,input,textarea,select,[role=button],[role=link],[onclick]";
      // path inside its own root (document or shadow root)
      const localPath = (el) => {
        if (el.id) return `#${CSS.escape(el.id)}`;
        const root = el.getRootNode();
        const parts = [];
        while (el && el.nodeType === 1 && el !== document.body && el.parentNode !== root) {
          let part = el.tagName.toLowerCase();
          const sibs = [...el.parentNode.children].filter((c) => c.tagName === el.tagName);
          if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(el) + 1})`;
          parts.unshift(part);
          el = el.parentNode;
        }
        if (el && el.nodeType === 1 && el !== document.body) parts.unshift(el.tagName.toLowerCase());
        return root === document ? "body > " + parts.join(" > ") : parts.join(" > ");
      };
      // inside a shadow root: "host >>> inner"
      const fullPath = (el) => {
        const root = el.getRootNode();
        return root instanceof ShadowRoot ? `${fullPath(root.host)} >>> ${localPath(el)}` : localPath(el);
      };
      const found = [];
      const walk = (root) => {
        for (const el of root.querySelectorAll("*")) {
          if (found.length >= limit) return;
          if (el.matches(SEL)) {
            const r = el.getBoundingClientRect(), s = getComputedStyle(el);
            if (r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none") found.push(el);
          }
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      return found.map((el) => {
        const label = (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || el.title || "")
          .trim().replace(/\s+/g, " ").slice(0, 60);
        return `${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ""} "${label}" → ${fullPath(el)}`;
      });
    }, args.limit || 80);
    return text(items.join("\n") || "No interactive elements");
  },

  async click(args) {
    const id = await resolveTab(args);
    let { x, y } = args;
    let info;
    if (args.selector) {
      await waitSelector(id, args.selector);
      info = await run(id, (sel) => {
        const el = deepQuery(sel);
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        const label = (el.innerText || el.value || el.getAttribute("aria-label") || el.title || el.alt || el.placeholder
          || el.tagName.toLowerCase()).trim().replace(/\s+/g, " ").slice(0, 60);
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, label };
      }, args.selector);
      ({ x, y } = info);
      await showOverlay(id, { label: `Clicking “${shorten(info.label || "element")}”`, rect: info.rect });
    } else if (x == null || y == null) throw new Error("Provide either selector or x,y");
    else {
      const label = await run(id, (px, py) => {
        const el = document.elementFromPoint(px, py)?.closest("a,button,input,textarea,select,[role=button],[role=link]")
          || document.elementFromPoint(px, py);
        return el ? (el.innerText || el.value || el.getAttribute("aria-label") || el.title || el.alt || el.placeholder
          || el.tagName.toLowerCase()).trim().replace(/\s+/g, " ").slice(0, 60) : "";
      }, x, y).catch(() => "");
      await showOverlay(id, { label: `Clicking “${shorten(label || `${Math.round(x)}, ${Math.round(y)}`)}”`, point: { x, y } });
    }
    if (overlayOn) await pause(350); // time to see where it is about to click
    await cdp(id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await cdp(id, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await cdp(id, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return text("Clicked");
  },

  async type(args) {
    const id = await resolveTab(args);
    await waitSelector(id, args.selector);
    const field = await run(id, (sel, clear) => {
      const el = deepQuery(sel);
      el.scrollIntoView({ block: "center", inline: "nearest" });
      el.focus();
      if (clear) {
        if ("value" in el) { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); }
        else el.textContent = "";
      }
      const r = el.getBoundingClientRect();
      return { rect: { x: r.left, y: r.top, w: r.width, h: r.height }, secret: el.type === "password" };
    }, args.selector, !!args.clear);
    const shown = field.secret ? "••••••" : shorten(args.text.replace(/\s+/g, " "), 40);
    await showOverlay(id, { label: `Typing “${shown}”`, rect: field.rect });
    await cdp(id, "Input.insertText", { text: args.text });
    if (args.submit) await pressKey(id, "Enter");
    return text("Text entered");
  },

  async press_key(args) {
    const id = await resolveTab(args);
    await pressKey(id, args.key);
    return text(`Pressed ${args.key}`);
  },

  async scroll(args) {
    const id = await resolveTab(args);
    await run(id, (n) => window.scrollBy(0, n), args.pixels);
    return text("Scrolled");
  },

  async wait_for(args) {
    const id = await resolveTab(args);
    if (args.selector) await waitSelector(id, args.selector, 15000);
    else await new Promise((r) => setTimeout(r, args.ms ?? 1000));
    return text("OK");
  },

  async screenshot(args) {
    const id = await resolveTab(args);
    await hideOverlay(id); // the screenshot shows the page as it is, without the badge
    const r = await cdp(id, "Page.captureScreenshot", { format: "png", captureBeyondViewport: !!args.full_page });
    return { type: "image", data: r.data, mimeType: "image/png" };
  },

  async evaluate(args) {
    const id = await resolveTab(args);
    let r = await cdp(id, "Runtime.evaluate", { expression: args.script, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails && /SyntaxError/.test(r.exceptionDetails.exception?.description || "")) {
      // not an expression: try it as the body of an async function
      r = await cdp(id, "Runtime.evaluate", { expression: `(async()=>{${args.script}})()`, returnByValue: true, awaitPromise: true });
    }
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return text(JSON.stringify(r.result.value, null, 2) ?? "undefined");
  },

  async console_logs(args) {
    const id = await resolveTab(args);
    await ensureAttached(id);
    const logs = consoleLogs.get(id) || [];
    const out = logs.slice(-100).join("\n") || "No logs (capture starts the first time this tool is used on a tab)";
    if (args.clear) logs.length = 0;
    return text(out);
  },
};

async function handle(name, args) {
  const fn = handlers[name];
  if (!fn) throw new Error(`Unknown command: ${name}`);
  if (LABELS[name]) {
    try { await showOverlay(await resolveTab(args), { label: LABELS[name](args) }); } catch {}
  }
  return fn(args);
}
