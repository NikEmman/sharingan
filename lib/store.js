// lib/store.js
//
// A copy of every file of the current session, kept in IndexedDB so the
// session can be zipped at the end (the extension cannot read back what it
// downloaded). Shared by the background, the popup and Chrome's offscreen
// document: all are the extension's origin, so they see the same database.
// Starting a new session drops the copies of the others.

let filesDb = null;
function openFilesDb() {
  filesDb ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("sharingan", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("files", { keyPath: ["session", "name"] });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => { filesDb = null; reject(r.error); };
  });
  return filesDb;
}

// Runs `work(store)` in one transaction; resolves with what it set as result.
async function filesTx(mode, work) {
  const db = await openFilesDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction("files", mode);
    const out = {};
    work(t.objectStore("files"), out);
    t.oncomplete = () => resolve(out.result);
    t.onerror = t.onabort = () => reject(t.error);
  });
}

// All keys of a session lie between [session, ""] and [session, "￿"].
const sessionRange = session => IDBKeyRange.bound([session, ""], [session, "￿"]);

function keepFiles(session, files) {
  return filesTx("readwrite", s => { for (const f of files) s.put({ session, name: f.name, text: f.text }); });
}

function keptFiles(session) {
  return filesTx("readonly", (s, out) => {
    s.getAll(sessionRange(session)).onsuccess = e => { out.result = e.target.result; };
  });
}

function forgetOtherSessions(session) {
  return filesTx("readwrite", s => {
    s.delete(IDBKeyRange.upperBound([session, ""], true));
    s.delete(IDBKeyRange.lowerBound([session, "￿"], true));
  });
}
