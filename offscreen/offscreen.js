// offscreen/offscreen.js
//
// Chrome only. Its service worker cannot make blob URLs, and chrome.downloads
// needs one for a large page (a data: URL is limited to 2 MB). This hidden
// document makes them for lib/steps.js: of a text, or of the session's zip
// (built here from IndexedDB, so the files need not be sent over), and
// revokes them once downloaded.
chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m?.target !== "sharingan-offscreen") return;
  if (m.op === "blob") reply(URL.createObjectURL(new Blob([m.text], { type: m.mime })));
  else if (m.op === "revoke") { URL.revokeObjectURL(m.url); reply(true); }
  else if (m.op === "zip") {
    sessionZipBlob(m.session).then(
      blob => reply(blob && URL.createObjectURL(blob)),
      e => reply({ error: e?.message || String(e) }),
    );
    return true;
  }
});
