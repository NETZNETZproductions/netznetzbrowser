/* =====================================================================
   NNBrowser – window-fx.js
   Das Fenster ist transparent (bleibt auch im Hintergrund durchsichtig). Dabei gehen unter Windows
   runde Ecken, Fenster-Animationen und der Größenänderungs-Rand verloren – das baut diese Datei selbst nach:
   1) runde Ecken (CSS in ui.html + setBorderRadius für die Tab-Views)
   2) Animationen: Öffnen, Schließen, Minimieren, Wiederherstellen, Maximieren/Verkleinern
   3) Größe ändern an linker/rechter/unterer Kante + unteren Ecken (oben ist der Ziehbereich der Titelleiste)
   ===================================================================== */
const { app, screen, ipcMain } = require('electron');

const RADIUS = 12;   // Fenster-Ecken (px)
const INSET = 5;     // Rand um die Tab-Ansicht (hier sitzen die Größen-Griffe), nur im Normalzustand
const bySender = new Map(); // ui-webContents.id -> S

/* ---------- Tween ---------- */
const ease = (t) => 1 - Math.pow(1 - t, 3);
function tween(S, ms, step, done) {
  const t0 = Date.now();
  const id = setInterval(() => {
    if (S.win.isDestroyed()) { clearInterval(id); return; }
    const p = Math.min(1, (Date.now() - t0) / ms);
    step(ease(p));
    if (p >= 1) { clearInterval(id); if (done) done(); }
  }, 15);
}
const lerp = (a, b, p) => Math.round(a + (b - a) * p);
const lerpB = (a, b, p) => ({ x: lerp(a.x, b.x, p), y: lerp(a.y, b.y, p), width: lerp(a.width, b.width, p), height: lerp(a.height, b.height, p) });
const scaled = (b, k) => ({
  x: Math.round(b.x + (b.width * (1 - k)) / 2), y: Math.round(b.y + (b.height * (1 - k)) / 2),
  width: Math.round(b.width * k), height: Math.round(b.height * k),
});
// Bei transparenten Fenstern täuscht Electron maximize() nur vor (setBounds) und merkt sich die aktuelle Größe als "Normalgröße".
// Darum: eigener Zustand (S.fxMax / S.fxRestore), maximize()/unmaximize()/isMaximized() werden NICHT benutzt.
const isMax = (S) => !!S.fxMax;
const isFlat = (S) => !!S.fxMax || S.win.isFullScreen();
const isNormal = (S) => !S.fxMax && !S.win.isFullScreen() && !S.win.isMinimized();

/* ---------- Layout / Ecken ---------- */
const inset = (S) => (S.win.isDestroyed() || isFlat(S) ? 0 : INSET);

function styleView(S, view) {
  if (typeof view.setBorderRadius !== 'function') return;
  const flat = isFlat(S);
  try { view.setBorderRadius(flat ? 0 : RADIUS - INSET + 1); } catch (_) {}
}
function syncMax(S) {
  if (S.win.isDestroyed()) return;
  const flat = isFlat(S);
  S.ui.executeJavaScript(`document.documentElement.classList.toggle('fx-max', ${flat})`).catch(() => {});
  S.tabs.forEach((t) => styleView(S, t.view));
}

/* ---------- In ui.html eingespritzt: Rundung + Größen-Griffe ---------- */
const UI_JS = `(() => {
  if (window.__nnfx) return; window.__nnfx = 1;
  const st = document.createElement('style');
  st.textContent = \`
    html{background:transparent!important}
    body.ui{position:relative;border-radius:${RADIUS}px;overflow:hidden;box-shadow:inset 0 0 0 1px rgba(255,255,255,.12)}
    html.fx-max body.ui{border-radius:0;box-shadow:none}
    .fx-h{position:fixed;z-index:2147483647;-webkit-app-region:no-drag;touch-action:none}
    html.fx-max .fx-h{display:none}
    html.fx-max *{-webkit-app-region:no-drag!important}   /* maximiert: Fenster nicht verschiebbar (Zustand wäre sonst falsch) */
    .fx-l{left:0;top:${RADIUS}px;bottom:${RADIUS}px;width:${INSET}px;cursor:ew-resize}
    .fx-r{right:0;top:${RADIUS}px;bottom:${RADIUS}px;width:${INSET}px;cursor:ew-resize}
    .fx-b{left:${RADIUS}px;right:${RADIUS}px;bottom:0;height:${INSET}px;cursor:ns-resize}
    .fx-bl{left:0;bottom:0;width:${RADIUS}px;height:${RADIUS}px;cursor:nesw-resize}
    .fx-br{right:0;bottom:0;width:${RADIUS}px;height:${RADIUS}px;cursor:nwse-resize}\`;
  document.head.appendChild(st);
  const stop = () => window.api.invoke('fx-resize', { down: false });
  ['l', 'r', 'b', 'bl', 'br'].forEach((edge) => {
    const h = document.createElement('div');
    h.className = 'fx-h fx-' + edge;
    h.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; h.setPointerCapture(e.pointerId); window.api.invoke('fx-resize', { edge, down: true }); });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => h.addEventListener(ev, stop));
    document.body.appendChild(h);
  });
  window.addEventListener('blur', stop);
})();`;

