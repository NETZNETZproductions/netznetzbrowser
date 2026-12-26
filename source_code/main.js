const { app, BrowserWindow, WebContentsView, ipcMain, dialog, nativeImage, nativeTheme, session, Menu, shell, net, clipboard, safeStorage, components } = require('electron');   // components: nur im castLabs-Electron (Widevine/DRM) vorhanden, sonst undefined
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');

const UI_H = 86; // 40px Tab-Leiste + 46px Toolbar
const PRELOAD = path.join(__dirname, 'preload.js');
const TAB_PRELOAD = path.join(__dirname, 'tab-preload.js'); // nur für newtab.html: Schriftart + Hintergrundbilder
const ICON = path.join(__dirname, 'logo.ico');
const WIN_ICON = fs.existsSync(ICON) ? ICON : undefined;
app.setAppUserModelId('com.netznetz.browser');
// "Electron/…" und den App-Namen aus dem User-Agent entfernen. WICHTIG: global per userAgentFallback statt pro Tab per setUserAgent():
// ein Tab-Override lässt Chromium die Client-Hints (sec-ch-ua) weglassen -> Cloudflare/Turnstile sieht "Chrome ohne Client-Hints" und lässt die Prüfung nie durch.
app.userAgentFallback = app.userAgentFallback.replace(/\s(Electron|NNBrowser|nnbrowser)\/\S+/gi, '');
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];

// ---------- Profile (persistent) ----------
const storeFile = () => path.join(app.getPath('userData'), 'profiles.json');
const ENGINES = {
  google: { name: 'Google', url: 'https://www.google.com/search?q=' },
  duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' },
  bing: { name: 'Bing', url: 'https://www.bing.com/search?q=' },
  ecosia: { name: 'Ecosia', url: 'https://www.ecosia.org/search?q=' },
  brave: { name: 'Brave', url: 'https://search.brave.com/search?q=' },
  startpage: { name: 'Startpage', url: 'https://www.startpage.com/sp/search?query=' },
};
let data = { profiles: [{ id: 'p1', name: 'Work', color: '#5f6368', image: null }], last: 'p1' };
try { data = JSON.parse(fs.readFileSync(storeFile())); } catch {}
data.settings = Object.assign({ theme: 'dark', engine: 'google', homepage: '', barsBottom: false, bookmarksBar: true, font: '', fontScope: 'all' }, data.settings);
data.bookmarks = data.bookmarks || [];
const closedStack = [];

