/* NNBrowser – gemeinsame Schriftart für alle Seiten (ui.html, overlay.html, newtab.html).
   Die Auswahl kommt aus "Edit homepage" auf der Startseite. */
const FONT_LIST = [
  { n: 'Geist', l: 'Geist (Default)', w: '300;400;500;600' },
  { n: 'Comic Sans MS', sys: true, g: 'hand' },
  { n: 'Inter', w: '300;400;500;600' }, { n: 'Roboto', w: '300;400;500;700' }, { n: 'Open Sans', w: '300;400;600' },
  { n: 'Poppins', w: '300;400;500;600' }, { n: 'Montserrat', w: '300;400;500;600' }, { n: 'Nunito', w: '300;400;600' },
  { n: 'Lato', w: '300;400;700' }, { n: 'Raleway', w: '300;400;500;600' }, { n: 'DM Sans', w: '300;400;500;600' },
  { n: 'Space Grotesk', w: '300;400;500;600' }, { n: 'Outfit', w: '300;400;500;600' }, { n: 'Manrope', w: '300;400;500;600' },
  { n: 'Work Sans', w: '300;400;500;600' }, { n: 'Quicksand', w: '300;400;500;600' }, { n: 'Comfortaa', w: '300;400;500;600' },
  { n: 'Playfair Display', w: '400;500;600', g: 'serif' }, { n: 'Merriweather', w: '300;400;700', g: 'serif' }, { n: 'Lora', w: '400;500;600', g: 'serif' },
  { n: 'JetBrains Mono', w: '400;500;600', g: 'mono' }, { n: 'Fira Code', w: '400;500;600', g: 'mono' }, { n: 'IBM Plex Mono', w: '400;500;600', g: 'mono' },
  { n: 'Orbitron', w: '400;500;600', g: 'display' }, { n: 'Press Start 2P', w: '', g: 'display' }, { n: 'Lobster', w: '', g: 'display' },
  { n: 'Pacifico', w: '', g: 'hand' }, { n: 'Caveat', w: '400;500;600', g: 'hand' },
  { n: 'Segoe UI', sys: true }, { n: 'Arial', sys: true }, { n: 'Verdana', sys: true }, { n: 'Georgia', sys: true, g: 'serif' },
  { n: 'Consolas', sys: true, g: 'mono' }
];
const loadedFonts = new Set();

function fontStack(name) {
  const f = FONT_LIST.find(x => x.n === name);
  const fb = { sans: "'Segoe UI',system-ui,sans-serif", serif: "Georgia,'Times New Roman',serif",
    mono: "Consolas,monospace", display: "'Segoe UI',system-ui,sans-serif",
    hand: "'Segoe Script','Comic Sans MS',cursive" }[(f && f.g) || 'sans'];
  return `'${name}',${fb}`;
}
function loadFont(name) {
  const f = FONT_LIST.find(x => x.n === name);
  if ((f && f.sys) || loadedFonts.has(name)) return;
  loadedFonts.add(name);
  const fam = encodeURIComponent(name).replace(/%20/g, '+');
  const mk = (w) => {
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = `https://fonts.googleapis.com/css2?family=${fam}${w ? ':wght@' + w : ''}&display=swap`;
    l.onerror = () => { l.remove(); if (w) mk(''); };   // Schrift hat nicht alle Gewichte -> ohne Gewichte erneut
    document.head.appendChild(l);
  };
  mk(f ? f.w : '400;500;600');
}

// Setzt --nn-font auf <body>.
//  - Startseite (newtab.html): Auswahl aus "Edit homepage" (localStorage der Startseite)
//  - Browser-Oberfläche + Menüs (ui.html / overlay.html): settings.font / settings.fontScope aus dem Main-Prozess,
//    nur wenn dort "Whole app" gewählt ist
function applyAppFont(settings) {
  let font = '';
  if (document.body.classList.contains('nt')) {
    try { font = (JSON.parse(localStorage.getItem('nb_start_design') || '{}').font) || ''; } catch (_) {}
  } else if (settings && (settings.fontScope || 'all') === 'all') {
    font = settings.font || '';
  }
  if (font) {
    loadFont(font);
    document.body.style.setProperty('--nn-font', fontStack(font));
  } else document.body.style.removeProperty('--nn-font');
}
if (document.body.classList.contains('nt')) applyAppFont();