/* ---------- Größe ändern ---------- */
function stopResize(S) {
  if (S.fxRs) { clearInterval(S.fxRs); S.fxRs = null; }
  if (S.fxRsKill) { clearTimeout(S.fxRsKill); S.fxRsKill = null; }
}
ipcMain.handle('fx-resize', (e, o) => {
  const S = bySender.get(e.sender.id);
  if (!S || S.win.isDestroyed()) return;
  stopResize(S);
  if (!o || !o.down) return;
  const w = S.win;
  const edge = String(o.edge);
  if (!['l', 'r', 'b', 'bl', 'br'].includes(edge) || !isNormal(S)) return;
  const p0 = screen.getCursorScreenPoint(), b0 = w.getBounds();
  const [mw, mh] = w.getMinimumSize();
  const minW = mw || 500, minH = mh || 300;
  S.fxRs = setInterval(() => {
    if (w.isDestroyed()) return stopResize(S);
    const p = screen.getCursorScreenPoint(), dx = p.x - p0.x, dy = p.y - p0.y;
    let { x, y, width, height } = b0;
    if (edge.includes('r')) width = Math.max(minW, b0.width + dx);
    if (edge.includes('l')) { width = Math.max(minW, b0.width - dx); x = b0.x + b0.width - width; }
    if (edge.includes('b')) height = Math.max(minH, b0.height + dy);
    w.setBounds({ x, y, width, height });
  }, 12);
  S.fxRsKill = setTimeout(() => stopResize(S), 60000);   // Sicherheitsnetz, falls mouseup verloren geht
});

/* ---------- Animationen ---------- */
const changed = (S) => { syncMax(S); if (S.fxChange) S.fxChange(); };

function minimize(S) {
  const w = S.win;
  if (S.fxBusy || w.isMinimized()) return w.minimize();
  S.fxBusy = true;
  const b = w.getBounds(), grow = isNormal(S);
  tween(S, 130, (p) => {
    w.setOpacity(1 - p);
    if (grow) w.setBounds({ ...b, y: b.y + Math.round(14 * p) });
  }, () => {
    if (grow) w.setBounds(b);
    S.fxMin = true; S.fxBusy = false;
    w.minimize();                       // Deckkraft bleibt 0, bis das Fenster wiederhergestellt wird
  });
}
function fadeIn(S) {
  const w = S.win;
  if (w.isDestroyed()) return;
  const b = w.getBounds(), grow = isNormal(S);
  tween(S, 170, (p) => {
    w.setOpacity(p);
    if (grow) w.setBounds(scaled(b, 0.96 + 0.04 * p));
  }, () => { if (grow) w.setBounds(b); w.setOpacity(1); });
}
function toggleMax(S) {
  const w = S.win;
  if (w.isFullScreen()) return w.setFullScreen(false);
  if (S.fxBusy || w.isMinimized()) return;
  S.fxBusy = true;
  if (!S.fxMax) {                                        // maximieren
    const from = w.getBounds(), to = screen.getDisplayMatching(from).workArea;
    S.fxRestore = from;
    tween(S, 170, (p) => w.setBounds(lerpB(from, to, p)), () => {
      w.setBounds(to);
      S.fxMax = true; S.fxBusy = false; changed(S);
    });
  } else {                                               // wiederherstellen
    const from = w.getBounds();
    const to = S.fxRestore || scaled(from, 0.8);
    S.fxMax = false; changed(S);                         // Ecken/Rand sofort wieder normal
    tween(S, 170, (p) => w.setBounds(lerpB(from, to, p)), () => {
      w.setBounds(to); S.fxBusy = false;
    });
  }
}

/* ---------- Pro Fenster einhängen ---------- */
function attach(S, onChange) {
  const w = S.win;
  S.fxChange = onChange;
  const uiId = S.ui.id;
  bySender.set(uiId, S);
  app.on('before-quit', () => { S.fxQuit = true; });
  w.setOpacity(0);                                       // unsichtbar, bis ui.html geladen ist
  let opened = false;
  const open = () => { if (opened || w.isDestroyed()) return; opened = true; fadeIn(S); };
  setTimeout(open, 2500);                                // Sicherheitsnetz
  S.ui.on('did-finish-load', () => {
    S.ui.executeJavaScript(UI_JS).catch(() => {}).finally(() => { syncMax(S); setTimeout(open, 60); });
  });
  ['enter-full-screen', 'leave-full-screen'].forEach((ev) => w.on(ev, () => syncMax(S)));
  w.on('restore', () => { if (S.fxMin) { S.fxMin = false; fadeIn(S); } });
  w.on('focus', () => { if (S.fxMin && !w.isMinimized()) { S.fxMin = false; fadeIn(S); } });
  w.on('close', (e) => {                                 // Schließen-Animation (auch bei Alt+F4 / letztem Tab)
    if (S.fxQuit || S.fxClosing || w.isMinimized()) return;
    e.preventDefault();
    S.fxClosing = true;
    const b = w.getBounds(), shrink = isNormal(S);
    tween(S, 130, (p) => {
      w.setOpacity(1 - p);
      if (shrink) w.setBounds(scaled(b, 1 - 0.04 * p));
    }, () => { if (!w.isDestroyed()) w.close(); });
  });
  w.on('closed', () => { stopResize(S); bySender.delete(uiId); });
}

module.exports = { attach, styleView, inset, minimize, toggleMax, isMax };