// ---------- Updates ----------
const REPO = 'NETZNETZproductions/netznetzbrowser';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=20`;
const ASSET_PREFIX = `https://github.com/${REPO}/releases/download/`;   // nur Installer aus dem eigenen Repo werden ausgeführt
const CHECK_EVERY = 30 * 60 * 1000;
const upd = { available: false, version: null, url: null, state: 'idle', progress: 0, error: null, checkedAt: 0 };
function parseV(v) {
  const [core, pre] = String(v).replace(/^v/, '').split('-');
  return { n: core.split('.').map((x) => parseInt(x, 10) || 0), pre: pre ? pre.split('.') : null };
}
function cmpV(a, b) { // >0 wenn a neuer als b
  const A = parseV(a), B = parseV(b);
  for (let i = 0; i < 3; i++) { const d = (A.n[i] || 0) - (B.n[i] || 0); if (d) return d; }
  if (!A.pre && !B.pre) return 0;
  if (!A.pre) return 1;
  if (!B.pre) return -1;
  for (let i = 0; i < Math.max(A.pre.length, B.pre.length); i++) {
    const x = A.pre[i], y = B.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { const d = +x - +y; if (d) return d; }
    else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
async function checkUpdate() {
  if (upd.state === 'downloading' || upd.state === 'ready') return;
  try {
    const res = await net.fetch(RELEASES_API, { cache: 'no-store', headers: { Accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const list = await res.json();
    if (!Array.isArray(list)) throw new Error('Unexpected response');
    let best = null;   // neueste Version inkl. Prereleases, Drafts werden ignoriert
    for (const r of list) {
      if (!r || r.draft || !r.tag_name) continue;
      const a = (r.assets || []).find((x) => x && /\.exe$/i.test(x.name) && !/blockmap/i.test(x.name));
      if (!a || !a.browser_download_url) continue;
      const version = String(r.tag_name).replace(/^v/, '');
      if (!best || cmpV(version, best.version) > 0) best = { version, url: a.browser_download_url };
    }
    upd.checkedAt = Date.now();
    upd.error = null;
    if (best && cmpV(best.version, app.getVersion()) > 0) Object.assign(upd, { available: true, version: best.version, url: best.url });
    else Object.assign(upd, { available: false, version: null, url: null, state: 'idle' });
  } catch (e) { upd.error = String(e.message || e); }
  pushAll();
}
async function startUpdate() {
  if (!upd.available || upd.state === 'downloading') return;
  if (!String(upd.url).startsWith(ASSET_PREFIX)) {
    Object.assign(upd, { state: 'error', error: 'Untrusted update URL' }); pushAll(); return;
  }
  Object.assign(upd, { state: 'downloading', progress: 0, error: null });
  pushAll();
  let out = null;
  try {
    const res = await net.fetch(upd.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const total = +res.headers.get('content-length') || 0;
    const file = path.join(app.getPath('temp'), path.basename(decodeURIComponent(upd.url.split('/').pop())));
    try { fs.unlinkSync(file); } catch {}   // alte Datei (z. B. vom letzten Versuch) entfernen
    out = fs.createWriteStream(file);
    let streamErr = null;
    out.on('error', (e) => { streamErr = e; });
    const reader = res.body.getReader();
    let got = 0, last = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (streamErr) throw streamErr;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((r) => { out.once('drain', r); out.once('error', r); });
      const pr = total ? Math.round((got / total) * 100) : 0;
      if (pr !== last) { last = pr; upd.progress = pr; pushAll(); }
    }
    await new Promise((r) => out.end(r));
    if (streamErr) throw streamErr;
    if (total && got !== total) throw new Error('Download incomplete');
    upd.state = 'ready'; upd.progress = 100; pushAll();
    const err = await shell.openPath(file); // startet den Installer
    if (err) throw new Error(err);
    setTimeout(() => app.quit(), 800);
  } catch (e) {
    if (out) out.destroy();
    Object.assign(upd, { state: 'error', error: String(e.message || e) }); pushAll();
  }
}
const eng = () => ENGINES[data.settings.engine] || ENGINES.google;
const engInfo = () => { const e = eng(); let host = ''; try { host = new URL(e.url).hostname; } catch (_) {} return { key: data.settings.engine, name: e.name, url: e.url, host }; };
// Startseiten live informieren (Suchmaschine: Name + Logo, Favoriten) – nur wenn sich etwas geändert hat
let lastStartSig = '';
const pushStartTabs = (force) => {
  const info = engInfo();
  const sig = JSON.stringify([info, data.bookmarks, data.settings.bookmarksBar]);
  if (!force && sig === lastStartSig) return;
  lastStartSig = sig;
  all.forEach((S) => S.tabs.forEach((t) => {
    const wc = t.view.webContents;
    if (wc.isDestroyed() || !isStart(wc.getURL())) return;
    wc.send('nn-engine', info);
    wc.send('nn-bookmarks-changed');
  }));
};
const applyTheme = () => { nativeTheme.themeSource = data.settings.theme; };
const isStart = (u) => !!u && u.includes('newtab.html');
const save = () => fs.writeFileSync(storeFile(), JSON.stringify(data));

// ---------- Downloads ----------
const downloads = (data.downloads || []).filter((d) => d && d.name);   // neueste zuerst
const dlItems = new Map();                                              // id -> DownloadItem (zum Abbrechen)
const wiredPartitions = new Set();
const persistDownloads = () => {
  data.downloads = downloads.filter((d) => d.mode === 'normal' && d.state !== 'progressing').slice(0, 100);
  save();
};
const downloadsFor = (S) => downloads
  .filter((d) => (S.mode === 'normal' ? d.mode === 'normal' : d.partition === S.partition))
  .map(({ id, name, url, state, received, total, path: p, time }) => ({ id, name, url, state, received, total, path: p, time }));
let dlTimer = null;
const pushDownloads = () => {            // Fortschritt gedrosselt an alle Fenster
  if (dlTimer) return;
  dlTimer = setTimeout(() => { dlTimer = null; pushAll(); }, 250);
};
const reservedPaths = new Set();   // Zielpfade laufender Downloads (damit zwei gleichzeitige Downloads nicht dieselbe Datei überschreiben)
function uniquePath(dir, rawName) {
  const name = path.basename(String(rawName || 'download')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || 'download';
  const ext = path.extname(name), base = path.basename(name, ext);
  let p = path.join(dir, name), i = 1;
  while (fs.existsSync(p) || reservedPaths.has(p.toLowerCase())) p = path.join(dir, `${base} (${i++})${ext}`);
  reservedPaths.add(p.toLowerCase());
  return p;
}
// Wird einmal pro Session (= Profil/Inkognito/Gast) registriert. 'will-download' feuert auch dann, wenn ein Link
// erst über Weiterleitungen (302 …) oder in einem neuen Tab zur Datei führt.
function wireDownloads(S) {
  if (wiredPartitions.has(S.partition)) return;
  wiredPartitions.add(S.partition);
  session.fromPartition(S.partition).on('will-download', (_e, item, wc) => {
    const owner = [...all].find((s) => s.tabs.some((t) => t.view.webContents === wc)) || S;
    const d = { id: String(Date.now()) + Math.floor(Math.random() * 1000), name: item.getFilename() || 'download', url: item.getURL(),
      state: 'progressing', received: 0, total: item.getTotalBytes(), path: '', time: Date.now(), mode: owner.mode, partition: owner.partition };
    const chain = item.getURLChain ? item.getURLChain() : [item.getURL()];
    const pick = chain.find((u) => pendingSave.has(u));
    if (pick) { d.path = pendingSave.get(pick); pendingSave.delete(pick); d.name = path.basename(d.path); }   // "Speichern unter…" aus dem Rechtsklick-Menü
    else d.path = uniquePath(app.getPath('downloads'), d.name);
    item.setSavePath(d.path);                                  // kein Speichern-Dialog
    downloads.unshift(d); dlItems.set(d.id, item);
    item.on('updated', (_ev, st) => {
      d.state = st === 'interrupted' ? 'interrupted' : 'progressing';
      d.received = item.getReceivedBytes(); d.total = item.getTotalBytes();
      pushDownloads();
    });
    item.once('done', (_ev, st) => {
      d.state = st; d.received = item.getReceivedBytes(); d.time = Date.now();
      dlItems.delete(d.id); reservedPaths.delete(String(d.path).toLowerCase()); persistDownloads(); pushAll();
    });
    // Ein Tab, der nur für diesen Download aufging (noch leer), wird wieder geschlossen – wie bei Chrome
    // (getURL() liefert hier schon die Download-URL, darum zählt nur, ob der Tab je eine Seite geladen hat)
    const t = wc && owner.tabs.find((x) => x.view.webContents === wc);
    if (t && !t.committed) {
      setTimeout(() => {
        if (owner.win.isDestroyed() || !owner.tabs.includes(t)) return;
        if (owner.tabs.length > 1) closeTab(owner, t.id);
        else loadHome(t.view.webContents);                    // einziger Tab: nicht das Fenster schließen
      }, 250);
    }
    pushAll();
  });
}

// ---------- Hintergrundbilder für "Edit homepage" (Spotlight / Bing) ----------
const bgCache = {};
async function fetchBgImages(kind) {
  const c = bgCache[kind];
  if (c && Date.now() - c.t < 60 * 60 * 1000) return c.list;
  let list = [];
  try {
    if (kind === 'landscape') {
      const r = await net.fetch('https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=8&mkt=en-US');
      const j = await r.json();
      list = (j.images || []).map((i) => ({ url: 'https://www.bing.com' + String(i.url).replace(/&rf=.*$/, ''), title: i.title, copyright: i.copyright }));
    } else {
      const r = await net.fetch('https://fd.api.iris.microsoft.com/v4/api/selection?placement=88000820&bcnt=4&country=US&locale=en-US&fmt=json');
      const j = await r.json();
      list = ((j.batchrsp && j.batchrsp.items) || []).map((it) => {
        const ad = JSON.parse(it.item).ad;
        return { url: ad.landscapeImage.asset, title: ad.title, copyright: ad.copyright };
      }).filter((o) => o.url);
    }
  } catch { list = []; }
  if (list.length) bgCache[kind] = { t: Date.now(), list };
  return list;
}

// ---------- Fenster-State ----------
const byWc = new Map(); // webContents.id -> S
const byWin = new Map(); // BrowserWindow.id -> S
const all = new Set();
let tabId = 0;

const cur = (S) => S.tabs.find((t) => t.id === S.active);

function toURL(v) {
  v = v.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) || v.startsWith('file:')) return v;
  if (!/\s/.test(v) && /^(localhost|[\w-]+(\.[\w-]+)+)(:\d+)?(\/.*)?$/i.test(v))
    return (/^localhost/i.test(v) ? 'http://' : 'https://') + v;
  return eng().url + encodeURIComponent(v);
}

const bmVisible = () => false;   // Favoriten-Leiste oben entfällt: auf der Startseite erscheinen sie als Kacheln unter der Suchleiste
const chromeH = (S) => UI_H + (bmVisible(S) ? 32 : 0);

function getState(S) {
  const c = cur(S);
  const wc = c && c.view.webContents;
  const curUrl = wc ? wc.getURL() : '';
  return {
    settings: data.settings,
    update: upd,
    bookmarks: data.bookmarks,
    bookmarked: data.bookmarks.some((b) => b.url === curUrl),
    bmVisible: bmVisible(S),
    engines: Object.entries(ENGINES).map(([key, e]) => ({ key, name: e.name })),
    engine: engInfo(),
    version: app.getVersion(),
    dataPath: app.getPath('userData'),
    tabs: S.tabs.map((t) => {
      const w = t.view.webContents;
      return { id: t.id, title: t.title, favicon: t.favicon, loading: t.loading, url: w.getURL(),
        audible: w.isCurrentlyAudible(), muted: w.isAudioMuted() };
    }),
    active: S.active,
    canBack: !!wc && wc.navigationHistory.canGoBack(),
    canForward: !!wc && wc.navigationHistory.canGoForward(),
    loading: !!c && c.loading,
    zoom: wc ? Math.round(wc.getZoomFactor() * 100) : 100,
    mode: S.mode,
    maximized: S.win.isMaximized(),
    profile: data.profiles.find((p) => p.id === S.profileId) || data.profiles[0],
    profiles: data.profiles,
    downloads: downloadsFor(S),
  };
}
const push = (S) => { if (S.win.isDestroyed()) return; layout(S); S.ui.send('state', getState(S)); };
const pushAll = () => { all.forEach((S) => { push(S); if (S.ovOpen && !S.overlay.webContents.isDestroyed()) S.overlay.webContents.send('state', getState(S)); }); pushStartTabs(); };

function layout(S) {
  const [w, h] = S.win.getContentSize();
  const H = chromeH(S);
  const y = data.settings.barsBottom ? 0 : H;
  S.tabs.forEach((t) => t.view.setBounds({ x: 0, y, width: w, height: Math.max(0, h - H) }));
  S.overlay.setBounds({ x: 0, y: 0, width: w, height: h });
}

function activate(S, id) {
  S.active = id;
  S.tabs.forEach((t) => t.view.setVisible(t.id === id));
  layout(S);
  push(S);
  const c = cur(S);
  if (c && !S.ovOpen) c.view.webContents.focus();
}

function loadHome(wc) {
  const hp = (data.settings.homepage || '').trim();
  if (hp) wc.loadURL(toURL(hp)).catch(() => {});
  else wc.loadFile(path.join(__dirname, 'newtab.html'), { query: { a: eng().url, n: eng().name } }).catch(() => {});
}

// ---------- Passwörter + Browserdaten löschen ----------
// Passwörter liegen pro Profil in profiles.json, verschlüsselt mit Electron safeStorage (Windows: DPAPI, an dein Windows-Konto gebunden).
data.passwords = data.passwords || {};   // profileId -> [{ id, host, origin, username, pw, created, modified }]
data.pwNever = data.pwNever || {};       // profileId -> [host]  ("Nie speichern" für diese Seite)
const pwEnc = (s) => {
  try { if (safeStorage.isEncryptionAvailable()) return 'e:' + safeStorage.encryptString(String(s)).toString('base64'); } catch (_) {}
  return 'p:' + Buffer.from(String(s)).toString('base64');   // Fallback, falls das System keine Verschlüsselung bietet
};
const pwDec = (v) => {
  try {
    v = String(v);
    if (v.startsWith('e:')) return safeStorage.decryptString(Buffer.from(v.slice(2), 'base64'));
    if (v.startsWith('p:')) return Buffer.from(v.slice(2), 'base64').toString();
  } catch (_) {}
  return '';
};
const ownerOf = (wc) => [...all].find((s) => s.tabs.some((t) => t.view.webContents === wc));
const originOf = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.origin : ''; } catch (_) { return ''; } };
const hostKey = (o) => { try { return new URL(o).hostname.replace(/^www\./, '').toLowerCase(); } catch (_) { return ''; } };
const normUrl = (u) => { u = String(u || '').trim(); if (!u) return ''; if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u; return originOf(u); };
const pwList = (S) => (data.passwords[S.profileId] = data.passwords[S.profileId] || []);
const pwNeverList = (S) => (data.pwNever[S.profileId] = data.pwNever[S.profileId] || []);
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

function pwUpsert(S, url, username, password) {            // -> 'added' | 'updated' | 'same' | null
  const origin = normUrl(url), host = hostKey(origin);
  password = String(password || '');
  if (!origin || !host || !password) return null;
  username = String(username || '').trim().slice(0, 200);
  const list = pwList(S);
  const ex = list.find((c) => c.host === host && c.username === username);
  if (ex) {
    if (pwDec(ex.pw) === password) return 'same';
    ex.pw = pwEnc(password); ex.modified = Date.now();
    return 'updated';
  }
  list.unshift({ id: newId(), host, origin, username, pw: pwEnc(password), created: Date.now(), modified: Date.now() });
  return 'added';
}

/* ----- Automatisches Erkennen: Preload meldet Logins, wir bieten nach dem Login "Speichern?" an ----- */
const pwPending = new Map();   // webContents.id -> { id, host, origin, username, password, update, exId, time, offered, timer, sig }
function pwOffer(wc) {
  const p = pwPending.get(wc.id);
  if (!p || p.offered || wc.isDestroyed()) return;
  if (Date.now() - p.time > 60000) { pwPending.delete(wc.id); return; }
  p.offered = true;
  wc.send('pw-offer', { id: p.id, host: p.host, username: p.username, update: p.update });
}
function pwHookTab(wc) {                                   // in newTab() aufrufen
  const wcId = wc.id;
  wc.on('did-start-navigation', (e, u, inPlace, isMain) => {
    const main = e && e.isMainFrame !== undefined ? e.isMainFrame : isMain;
    const same = e && e.isSameDocument !== undefined ? e.isSameDocument : inPlace;
    const p = pwPending.get(wcId);
    if (p && main && !same) clearTimeout(p.timer);         // Seite wechselt: erst nach dem Laden anbieten
  });
  wc.on('did-finish-load', () => { const p = pwPending.get(wcId); if (p && !p.offered) setTimeout(() => { if (!wc.isDestroyed()) pwOffer(wc); }, 600); });
  wc.once('destroyed', () => { const p = pwPending.get(wcId); if (p) clearTimeout(p.timer); pwPending.delete(wcId); });
}
ipcMain.on('pw-detected', (e, o) => {
  const S = ownerOf(e.sender);
  if (!S || S.mode !== 'normal' || !o || e.senderFrame !== e.sender.mainFrame) return;
  const origin = originOf(String(o.url || '')), host = hostKey(origin);
  const password = String(o.password || '').slice(0, 500), username = String(o.username || '').trim().slice(0, 200);
  if (!origin || !host || !password) return;
  if (pwNeverList(S).includes(host)) return;
  const ex = pwList(S).find((c) => c.host === host && c.username === username);
  if (ex && pwDec(ex.pw) === password) return;            // schon gespeichert, unverändert
  const sig = host + '\n' + username + '\n' + password;
  const old = pwPending.get(e.sender.id);
  if (old && old.sig === sig) return;                       // dieselbe Meldung (Submit + Klick + Enter)
  if (old) clearTimeout(old.timer);
  const p = { id: newId(), host, origin, username, password, update: !!ex, exId: ex && ex.id, time: Date.now(), offered: false, sig };
  p.timer = setTimeout(() => pwOffer(e.sender), 1500);      // Seiten ohne Neuladen (SPA): nach 1,5 s anbieten
  pwPending.set(e.sender.id, p);
});
ipcMain.on('pw-offer-ignored', (e, id) => { const p = pwPending.get(e.sender.id); if (p && p.id === id) p.offered = false; });   // Seite zeigt noch ein Passwortfeld -> Login nicht erfolgreich
ipcMain.handle('pw-offer-reply', (e, o) => {
  const S = ownerOf(e.sender), p = pwPending.get(e.sender.id);
  if (!S || S.mode !== 'normal' || !p || !o || o.id !== p.id) return false;
  clearTimeout(p.timer); pwPending.delete(e.sender.id);
  if (o.action === 'save') { pwUpsert(S, p.origin, p.username, p.password); save(); }
  else if (o.action === 'never') { const l = pwNeverList(S); if (!l.includes(p.host)) l.push(p.host); save(); }
  return true;
});
/* ----- Autofill: Preload fragt die gespeicherten Zugangsdaten der aktuellen Seite ab ----- */
ipcMain.handle('pw-lookup', (e) => {
  const S = ownerOf(e.sender);
  if (!S || S.mode !== 'normal' || e.senderFrame !== e.sender.mainFrame) return [];
  const host = hostKey(originOf((e.senderFrame && e.senderFrame.url) || e.sender.getURL()));
  if (!host) return [];
  return pwList(S).filter((c) => c.host === host).map((c) => ({ id: c.id, username: c.username, password: pwDec(c.pw) }));
});

/* ----- Verwaltungsseite manage.html (Passwörter + Daten löschen) ----- */
const fromManage = (e) => { const u = (e.senderFrame && e.senderFrame.url) || e.sender.getURL(); return u.startsWith('file:') && /manage\.html/i.test(u) && !!ownerOf(e.sender); };
const MANAGE_URL = pathToFileURL(path.join(__dirname, 'manage.html')).href;
function openManage(S, section) {
  const sec = section === 'clear' ? 'clear' : 'passwords';
  const t = S.tabs.find((x) => x.view.webContents.getURL().startsWith(MANAGE_URL));
  if (t) { activate(S, t.id); t.view.webContents.loadURL(MANAGE_URL + '#' + sec).catch(() => {}); return; }
  newTab(S, MANAGE_URL + '#' + sec);
}
ipcMain.handle('pw-list', (e) => {
  if (!fromManage(e)) return null;
  const S = ownerOf(e.sender);
  return {
    mode: S.mode,
    items: pwList(S).map((c) => ({ id: c.id, host: c.host, origin: c.origin, username: c.username, created: c.created, modified: c.modified })),
    never: pwNeverList(S).slice(),
  };
});
ipcMain.handle('pw-reveal', (e, id) => { if (!fromManage(e)) return null; const c = pwList(ownerOf(e.sender)).find((x) => x.id === id); return c ? pwDec(c.pw) : null; });
ipcMain.handle('pw-copy', (e, id) => {
  if (!fromManage(e)) return false;
  const c = pwList(ownerOf(e.sender)).find((x) => x.id === id);
  if (!c) return false;
  const v = pwDec(c.pw);
  clipboard.writeText(v);
  setTimeout(() => { try { if (clipboard.readText() === v) clipboard.clear(); } catch (_) {} }, 30000);   // Zwischenablage nach 30 s leeren
  return true;
});
ipcMain.handle('pw-add', (e, o) => {
  if (!fromManage(e) || !o) return { ok: false };
  const S = ownerOf(e.sender);
  if (S.mode !== 'normal') return { ok: false, error: 'Passwords are not saved in Incognito or Guest windows.' };
  if (!normUrl(o.url)) return { ok: false, error: 'Please enter a valid website address.' };
  if (!String(o.password || '')) return { ok: false, error: 'Please enter a password.' };
  const r = pwUpsert(S, o.url, o.username, o.password);
  save();
  return { ok: true, result: r };
});
ipcMain.handle('pw-update', (e, o) => {
  if (!fromManage(e) || !o) return { ok: false };
  const S = ownerOf(e.sender), c = pwList(S).find((x) => x.id === o.id);
  if (!c) return { ok: false, error: 'Entry not found.' };
  const username = String(o.username == null ? c.username : o.username).trim().slice(0, 200);
  if (pwList(S).some((x) => x.id !== c.id && x.host === c.host && x.username === username)) return { ok: false, error: 'An entry with this username already exists for this site.' };
  c.username = username;
  if (o.password) c.pw = pwEnc(String(o.password));
  c.modified = Date.now();
  save();
  return { ok: true };
});
ipcMain.handle('pw-delete', (e, id) => { if (!fromManage(e)) return false; const l = pwList(ownerOf(e.sender)), i = l.findIndex((x) => x.id === id); if (i >= 0) { l.splice(i, 1); save(); } return true; });
ipcMain.handle('pw-never-remove', (e, host) => { if (!fromManage(e)) return false; const l = pwNeverList(ownerOf(e.sender)), i = l.indexOf(String(host)); if (i >= 0) { l.splice(i, 1); save(); } return true; });

/* ----- CSV-Import (Chrome, Edge, Firefox, Bitwarden, 1Password, LastPass …) ----- */
function parseCSV(text) {
  text = String(text).replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const count = (ch) => first.split(ch).length - 1;
  const delim = count(';') > count(',') ? ';' : count('\t') > count(',') ? '\t' : ',';
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === delim) { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else f += c;
  }
  row.push(f); if (row.some((x) => x !== '')) rows.push(row);
  return rows;
}
function importCSV(S, text) {
  const rows = parseCSV(text);
  if (rows.length < 1) return { ok: false, error: 'The file is empty.' };
  const head = rows[0].map((h) => String(h).trim().toLowerCase());
  const find = (names) => head.findIndex((h) => names.includes(h));
  let iUrl = find(['url', 'login_uri', 'origin', 'website', 'web site', 'site', 'hostname', 'uri', 'link', 'login url']);
  let iUser = find(['username', 'login_username', 'user', 'user name', 'login', 'email', 'e-mail', 'login_name', 'benutzername']);
  let iPass = find(['password', 'login_password', 'pass', 'passwort']);
  const iName = find(['name', 'title']);
  let body = rows.slice(1);
  if (iPass < 0) {                                         // kein erkennbarer Kopf: Chrome-Reihenfolge name,url,username,password annehmen
    if (rows[0].length >= 4) { iUrl = 1; iUser = 2; iPass = 3; body = rows; }
    else return { ok: false, error: 'Could not find a password column. Expected columns like name, url, username, password.' };
  }
  const r = { ok: true, added: 0, updated: 0, same: 0, skipped: 0 };
  for (const cols of body.slice(0, 20000)) {
    let url = iUrl >= 0 ? String(cols[iUrl] || '').trim() : '';
    if (!url && iName >= 0 && /\./.test(cols[iName] || '')) url = String(cols[iName]).trim();
    const res = pwUpsert(S, url, iUser >= 0 ? cols[iUser] : '', iPass >= 0 ? cols[iPass] : '');
    if (res === 'added') r.added++; else if (res === 'updated') r.updated++; else if (res === 'same') r.same++; else r.skipped++;
  }
  save();
  return r;
}
ipcMain.handle('pw-import', (e, o) => {
  if (!fromManage(e) || !o || typeof o.text !== 'string') return { ok: false };
  const S = ownerOf(e.sender);
  if (S.mode !== 'normal') return { ok: false, error: 'Passwords are not saved in Incognito or Guest windows.' };
  if (o.text.length > 20 * 1024 * 1024) return { ok: false, error: 'The file is too large.' };
  try { return importCSV(S, o.text); } catch (err) { return { ok: false, error: 'The file could not be read.' }; }
});

/* ----- Browserdaten löschen ----- */
ipcMain.handle('clear-data', async (e, o) => {
  if (!fromManage(e) || !o) return { ok: false };
  const S = ownerOf(e.sender), it = o.items || {};
  const ranges = { hour: 3600e3, day: 86400e3, week: 7 * 86400e3, month: 28 * 86400e3 };
  const since = ranges[o.range] ? Date.now() - ranges[o.range] : 0;   // 0 = alles
  const res = {};
  const ses = session.fromPartition(S.partition);
  try {
    if (it.history && S.mode === 'normal') {                // Verlauf liegt im localStorage der Oberfläche (ui.html)
      const prof = data.profiles.find((p) => p.id === S.profileId) || data.profiles[0];
      const js = `(() => { try { const k = ${JSON.stringify('nb_history_' + prof.id)}, since = ${since};
        if (!since) { const n = JSON.parse(localStorage.getItem(k) || '[]').length; localStorage.removeItem(k); return n; }
        const l = JSON.parse(localStorage.getItem(k) || '[]'), keep = l.filter((x) => x.t < since);
        localStorage.setItem(k, JSON.stringify(keep)); return l.length - keep.length; } catch (e) { return 0; } })()`;
      res.history = await S.ui.executeJavaScript(js);
    }
    if (it.downloads) {                                     // nur den Eintrag in der Liste, die Dateien bleiben liegen
      const vis = new Set(downloadsFor(S).map((d) => d.id));
      let n = 0;
      for (let i = downloads.length - 1; i >= 0; i--) {
        const d = downloads[i];
        if (vis.has(d.id) && d.state !== 'progressing' && (!since || d.time >= since)) { downloads.splice(i, 1); n++; }
      }
      res.downloads = n; persistDownloads();
    }
    if (it.cookies) { await ses.clearStorageData(); await ses.clearAuthCache(); res.cookies = true; }
    if (it.cache) { await ses.clearCache(); try { await ses.clearCodeCaches({}); } catch (_) {} res.cache = true; }
    if (it.passwords && S.mode === 'normal') { res.passwords = pwList(S).length; data.passwords[S.profileId] = []; }
    save(); pushAll();
  } catch (err) { return { ok: false, error: String((err && err.message) || err) }; }
  return { ok: true, res };
});

// ---------- Rechtsklick-Menü (wie Chrome) ----------
const pendingSave = new Map();   // Download-URL -> vom Nutzer gewählter Speicherpfad ("Speichern unter…")
const READER_JS = `(() => {
  const old = document.getElementById('nn-reader');
  if (old) { old.remove(); document.documentElement.style.overflow = ''; return; }
  const pool = [...document.querySelectorAll('article, main, [role=main], .post, .article, #content, .content')];
  let best = null, len = 0;
  (pool.length ? pool : [document.body]).forEach((c) => { const l = (c.innerText || '').length; if (l > len) { best = c; len = l; } });
  if (!best || len < 200) best = document.body;
  const clone = best.cloneNode(true);
  clone.querySelectorAll('script,style,noscript,iframe,form,nav,aside,footer,button,input,select,textarea,svg,video,audio,[role=navigation],[aria-hidden=true],[class*=advert],[class*=cookie],[id*=cookie]').forEach((n) => n.remove());
  clone.querySelectorAll('*').forEach((n) => { ['style', 'class', 'id', 'onclick', 'width', 'height'].forEach((a) => n.removeAttribute(a)); });
  clone.querySelectorAll('img').forEach((i) => { const s = i.getAttribute('data-src') || i.getAttribute('data-lazy-src'); if (s && !i.getAttribute('src')) i.setAttribute('src', s); });
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const o = document.createElement('div');
  o.id = 'nn-reader';
  o.style.cssText = 'position:fixed;inset:0;z-index:2147483647;overflow:auto;background:' + (dark ? '#1b1b1f' : '#faf8f3') + ';color:' + (dark ? '#e6e6ea' : '#222') + ';';
  const css = document.createElement('style');
  css.textContent = '#nn-reader *{box-sizing:border-box}#nn-reader .in{max-width:720px;margin:0 auto;padding:56px 24px 110px;font:19px/1.75 Georgia,"Times New Roman",serif}#nn-reader h1{font:700 34px/1.25 system-ui,sans-serif;margin:0 0 6px}#nn-reader .src{font:13px system-ui,sans-serif;opacity:.6;margin-bottom:30px}#nn-reader img{max-width:100%;height:auto;border-radius:8px;margin:14px 0}#nn-reader a{color:' + (dark ? '#8ab4f8' : '#1a5fd0') + '}#nn-reader pre,#nn-reader code{font:14px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap}#nn-reader blockquote{margin:16px 0;padding-left:16px;border-left:3px solid #8884;opacity:.9}#nn-reader table{max-width:100%;display:block;overflow:auto}#nn-reader .x{position:fixed;top:14px;right:18px;font:14px system-ui,sans-serif;padding:7px 14px;border-radius:999px;border:1px solid #8886;background:transparent;color:inherit;cursor:pointer}';
  const inner = document.createElement('div');
  inner.className = 'in';
  const h = document.createElement('h1'); h.textContent = document.title;
  const src = document.createElement('div'); src.className = 'src'; src.textContent = location.hostname;
  const x = document.createElement('button'); x.className = 'x'; x.textContent = 'Close reading mode';
  const close = () => { o.remove(); document.documentElement.style.overflow = ''; document.removeEventListener('keydown', esc, true); };
  const esc = (e) => { if (e.key === 'Escape') close(); };
  x.onclick = close;
  document.addEventListener('keydown', esc, true);
  inner.append(h, src, clone);
  o.append(css, inner, x);
  document.documentElement.style.overflow = 'hidden';
  document.documentElement.appendChild(o);
})();`;

async function savePageAs(S, wc) {
  const safe = String(wc.getTitle() || 'page').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'page';
  const r = await dialog.showSaveDialog(S.win, { defaultPath: path.join(app.getPath('downloads'), safe + '.html'), filters: [{ name: 'Webpage, Complete', extensions: ['html'] }] });
  if (r.canceled || !r.filePath) return;
  try { await wc.savePage(r.filePath, 'HTMLComplete'); } catch (_) {}
}
async function saveUrlAs(S, wc, url, kind) {            // Bild / Video / Link speichern (mit Speichern-Dialog)
  let name = 'download';
  try { name = decodeURIComponent(path.basename(new URL(url).pathname)) || (kind === 'video' ? 'video' : kind === 'image' ? 'image' : 'download'); } catch (_) {}
  name = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) || 'download';
  const r = await dialog.showSaveDialog(S.win, { defaultPath: path.join(app.getPath('downloads'), name) });
  if (r.canceled || !r.filePath) return;
  pendingSave.set(url, r.filePath);
  setTimeout(() => pendingSave.delete(url), 60000);
  wc.downloadURL(url);
}
async function lensForPage(S, wc) {                     // Chrome sucht hier per Screenshot – wir legen den Screenshot in die Zwischenablage und öffnen Lens (Strg+V)
  try { const img = await wc.capturePage(); clipboard.writeImage(img); } catch (_) {}
  newTab(S, 'https://lens.google.com/');
}
function showContextMenu(S, wc, p) {
  const T = [];
  const sep = () => { if (T.length && T[T.length - 1].type !== 'separator') T.push({ type: 'separator' }); };
  const ef = p.editFlags || {};
  const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const open = (u) => newTab(S, u);

  if (p.isEditable) {                                   // Eingabefelder
    if (p.misspelledWord) {
      (p.dictionarySuggestions || []).slice(0, 5).forEach((s) => T.push({ label: s, click: () => wc.replaceMisspelling(s) }));
      if (!(p.dictionarySuggestions || []).length) T.push({ label: 'No suggestions', enabled: false });
      T.push({ label: 'Add to dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      sep();
    }
    T.push({ label: 'Undo', accelerator: 'CmdOrCtrl+Z', enabled: !!ef.canUndo, click: () => wc.undo() });
    T.push({ label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', enabled: !!ef.canRedo, click: () => wc.redo() });
    sep();
    T.push({ label: 'Cut', accelerator: 'CmdOrCtrl+X', enabled: !!ef.canCut, click: () => wc.cut() });
    T.push({ label: 'Copy', accelerator: 'CmdOrCtrl+C', enabled: !!ef.canCopy, click: () => wc.copy() });
    T.push({ label: 'Paste', accelerator: 'CmdOrCtrl+V', enabled: !!ef.canPaste, click: () => wc.paste() });
    T.push({ label: 'Paste as plain text', accelerator: 'CmdOrCtrl+Shift+V', enabled: !!ef.canPaste, click: () => wc.pasteAndMatchStyle() });
    T.push({ label: 'Select all', accelerator: 'CmdOrCtrl+A', enabled: !!ef.canSelectAll, click: () => wc.selectAll() });
  } else {
    if (p.linkURL) {                                    // Links
      T.push({ label: 'Open link in new tab', click: () => open(p.linkURL) });
      T.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) });
      if (p.linkText) T.push({ label: 'Copy link text', click: () => clipboard.writeText(p.linkText) });
      T.push({ label: 'Save link as…', click: () => saveUrlAs(S, wc, p.linkURL, 'link') });
      sep();
    }
    if (p.mediaType === 'image' && p.srcURL) {          // Bilder
      T.push({ label: 'Open image in new tab', click: () => open(p.srcURL) });
      T.push({ label: 'Save image as…', click: () => saveUrlAs(S, wc, p.srcURL, 'image') });
      T.push({ label: 'Copy image', click: () => wc.copyImageAt(p.x, p.y) });
      T.push({ label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) });
      if (/^https?:/i.test(p.srcURL)) T.push({ label: 'Search image with Google Lens', click: () => open('https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(p.srcURL)) });
      sep();
    }
    if ((p.mediaType === 'video' || p.mediaType === 'audio') && p.srcURL) {   // Video / Audio
      const k = p.mediaType, K = k === 'video' ? 'video' : 'audio';
      const media = (js) => wc.executeJavaScript(`(()=>{const m=document.elementFromPoint(${p.x},${p.y});const v=(m&&m.closest&&m.closest('${K}'))||document.querySelector('${K}');if(v){${js}}})()`).catch(() => {});
      T.push({ label: 'Play / Pause', click: () => media('v.paused?v.play():v.pause()') });
      T.push({ label: 'Mute / Unmute', click: () => media('v.muted=!v.muted') });
      T.push({ label: 'Loop', type: 'checkbox', checked: !!(p.mediaFlags && p.mediaFlags.isLooping), click: () => media('v.loop=!v.loop') });
      T.push({ label: 'Show controls', type: 'checkbox', checked: !!(p.mediaFlags && p.mediaFlags.isControlsVisible), click: () => media('v.controls=!v.controls') });
      sep();
      if (!/^blob:/i.test(p.srcURL)) {
        T.push({ label: 'Open ' + K + ' in new tab', click: () => open(p.srcURL) });
        T.push({ label: 'Save ' + K + ' as…', click: () => saveUrlAs(S, wc, p.srcURL, K) });
        T.push({ label: 'Copy ' + K + ' address', click: () => clipboard.writeText(p.srcURL) });
      } else {
        T.push({ label: 'This ' + K + ' is a stream and cannot be saved', enabled: false });
      }
      if (k === 'video') T.push({ label: 'Picture in picture', click: () => media('v.requestPictureInPicture && v.requestPictureInPicture()') });
      sep();
    }
    if (p.selectionText && p.selectionText.trim()) {    // Markierter Text
      T.push({ label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => wc.copy() });
      T.push({ label: `Search ${eng().name} for “${short(p.selectionText.trim(), 28)}”`, click: () => open(eng().url + encodeURIComponent(p.selectionText.trim())) });
      sep();
    }
    if (!p.linkURL && p.mediaType === 'none' && !(p.selectionText && p.selectionText.trim())) {   // Seite selbst (wie im Screenshot)
      const nav = wc.navigationHistory;
      T.push({ label: 'Back', accelerator: 'Alt+Left', enabled: nav.canGoBack(), click: () => nav.goBack() });
      T.push({ label: 'Forward', accelerator: 'Alt+Right', enabled: nav.canGoForward(), click: () => nav.goForward() });
      T.push({ label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => wc.reload() });
      sep();
      T.push({ label: 'Save as…', accelerator: 'CmdOrCtrl+S', click: () => savePageAs(S, wc) });
      T.push({ label: 'Print…', accelerator: 'CmdOrCtrl+P', click: () => wc.print() });
      sep();
      T.push({ label: 'Search this tab with Google Lens', click: () => lensForPage(S, wc) });
      T.push({ label: 'Open in reading mode', accelerator: 'Alt+Shift+R', click: () => wc.executeJavaScript(READER_JS).catch(() => {}) });
      sep();
      T.push({ label: 'View page source', accelerator: 'CmdOrCtrl+U', click: () => open('view-source:' + wc.getURL()) });
    }
  }
  sep();
  T.push({ label: 'Inspect', click: () => { wc.inspectElement(p.x, p.y); if (wc.isDevToolsOpened() && wc.devToolsWebContents) wc.devToolsWebContents.focus(); } });
  while (T.length && T[T.length - 1].type === 'separator') T.pop();
  Menu.buildFromTemplate(T).popup({ window: S.win });
}

function newTab(S, url) {
  const view = new WebContentsView({ webPreferences: { partition: S.partition, preload: TAB_PRELOAD } });
  const wc = view.webContents;
  const t = { id: ++tabId, view, title: 'New tab', favicon: null, loading: false };
  S.tabs.push(t);
  S.win.contentView.addChildView(view);
  wc.on('page-title-updated', (_e, title) => { t.title = title; push(S); });
  wc.on('page-favicon-updated', (_e, f) => { t.favicon = f[0]; push(S); });
  wc.on('did-navigate', () => { t.committed = true; push(S); });
  wc.on('did-navigate-in-page', () => { t.committed = true; push(S); });
  wc.on('did-start-loading', () => { t.loading = true; push(S); });
  wc.on('did-stop-loading', () => { t.loading = false; push(S); });
  // Lautsprecher im Tab
  ['audio-state-changed', 'media-started-playing', 'media-paused'].forEach((ev) => wc.on(ev, () => push(S)));
  wc.setWindowOpenHandler(({ url }) => { newTab(S, url); return { action: 'deny' }; });
  wc.on('context-menu', (_e, params) => { try { showContextMenu(S, wc, params); } catch (_) {} });
  pwHookTab(wc);   // Passwörter: Login erkennen -> "Speichern?" anbieten
  if (url) wc.loadURL(url).catch(() => {}); else loadHome(wc);   // Download-Navigationen enden mit ERR_ABORTED – kein Fehler
  activate(S, t.id);
  if (!url) S.ui.send('focus-omni');
}

function closeTab(S, id) {
  const i = S.tabs.findIndex((t) => t.id === id);
  if (i < 0) return;
  const [t] = S.tabs.splice(i, 1);
  const cu = t.view.webContents.getURL();
  if (cu && !isStart(cu)) { closedStack.push(cu); if (closedStack.length > 20) closedStack.shift(); }
  S.win.contentView.removeChildView(t.view);
  t.view.webContents.close();
  if (!S.tabs.length) return S.win.close();
  if (S.active === id) activate(S, S.tabs[Math.min(i, S.tabs.length - 1)].id); else push(S);
}

function openOverlay(S, view) {
  S.ovOpen = true;
  S.ovView = view;
  S.win.contentView.addChildView(S.overlay); // wird zuoberst eingefügt
  layout(S);
  S.overlay.webContents.focus();
  S.overlay.webContents.send('show', { view, state: getState(S) });
}
function closeOverlay(S) {
  if (!S.ovOpen) return;
  S.ovOpen = false;
  S.win.contentView.removeChildView(S.overlay);
  const c = cur(S);
  if (c) c.view.webContents.focus();
}

// mode: 'normal' | 'incognito' | 'guest'
function createWindow(profileId, mode = 'normal') {
  const prof = data.profiles.find((p) => p.id === profileId) || data.profiles[0];
  if (mode === 'normal') { data.last = prof.id; save(); }
  const win = new BrowserWindow({
    width: 1280, height: 800, minWidth: 500, minHeight: 300,
    frame: false, backgroundColor: '#1c1b1f', title: 'NNBrowser', icon: WIN_ICON,
    webPreferences: { preload: PRELOAD },
  });
  const overlay = new WebContentsView({ webPreferences: { preload: PRELOAD } });
  overlay.setBackgroundColor('#00000000');
  overlay.webContents.loadFile(path.join(__dirname, 'overlay.html'));
  const S = {
    win, ui: win.webContents, overlay, tabs: [], active: null, ovOpen: false, mode,
    profileId: prof.id,
    partition: mode === 'normal' ? `persist:${prof.id}` : `${mode}-${Date.now()}`,
  };
  all.add(S);
  byWc.set(win.webContents.id, S);
  byWc.set(overlay.webContents.id, S);
  byWin.set(win.id, S);
  wireDownloads(S);
  // Sicherheitsnetz für den Lautsprecher: Hörbarkeit regelmäßig prüfen
  S.audioTimer = setInterval(() => {
    if (win.isDestroyed()) return;
    let changed = false;
    for (const t of S.tabs) {
      const a = t.view.webContents.isCurrentlyAudible();
      if (a !== t.audible) { t.audible = a; changed = true; }
    }
    if (changed) push(S);
  }, 700);
  win.loadFile(path.join(__dirname, 'ui.html'));
  win.webContents.once('did-finish-load', () => newTab(S));
  win.on('resize', () => layout(S));
  ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((ev) => win.on(ev, () => { layout(S); push(S); }));
  win.on('closed', () => { clearInterval(S.audioTimer); all.delete(S); byWin.delete(win.id); });
  return S;
}

// ---------- Befehle aus UI & Overlay ----------
const zoomBy = (S, dir) => {
  const wc = cur(S).view.webContents;
  if (dir === 0) wc.setZoomFactor(1);
  else {
    let i = STEPS.findIndex((s) => s >= wc.getZoomFactor() - 0.001);
    if (i < 0) i = STEPS.length - 1;
    wc.setZoomFactor(STEPS[Math.max(0, Math.min(STEPS.length - 1, i + dir))]);
  }
  push(S);
  return Math.round(wc.getZoomFactor() * 100);
};

const cmds = {
  ready: (S) => push(S),
  newTab: (S, u) => newTab(S, u),
  closeTab: (S, id) => closeTab(S, +id),
  selectTab: (S, id) => activate(S, +id),
  go: (S, v) => {
    const m = /^\s*nn:\/\/(passwords|clear|data)\/?\s*$/i.exec(String(v));       // interne Seiten: nn://passwords, nn://clear
    if (m) return openManage(S, m[1].toLowerCase() === 'passwords' ? 'passwords' : 'clear');
    return cur(S).view.webContents.loadURL(toURL(v)).catch(() => {});
  },
  openManage: (S, which) => openManage(S, which),
  back: (S) => cur(S).view.webContents.navigationHistory.goBack(),
  forward: (S) => cur(S).view.webContents.navigationHistory.goForward(),
  reload: (S) => { const w = cur(S).view.webContents; w.isLoading() ? w.stop() : w.reload(); },
  min: (S) => S.win.minimize(),
  max: (S) => (S.win.isMaximized() ? S.win.unmaximize() : S.win.maximize()),
  close: (S) => S.win.close(),
  menu: (S, t) => openOverlay(S, t),
  closeOverlay: (S) => closeOverlay(S),
  newWindow: (S) => createWindow(S.profileId, 'normal'),
  incognito: (S) => createWindow(S.profileId, 'incognito'),
  guest: (S) => createWindow(S.profileId, 'guest'),
  openProfile: (_S, id) => createWindow(id, 'normal'),
  zoom: (S, d) => zoomBy(S, +d),
  fullscreen: (S) => S.win.setFullScreen(!S.win.isFullScreen()),
  print: (S) => cur(S).view.webContents.print(),
  tabList: (S, pos) => {                                   // Pfeil links neben den Tabs: alle Tabs auflisten, Klick wechselt dorthin
    const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
    const items = S.tabs.map((t) => {
      let host = '';
      try { host = new URL(t.view.webContents.getURL()).hostname.replace(/^www\./, ''); } catch (_) {}
      const title = (t.title && t.title !== 'New tab' ? t.title : host) || 'New tab';
      return { label: (t.audible ? '🔊 ' : '') + short(title, 56) + (host && title !== host ? '  –  ' + host : ''), type: 'checkbox', checked: t.id === S.active, click: () => activate(S, t.id) };
    });
    const x = pos && Number.isFinite(pos.x) ? pos.x : 8, y = pos && Number.isFinite(pos.y) ? pos.y : 40;
    Menu.buildFromTemplate([{ label: `${S.tabs.length} open tab${S.tabs.length === 1 ? '' : 's'}`, enabled: false }, { type: 'separator' }, ...items]).popup({ window: S.win, x, y });
  },
  devtools: (S) => cur(S).view.webContents.toggleDevTools(),
  exit: () => app.quit(),
  home: (S) => loadHome(cur(S).view.webContents),
  sandbox: (S) => newTab(S, pathToFileURL(path.join(__dirname, 'sandbox.html')).href),
  reopenTab: (S) => { const u = closedStack.pop(); if (u) newTab(S, u); },
  muteTab: (S, id) => {
    const t = S.tabs.find((x) => x.id === +id);
    if (!t) return;
    const w = t.view.webContents;
    w.setAudioMuted(!w.isAudioMuted());
    push(S);
  },
  openDownload: (_S, id) => { const d = downloads.find((x) => x.id === id); if (d && d.state === 'completed') shell.openPath(d.path); },
  showDownload: (_S, id) => { const d = downloads.find((x) => x.id === id); if (d) shell.showItemInFolder(d.path); },
  cancelDownload: (_S, id) => { const it = dlItems.get(id); if (it) it.cancel(); },
  removeDownload: (_S, id) => {
    const i = downloads.findIndex((x) => x.id === id);
    if (i >= 0 && downloads[i].state !== 'progressing') { downloads.splice(i, 1); persistDownloads(); pushAll(); }
  },
  clearDownloads: (S) => {
    const vis = new Set(downloadsFor(S).map((d) => d.id));
    for (let i = downloads.length - 1; i >= 0; i--) if (vis.has(downloads[i].id) && downloads[i].state !== 'progressing') downloads.splice(i, 1);
    persistDownloads(); pushAll();
  },
  toggleBookmarksBar: (S) => { data.settings.bookmarksBar = !data.settings.bookmarksBar; save(); pushAll(); },
  toggleBookmark: (S) => {
    const wc = cur(S).view.webContents, u = wc.getURL();
    if (!u || isStart(u)) return;
    const i = data.bookmarks.findIndex((b) => b.url === u);
    if (i >= 0) data.bookmarks.splice(i, 1); else data.bookmarks.push({ title: wc.getTitle() || u, url: u });
    save(); pushAll();
  },
  inspect: (S) => cur(S).view.webContents.toggleDevTools(),
  console: (S) => cur(S).view.webContents.toggleDevTools(),   // Menü (⋮): DevTools der SEITE, nicht des Browsers
  browserConsole: (S) => S.ui.toggleDevTools(),               // DevTools der Browser-Oberfläche (nur noch auf Wunsch)
  openDataFolder: () => shell.openPath(app.getPath('userData')),
  checkUpdate: () => checkUpdate(),
  startUpdate: () => startUpdate(),
  setSetting: (S, { k, v }) => {
    if (!(k in data.settings)) return;
    data.settings[k] = v;
    if (k === 'theme') applyTheme();
    save(); pushAll();
    if (!S.overlay.webContents.isDestroyed()) S.overlay.webContents.send('state', getState(S));
  },
  pickImage: async (S) => {
    const r = await dialog.showOpenDialog(S.win, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] });
    if (r.canceled) return null;
    return nativeImage.createFromPath(r.filePaths[0]).resize({ width: 256 }).toDataURL();
  },
  saveProfile: (S, d) => {
    let p = d.id && data.profiles.find((x) => x.id === d.id);
    if (p) Object.assign(p, { name: d.name || p.name, color: d.color, image: d.image });
    else {
      p = { id: 'p' + Date.now(), name: d.name || 'Person', color: d.color, image: d.image };
      data.profiles.push(p);
      createWindow(p.id); // wie bei Chrome: neues Profil öffnet neues Fenster
    }
    save(); pushAll();
  },
  deleteProfile: (_S, id) => {
    if (data.profiles.length < 2) return;
    data.profiles = data.profiles.filter((p) => p.id !== id);
    save();
    [...all].filter((s) => s.profileId === id && s.mode === 'normal').forEach((s) => s.win.close());
    session.fromPartition('persist:' + id).clearStorageData();
    pushAll();
  },
};
const KEEP_OPEN = ['zoom', 'pickImage', 'menu', 'ready', 'closeOverlay', 'setSetting', 'openDataFolder', 'checkUpdate', 'startUpdate', 'cancelDownload', 'removeDownload', 'clearDownloads'];
ipcMain.handle('cmd', (e, name, arg) => {
  const S = byWc.get(e.sender.id);
  if (!S || !cmds[name]) return;
  if (S.ovOpen && !KEEP_OPEN.includes(name)) closeOverlay(S);
  return cmds[name](S, arg);
});

// ---------- IPC von newtab.html (nur für die lokale Startseite erlaubt) ----------
const fromStart = (e) => { const u = (e.senderFrame && e.senderFrame.url) || e.sender.getURL(); return u.startsWith('file:') && isStart(u); };
ipcMain.handle('nn-start-font', (e, o) => {
  if (!fromStart(e) || !o) return;
  const font = typeof o.font === 'string' ? o.font.slice(0, 60) : '';
  data.settings.font = font;
  data.settings.fontScope = o.scope === 'start' ? 'start' : 'all';
  save(); pushAll();
});
ipcMain.handle('nn-bookmarks', (e) => (fromStart(e)
  ? { show: !!data.settings.bookmarksBar, items: data.bookmarks.slice(0, 40).map((b) => ({ title: String(b.title || b.url), url: String(b.url) })) }
  : { show: false, items: [] }));
ipcMain.handle('nn-bookmark-add', (e, o) => {
  if (!fromStart(e) || !o) return { ok: false };
  let u = String(o.url || '').trim();
  if (!u) return { ok: false, error: 'Please enter an address.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u;
  let url;
  try { url = new URL(u); } catch (_) { return { ok: false, error: 'This address is not valid.' }; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return { ok: false, error: 'Only http(s) addresses are supported.' };
  if (data.bookmarks.some((b) => b.url === url.href)) return { ok: false, error: 'Already in your favorites.' };
  data.bookmarks.push({ title: String(o.title || '').trim().slice(0, 60) || url.hostname.replace(/^www\./, ''), url: url.href });
  save(); pushAll();
  return { ok: true };
});
ipcMain.handle('nn-bookmark-remove', (e, u) => {
  if (!fromStart(e)) return;
  const i = data.bookmarks.findIndex((b) => b.url === u);
  if (i >= 0) { data.bookmarks.splice(i, 1); save(); pushAll(); }
});
ipcMain.handle('nn-engine', (e) => (fromStart(e) ? engInfo() : null));
ipcMain.handle('nn-bg-images', (e, kind) => (fromStart(e) && (kind === 'spotlight' || kind === 'landscape') ? fetchBgImages(kind) : []));

// ---------- Tastenkürzel ----------
const withS = (w, fn) => { const S = w && byWin.get(w.id); if (S && cur(S)) fn(S); };
app.whenReady().then(async () => {
  if (components && components.whenReady) {
    try { await components.whenReady(); } catch (e) { console.warn('Widevine CDM konnte nicht geladen werden:', e && e.message); }
  }
  applyTheme();
  checkUpdate();
  setInterval(checkUpdate, CHECK_EVERY);
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'NNBrowser', submenu: [
    { label: 'New tab', accelerator: 'CmdOrCtrl+T', click: (_i, w) => withS(w, (S) => newTab(S)) },
    { label: 'Close tab', accelerator: 'CmdOrCtrl+W', click: (_i, w) => withS(w, (S) => closeTab(S, S.active)) },
    { label: 'New window', accelerator: 'CmdOrCtrl+N', click: (_i, w) => withS(w, (S) => cmds.newWindow(S)) },
    { label: 'Incognito', accelerator: 'CmdOrCtrl+Shift+N', click: (_i, w) => withS(w, (S) => cmds.incognito(S)) },
    { label: 'Address bar', accelerator: 'CmdOrCtrl+L', click: (_i, w) => withS(w, (S) => { S.ui.focus(); S.ui.send('focus-omni'); }) },
    { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: (_i, w) => withS(w, (S) => cur(S).view.webContents.reload()) },
    { label: 'Print', accelerator: 'CmdOrCtrl+P', click: (_i, w) => withS(w, (S) => cmds.print(S)) },
    { label: 'Reopen tab', accelerator: 'CmdOrCtrl+Shift+T', click: (_i, w) => withS(w, (S) => cmds.reopenTab(S)) },
    { label: 'History', accelerator: 'CmdOrCtrl+H', click: (_i, w) => withS(w, (S) => (S.ovOpen && S.ovView === 'history' ? closeOverlay(S) : openOverlay(S, 'history'))) },
    { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: (_i, w) => withS(w, (S) => (S.ovOpen && S.ovView === 'downloads' ? closeOverlay(S) : openOverlay(S, 'downloads'))) },
    { label: 'Clear browsing data', accelerator: 'CmdOrCtrl+Shift+Delete', click: (_i, w) => withS(w, (S) => openManage(S, 'clear')) },
    { label: 'Passwords', accelerator: 'CmdOrCtrl+Alt+P', click: (_i, w) => withS(w, (S) => openManage(S, 'passwords')) },
    { label: 'Bookmark', accelerator: 'CmdOrCtrl+D', click: (_i, w) => withS(w, (S) => cmds.toggleBookmark(S)) },
    { label: 'DevTools', accelerator: 'F12', click: (_i, w) => withS(w, (S) => cmds.devtools(S)) },
    { label: 'Zoom in', accelerator: 'CmdOrCtrl+=', click: (_i, w) => withS(w, (S) => zoomBy(S, 1)) },
    { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', click: (_i, w) => withS(w, (S) => zoomBy(S, -1)) },
    { label: 'Zoom reset', accelerator: 'CmdOrCtrl+0', click: (_i, w) => withS(w, (S) => zoomBy(S, 0)) },
    { label: 'Back', accelerator: 'Alt+Left', click: (_i, w) => withS(w, (S) => cmds.back(S)) },
    { label: 'Forward', accelerator: 'Alt+Right', click: (_i, w) => withS(w, (S) => cmds.forward(S)) },
  ] }]));
  createWindow(data.last);
});
app.on('window-all-closed', () => app.quit());