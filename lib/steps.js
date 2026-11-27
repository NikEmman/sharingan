// lib/steps.js
//
// Saving steps. Used by background.js, and by the popup itself when no
// background script runs (Firefox before 121 does not start one when the
// manifest also names Chrome's service_worker).
//
// Each step is saved as
//   sharingan/<session>/03-<page title>.html          the top page
//   sharingan/<session>/03-frame-<name>-<url>.html     every frame with content
// plus, on request or when recording stops, steps.txt and steps.json, and
// (option, on by default) sharingan/<session>.zip with all of them.
//
// State in chrome.storage.local:
//   session   folder name under Downloads/sharingan/
//   step      number of the next step
//   log       [{ step, time, title, url, files, note, action, changes }]
//   pending   form changes since the last step (recording), go into the next
//   nextNote  note for the next step, typed in the popup
//   embedCss  embed stylesheets (option)
//   zip       zip the session with steps.txt/steps.json (option)
//   rec       { tabs: [tabId…], last: tabId } while recording, else null
//   status    { text, kind } last result, shown by the popup

const pad2 = n => String(n).padStart(2, "0");

function stamp() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
}

async function loadState() {
  const s = await chrome.storage.local.get(["session", "step", "log", "pending", "nextNote", "embedCss", "zip"]);
  const st = {
    session:  s.session || stamp(),
    step:     s.step || 1,
    log:      s.log || [],
    pending:  s.pending || [],
    nextNote: s.nextNote || "",
    embedCss: s.embedCss !== false,
    zip:      s.zip !== false,
  };
  if (!s.session) await chrome.storage.local.set({ session: st.session });
  return st;
}

// ─── File names ──────────────────────────────────────────────────────────────
// Keep letters of any language; drop characters that are illegal in file names.
function safeName(s, max = 80) {
  return String(s)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim() || "page";
}

// The last meaningful part of a frame's URL: ".../prot_beta/pfo-folder-lov?x=1" → "pfo-folder-lov"
function urlPart(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop() || u.hostname || u.protocol;
    return last.replace(/\.html?$/i, "");
  } catch (_) {
    return "frame";
  }
}

