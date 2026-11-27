// popup/popup.js
//
// Settings, and the buttons: Record / Stop (background.js saves a step on
// each action), Sharingan! (save one step now), Download steps (steps.txt,
// steps.json and, if chosen, the session's zip), New session. The work is done by background.js; when no
// background script runs (Firefox before 121) the popup saves steps itself
// with lib/steps.js, and recording is not available.

const $ = id => document.getElementById(id);
const sessionInput = $("session");
const noteInput    = $("note");
const stepEl       = $("step");
const statusEl     = $("status");
const recordBtn    = $("record");
const copyBtn      = $("copy");
const logBtn       = $("log");
const newBtn       = $("new-session");
const cssInput     = $("embed-css");
const zipInput     = $("zip");
const keysEl       = $("keys");

let hasBackground = false;
let rec = null;

const setStatus = (text, kind = "") => {
  statusEl.textContent = text;
  statusEl.className = kind;
};

async function render(showStatus = false) {
  const s = await chrome.storage.local.get(["session", "step", "log", "embedCss", "zip", "nextNote", "rec", "status"]);
  rec = s.rec || null;
  if (document.activeElement !== sessionInput) sessionInput.value = s.session || stamp();
  if (document.activeElement !== noteInput) noteInput.value = s.nextNote || "";
  cssInput.checked = s.embedCss !== false;
  zipInput.checked = s.zip !== false;
  stepEl.textContent = (rec ? "Recording · " : "") + `Next step: ${pad2(s.step || 1)}`;
  recordBtn.textContent = rec ? "■ Stop recording" : "● Record";
  recordBtn.classList.toggle("on", !!rec);
  logBtn.disabled = !(s.log || []).length;
  if (showStatus && hasBackground && s.status) setStatus(s.status.text, s.status.kind);
}

// Firefox MV3: host permissions are opt-in; ask from the click (first call).
async function askHosts() {
  try { await chrome.permissions.request({ origins: ["<all_urls>"] }); } catch (_) {}
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active tab");
  return tab.id;
}

// Ask the background; throws its error.
async function call(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (!r?.ok) throw new Error(r?.error || "No answer from the background script");
  return r;
}

// Runs a button's work, with its errors shown in the popup.
async function run(btn, busyText, work) {
  btn.disabled = true;
  if (busyText) setStatus(busyText);
  try {
    const text = await work();
    if (text) setStatus(text, "ok");
  } catch (err) {
    console.error("Sharingan error:", err);
    setStatus(err.message || "Unknown error", "error");
  } finally {
    btn.disabled = false;
    render();
  }
}

// ─── Buttons ─────────────────────────────────────────────────────────────────
recordBtn.addEventListener("click", () => run(recordBtn, "", async () => {
  if (rec) {
    setStatus("Saving the last step…");
    await call({ type: "stop" });
    return;
  }
  await askHosts();
  await call({ type: "record", tabId: await activeTabId() });
  window.close();  // so the next click on the page is the first step
}));

copyBtn.addEventListener("click", () => run(copyBtn, "Capturing…", async () => {
  await askHosts();
  await chrome.storage.local.set({ nextNote: noteInput.value });
  const tabId = await activeTabId();
  if (hasBackground) { await call({ type: "capture", tabId }); return; }
  return (await saveStep({ tabId })).text;
}));

logBtn.addEventListener("click", () => run(logBtn, "", async () => {
  if (hasBackground) { await call({ type: "log" }); return; }
  return `Saved ${await downloadLog(await loadState())}`;
}));

newBtn.addEventListener("click", () => run(newBtn, "", async () => {
  if (hasBackground) { await call({ type: "new-session" }); return; }
  await newSession();
  return "New session started";
}));

sessionInput.addEventListener("change", async () => {
  await chrome.storage.local.set({ session: safeName(sessionInput.value || stamp(), 60) });
  render();
});

noteInput.addEventListener("input", () => chrome.storage.local.set({ nextNote: noteInput.value }));

cssInput.addEventListener("change", () => chrome.storage.local.set({ embedCss: cssInput.checked }));
zipInput.addEventListener("change", () => chrome.storage.local.set({ zip: zipInput.checked }));

chrome.storage.onChanged.addListener((changes, area) => { if (area === "local") render(!!changes.status); });

// ─── Start ───────────────────────────────────────────────────────────────────
(async () => {
  try { hasBackground = !!(await call({ type: "ping" })); } catch (_) { hasBackground = false; }
  if (!hasBackground) {
    recordBtn.disabled = true;
    recordBtn.title = "Recording needs the background script (Firefox 121 or newer, or Chrome)";
    keysEl.textContent = "Recording needs Firefox 121 or newer.";
  } else {
    try {
      const keys = Object.fromEntries((await chrome.commands.getAll()).map(c => [c.name, c.shortcut]));
      const parts = [keys["save-step"] && `${keys["save-step"]} save a step`,
                     keys["toggle-recording"] && `${keys["toggle-recording"]} record`].filter(Boolean);
      keysEl.textContent = parts.join(" · ");
    } catch (_) { /* keep the default text */ }
  }
  render(true);
})();
