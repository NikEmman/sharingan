// content/capture.js
//
// capturePage runs inside each frame of the tab. It is injected two ways:
// as a function by the background/popup (chrome.scripting, `func`), and as
// a file before content/recorder.js, which calls it itself at the moment of
// an action. Keep it self-contained: only globals of the frame are used.

// Returns the frame's HTML with live form state written into the markup.
// Works on a clone, so the page itself is never changed.
// opts.hover: while recording, mark the element under the mouse (a manual
// step taken with the shortcut, e.g. of a hover menu) and describe it.
function capturePage(embedCss, opts = {}) {
  const live  = document.documentElement;
  let hover = null;
  if (opts.hover) {
    try { hover = globalThis.sharinganRecorder?.hovered() || null; } catch (_) { /* no recorder */ }
  }
  hover?.el.setAttribute("data-sharingan-target", "");
  const clone = live.cloneNode(true);
  hover?.el.removeAttribute("data-sharingan-target");

  // Make url(...) inside CSS absolute, so it still works from a saved file.
  const absUrls = (css, base) => css.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, (m, q, u) => {
    if (!u || /^(data:|[a-z][a-z0-9+.-]*:|#)/i.test(u)) return m;
    try { return `url("${new URL(u, base).href}")`; } catch (_) { return m; }
  });
  // A sheet's rules as text, @import-ed sheets expanded in place.
  // Throws for a cross-origin sheet (rules not readable from the page).
  const sheetText = sheet => {
    const base = sheet.href || document.baseURI;
    return Array.from(sheet.cssRules, r => {
      if (r.type === CSSRule.IMPORT_RULE && r.styleSheet) {
        let inner;
        try { inner = sheetText(r.styleSheet); } catch (_) { return absUrls(r.cssText, base); }
        const media = r.media?.mediaText;
        return media ? `@media ${media} {\n${inner}\n}` : inner;
      }
      return absUrls(r.cssText, base);
    }).join("\n");
  };
  // Built with createElement, not innerHTML: pages with Trusted Types
  // reject innerHTML strings, even from extension scripts.
  const styleEl = (css, attrs) => {
    const el = document.createElement("style");
    for (const [k, v] of Object.entries(attrs)) if (v) el.setAttribute(k, v);
    if (css != null) el.textContent = `\n${css.replace(/<\/style/gi, "<\\/style")}\n`;
    return el;
  };

  // Embedding CSS must never break a capture: a sheet that fails is left as
  // its original <link>/<style>, and the reason is reported to the popup.
  const pendingCss = [], cssErrors = [];
  const cssError = (where, e) => cssErrors.push(`${where}: ${e?.message || e}`);
  if (embedCss) {
    try {
      const liveNodes  = Array.from(live.querySelectorAll('link[rel~="stylesheet" i], style'));
      const cloneNodes = Array.from(clone.querySelectorAll('link[rel~="stylesheet" i], style'));
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          const i = liveNodes.indexOf(sheet.ownerNode);
          const target = cloneNodes[i];
          if (i < 0 || !target) continue;
          const media = sheet.media?.mediaText || "";
          let el;
          try {
            el = styleEl(sheetText(sheet), { media, "data-sharingan-from": sheet.href });
          } catch (_) {
            if (!sheet.href) throw new Error("unreadable inline stylesheet");
            const n = pendingCss.length;
            pendingCss.push({ n, href: sheet.href, media: media ? ` media="${media.replace(/"/g, "&quot;")}"` : "" });
            el = styleEl(null, { "data-sharingan-pending": String(n) });
          }
          target.replaceWith(el);
        } catch (e) { cssError(sheet.href || "inline <style>", e); }
      }
      // Stylesheets added from script (document.adoptedStyleSheets).
      let adopted = [];
      try { adopted = Array.from(document.adoptedStyleSheets || []); } catch (e) { cssError("adoptedStyleSheets", e); }
      for (const sheet of adopted) {
        try {
          (clone.querySelector("head") || clone).appendChild(styleEl(sheetText(sheet), { "data-sharingan-from": "adopted" }));
        } catch (e) { cssError("adopted sheet", e); }
      }
    } catch (e) { cssError("stylesheets", e); }
  }

  const pairs = sel => {
    const a = live.querySelectorAll(sel), b = clone.querySelectorAll(sel);
    return Array.from(a, (el, i) => [el, b[i]]).filter(([, c]) => c);
  };

  for (const [el, c] of pairs("input")) {
    const type = (el.type || "").toLowerCase();
    if (type === "password") { c.removeAttribute("value"); continue; }  // never save passwords
    if (type === "file") continue;
    if (type === "checkbox" || type === "radio") c.toggleAttribute("checked", el.checked);
    else c.setAttribute("value", el.value);
  }
  for (const [el, c] of pairs("textarea")) c.textContent = el.value;
  for (const [el, c] of pairs("option")) c.toggleAttribute("selected", el.selected);

  // Remember each iframe's current address (scripts often change src after load).
  for (const [el, c] of pairs("iframe, frame")) {
    let src = el.getAttribute("src") || "";
    try { src = el.contentWindow?.location.href || src; } catch (_) { /* cross-origin */ }
    c.setAttribute("data-sharingan-src", src);
  }

  const dt = document.doctype;
  const doctype = dt
    ? `<!DOCTYPE ${dt.name}${dt.publicId ? ` PUBLIC "${dt.publicId}"` : ""}${dt.systemId ? ` "${dt.systemId}"` : ""}>\n`
    : "";
  const text = (document.body?.innerText || "").trim();
  const bare = !document.querySelector("img, input, select, textarea, table, a");

  return {
    html:   doctype + clone.outerHTML,
    title:  document.title.replace(/\s+/g, " ").trim(),
    url:    location.href,
    name:   window.name || "",
    isTop:  window === window.top,
    pendingCss,
    cssErrors,
    hover:  hover?.desc || null,
    // Nothing to keep: a blank frame, or a "Loading..." placeholder.
    empty:  bare && (!text || /^loading\W*$/i.test(text)),
  };
}