// ─── Stylesheets the page could not read (other sites) ───────────────────────
// The extension may fetch them itself (host permission). On failure the
// original <link> is put back.
function absUrls(css, base) {
  return css.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, (m, q, u) => {
    if (!u || /^(data:|[a-z][a-z0-9+.-]*:|#)/i.test(u)) return m;
    try { return `url("${new URL(u, base).href}")`; } catch (_) { return m; }
  });
}

async function fillPendingCss(page) {
  let html = page.html, failed = 0;
  for (const { n, href, media } of page.pendingCss || []) {
    const tag = `<style data-sharingan-pending="${n}"></style>`;
    const attr = href.replace(/"/g, "&quot;");
    let rep;
    try {
      const res = await fetch(href, { credentials: "include" });
      if (!res.ok) throw new Error(res.status);
      const css = absUrls(await res.text(), href).replace(/<\/style/gi, "<\\/style");
      rep = `<style${media} data-sharingan-from="${attr}">\n${css}\n</style>`;
    } catch (_) {
      failed++;
      rep = `<link rel="stylesheet" href="${attr}"${media}>`;
    }
    html = html.split(tag).join(rep);
  }
  return { html, failed };
}

// ─── Download ───────────────────────────────────────────────────────────────
// Blob URLs. Pages (and Firefox's background page) can make them; Chrome's
// service worker cannot, so its offscreen document makes them there.
let offscreenDoc = null;
async function offscreen(op) {
  offscreenDoc ??= chrome.offscreen.createDocument({
    url: "offscreen/offscreen.html",
    reasons: ["BLOBS"],
    justification: "Make blob URLs of saved pages for chrome.downloads",
  }).catch(e => {
    // Still open from before the service worker restarted: fine.
    if (/single offscreen/i.test(e?.message || "")) return;
    offscreenDoc = null;
    throw e;
  });
  await offscreenDoc;
  const r = await chrome.runtime.sendMessage({ target: "sharingan-offscreen", ...op });
  if (r?.error) throw new Error(r.error);
  return r;
}

const canBlob = typeof URL.createObjectURL === "function";

function urlOf(blob) {
  const url = URL.createObjectURL(blob);
  return { url, revoke: () => URL.revokeObjectURL(url) };
}

function revoker(url) {
  return canBlob ? () => URL.revokeObjectURL(url) : () => offscreen({ op: "revoke", url }).catch(() => {});
}

async function textUrl(text, mime) {
  if (canBlob) return urlOf(new Blob([text], { type: mime }));
  const url = await offscreen({ op: "blob", text, mime });
  return { url, revoke: revoker(url) };
}

// null when nothing of the session is kept.
async function sessionZipUrl(session) {
  if (canBlob) {
    const blob = await sessionZipBlob(session);
    return blob && urlOf(blob);
  }
  const url = await offscreen({ op: "zip", session });
  return url && { url, revoke: revoker(url) };
}

// Keep the blob URL alive until the download has finished.
function downloadUrl({ url, revoke }, filename, conflictAction = "uniquify") {
  return new Promise((resolve, reject) => {
    chrome.downloads.download({ url, filename, saveAs: false, conflictAction }, id => {
      if (chrome.runtime.lastError || id === undefined) {
        revoke();
        return reject(new Error(chrome.runtime.lastError?.message || "Download failed"));
      }
      const done = d => {
        if (d.id !== id || !d.state || d.state.current === "in_progress") return;
        chrome.downloads.onChanged.removeListener(done);
        revoke();
        d.state.current === "complete" ? resolve() : reject(new Error("Download interrupted"));
      };
      chrome.downloads.onChanged.addListener(done);
    });
  });
}

async function download(text, filename, type = "text/html", conflictAction = "uniquify") {
  return downloadUrl(await textUrl(text, `${type};charset=utf-8`), filename, conflictAction);
}

// ─── Describing actions ──────────────────────────────────────────────────────
// "click <a> "Επικύρωση Κλήσης""
function targetLabel(t) {
  if (!t) return "";
  const text = t.text || t.label || t.attrs?.title || t.attrs?.["aria-label"] || t.attrs?.name || "";
  return `<${t.tag}>` + (text ? ` "${text}"` : "");
}

function actionLabel(a) {
  if (!a) return "manual";
  const what = a.type === "key" ? `key ${a.key}` : a.type;
  return a.target ? `${what} ${targetLabel(a.target)}` : what;
}

function changeLabel(c) {
  const v = c.password ? (c.filled ? "(a password, not saved)" : "(emptied password)")
          : "checked" in c ? (c.checked ? "checked" : "unchecked")
          : c.files ? `files ${c.files.join(", ")}`
          : JSON.stringify(c.text != null && c.text !== c.value ? `${c.value} (${c.text})` : c.value);
  return `${targetLabel(c.target)} = ${v}`;
}

const bestSelector = t => t?.selectors?.find(s => s.count === 1)?.css || t?.selectors?.[0]?.css || "";

// ─── One step ────────────────────────────────────────────────────────────────
// Captures every frame of the tab and saves them as the next step.
//   action  what triggered the step (recording); null for a manual step
//   acting  the frame where the action happened, already captured by the
//           recorder at that moment; the other frames are captured now
//   hover   mark and describe the element under the mouse (recording)
async function saveStep({ tabId, action = null, acting = null, hover = false }) {
  const st = await loadState();
  let results = [];
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func:   capturePage,
      args:   [st.embedCss, { hover }],
    });
  } catch (e) {
    if (!acting) throw e;  // e.g. the click already started loading the next page
  }
  let pages = results.map(r => r?.result && { ...r.result, frameId: r.frameId }).filter(Boolean);
  if (acting) pages = [acting, ...pages.filter(p => p.frameId !== acting.frameId)];
  const top = pages.find(p => p.isTop || p.frameId === 0);
  if (!top?.html && !acting) {
    // Say why, when the browser tells us (Firefox reports the frame's error).
    const why = results.find(r => r?.frameId === 0)?.error || results.find(r => r?.error)?.error;
    throw new Error("Could not read the page" + (why ? `: ${why.message || why}` : ""));
  }
  if (hover && action && !action.target) {
    const h = pages.find(p => p.hover)?.hover;
    if (h) action.target = h;
  }
  for (const p of pages) for (const e of p.cssErrors || []) console.warn("Sharingan CSS:", p.url, e);
  const frames = pages.filter(p => p !== top && (!p.empty || p === acting));
  const saved = top ? [top, ...frames] : frames;
  let cssFailed = saved.reduce((k, p) => k + (p.cssErrors?.length || 0), 0);
  for (const p of saved) {
    const r = await fillPendingCss(p);
    p.html = r.html;
    cssFailed += r.failed;
  }

  const n      = pad2(st.step);
  const folder = safeName(st.session, 60);
  const dir    = `sharingan/${folder}`;
  const note   = st.nextNote.trim();
  const time   = new Date().toISOString();
  const what   = action ? actionLabel(action) : "";
  // "--" would end the comment early.
  const header = p => "<!-- " + [
    `sharingan step ${n}`, time, p.url,
    p !== top && p.name && `frame name="${p.name}"`,
    what && `action: ${what}`,
    note && `note: ${note}`,
  ].filter(Boolean).join(" | ").replace(/--/g, "‐‐") + " -->\n";

  const out = top ? [{ name: `${n}-${safeName(top.title)}.html`, text: header(top) + top.html }] : [];
  const used = new Set();
  for (const f of frames) {
    const base = `${n}-frame-${safeName([f.name, urlPart(f.url)].filter(Boolean).join("-"), 60)}`;
    let name = `${base}.html`;
    for (let k = 2; used.has(name); k++) name = `${base}-${k}.html`;
    used.add(name);
    out.push({ name, text: header(f) + f.html });
  }
  const files = out.map(o => o.name);

  // The first download can open Firefox's downloads panel, which closes the
  // popup and stops its script. So: claim the step number first, then start
  // every download at once (the browser finishes them without the popup).
  const page = top || acting;
  const entry = { step: st.step, time, title: page.title, url: page.url, files, note };
  if (action) entry.action = action;
  if (st.pending.length) entry.changes = st.pending;
  st.log.push(entry);
  await chrome.storage.local.set({ step: st.step + 1, log: st.log, pending: [], nextNote: "" });
  // A copy for the session's zip; a step is saved even if this fails.
  await keepFiles(folder, out.map(o => ({ name: o.name, text: o.text })))
    .catch(e => console.warn("Sharingan: not kept for the zip:", e));

  const done = await Promise.allSettled(out.map(o => download(o.text, `${dir}/${o.name}`)));
  const failed = done.filter(r => r.status === "rejected");
  if (failed.length) throw new Error(`Step ${n}: ${failed.length} of ${out.length} files failed (${failed[0].reason?.message || failed[0].reason})`);
  return {
    n, files, cssFailed,
    text: `Saved step ${n}` + (what ? ` (${what})` : "") + `: ${files.length === 1 ? "1 file" : `${files.length} files`}` +
          (cssFailed ? `; ${cssFailed} stylesheet${cssFailed > 1 ? "s" : ""} could not be embedded (kept as links)` : ""),
  };
}

