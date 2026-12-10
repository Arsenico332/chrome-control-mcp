const $ = (id) => document.getElementById(id);

async function load() {
  const { port = 8765, token = "", status = "disconnected", overlay = true, tokenSource } =
    await chrome.storage.local.get(["port", "token", "status", "overlay", "tokenSource"]);
  $("source").textContent = tokenSource === "auto" && !token ? "Token: automatic (npm run setup)" : token ? "Token: manual" : "";
  $("overlay").checked = overlay !== false;
  $("port").value = port;
  $("token").value = token;
  $("status").textContent = `Status: ${status}`;
}

$("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    port: Number($("port").value) || 8765,
    token: $("token").value.trim(),
  });
  chrome.runtime.sendMessage({ type: "reconnect" });
  $("status").textContent = "Status: connecting…";
});

$("overlay").addEventListener("change", () => chrome.storage.local.set({ overlay: $("overlay").checked }));

chrome.storage.onChanged.addListener((changes) => {
  if (changes.status) $("status").textContent = `Status: ${changes.status.newValue}`;
});

load();
