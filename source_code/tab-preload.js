// Preload für Tabs. Stellt NUR auf der lokalen Startseite (newtab.html) eine kleine Schnittstelle bereit.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:' && /newtab\.html$/i.test(location.pathname)) {
  contextBridge.exposeInMainWorld('nnStart', {
    setFont: (o) => ipcRenderer.invoke('nn-start-font', { font: String((o && o.font) || ''), scope: o && o.scope }),
    addBookmark: (o) => ipcRenderer.invoke('nn-bookmark-add', { title: String((o && o.title) || ''), url: String((o && o.url) || '') }),
    removeBookmark: (url) => ipcRenderer.invoke('nn-bookmark-remove', String(url || '')),
    onBookmarks: (f) => ipcRenderer.on('nn-bookmarks-changed', () => f()),
    getEngine: () => ipcRenderer.invoke('nn-engine'),
    onEngine: (f) => ipcRenderer.on('nn-engine', (_e, o) => f(o)),
    getBookmarks: () => ipcRenderer.invoke('nn-bookmarks'),
    getBgImages: (kind) => ipcRenderer.invoke('nn-bg-images', kind),
  });
}

// ---------- Verwaltungsseite (manage.html): Passwörter + Browserdaten ----------
if (location.protocol === 'file:' && /manage\.html$/i.test(location.pathname)) {
  contextBridge.exposeInMainWorld('nnManage', {
    invoke: (c, a) => (/^(pw-|clear-)/.test(String(c)) ? ipcRenderer.invoke(String(c), a) : Promise.reject(new Error('blocked'))),
  });
}