// ─── steps.txt / steps.json ──────────────────────────────────────────────────
// steps.txt: one block per step, in order — what happened, what was saved.
function stepsText(st) {
  const lines = [`Sharingan session: ${st.session}`, ""];
  for (const s of st.log) {
    lines.push(`${pad2(s.step)}  ${s.time}  ${s.title}`, `    ${s.url}`);
    if (s.note) lines.push(`    note: ${s.note}`);
    for (const c of s.changes || []) lines.push(`    changed: ${changeLabel(c)}    ${bestSelector(c.target)}`);
    if (s.action) {
      lines.push(`    action: ${actionLabel(s.action)}`);
      const sel = bestSelector(s.action.target);
      if (sel) lines.push(`      selector: ${sel}`);
      if (s.action.target?.xpath) lines.push(`      xpath: ${s.action.target.xpath.xpath}`);
      if (s.action.target?.frame && !s.action.target.frame.top) lines.push(`      in frame: ${s.action.target.frame.name || ""} ${s.action.target.frame.url}`);
    }
    for (const f of s.files) lines.push(`    - ${f}`);
    lines.push("");
  }
  return lines.join("\n");
}

// steps.txt, steps.json and (option) the session's zip. Returns what was
// saved, for the status line.
async function downloadLog(st) {
  const folder = safeName(st.session, 60);
  const dir = `sharingan/${folder}`;
  const files = [
    { name: "steps.txt", text: stepsText(st), type: "text/plain" },
    { name: "steps.json", text: JSON.stringify({ session: st.session, steps: st.log }, null, 2), type: "application/json" },
  ];
  await Promise.all(files.map(f => download(f.text, `${dir}/${f.name}`, f.type, "overwrite")));
  if (!st.zip) return "steps.txt and steps.json";
  await keepFiles(folder, files);
  const zip = await sessionZipUrl(folder);
  if (!zip) return "steps.txt and steps.json (nothing to zip)";
  await downloadUrl(zip, `sharingan/${folder}.zip`, "overwrite");
  return `steps.txt, steps.json and ${folder}.zip`;
}

async function newSession() {
  const session = stamp();
  await chrome.storage.local.set({ session, step: 1, log: [], pending: [], nextNote: "" });
  await forgetOtherSessions(session).catch(e => console.warn("Sharingan: old copies not removed:", e));
}
