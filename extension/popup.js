const $ = (id) => document.getElementById(id);

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function show(dot, cls, title, sub) {
  $(dot).className = `dot ${cls}`;
  $(`${dot.slice(0, 3)}Title`).textContent = title;
  $(`${dot.slice(0, 3)}Sub`).textContent = sub;
}

let lastSeenShown = 0;

function render(st) {
  const now = st.now || Date.now();
  const port = st.port || 8765;
  const srv = st.server;
  const connected = st.state === "connected" && st.socket === 1;

  // Server row
  if (connected) {
    const parts = [`port ${port}`];
    if (srv) {
      parts.push(`pid ${srv.pid}`, `v${srv.version}`, `up ${ago(now - srv.startedAt)}`);
      parts.push(`${srv.sessions} MCP session${srv.sessions === 1 ? "" : "s"}`);
    } else {
      parts.push("details need a newer server: restart the Claude session");
    }
    show("srvDot", "ok", "Server: running", parts.join(" · "));
  } else if (st.state === "connecting") {
    show("srvDot", "warn", "Server: checking…", `port ${port}`);
  } else if (st.state === "server-down") {
    show("srvDot", "bad", "Server: not running", `Nothing on port ${port}. Start a Claude session (it starts the server) or run npm start.`);
  } else if (st.state === "no-token") {
    show("srvDot", "bad", "Server: unknown", st.detail);
  } else {
    show("srvDot", "warn", "Server: unreachable", st.detail || `port ${port}`);
  }

  // Extension row
  if (connected) {
    const seen = st.lastSeen && srv ? ` · last reply ${ago(now - st.lastSeen)} ago` : "";
    show("extDot", "ok", "Extension: connected", `for ${ago(now - st.since)}${seen}`);
    if (st.lastSeen && st.lastSeen !== lastSeenShown) {
      lastSeenShown = st.lastSeen;
      const d = $("extDot");
      d.classList.remove("live"); void d.offsetWidth; d.classList.add("live");
    }
  } else if (st.state === "connecting") {
    show("extDot", "warn", "Extension: connecting…", "");
  } else {
    show("extDot", "bad", "Extension: disconnected", `${st.detail || ""}${st.detail ? " · " : ""}retrying automatically (${ago(now - st.since)})`);
  }
}

async function poll() {
  try {
    const st = await chrome.runtime.sendMessage({ type: "get-status" });
    if (st) render(st);
  } catch {
    show("extDot", "bad", "Extension: service worker not responding", "Reload the extension in chrome://extensions");
  }
}

async function load() {
  const { port = 8765, token = "", overlay = true, tokenSource } =
    await chrome.storage.local.get(["port", "token", "overlay", "tokenSource"]);
  $("source").textContent = tokenSource === "auto" && !token ? "Token: automatic (npm run setup)" : token ? "Token: manual" : "";
  $("overlay").checked = overlay !== false;
  $("port").value = port;
  $("token").value = token;
  poll();
  setInterval(poll, 1000);
}

$("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    port: Number($("port").value) || 8765,
    token: $("token").value.trim(),
  });
  chrome.runtime.sendMessage({ type: "reconnect" });
});

$("retry").addEventListener("click", () => chrome.runtime.sendMessage({ type: "reconnect" }));

$("overlay").addEventListener("change", () => chrome.storage.local.set({ overlay: $("overlay").checked }));

load();