// ---------- Passwörter auf normalen Webseiten: automatisch ausfüllen + Logins erkennen ----------
function pwSetup() {
  const vis = (el) => {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) return false;
      const cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none';
    } catch (_) { return false; }
  };
  const pwFields = () => Array.prototype.filter.call(document.querySelectorAll('input[type="password"]'), vis);
  const userField = (pw) => {                               // letztes sichtbares Textfeld VOR dem Passwortfeld
    let best = null;
    (pw.form || document).querySelectorAll('input').forEach((i) => {
      if (i === pw || !vis(i)) return;
      const t = (i.getAttribute('type') || 'text').toLowerCase();
      if (!['text', 'email', 'tel'].includes(t)) return;
      if (i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING) best = i;
    });
    return best;
  };
  const setVal = (el, v) => {                               // so setzen, dass React/Vue & Co. die Änderung bemerken
    const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (d && d.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const el = (tag, css, text) => { const n = document.createElement(tag); if (css) n.className = css; if (text != null) n.textContent = text; return n; };

  /* --- Autofill --- */
  let credsP = null;
  const getCreds = () => credsP || (credsP = ipcRenderer.invoke('pw-lookup').catch(() => []));
  const filled = new WeakSet();
  let chooser = null;
  const closeChooser = () => { if (chooser) { chooser.remove(); chooser = null; } };
  const CHOOSER_CSS = '.box{font:13px/1.3 system-ui,Segoe UI,sans-serif;background:#1b1c24;color:#eceef4;border:1px solid rgba(255,255,255,.16);border-radius:10px;padding:4px;box-shadow:0 10px 30px rgba(0,0,0,.4);min-width:200px}'
    + 'button{display:block;width:100%;text-align:left;background:none;border:0;color:inherit;font:inherit;padding:8px 10px;border-radius:7px;cursor:pointer}button:hover{background:rgba(255,255,255,.1)}'
    + '@media(prefers-color-scheme:light){.box{background:#fff;color:#15161c;border-color:rgba(0,0,0,.16)}button:hover{background:rgba(0,0,0,.07)}}';
  function showChooser(anchor, pw, u, creds) {
    closeChooser();
    if (pw.value) return;
    const r = anchor.getBoundingClientRect();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:' + Math.max(4, r.left) + 'px;top:' + (r.bottom + 4) + 'px';
    const sh = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style'); st.textContent = CHOOSER_CSS;
    const box = el('div', 'box');
    creds.forEach((c) => {
      const b = el('button', '', c.username || '(no username)');
      b.addEventListener('mousedown', (ev) => { ev.preventDefault(); if (u) setVal(u, c.username); setVal(pw, c.password); closeChooser(); });
      box.appendChild(b);
    });
    sh.append(st, box);
    document.documentElement.appendChild(host);
    chooser = host;
  }
  document.addEventListener('mousedown', (e) => { if (chooser && e.target !== chooser) closeChooser(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeChooser(); }, true);
  window.addEventListener('scroll', closeChooser, true);

  const scan = async () => {
    const pws = pwFields();
    if (!pws.length) return;
    const creds = await getCreds();
    if (!creds || !creds.length) return;
    for (const pw of pws) {
      if (filled.has(pw)) continue;
      filled.add(pw);
      const u = userField(pw);
      if (creds.length === 1) {                             // ein Konto: wie Chrome direkt ausfüllen
        if (pw.value) continue;
        if (u && !u.value) setVal(u, creds[0].username);
        setVal(pw, creds[0].password);
      } else {                                              // mehrere Konten: Auswahl beim Anklicken des Feldes
        [u, pw].forEach((f) => f && f.addEventListener('focus', () => showChooser(f, pw, u, creds)));
      }
    }
  };
  let timer = null;
  const schedule = () => { clearTimeout(timer); timer = setTimeout(scan, 250); };
  const start = () => { schedule(); try { new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true }); } catch (_) {} };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true }); else start();

  /* --- Login erkennen --- */
  let last = null;
  const snap = () => {
    const pw = pwFields().find((p) => p.value);
    if (!pw) return null;
    const u = userField(pw);
    return { username: u ? u.value : '', password: pw.value, url: location.href };
  };
  const report = () => { const s = snap() || last; if (s && s.password) ipcRenderer.send('pw-detected', s); };
  document.addEventListener('input', () => { const s = snap(); if (s) last = s; }, true);   // Wert merken, falls das Formular beim Absenden verschwindet
  document.addEventListener('submit', report, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target && e.target.type === 'password') report(); }, true);
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest && e.target.closest('button, input[type="submit"], input[type="button"], [role="button"]');
    if (!b || !(snap() || last)) return;
    const txt = (b.textContent || b.value || '').toLowerCase();
    if (b.type === 'submit' || (b.form && b.form.querySelector('input[type="password"]')) || /log ?in|sign ?in|anmeld|einlogg|continue|next|weiter|submit|senden/.test(txt)) report();
  }, true);

  /* --- "Passwort speichern?"-Hinweis (erscheint nach dem Login, wenn kein Passwortfeld mehr da ist) --- */
  let bubble = null;
  const closeBubble = () => { if (bubble) { bubble.remove(); bubble = null; } };
  const BUBBLE_CSS = ':host{all:initial}.card{font:13px/1.45 system-ui,Segoe UI,sans-serif;width:310px;box-sizing:border-box;background:#1b1c24;color:#eceef4;border:1px solid rgba(255,255,255,.16);border-radius:14px;padding:14px 16px;box-shadow:0 16px 44px rgba(0,0,0,.5)}'
    + 'h4{margin:0 0 10px;font-size:14px;font-weight:600}.row{display:flex;gap:8px;padding:2px 0;color:#aeb3c6}.row b{color:inherit;font-weight:500;min-width:74px}.row span{color:#eceef4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
    + '.btns{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}button{font:inherit;border-radius:999px;padding:7px 14px;cursor:pointer;border:1px solid rgba(255,255,255,.2);background:transparent;color:inherit}button:hover{background:rgba(255,255,255,.08)}'
    + 'button.p{background:linear-gradient(135deg,#7c9cff,#a78bfa);border:0;color:#10121a;font-weight:600}button.p:hover{filter:brightness(1.08)}'
    + '@media(prefers-color-scheme:light){.card{background:#fff;color:#15161c;border-color:rgba(0,0,0,.16)}.row{color:#5b6072}.row span{color:#15161c}button{border-color:rgba(0,0,0,.2)}button:hover{background:rgba(0,0,0,.06)}}';
  function showBubble(o) {
    closeBubble();
    const host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:14px;right:14px';
    const sh = host.attachShadow({ mode: 'closed' });
    const st = document.createElement('style'); st.textContent = BUBBLE_CSS;
    const card = el('div', 'card');
    card.appendChild(el('h4', '', o.update ? 'Update password?' : 'Save password?'));
    const row = (k, v) => { const r = el('div', 'row'); r.append(el('b', '', k), el('span', '', v)); return r; };
    card.append(row('Website', o.host), row('Username', o.username || '(none)'), row('Password', '••••••••'));
    const btns = el('div', 'btns');
    const reply = (action) => ipcRenderer.invoke('pw-offer-reply', { id: o.id, action }).then(() => { credsP = null; closeBubble(); }).catch(closeBubble);
    const b1 = el('button', 'p', o.update ? 'Update' : 'Save'), b2 = el('button', '', 'Not now'), b3 = el('button', '', 'Never');
    b1.onclick = () => reply('save'); b2.onclick = () => reply('dismiss'); b3.onclick = () => reply('never');
    btns.append(b1, b2, b3);
    card.appendChild(btns);
    sh.append(st, card);
    document.documentElement.appendChild(host);
    bubble = host;
  }
  ipcRenderer.on('pw-offer', (_e, o) => {
    setTimeout(() => { if (pwFields().length) ipcRenderer.send('pw-offer-ignored', o.id); else showBubble(o); }, 400);
  });
}
if (/^https?:$/.test(location.protocol)) { try { pwSetup(); } catch (_) {} }