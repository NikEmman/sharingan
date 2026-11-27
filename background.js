// background.js
//
// Saves steps for the popup and the keyboard shortcuts, and runs recording:
// while a tab is recorded, content/recorder.js in each of its frames reports
// every click, Enter and Escape, and each one is saved as a step (see
// lib/steps.js). Pages and frames that load while recording get the recorder
// too, and so do windows the recorded tab opens.
//
// Chrome runs this as a service worker (it loads the shared files here);
// Firefox as a background page with them listed in the manifest. Either may
// be stopped when idle, so everything it needs is in chrome.storage.local.

if (typeof importScripts === "function") importScripts("content/capture.js", "lib/store.js", "lib/zip.js", "lib/steps.js");

// One job at a time, in the order the messages came: steps are numbered,
// and a form change must land before the click that follows it.
let chain = Promise.resolve();
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

const getRec = async () => (await chrome.storage.local.get("rec")).rec || null;

async function setRec(rec) {
  await chrome.storage.local.set({ rec });
  showBadge(rec);
}

function showBadge(rec) {
  chrome.action.setBadgeText({ text: rec ? "REC" : "" });
  if (rec) chrome.action.setBadgeBackgroundColor({ color: "#e20d0d" });
}

function report(text, kind = "") {
  chrome.storage.local.set({ status: { text, kind } });
  if (kind !== "error") return;
  console.error("Sharingan error:", text);
  chrome.notifications?.create({
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/sharingan-48.png"),
    title: "Sharingan Error",
    message: text,
  });
}

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new Error("No active tab");
  return tab.id;
}

// ─── Recording ───────────────────────────────────────────────────────────────
// Puts the recorder in the tab's frames (all of them, or the given ones).
async function inject(tabId, frameIds) {
  const { embedCss } = await loadState();
  const target = frameIds ? { tabId, frameIds } : { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, files: ["content/capture.js", "content/recorder.js"] });
  await chrome.scripting.executeScript({
    target,
    func: css => globalThis.sharinganRecorder?.start({ embedCss: css }),
    args: [embedCss],
  });
}

async function startRecording(tabId) {
  const rec = await getRec();
  if (rec) await stopRecording();
  await inject(tabId);
  await chrome.storage.local.set({ pending: [] });
  await setRec({ tabs: [tabId], last: tabId });
  report("Recording: each click, Enter or Escape saves a step", "ok");
  return {};
}

// Saves the page as it is now as the last step, then steps.txt, steps.json
// and (option) the session's zip.
async function stopRecording() {
  const rec = await getRec();
  if (!rec) return {};
  await setRec(null);
  for (const tabId of rec.tabs) {
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => globalThis.sharinganRecorder?.stop(),
    }).catch(() => {});
  }
  let text = "Recording stopped";
  try {
    const r = await saveStep({ tabId: rec.last, action: { type: "stop", time: new Date().toISOString() } });
    text = `Recording stopped. ${r.text}`;
  } catch (e) {
    text = `Recording stopped; the last page could not be saved: ${e.message}`;
  }
  try {
    text += `; ${await downloadLog(await loadState())} saved`;
  } catch (e) {
    return report(`${text}; steps.txt/steps.json/zip failed: ${e.message}`, "error"), {};
  }
  report(text, "ok");
  return {};
}

async function recorded(tabId) {
  const rec = await getRec();
  return rec?.tabs.includes(tabId) ? rec : null;
}

// ─── Messages ────────────────────────────────────────────────────────────────
const handlers = {
  // From the recorder.
  async action(msg, sender) {
    const tabId = sender.tab?.id;
    const rec = await recorded(tabId);
    if (!rec) return { ignored: true };
    if (rec.last !== tabId) await setRec({ ...rec, last: tabId });
    const acting = msg.page ? { ...msg.page, frameId: sender.frameId } : null;
    try {
      const r = await saveStep({ tabId, action: msg.action, acting });
      report(r.text, r.cssFailed ? "" : "ok");
    } catch (e) {
      report(e.message || String(e), "error");
    }
    return {};
  },

  async change(msg, sender) {
    if (!(await recorded(sender.tab?.id))) return { ignored: true };
    const { pending } = await loadState();
    pending.push(msg.change);
    await chrome.storage.local.set({ pending });
    return {};
  },

  // From the popup.
  ping: async () => ({}),
  record: msg => startRecording(msg.tabId),
  stop: () => stopRecording(),

  async capture(msg) {
    const tabId = msg.tabId ?? await activeTabId();
    const rec = await recorded(tabId);
    const r = await saveStep({ tabId, action: rec ? { type: "manual", time: new Date().toISOString() } : null, hover: !!rec });
    report(r.text, r.cssFailed ? "" : "ok");
    return r;
  },

  async log() {
    report(`Saved ${await downloadLog(await loadState())}`, "ok");
    return {};
  },

  async "new-session"() {
    await newSession();
    report("New session started", "ok");
    return {};
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const handler = msg && !msg.target && handlers[msg.type];
  if (!handler) return;
  serial(() => handler(msg, sender)).then(
    r => reply({ ok: true, ...r }),
    e => reply({ ok: false, error: e?.message || String(e) }),
  );
  return true;
});

// ─── Shortcuts ───────────────────────────────────────────────────────────────
// Alt+Shift+S: save a step now, without leaving the page (a hover menu stays
// open). Alt+Shift+R: start or stop recording the current tab.
chrome.commands.onCommand.addListener((command, tab) => {
  serial(async () => {
    const tabId = tab?.id ?? await activeTabId();
    if (command === "save-step") {
      const rec = await recorded(tabId);
      const r = await saveStep({ tabId, action: rec ? { type: "manual", time: new Date().toISOString() } : null, hover: !!rec });
      report(r.text, r.cssFailed ? "" : "ok");
    } else if (command === "toggle-recording") {
      if (await getRec()) await stopRecording();
      else await startRecording(tabId);
    }
  }).catch(e => report(e.message || String(e), "error"));
});

// ─── Following the recorded tab ──────────────────────────────────────────────
// A page or frame loaded in a recorded tab gets the recorder.
chrome.webNavigation.onDOMContentLoaded.addListener(d => {
  serial(async () => {
    if (await recorded(d.tabId)) await inject(d.tabId, [d.frameId]).catch(() => {});
  });
});

// A window or tab opened by a recorded tab (window.open, target=_blank) is
// recorded too.
chrome.webNavigation.onCreatedNavigationTarget.addListener(d => {
  serial(async () => {
    const rec = await recorded(d.sourceTabId);
    if (rec && !rec.tabs.includes(d.tabId)) await setRec({ ...rec, tabs: [...rec.tabs, d.tabId] });
  });
});

chrome.tabs.onRemoved.addListener(tabId => {
  serial(async () => {
    const rec = await recorded(tabId);
    if (!rec) return;
    const tabs = rec.tabs.filter(t => t !== tabId);
    if (tabs.length) return setRec({ tabs, last: rec.last === tabId ? tabs[tabs.length - 1] : rec.last });
    await setRec(null);
    try {
      report(`Recording stopped: the tab was closed; ${await downloadLog(await loadState())} saved`, "ok");
    } catch (e) {
      report(`Recording stopped: the tab was closed; steps.txt/steps.json/zip failed: ${e.message}`, "error");
    }
  });
});

// Tab ids do not survive a browser restart.
chrome.runtime.onStartup.addListener(() => { setRec(null); });
getRec().then(showBadge);
