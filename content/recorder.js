// content/recorder.js
//
// While recording, this runs in every frame of the recorded tab (injected by
// background.js after content/capture.js). It turns the user's actions into
// steps:
//   click (pointerdown), Enter, Escape  → a step: this frame is captured at
//                                         once, before the page reacts; the
//                                         background captures the others
//   change of a field (typed text when the field is left, a select, a
//   checkbox)                           → logged, saved with the next step
// Clicking into a text field to type is not a step, and typing is not logged
// key by key. Password values are never sent.
//
// The element acted on is marked data-sharingan-target in the saved HTML, and
// described (selectors, text, label, position, frame) in steps.json.

globalThis.sharinganRecorder ??= (() => {
  let on = false;
  let embedCss = true;
  let lastOver = null;                // element under the mouse, for manual steps
  let lastDown = { el: null, t: 0 };  // to skip the second press of a double click
  const sent = new WeakMap();         // field → value last logged (JSON)

  // ─── Small helpers ─────────────────────────────────────────────────────────
  const norm = s => String(s ?? "").replace(/\s+/g, " ").trim();
  const clip = (s, n = 100) => { s = norm(s); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  const cssStr = v => `"${String(v).replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ")}"`;
  const count = sel => { try { return document.querySelectorAll(sel).length; } catch (_) { return 0; } };
  const xcount = xp => {
    try { return document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null).snapshotLength; }
    catch (_) { return 0; }
  };
  const xLit = s => !s.includes('"') ? `"${s}"` : !s.includes("'") ? `'${s}'` : null;

  // Ids made up by frameworks (JSF j_idt…, React, Ember, uuids) change between
  // page loads; selectors should not rely on them.
  const UNSTABLE_ID = /j_?id\w*?\d|^\d|\d{5,}|[0-9a-f]{8}-[0-9a-f]{4}|^(ember|react|ext-gen|gwt-uid|yui_|ui-id-|mui-|radix-)/i;
  // Classes that only say the element is hovered, focused, open…
  const STATE_CLASS = /(^|[-_])(hover|hovered|focus|focused|active|selected|highlight|highlighted|open|opened|pressed|visited|disabled|checked)$|^(ng|is|has)-/i;

  const ACTIONABLE = 'a[href], button, input, select, textarea, label, summary, option, [onclick], ' +
    '[role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="option"], [role="checkbox"], ' +
    '[role="radio"], [role="treeitem"], [role="switch"], [tabindex]:not([tabindex="-1"])';
  // The element that handles the click: the <a> around a clicked <span>, etc.
  const actionable = el => el.closest?.(ACTIONABLE) || el;

  const TEXT_TYPES = /^(text|search|email|url|tel|number|password|date|datetime-local|month|week|time|)$/i;
  const isTextField = el =>
    !!el && (el.localName === "textarea" || el.isContentEditable ||
             (el.localName === "input" && TEXT_TYPES.test(el.getAttribute("type") || "")));

  const textOf = el =>
    el.localName === "input" ? (/^(submit|button|reset)$/i.test(el.type) ? el.value : "")
    : el.localName === "select" ? (el.selectedOptions?.[0]?.text || "")
    : (el.innerText ?? el.textContent ?? "");

  // ─── Describing an element ─────────────────────────────────────────────────
  // The last part of a link's path: "/app/detailsTrafficTicket.xhtml?id=4" → "detailsTrafficTicket.xhtml"
  function hrefPart(href) {
    try { return new URL(href, location.href).pathname.split("/").filter(Boolean).pop() || ""; }
    catch (_) { return ""; }
  }

  // A CSS path that always matches only this element: from the nearest
  // ancestor with a stable unique id (or from the root), by position.
  function path(el) {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.documentElement; e = e.parentElement) {
      if (e !== el && e.id && !UNSTABLE_ID.test(e.id) && count(`#${CSS.escape(e.id)}`) === 1) {
        parts.unshift(`#${CSS.escape(e.id)}`);
        break;
      }
      let s = e.localName;
      const p = e.parentElement;
      if (p) {
        const same = Array.from(p.children).filter(c => c.localName === e.localName);
        if (same.length > 1) s += `:nth-of-type(${same.indexOf(e) + 1})`;
      }
      parts.unshift(s);
    }
    return parts.join(" > ");
  }

  // Selectors to find the element again, each with how many elements it
  // matches now; unique ones first. A pattern for numbered ids
  // (td[id^="name-"], [id^="form:table:"][id$=":approve"]) matches the same
  // element of every row.
  function selectors(el) {
    const tag = el.localName, out = [], seen = new Set();
    const add = css => {
      if (!css || seen.has(css)) return;
      seen.add(css);
      const n = count(css);
      if (n) out.push({ css, count: n });
    };
    const id = el.id;
    if (id && !UNSTABLE_ID.test(id)) add(`#${CSS.escape(id)}`);
    const m = id && /^(.*?[-:_])\d+((?:[-:_].*)?)$/.exec(id);
    if (m && !UNSTABLE_ID.test(m[1]) && !UNSTABLE_ID.test(m[2]))
      add(`${tag}[id^=${cssStr(m[1])}]` + (m[2] ? `[id$=${cssStr(m[2])}]` : ""));
    for (const a of ["name", "title", "aria-label", "placeholder", "data-testid", "data-test", "data-qa", "alt", "for"]) {
      const v = el.getAttribute(a);
      if (v && v.length <= 120) add(`${tag}[${a}=${cssStr(v)}]`);
    }
    if (tag === "input" && /^(submit|button|reset|checkbox|radio)$/i.test(el.type) && el.getAttribute("value"))
      add(`input[value=${cssStr(el.getAttribute("value"))}]`);
    const href = el.getAttribute("href");
    if (href && !/^(#|javascript:)/i.test(href)) {
      const part = hrefPart(href);
      if (part) add(`${tag}[href*=${cssStr(part)}]`);
    }
    const cls = Array.from(el.classList).filter(c => !STATE_CLASS.test(c) && !/\d{3,}/.test(c)).slice(0, 3);
    if (cls.length) add(`${tag}.${cls.map(c => CSS.escape(c)).join(".")}`);
    add(path(el));
    out.sort((a, b) => (a.count !== 1) - (b.count !== 1));
    return out.slice(0, 8);
  }

  // Where this frame is: its address, name, and (when the parents are
  // readable) the <iframe>/<frame> elements leading to it from the top.
  function frameInfo() {
    const f = { url: location.href, name: window.name || "", top: window === window.top };
    if (f.top) return f;
    const chain = [];
    try {
      for (let w = window; w !== w.top; w = w.parent) {
        const fe = w.frameElement;
        if (!fe) { chain.length = 0; break; }
        chain.unshift({ tag: fe.localName, id: fe.id || undefined, name: fe.getAttribute("name") || undefined, src: fe.getAttribute("src") || undefined });
      }
    } catch (_) { chain.length = 0; }
    if (chain.length) f.frames = chain;
    return f;
  }

  // This frame's offset in the top page, if every parent is readable.
  function topOffset() {
    let x = 0, y = 0;
    try {
      for (let w = window; w !== w.top; w = w.parent) {
        const fe = w.frameElement;
        if (!fe) return null;
        const r = fe.getBoundingClientRect();
        x += r.left + fe.clientLeft;
        y += r.top + fe.clientTop;
      }
    } catch (_) { return null; }
    return { x, y };
  }

  function describe(el) {
    const d = { tag: el.localName };
    const attrs = {};
    const keepValue = el.localName !== "input" || /^(submit|button|reset|image|checkbox|radio)$/i.test(el.type);
    for (const a of ["id", "name", "type", "title", "aria-label", "placeholder", "role", "href", "value", "alt", "for", "class"]) {
      if (a === "value" && !keepValue) continue;
      const v = el.getAttribute(a);
      if (v) attrs[a] = clip(v, 200);
    }
    if (Object.keys(attrs).length) d.attrs = attrs;
    const text = clip(textOf(el));
    if (text) d.text = text;
    let label = "";
    try {
      label = el.labels?.[0]?.innerText ||
        (el.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => id && document.getElementById(id)?.innerText).filter(Boolean).join(" ");
    } catch (_) { /* not labelable */ }
    if (norm(label)) d.label = clip(label);
    d.selectors = selectors(el);
    if (text && text.length <= 60 && !text.endsWith("…") && d.tag !== "select") {
      const lit = xLit(text);
      if (lit) {
        const xp = `//${d.tag}[normalize-space()=${lit}]`;
        const n = xcount(xp);
        if (n) d.xpath = { xpath: xp, count: n };
      }
    }
    const r = el.getBoundingClientRect();
    d.rect = { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    d.frame = frameInfo();
    return d;
  }

  // ─── Messages to the background ────────────────────────────────────────────
  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (_) {
      stop();  // the extension was reloaded or removed
    }
  }

  // ─── Form changes ──────────────────────────────────────────────────────────
  function valueOf(el) {
    if (el.localName === "input") {
      const type = (el.type || "").toLowerCase();
      if (type === "password") return { password: true, filled: el.value !== "" };
      if (type === "checkbox" || type === "radio") return { checked: el.checked, value: el.value };
      if (type === "file") return { files: Array.from(el.files || [], f => f.name) };
      return { value: el.value };
    }
    if (el.localName === "select") {
      const opts = Array.from(el.selectedOptions || []);
      return el.multiple
        ? { value: opts.map(o => o.value), text: opts.map(o => norm(o.text)) }
        : { value: el.value, text: norm(opts[0]?.text) };
    }
    if (el.localName === "textarea") return { value: el.value };
    return { value: norm(el.innerText) };  // contenteditable
  }

  // The value a field had before the user touched it (it was focused before
  // the recorder started, or never focused).
  function initial(el) {
    if (el.localName === "input" && !/^(checkbox|radio|file|password)$/i.test(el.type)) return JSON.stringify({ value: el.defaultValue });
    if (el.localName === "textarea") return JSON.stringify({ value: el.defaultValue });
    return null;
  }

  function logChange(el) {
    const v = valueOf(el), json = JSON.stringify(v);
    const prev = sent.has(el) ? sent.get(el) : initial(el);
    if (json === prev) return;
    sent.set(el, json);
    send({ type: "change", change: { time: new Date().toISOString(), ...v, target: describe(el) } });
  }

  // Before an action, log what was typed in the focused field: its change
  // event comes only after the click or the Enter.
  function flushField() {
    const el = document.activeElement;
    if (isTextField(el) && !el.isContentEditable) logChange(el);
  }

  // ─── Actions ───────────────────────────────────────────────────────────────
  function act(action, el, e, raw) {
    flushField();
    action.time = new Date().toISOString();
    const desc = describe(el);
    if (raw && raw !== el) desc.inner = { tag: raw.localName, text: clip(textOf(raw), 60) || undefined };
    action.target = desc;
    if (e && "clientX" in e) {
      const r = el.getBoundingClientRect();
      const mouse = { x: Math.round(e.clientX), y: Math.round(e.clientY),
                      inElement: { x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) } };
      const off = topOffset();
      if (off) mouse.inTop = { x: Math.round(mouse.x + off.x), y: Math.round(mouse.y + off.y) };
      action.mouse = mouse;
    }
    // This frame now, before the page reacts; the mark is only in the copy.
    let page = null;
    el.setAttribute("data-sharingan-target", "");
    try { page = capturePage(embedCss); }
    catch (err) { action.captureError = String(err?.message || err); }
    finally { el.removeAttribute("data-sharingan-target"); }
    send({ type: "action", action, page });
  }

  function onPointerDown(e) {
    if (!e.isTrusted || e.button !== 0) return;
    const raw = e.target;
    if (!(raw instanceof Element) || raw === document.documentElement || raw === document.body) return;
    const el = actionable(raw);
    if (isTextField(el)) return;  // clicking in to type: the typed value is logged instead
    const now = Date.now();
    if (el === lastDown.el && now - lastDown.t < 500) return;  // double click
    lastDown = { el, t: now };
    act({ type: "click" }, el, e, raw);
  }

  function onKeyDown(e) {
    if (!e.isTrusted || e.repeat || (e.key !== "Enter" && e.key !== "Escape")) return;
    const el = e.target instanceof Element ? e.target : document.activeElement || document.body;
    if (e.key === "Enter" && (el.localName === "textarea" || el.isContentEditable)) return;  // a new line
    const key = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta", e.key].filter(Boolean).join("+");
    act({ type: "key", key }, actionable(el), null, el);
  }

  function onChange(e) {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    if (/^(input|select|textarea)$/.test(e.target.localName)) logChange(e.target);
  }

  function onFocusIn(e) {
    const el = e.target;
    if (el instanceof Element && isTextField(el) && !el.isContentEditable && !sent.has(el)) sent.set(el, JSON.stringify(valueOf(el)));
  }

  const onOver = e => { lastOver = e.target; };

  const onStorage = (changes, area) => {
    if (area === "local" && changes.embedCss) embedCss = changes.embedCss.newValue !== false;
  };

  const listeners = [["pointerdown", onPointerDown], ["keydown", onKeyDown], ["change", onChange],
                     ["focusin", onFocusIn], ["mouseover", onOver]];

  function start(opts = {}) {
    embedCss = opts.embedCss !== false;
    if (on) return true;
    on = true;
    for (const [t, fn] of listeners) window.addEventListener(t, fn, true);
    try { chrome.storage.onChanged.addListener(onStorage); } catch (_) { /* no storage access */ }
    return true;
  }

  function stop() {
    if (!on) return;
    on = false;
    for (const [t, fn] of listeners) window.removeEventListener(t, fn, true);
    try { chrome.storage.onChanged.removeListener(onStorage); } catch (_) { /* extension gone */ }
  }

  // For a manual step (shortcut): the element under the mouse in this frame,
  // if the mouse is still on it. A frame's own <iframe> element does not
  // count: the frame inside reports its element.
  function hovered() {
    const el = lastOver;
    if (!on || !el?.isConnected || /^(iframe|frame|html|body)$/.test(el.localName)) return null;
    try { if (!el.matches(":hover")) return null; } catch (_) { /* old browser */ }
    const a = actionable(el);
    const desc = describe(a);
    if (a !== el) desc.inner = { tag: el.localName, text: clip(textOf(el), 60) || undefined };
    return { el: a, desc };
  }

  return { start, stop, hovered, get on() { return on; } };
})();
