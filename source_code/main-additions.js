/* =====================================================================
   NNBrowser – Ergänzungen für die MAIN-Datei (main.js)
   1) Lautsprecher im Tab   2) Downloads (auch über Weiterleitungen)
   Ich kenne deine main.js nicht – Variablennamen (tabs, pushState, ...) bitte anpassen.
   ===================================================================== */
const path = require('path');
const fs = require('fs');
const { app, shell } = require('electron');

/* ---------- 1) Lautsprecher ----------
   In deinem Tab-Objekt steht der WebContents (hier: tab.wc). Im State, den du an ui.html schickst,
   braucht jeder Tab zusätzlich:  audible: tab.wc.isCurrentlyAudible(),  muted: tab.wc.isAudioMuted()   */
function tabState(tab) {           // <- in dein bestehendes Tab-Mapping einbauen
  return { /* id, title, url, favicon, loading ... wie bisher, */
    audible: !tab.wc.isCurrentlyAudible ? false : tab.wc.isCurrentlyAudible(),
    muted: tab.wc.isAudioMuted()
  };
}
function watchAudio(tab) {         // einmal pro neuem Tab aufrufen, direkt nach dem Erstellen
  tab.wc.on('audio-state-changed', () => pushState());      // Electron >= 30
  tab.wc.on('media-started-playing', () => pushState());    // ältere Versionen
  tab.wc.on('media-paused', () => pushState());
}
// Sicherheitsnetz: Hörbarkeit kurz nach dem Stoppen prüfen
setInterval(() => {
  let changed = false;
  for (const t of tabs) {
    const a = t.wc.isCurrentlyAudible();
    if (a !== t._audible) { t._audible = a; changed = true; }
  }
  if (changed) pushState();
}, 600);
// im cmd-Handler (dort, wo 'closeTab', 'selectTab' ... behandelt werden):
//   case 'muteTab': { const t = tabs.find((x) => String(x.id) === String(arg)); if (t) { t.wc.setAudioMuted(!t.wc.isAudioMuted()); pushState(); } break; }

/* ---------- 2) Downloads ----------
   Im State an ui.html/overlay.html zusätzlich:  downloads: downloadList()  */
const downloads = [];              // neueste zuerst
const items = new Map();           // id -> DownloadItem (zum Abbrechen)
const downloadList = () => downloads.map(({ id, name, url, state, received, total, path: p, time }) => ({ id, name, url, state, received, total, path: p, time }));

function uniquePath(dir, name) {
  const ext = path.extname(name), base = path.basename(name, ext);
  let p = path.join(dir, name), i = 1;
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++})${ext}`);
  return p;
}

// Für JEDE Session aufrufen, in der Tabs laufen (Standard-Session + Profil-Partitionen):
function wireDownloads(ses) {
  ses.on('will-download', (event, item, wc) => {       // feuert auch, wenn der Download erst nach Weiterleitungen (302 …) startet
    const d = { id: String(Date.now()) + Math.floor(Math.random() * 1000), name: item.getFilename(), url: item.getURL(),
      state: 'progressing', received: 0, total: item.getTotalBytes(), path: '', time: Date.now() };
    d.path = uniquePath(app.getPath('downloads'), d.name);
    item.setSavePath(d.path);                           // kein Speichern-Dialog, nichts hängt
    downloads.unshift(d); items.set(d.id, item);
    item.on('updated', (_e, st) => { d.state = st === 'interrupted' ? 'interrupted' : 'progressing'; d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); pushState(); });
    item.once('done', (_e, st) => { d.state = st; d.received = item.getReceivedBytes(); d.time = Date.now(); items.delete(d.id); pushState(); });
    // Tab, der nur für den Download geöffnet wurde (leer / about:blank), wieder schließen
    try {
      const t = tabs.find((x) => x.wc === wc);
      if (t && (!wc.getURL() || wc.getURL() === 'about:blank') && !wc.canGoBack()) closeTab(t.id);
    } catch (_) {}
    pushState();
  });
}
// Navigation, die in einem Download endet, ist KEIN Fehler -> keine Fehlerseite zeigen:
//   tab.wc.on('did-fail-load', (e, code, desc, url, isMain) => { if (code === -3 /* ERR_ABORTED */) return; ...deine Fehlerseite... });

// cmd-Handler:
//   case 'openDownload':   { const d = downloads.find((x) => x.id === arg); if (d) shell.openPath(d.path); break; }
//   case 'showDownload':   { const d = downloads.find((x) => x.id === arg); if (d) shell.showItemInFolder(d.path); break; }
//   case 'cancelDownload': { const it = items.get(arg); if (it) it.cancel(); break; }
//   case 'removeDownload': { const i = downloads.findIndex((x) => x.id === arg); if (i >= 0) downloads.splice(i, 1); pushState(); break; }
//   case 'clearDownloads': { for (let i = downloads.length - 1; i >= 0; i--) if (downloads[i].state !== 'progressing') downloads.splice(i, 1); pushState(); break; }
// Menü-Befehle 'history' und 'downloads' (Strg+H / Strg+J) müssen als Overlay-View durchgereicht werden,
// auch wenn die Webseite den Fokus hat (before-input-event im Tab-WebContents).