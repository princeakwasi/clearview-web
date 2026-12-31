'use strict';
const $ = id => document.getElementById(id);
const MAX_W = 1080, MAX_H = 1920, CLIP = 60;
// WhatsApp has been measured leaving light video untouched (about 830 kb/s) and re-encoding heavier video hard.
const VIDEO_BITS = 600e3, LIGHT_TOTAL = 750e3, TARGET_TOTAL = 750e3, STILL_BITS = 400e3, STILL_SECONDS = 5;   // CLIP: browser version only          // status frame and clip length (seconds)
let file = null, bitmap = null, video = null, urls = [], busy = false, nativeVideo = null;
let slides = null, stuck = [];          // slideshow photos; stickers as {e, x, y} with x, y from 0 to 1
const native = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const plugin = name => window.Capacitor.Plugins[name];
const android = native && window.Capacitor.getPlatform() === 'android';

const fit = (w, h, mw, mh) => { const s = Math.min(1, mw / w, mh / h); return [Math.round(w * s / 2) * 2, Math.round(h * s / 2) * 2]; };
// Videos keep up to 720 lines whichever way they are held, the same as the phone apps.
const fitVideo = (w, h) => w > h ? fit(w, h, 1280, 720) : fit(w, h, 720, 1280);
// Some phones hand over files without a type, so the name decides then.
const isVideo = f => f.type ? f.type.startsWith('video/') : /\.(mp4|mov|m4v|3gp|webm|mkv)$/i.test(f.name);
const say = t => { $('msg').textContent = t; };
// Progress bar with time left, and a screen wake lock so the phone doesn't sleep mid-conversion.
let heavyNote = '', progAt = 0, progMax = 0, lock = null, locking = false;
const wake = async () => { try { if (locking && !lock && navigator.wakeLock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } } catch (e) { lock = null; } };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
const progStart = () => { progAt = performance.now(); progMax = 0; locking = true; wake(); $('prog-b').style.width = '0%'; $('prog-p').textContent = ''; };
const progEnd = () => { locking = false; $('prog').hidden = true; try { if (lock) lock.release(); } catch (e) {} lock = null; };
const span = s => s < 90 ? `${Math.max(5, Math.round(s / 5) * 5)} seconds` : `${Math.round(s / 60)} minutes`;
function tick(label, frac) {
  if ($('prog').hidden) { $('prog').hidden = false; say(''); }
  progMax = Math.max(progMax, Math.min(1, frac));                  // never goes backwards, even when a clip is redone
  const used = (performance.now() - progAt) / 1000;
  $('prog-l').textContent = label; $('prog-p').textContent = Math.floor(progMax * 100) + '%'; $('prog-b').style.width = progMax * 100 + '%';
  const keep = navigator.wakeLock ? 'Keep this screen open: it will stay awake.' : 'Keep this screen open.';
  $('prog-s').textContent = progMax > 0.03 && used > 4 ? `About ${span(used * (1 - progMax) / progMax)} left. ${keep}` : keep;
}
// Any change to the edit controls makes earlier results out of date.
const stale = () => { if (!busy && $('out').firstChild) { $('out').textContent = ''; say('Changed. Tap Prepare for Status again.'); } };
const canvasOf = (w, h) => Object.assign(document.createElement('canvas'), { width: w, height: h });
const url = blob => { const u = URL.createObjectURL(blob); urls.push(u); return u; };

function reset() {
  urls.forEach(URL.revokeObjectURL); urls = []; $('original').hidden = true; $('more').open = false;
  $('out').textContent = ''; $('stage').textContent = ''; say(''); bitmap = video = nativeVideo = slides = null; stuck = []; $('music').value = ''; $('text').value = ''; $('music-tools').hidden = true;
  $('video-tools').hidden = true; $('from').max = $('to').max = $('from').value = $('to').value = 0;
  $('from-at').textContent = '0s'; $('to-at').textContent = 'end';
}

$('file').addEventListener('click', e => { e.target.value = ''; });      // so the same file can be chosen again
$('file').addEventListener('change', async e => {
  if (busy || !e.target.files[0]) return;
  reset(); file = e.target.files[0]; $('work').hidden = false; $('make').disabled = true;
  try {
    if (isVideo(file)) {
      $('photo-tools').hidden = $('options').hidden = $('more').hidden = true;
      video = Object.assign(document.createElement('video'), { controls: true, playsInline: true, preload: 'auto' });
      video.src = url(file); base = null; $('stage').append(video);
      await new Promise((ok, no) => { video.onloadedmetadata = ok; video.onerror = no; });
    } else {
      $('photo-tools').hidden = $('options').hidden = $('more').hidden = false;
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      preview(); $('original').hidden = !android;
      if (native) { $('music-tools').hidden = false; $('keep-row').hidden = true; }
    }
    $('make').disabled = false;
  } catch { say("This phone can't open that file. Try a JPG, PNG or MP4."); }
});

// Halve repeatedly before the last resize: one big jump loses fine detail.
function scaled(src, w, h) {
  let cur = src, cw = src.width, ch = src.height;
  while (cw / 2 > w && ch / 2 > h) {
    cw = Math.floor(cw / 2); ch = Math.floor(ch / 2);
    const c = canvasOf(cw, ch); c.getContext('2d').drawImage(cur, 0, 0, cw, ch); cur = c;
  }
  const out = canvasOf(w, h), g = out.getContext('2d');
  g.imageSmoothingQuality = 'high'; g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(cur, 0, 0, w, h);
  return out;
}

function enhance(c, sharp, bright) {
  const g = c.getContext('2d'), { width: w, height: h } = c;
  const img = g.getImageData(0, 0, w, h), d = img.data, s = d.slice(), a = sharp / 100 * 0.6;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, edge = x === 0 || y === 0 || x === w - 1 || y === h - 1;
    for (let k = 0; k < 3; k++) {
      let v = s[i + k];
      if (!edge && a) v += a * (4 * v - s[i + k - 4] - s[i + k + 4] - s[i + k - w * 4] - s[i + k + w * 4]);
      d[i + k] = v * bright;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

function vivid(c) {
  const g = c.getContext('2d'), img = g.getImageData(0, 0, c.width, c.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const grey = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    for (let k = 0; k < 3; k++) d[i + k] = (grey + (d[i + k] - grey) * 1.18 - 128) * 1.08 + 128;
  }
  g.putImageData(img, 0, 0);
  return c;
}

// "fit" keeps the whole photo on a 9:16 black frame; "fill" crops it to 9:16.
function framed(photo, frame) {
  if (frame === 'original') return photo;
  const c = canvasOf(MAX_W, MAX_H), g = c.getContext('2d');
  const s = (frame === 'fill' ? Math.max : Math.min)(MAX_W / photo.width, MAX_H / photo.height);
  g.fillStyle = '#000'; g.fillRect(0, 0, MAX_W, MAX_H); g.imageSmoothingQuality = 'high';
  g.drawImage(photo, (MAX_W - photo.width * s) / 2, (MAX_H - photo.height * s) / 2, photo.width * s, photo.height * s);
  return c;
}

// The words as a transparent picture, wrapped to the width of a status.
function textImage() {
  const words = $('text').value.trim();
  if (!words) return null;
  const size = 52, width = 660, font = `700 ${size}px system-ui, sans-serif`;
  const probe = canvasOf(1, 1).getContext('2d'); probe.font = font;
  const lines = [''];
  for (const word of words.split(/\s+/)) {
    const last = lines.length - 1, longer = lines[last] ? `${lines[last]} ${word}` : word;
    if (lines[last] && probe.measureText(longer).width > width - 40) lines.push(word); else lines[last] = longer;
  }
  const w = Math.ceil(Math.min(width, Math.max(...lines.map(l => probe.measureText(l).width)) + 40));
  const c = canvasOf(w, lines.length * size * 1.3 + 24), g = c.getContext('2d');
  g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  g.lineWidth = 8; g.strokeStyle = 'rgba(0,0,0,.75)'; g.fillStyle = '#fff';
  lines.forEach((line, n) => {
    const y = 12 + size * 1.3 * (n + 0.5);
    g.strokeText(line, w / 2, y, w - 16); g.fillText(line, w / 2, y, w - 16);
  });
  return c;
}

function render() {
  const [w, h] = fit(bitmap.width, bitmap.height, MAX_W, MAX_H);
  const picture = enhance(scaled(bitmap, w, h), +$('sharp').value, $('bright').value / 100);
  return framed($('boost').checked ? vivid(picture) : picture, $('frame').value);
}

// Text and stickers on a transparent picture the same shape as the result; null when there are none.
function overlay(w, h) {
  const text = textImage();
  if (!text && !stuck.length) return null;
  const c = canvasOf(w, h), g = c.getContext('2d');
  if (text) {
    const s = Math.min(w / 720, w * 0.92 / text.width), place = { top: 0.175, middle: 0.5, bottom: 0.825 }[$('position').value];
    g.drawImage(text, (w - text.width * s) / 2, h * place - text.height * s / 2, text.width * s, text.height * s);
  }
  g.font = `${Math.round(w * 0.18)}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
  stuck.forEach(t => g.fillText(t.e, t.x * w, t.y * h));
  return c;
}

// The shape of the result, so the preview and the exported picture line up.
function outputSize() {
  if (bitmap) { const [w, h] = fit(bitmap.width, bitmap.height, MAX_W, MAX_H); return $('frame').value === 'original' ? [w, h] : [MAX_W, MAX_H]; }
  if (slides || $('frame').value !== 'original') return [720, 1280];
  return video && video.videoWidth ? fitVideo(video.videoWidth, video.videoHeight) : [720, 1280];
}

let base = null;    // what is under the text: a canvas, a video or a slide
function show() {
  const [w, h] = outputSize(), box = $('frame-box') || Object.assign(document.createElement('div'), { id: 'frame-box' });
  box.style.width = `min(100%, ${(60 * w / h).toFixed(2)}vh)`; box.style.aspectRatio = `${w} / ${h}`;
  if (base.parentNode !== box) { box.textContent = ''; box.append(base); }
  if (base.tagName !== 'CANVAS') base.style.objectFit = $('frame').value === 'fill' ? 'cover' : 'contain';
  box.querySelector('.over')?.remove();
  const top = overlay(w, h);
  if (top) { top.className = 'over'; box.append(top); }
  if (!box.parentNode) $('stage').append(box);
}
function preview() { base = render(); show(); }
['input', 'change'].forEach(e => $('more').addEventListener(e, stale));
['sharp', 'bright'].forEach(id => $(id).addEventListener('change', () => bitmap && preview()));
$('boost').addEventListener('change', () => bitmap && preview());
$('frame').addEventListener('change', () => { if (bitmap) preview(); else if (base) show(); });
['text', 'position'].forEach(id => $(id).addEventListener('input', () => base && show()));

for (const e of ['❤️', '😂', '🔥', '🎉', '🙏', '😍', '🎂', '✨', '👍', '💯']) {
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: e });
  b.onclick = () => { if (base && stuck.length < 20) { stuck.push({ e, x: 0.5, y: 0.3 + (stuck.length % 5) * 0.1 }); stale(); show(); } };
  $('stickers').append(b);
}
const clear = Object.assign(document.createElement('button'), { type: 'button', textContent: '✖', title: 'Remove stickers' });
clear.onclick = () => { stuck = []; stale(); if (base) show(); };
$('stickers').append(clear);

let dragged = null;
const at = e => { const r = $('frame-box').getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, ratio: r.width / r.height }; };
$('stage').addEventListener('pointerdown', e => {
  if (!$('frame-box')) return;
  const p = at(e);
  dragged = [...stuck].reverse().find(t => Math.abs(t.x - p.x) < 0.12 && Math.abs(t.y - p.y) < 0.12 * p.ratio) || null;
  if (dragged) { e.preventDefault(); $('stage').setPointerCapture(e.pointerId); }
});
// A swipe over the picture scrolls the page. Only a finger that started on a sticker drags instead.
$('stage').addEventListener('touchmove', e => { if (dragged) e.preventDefault(); }, { passive: false });
$('stage').addEventListener('pointermove', e => {
  if (!dragged) return;
  stale(); const p = at(e); dragged.x = Math.min(1, Math.max(0, p.x)); dragged.y = Math.min(1, Math.max(0, p.y)); show();
});
$('stage').addEventListener('pointerup', () => { dragged = null; });
$('stage').addEventListener('pointercancel', () => { dragged = null; });

const clock = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
function trimRange(duration) {
  if (!isFinite(duration)) return;
  $('from').max = $('to').max = duration; $('from').value = 0; $('to').value = duration;
  $('from-at').textContent = '0:00'; $('to-at').textContent = clock(duration);
}
['from', 'to'].forEach(id => $(id).addEventListener('input', () => {
  const at = +$(id).value;
  $(`${id}-at`).textContent = clock(at);
  if (video) video.currentTime = at;
}));

const base64 = blob => new Promise((ok, no) => {
  const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(blob);
});

// Phone app: results are real files, shared through the system share sheet or saved to the gallery.
function nativeResult(paths, label) {
  const li = document.createElement('li'), row = document.createElement('div');
  li.textContent = label; row.className = 'row';
  const button = (text, run) => {
    const b = Object.assign(document.createElement('button'), { className: 'act', textContent: text });
    b.onclick = () => run().catch(e => { if (!/cancel/i.test(e.message || '')) say(e.message || 'That did not work.'); });
    row.append(b);
  };
  // Android can open WhatsApp directly; iPhone only offers its share sheet.
  button('Share to WhatsApp', () => android ? plugin('ClearVideo').whatsapp({ paths }) : plugin('Share').share({ files: paths }));
  if (android) button('Other apps', () => plugin('Share').share({ files: paths }));
  button('Save', async () => { for (const path of paths) await plugin('ClearVideo').save({ path }); say('Saved to your gallery.'); });
  // The server needs the file itself, so read it back from the phone first.
  row.append(sendButton(() => Promise.all(paths.map(async path => {
    const data = await (await fetch(window.Capacitor.convertFileSrc(path))).arrayBuffer();
    return new Blob([data], { type: path.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg' });
  }))));
  li.append(row); $('out').append(li);
}

// Sending goes through your own ClearView server. She signs in once with a code sent to her WhatsApp.
const SERVER = 'https://akwasis-macbook-pro.tail851194.ts.net';
const read = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const sender = () => read('clearview-send');                    // { server, key, number } once signed in
const serverUrl = () => read('clearview-server') || SERVER;
// Accepts only a secure address (or this computer, for testing).
function cleanServer(text) {
  try { const u = new URL(String(text).trim()); return u.protocol === 'https:' || u.hostname === '127.0.0.1' ? u.origin : ''; } catch { return ''; }
}
// A setup link (…#server=https://…) tells the web app where the server is.
function setup() {
  if (!location.hash.includes('server=')) return;
  const server = cleanServer(new URLSearchParams(location.hash.slice(1)).get('server'));
  history.replaceState(null, '', location.pathname + location.search);
  if (server && server !== serverUrl() && confirm(`Allow sending your photos and videos to ${new URL(server).host}?`)) {
    localStorage.setItem('clearview-server', JSON.stringify(server));
    localStorage.removeItem('clearview-send');                  // a different server needs a new sign-in
  }
}

const tell = text => { $('login-msg').textContent = text; };
function showLogin(show) {
  $('login').hidden = !show; $('app').hidden = show;
  if (show) { $('skip').hidden = false; $('number-form').hidden = false; $('code-form').hidden = true; tell(''); }
  else $('account').textContent = sender() ? `Log out (+${sender().number})` : 'Sign in';
}
// The country is picked from the phone's time zone (then its language), and can be changed.
const CODES = { GH: '233', NG: '234', CI: '225', TG: '228', BJ: '229', BF: '226', SN: '221', LR: '231', SL: '232', CM: '237',
  KE: '254', UG: '256', TZ: '255', RW: '250', ZA: '27', ZM: '260', ZW: '263', ET: '251', EG: '20', MA: '212',
  GB: '44', IE: '353', DE: '49', AT: '43', CH: '41', FR: '33', BE: '32', NL: '31', ES: '34', PT: '351', IT: '39',
  SE: '46', NO: '47', DK: '45', FI: '358', PL: '48', US: '1', CA: '1', BR: '55', IN: '91', PK: '92', CN: '86',
  JP: '81', AU: '61', NZ: '64', PH: '63', MY: '60', SG: '65', MX: '52', AE: '971', SA: '966', QA: '974', TR: '90' };
const ZONES = { Accra: 'GH', Lagos: 'NG', Abidjan: 'CI', Lome: 'TG', 'Porto-Novo': 'BJ', Ouagadougou: 'BF', Dakar: 'SN',
  Monrovia: 'LR', Freetown: 'SL', Douala: 'CM', Nairobi: 'KE', Kampala: 'UG', Dar_es_Salaam: 'TZ', Kigali: 'RW',
  Johannesburg: 'ZA', Lusaka: 'ZM', Harare: 'ZW', Addis_Ababa: 'ET', Cairo: 'EG', Casablanca: 'MA', London: 'GB',
  Dublin: 'IE', Berlin: 'DE', Vienna: 'AT', Zurich: 'CH', Paris: 'FR', Brussels: 'BE', Amsterdam: 'NL', Madrid: 'ES',
  Lisbon: 'PT', Rome: 'IT', Stockholm: 'SE', Oslo: 'NO', Copenhagen: 'DK', Helsinki: 'FI', Warsaw: 'PL',
  Istanbul: 'TR', Dubai: 'AE', Riyadh: 'SA', Qatar: 'QA', Tokyo: 'JP', Shanghai: 'CN', Kolkata: 'IN', Calcutta: 'IN',
  Karachi: 'PK', Auckland: 'NZ', Manila: 'PH', Kuala_Lumpur: 'MY', Singapore: 'SG', Mexico_City: 'MX', New_York: 'US', Chicago: 'US', Denver: 'US', Los_Angeles: 'US', Toronto: 'CA',
  Sao_Paulo: 'BR', Sydney: 'AU' };
function homeCountry() {
  const city = (Intl.DateTimeFormat().resolvedOptions().timeZone || '').split('/').pop();
  const region = (navigator.language || '').split('-')[1];
  return ZONES[city] || (CODES[region] ? region : 'GH');
}
const countryName = new Intl.DisplayNames(undefined, { type: 'region' });
$('country').append(...Object.keys(CODES).map(c => new Option(`${countryName.of(c)} +${CODES[c]}`, c)).sort((a, b) => a.text.localeCompare(b.text)));
$('country').value = homeCountry();
// "+44…" and "0044…" are taken as typed; otherwise the chosen country's code goes in front.
function digits(text) {
  let n = String(text).replace(/[\s()\-./]/g, '');
  if (/^(\+|00)/.test(n)) n = n.replace(/^(\+|00)/, '');
  else if (n) {
    const c = $('country').value, code = CODES[c];
    // The code typed without its plus, as WhatsApp shows it. Local numbers are shorter than that.
    if (!(n.startsWith(code) && n.length >= code.length + (c === 'BR' ? 10 : 9)))
      n = code + (['IT', 'CI', 'BJ'].includes(c) ? n : n.replace(/^0/, ''));     // these keep their first 0
  }
  return /^[1-9]\d{7,14}$/.test(n) ? n : '';
}
async function ask(path, body) {
  const res = await fetch(`${asked.server}${path}`, { method: 'POST', body: JSON.stringify(body) });
  return [res.ok, await res.json()];
}
let asked = null;    // { server, number } while waiting for the code
$('number-form').onsubmit = async e => {
  e.preventDefault();
  const number = digits($('number').value), server = serverUrl();
  if (!number) return tell('Check the number. Pick your country, then type your number.');
  if (!server) return tell('Sign-in is not switched on yet. Skip for now.');
  asked = { server, number }; tell('Asking for a code…');
  try {
    const [ok, data] = await ask('/auth/request', { number });
    tell(data.message);
    if (ok) { $('code-form').hidden = false; $('code').value = ''; $('code').focus(); }
  } catch { tell("Couldn't reach your ClearView server. Is the computer on?"); }
};
$('code-form').onsubmit = async e => {
  e.preventDefault(); tell('Checking…');
  try {
    const [ok, data] = await ask('/auth/verify', { number: asked.number, code: $('code').value.trim() });
    if (!ok) return tell(data.message);
    localStorage.setItem('clearview-server', JSON.stringify(asked.server));
    localStorage.setItem('clearview-send', JSON.stringify({ server: asked.server, key: data.token, number: asked.number }));
    showLogin(false);
  } catch { tell("Couldn't reach your ClearView server. Is the computer on?"); }
};
$('skip').onclick = () => { try { localStorage.setItem('clearview-skip', '1'); } catch {} showLogin(false); };
$('account').onclick = () => {
  const s = sender();
  if (s) {
    fetch(`${s.server}/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${s.key}` } }).catch(() => {});
    localStorage.removeItem('clearview-send');
  }
  showLogin(true);
};

// The button under every result. The first tap asks for the setup link if this phone has none.
function sendButton(blobs) {
  const b = Object.assign(document.createElement('button'), { type: 'button', className: 'act', textContent: 'Send to my WhatsApp' });
  let done = 0;
  b.onclick = async () => {
    if (!sender()) return showLogin(true);          // come back and tap Send again
    b.disabled = true; say('Sending…');
    try {
      const all = await blobs();
      while (done < all.length && await send(all[done])) done++;     // a second tap carries on where it stopped
      b.disabled = done === all.length;
    } catch { say('That file could not be read. Prepare it again.'); b.disabled = false; }
  };
  return b;
}
async function send(blob) {
  const { server, key } = sender();
  const most = blob.type.startsWith('video/') ? 16 : 5;                       // WhatsApp's own limits, in MB
  if (blob.size > most * 1048576) { say(`WhatsApp takes at most ${most} MB here, and this is ${(blob.size / 1048576).toFixed(0)} MB. Use Share or Download instead.`); return false; }
  try {
    const res = await fetch(`${server}/send`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': blob.type.split(';')[0] }, body: blob });
    say((await res.json()).message);
    if (res.status === 401) { localStorage.removeItem('clearview-send'); showLogin(true); }
    return res.ok;
  } catch { say("Couldn't reach your ClearView server. Is the computer on?"); return false; }
}
if (!native) {
  // The web page may only run its own code. (The phone apps load from inside the app.)
  document.head.prepend(Object.assign(document.createElement('meta'), { httpEquiv: 'Content-Security-Policy',
    content: "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' blob: https: http://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'none'" }));
  addEventListener('hashchange', () => { setup(); location.reload(); });
  setup();
  if (serverUrl()) document.querySelector('.sub').textContent = 'Prepare photos and videos so WhatsApp spoils them less. They stay on your phone unless you tap Send to my WhatsApp.';
}

function result(blob, name, note) {
  const li = document.createElement('li'), row = document.createElement('div');
  li.textContent = `${name} · ${(blob.size / 1048576).toFixed(1)} MB${note ? ' · ' + note : ''}`;
  row.className = 'row';
  const f = new File([blob], name, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    const b = Object.assign(document.createElement('button'), { className: 'act', textContent: 'Share to WhatsApp' });
    b.onclick = () => navigator.share({ files: [f] }).catch(() => {});
    row.append(b);
  }
  row.append(sendButton(async () => [blob]));
  row.append(Object.assign(document.createElement('a'), { className: 'act', textContent: 'Download', href: url(blob), download: name }));
  li.append(row); $('out').append(li);
}

const mp4Type = () => ['video/mp4;codecs=avc1.64002A,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a', 'video/mp4']
  .find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t));

let audio = null;

// Preferred way to write a clip: the browser's own H.264 encoder, which keeps to the bitrate it is given
// (MediaRecorder, the fallback below, may ignore it). Sound is copied through the AAC encoder when there is one.
const AUDIO_BITS = 96e3;
const audioCodecs = () => window.__cvAudioCodecs || [['mp4a.40.2', 'aac']];   // [encoder name, MP4 muxer name]; the override is for tests
async function codecPlan(w, h, bits) {
  if (!window.VideoEncoder || !window.AudioEncoder || !window.VideoFrame || !window.Mp4Muxer) return null;
  for (const codec of ['avc1.640028', 'avc1.4d0028', 'avc1.42001f']) {
    try {
      const ok = await VideoEncoder.isConfigSupported({ codec, width: w, height: h, bitrate: bits, framerate: 30, bitrateMode: 'constant', avc: { format: 'avc' } });
      if (ok.supported) return { codec };
    } catch (e) { /* try the next profile */ }
  }
  return null;
}
async function soundPlan(buffer) {
  if (!buffer) return { none: true };
  const ch = Math.min(2, buffer.numberOfChannels), rate = buffer.sampleRate;
  for (const [codec, mux] of audioCodecs()) {
    try {
      const ok = await AudioEncoder.isConfigSupported({ codec, sampleRate: rate, numberOfChannels: ch, bitrate: AUDIO_BITS });
      if (ok.supported) return { codec, mux, ch, rate };
    } catch (e) { /* try the next one */ }
  }
  return null;
}
const settle = async (enc, limit) => { while (enc.state === 'configured' && enc.encodeQueueSize > limit) await new Promise(ok => setTimeout(ok, 4)); };

// Switching apps, a call or the screen lock pauses the video a clip is made from. Carry on when she is back.
let nudging = false;
function keepPlaying() {
  if (!video.paused || video.ended || nudging || document.visibilityState !== 'visible') return;
  nudging = true;
  video.play().catch(() => {
    $('prog-s').textContent = 'Paused. Tap the screen to carry on.';
    return new Promise(ok => addEventListener('pointerdown', () => video.play().then(ok, ok), { once: true }));
  }).finally(() => { nudging = false; });
}

async function clipWithCodecs(n, end, w, h, c, g, bits, plan, sound, pcm, say2) {
  const t0 = n * CLIP, target = new Mp4Muxer.ArrayBufferTarget();
  const muxer = new Mp4Muxer.Muxer({
    target, fastStart: 'in-memory', firstTimestampBehavior: 'offset',
    video: { codec: 'avc', width: w, height: h },
    ...(sound.none ? {} : { audio: { codec: sound.mux, numberOfChannels: sound.ch, sampleRate: sound.rate } }),
  });
  let failure = null;
  const venc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: e => { failure = e; } });
  venc.configure({ codec: plan.codec, width: w, height: h, bitrate: Math.round(bits), bitrateMode: 'constant', framerate: 30, latencyMode: 'quality', avc: { format: 'avc' } });
  await new Promise(ok => { video.onseeked = ok; video.currentTime = t0 + 0.001; });
  g.drawImage(video, 0, 0, w, h);
  await video.play();
  let lastSlot = -1, frames = 0;
  while (!failure) {
    await new Promise(requestAnimationFrame);
    keepPlaying();
    g.drawImage(video, 0, 0, w, h);
    const slot = Math.round((video.currentTime - t0) * 30);   // an even 30 frames a second, as the encoder was told
    if (slot > lastSlot) {
      await settle(venc, 6);
      const frame = new VideoFrame(c, { timestamp: Math.round(slot * 1e6 / 30), duration: Math.round(1e6 / 30) });
      venc.encode(frame, { keyFrame: frames % 60 === 0 }); frame.close();
      lastSlot = slot; frames++;
      say2();
    }
    if (video.currentTime >= end || video.ended) break;
  }
  video.pause();
  if (failure) { try { venc.close(); } catch (e) {} throw failure; }
  await venc.flush(); venc.close();
  if (!sound.none) {
    const aenc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: e => { failure = e; } });
    aenc.configure({ codec: sound.codec, sampleRate: sound.rate, numberOfChannels: sound.ch, bitrate: AUDIO_BITS });
    const from = Math.floor(t0 * sound.rate), to = Math.min(pcm.length, Math.floor(end * sound.rate));
    for (let i = from; i < to && !failure; i += 4096) {
      const len = Math.min(4096, to - i), data = new Float32Array(len * sound.ch);
      for (let k = 0; k < sound.ch; k++) data.set(pcm.getChannelData(k).subarray(i, i + len), k * len);
      const piece = new AudioData({ format: 'f32-planar', sampleRate: sound.rate, numberOfFrames: len, numberOfChannels: sound.ch, timestamp: Math.round((i - from) / sound.rate * 1e6), data });
      await settle(aenc, 20);
      aenc.encode(piece); piece.close();
    }
    if (failure) { try { aenc.close(); } catch (e) {} throw failure; }
    await aenc.flush(); aenc.close();
  }
  if (failure) throw failure;
  muxer.finalize();
  return new Blob([target.buffer], { type: 'video/mp4' });
}

// What an MP4 or MOV says it holds, from its index at the start or the end of the file.
async function holds(...names) {
  const part = 4 << 20, dec = new TextDecoder('latin1');
  const text = dec.decode(await file.slice(0, part).arrayBuffer()) + dec.decode(await file.slice(Math.max(part, file.size - 2 * part)).arrayBuffer());
  return names.some(n => text.includes(n));
}

async function videoClips() {
  if (!isFinite(video.duration)) throw new Error("This video's length can't be read.");
  const [w, h] = fitVideo(video.videoWidth, video.videoHeight);
  const total = video.duration;
  // A small MP4 that needs no edit goes out untouched: re-encoding could only make it bigger.
  // Not when it is HEVC, which WhatsApp always converts.
  const plain = file.type === 'video/mp4' && !await holds('hvc1', 'hev1');
  if (plain && total <= CLIP && file.size * 8 / total <= LIGHT_TOTAL &&
      Math.min(video.videoWidth, video.videoHeight) <= 1081 && Math.max(video.videoWidth, video.videoHeight) <= 1921 && $('frame').value === 'original' && !overlay(w, h) && !$('boost').checked)
    return result(file, 'status-1.mp4', 'already small, unchanged');
  let offeredWhole = false;
  // A light video just over the clip length: offer it whole as well, since re-recording can make it bigger.
  if (plain && total > CLIP && total <= 90 && file.size * 8 / total <= LIGHT_TOTAL &&
      Math.min(video.videoWidth, video.videoHeight) <= 1081 && Math.max(video.videoWidth, video.videoHeight) <= 1921 && $('frame').value === 'original' && !overlay(w, h) && !$('boost').checked)
    result(file, 'status-whole.mp4', 'your original in one piece, if your Status takes 90 seconds; otherwise use the clips below'), offeredWhole = true;
  // Never ask for more bits than the original has.
  let bits = Math.min(VIDEO_BITS, Math.max(2e5, file.size * 8 / total - 128e3));
  const c = canvasOf(w, h), g = c.getContext('2d');
  if (!audio) audio = { ctx: new AudioContext() };      // must be created from a tap (iOS)
  await audio.ctx.resume();

  // Route 1: the browser's own encoder.  Route 2: MediaRecorder.  Route 3: hand the original back.
  let plan = await codecPlan(w, h, bits), pcm = null, sound = { none: true };
  if (plan) {
    if (file.size <= 300e6) { try { pcm = await audio.ctx.decodeAudioData(await file.arrayBuffer()); } catch (e) { pcm = null; } }
    sound = await soundPlan(pcm);
    if (sound && sound.none && await holds('soun')) sound = null;   // it has sound we could not read: recording it still can
    if (!sound) plan = null;                             // sound can't be written here: use the other route
  }
  const type = mp4Type();
  if (!plan && !type) throw new Error("This browser can't write MP4 video. Update Chrome or Safari and try again.");
  let stream = null;
  const recorderStream = () => {
    if (stream) return stream;
    audio.sources = audio.sources || new WeakMap();
    if (!audio.sources.has(video)) audio.sources.set(video, audio.ctx.createMediaElementSource(video));
    const dest = audio.ctx.createMediaStreamDestination();
    audio.sources.get(video).connect(dest);
    return stream = new MediaStream([...c.captureStream(30).getVideoTracks(), ...dest.stream.getAudioTracks()]);
  };
  const count = Math.ceil((total - 0.2) / CLIP) || 1;
  video.controls = false;
  if (plan) video.muted = true;                          // the sound is copied from the file, not from playback
  // A clip may never be heavier than the same stretch of the original, nor heavier than WhatsApp leaves alone.
  // Each clip is measured and, if the browser overshot, redone lower.
  const ceiling = Math.min(TARGET_TOTAL, file.size * 8 / total), made = [];
  let failed = false, silent = plan && sound.none;
  for (let n = 0; n < count && !failed; n++) {
    for (let attempt = 0; ; attempt++) {
      const end = Math.min(total, (n + 1) * CLIP);
      const progress = () => tick(`Preparing clip ${n + 1} of ${count}${attempt ? ' (making it lighter)' : ''}`, video.currentTime / total);
      let blob = null;
      if (plan) {
        try { blob = await clipWithCodecs(n, end, w, h, c, g, bits, plan, sound, pcm, progress); }
        catch (e) { console.warn('encoder route failed, using MediaRecorder', e); video.pause(); plan = null; video.muted = false; if (!type) { failed = true; break; } }
      }
      if (!blob) {
        await new Promise(ok => { video.onseeked = ok; video.currentTime = n * CLIP + 0.001; });
        const rec = new MediaRecorder(recorderStream(), { mimeType: type, videoBitsPerSecond: bits, audioBitsPerSecond: 128e3 });
        const chunks = []; rec.ondataavailable = e => e.data.size && chunks.push(e.data);
        const stopped = new Promise(ok => { rec.onstop = ok; });
        g.drawImage(video, 0, 0, w, h); rec.start(1000); await video.play();
        await new Promise(ok => (function frame() {
          g.drawImage(video, 0, 0, w, h); progress();
          if (video.currentTime >= end || video.ended) return ok();
          keepPlaying();
          if (video.paused && rec.state === 'recording') rec.pause();
          else if (!video.paused && rec.state === 'paused') rec.resume();
          requestAnimationFrame(frame);
        })());
        video.pause(); rec.stop(); await stopped;
        blob = new Blob(chunks, { type: 'video/mp4' });
      }
      const rate = blob.size * 8 / Math.max(1, end - n * CLIP);
      console.info('clip', n + 1, 'try', attempt + 1, plan ? 'encoder' : 'recorder', 'asked', Math.round(bits / 1000), 'got', Math.round(rate / 1000), 'limit', Math.round(ceiling / 1000), 'kb/s');
      if (rate <= ceiling * 1.05) { made.push([blob, `status-${n + 1}.mp4`, `clip ${n + 1} of ${count}${silent ? ', no sound' : ''}`]); break; }
      if (attempt === 3 || bits <= 15e4) { failed = true; break; }
      bits = Math.max(15e4, bits * ceiling / rate * 0.85);       // aim lower than needed: encoders overshoot
    }
  }
  video.muted = false;
  if (!failed) return made.forEach(m => result(...m));
  // This browser can't make it lighter than the original: hand the original back rather than something bigger.
  if (!offeredWhole) result(file, `status-original${/\.[a-z0-9]+$/i.exec(file.name)?.[0] || '.mp4'}`,
    "your original. This browser can't make it any lighter. Try the phone app, or send it from your own chat as a file");
}

// The same picture for five seconds, written directly instead of recorded, so it takes a moment and not five seconds.
async function stillWithCodecs(canvas) {
  if (!window.VideoEncoder || !window.VideoFrame || !window.Mp4Muxer) return null;
  const width = canvas.width & ~1, height = canvas.height & ~1;
  const setup = { width, height, bitrate: STILL_BITS, framerate: 30, avc: { format: 'avc' } };
  let codec = null;
  for (const c of ['avc1.640028', 'avc1.4d0028', 'avc1.420028']) {
    try { if ((await VideoEncoder.isConfigSupported({ ...setup, codec: c })).supported) { codec = c; break; } } catch (e) { /* next profile */ }
  }
  if (!codec) return null;
  const target = new Mp4Muxer.ArrayBufferTarget();
  const muxer = new Mp4Muxer.Muxer({ target, fastStart: 'in-memory', video: { codec: 'avc', width, height } });
  let failure = null;
  const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: e => { failure = e; } });
  enc.configure({ ...setup, codec });
  for (let n = 0; n < STILL_SECONDS * 30 && !failure; n++) {
    await settle(enc, 6);
    const frame = new VideoFrame(canvas, { timestamp: Math.round(n * 1e6 / 30), duration: Math.round(1e6 / 30) });
    enc.encode(frame, { keyFrame: n % 60 === 0 }); frame.close();
    tick('Making the sharp video version', n / (STILL_SECONDS * 30));
  }
  if (!failure) await enc.flush();
  if (enc.state !== 'closed') enc.close();
  if (failure) throw failure;
  muxer.finalize();
  return new Blob([target.buffer], { type: 'video/mp4' });
}

// A photo posted as a photo gets shrunk by WhatsApp; the same photo as a light, still video is left alone.
async function stillVideo(canvas) {
  try {
    const blob = await stillWithCodecs(canvas);
    if (blob) return result(blob, 'status-photo.mp4', 'video version, sharpest on Status');
  } catch (e) { console.warn('encoder route failed, using MediaRecorder', e); }
  const type = mp4Type();
  if (!type) return;
  const c = canvasOf(canvas.width, canvas.height), g = c.getContext('2d');
  g.drawImage(canvas, 0, 0);
  const stream = c.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: STILL_BITS });
  const chunks = []; rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const stopped = new Promise(ok => { rec.onstop = ok; });
  say('Making the sharp video version. Keep this screen open.');
  rec.start(1000);
  const until = performance.now() + STILL_SECONDS * 1000;
  await new Promise(ok => (function frame() {
    g.drawImage(canvas, 0, 0);
    if (performance.now() >= until) return ok();
    requestAnimationFrame(frame);
  })());
  rec.stop(); await stopped; stream.getTracks().forEach(t => t.stop());
  result(new Blob(chunks, { type: 'video/mp4' }), 'status-photo.mp4', 'video version, sharpest on Status');
}

// Pictures and music made for earlier results; without this they pile up on the phone.
async function clearCache() {
  try {
    const fs = plugin('Filesystem'), { files } = await fs.readdir({ path: '', directory: 'CACHE' });
    for (const f of files) if (/^(status|music|original)-\d+\./.test(f.name)) await fs.deleteFile({ path: f.name, directory: 'CACHE' }).catch(() => {});
  } catch (e) { /* nothing to clear */ }
}

const cacheJpeg = async canvas => {
  const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', 0.92));
  if (!blob) throw new Error("This photo is too large to prepare. Try a smaller one.");
  const saved = await plugin('Filesystem').writeFile({ path: `status-${Date.now()}.jpg`, data: await base64(blob), directory: 'CACHE' });
  return saved.uri;
};

// The chosen song as a file the phone's converter can read.
async function cacheMusic() {
  const song = $('music').files && $('music').files[0];
  if (!song) return '';
  if (song.size > 25 * 1048576) throw new Error('That music file is over 25 MB. Choose a shorter one.');
  const ext = (song.name.split('.').pop() || 'mp3').replace(/[^a-z0-9]/gi, '').slice(0, 5);
  const saved = await plugin('Filesystem').writeFile({ path: `music-${Date.now()}.${ext}`, data: await base64(song), directory: 'CACHE' });
  return saved.uri;
}
const overlayData = () => { const top = overlay(...outputSize()); return top ? top.toDataURL('image/png').split(',')[1] : ''; };

// Photos (already prepared as JPEGs) shown one after another as one video.
async function picturesToVideo(images, each, label) {
  const { files } = await plugin('ClearVideo').split({ images, each, frame: 'original', overlay: overlayData(), music: await cacheMusic(), boost: !!slides && $('boost').checked });
  nativeResult([files[0].path], `${label} · ${(files[0].size / 1048576).toFixed(1)} MB`);
}

async function slideshow() {
  say('Preparing your slideshow. Keep ClearView open.');
  const images = [];
  for (const photo of slides) {
    const picture = await createImageBitmap(photo, { imageOrientation: 'from-image' });
    const [w, h] = fit(picture.width, picture.height, MAX_W, MAX_H);
    images.push(await cacheJpeg(framed(scaled(picture, w, h), $('frame').value === 'fill' ? 'fill' : 'fit')));
    picture.close();                     // ten full-size photos at once can crash the app
  }
  await picturesToVideo(images, 3, `Slideshow of ${images.length}`);
}

async function nativeClips() {
  say('Preparing your video. Keep ClearView open.');
  const start = +$('from').value, end = +$('to').value;
  if (+$('to').max && end - start < 1) throw new Error('Move Start and End further apart.');
  const { files, note } = await plugin('ClearVideo').split({
    path: nativeVideo, seconds: +$('seconds').value, start, end, frame: $('frame').value,
    overlay: overlayData(), music: await cacheMusic(), sound: $('keep-sound').checked,
    boost: $('boost').checked
  });
  heavyNote = note || '';
  if (files.length > 1) nativeResult(files.map(f => f.path), `All ${files.length} clips`);
  files.forEach((f, n) => nativeResult([f.path], `Clip ${n + 1} of ${files.length} · ${(f.size / 1048576).toFixed(1)} MB`));
}

async function pickVideo() {
  if (busy) return;
  try {
    const { path } = await plugin('ClearVideo').pick();
    if (!path) return;
    reset(); nativeVideo = path; $('work').hidden = false; $('photo-tools').hidden = true; $('make').disabled = false;
    $('video-tools').hidden = $('options').hidden = $('music-tools').hidden = $('keep-row').hidden = false;
    video = Object.assign(document.createElement('video'), { controls: true, playsInline: true, preload: 'metadata' });
    video.onloadedmetadata = () => { trimRange(video.duration); show(); };
    video.src = window.Capacitor.convertFileSrc(path); base = video; show(); $('original').hidden = !android;
  } catch (e) { say(e.message || "Couldn't open that video."); $('work').hidden = false; }
}

if (native) {
  document.querySelector('label.pick').hidden = true;
  $('native-pick').hidden = false;
  $('file').accept = 'image/*';
  $('pick-photo').onclick = () => { if (!busy) { $('file').value = ''; $('file').click(); } };
  $('pick-video').onclick = pickVideo;
  $('pick-slides').onclick = () => { if (!busy) { $('slides').value = ''; $('slides').click(); } };
  $('slides').onchange = async () => {
    const chosen = [...$('slides').files].slice(0, 10);
    if (busy || !chosen.length) return;
    reset(); slides = chosen; $('work').hidden = false; $('photo-tools').hidden = true; $('make').disabled = false;
    $('options').hidden = $('music-tools').hidden = false; $('keep-row').hidden = true;
    base = Object.assign(document.createElement('img'), { src: url(chosen[0]), alt: '' }); show();
    say(`${chosen.length} photos, 3 seconds each.`);
  };
  plugin('ClearVideo').addListener('progress', p => tick(`Preparing clip ${p.clip} of ${p.count}`, (p.clip - 1 + (p.percent || 0) / 100) / p.count));
}

$('original').onclick = async () => {
  if (busy) return;
  try {
    let path = nativeVideo;
    if (!path) {
      if (file.size > 25 * 1048576) throw new Error('That photo is over 25 MB.');
      const ext = (file.name.split('.').pop() || 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5);
      path = (await plugin('Filesystem').writeFile({ path: `original-${Date.now()}.${ext}`, data: await base64(file), directory: 'CACHE' })).uri;
    }
    await plugin('ClearVideo').whatsapp({ paths: [path], document: true });
  } catch (e) { say(e.message || 'That did not work.'); }
};

$('make').onclick = async () => {
  if (busy) return;
  busy = true; $('make').disabled = $('file').disabled = true; $('pick-photo').disabled = $('pick-video').disabled = $('pick-slides').disabled = true; $('out').textContent = ''; say('Working…'); progStart();
  try {
    if (native) await clearCache();
    if (nativeVideo) await nativeClips();
    else if (slides) await slideshow();
    else if (video) await videoClips();
    else {
      const c = render(), top = overlay(c.width, c.height);
      if (top) c.getContext('2d').drawImage(top, 0, 0);
      if (native) {
        const path = await cacheJpeg(c);
        // The words and stickers are already drawn on this picture, so no second overlay.
        const { files } = await plugin('ClearVideo').split({ images: [path], each: STILL_SECONDS, frame: 'original', overlay: '', music: await cacheMusic() });
        nativeResult([files[0].path], `Video version, sharpest on Status · ${(files[0].size / 1048576).toFixed(1)} MB`);
        nativeResult([path], `Photo · ${c.width}×${c.height}`);
      }
      else {
        // Lower the JPEG quality step by step while the result is bigger than the original.
        let blob;
        for (const quality of [0.92, 0.86, 0.8, 0.74]) {
          blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', quality));
          if (!blob) throw new Error("This photo is too large to prepare. Try a smaller one.");
          if (blob.size <= file.size) break;
        }
        result(blob, 'status.jpg', `${c.width}×${c.height}`);
        await stillVideo(c);
      }
    }
    progEnd();
    say('Ready. For the best quality, send it to your own WhatsApp chat with HD on, then forward it to "My status".' + (heavyNote ? ' ' + heavyNote : '')); heavyNote = '';
  } catch (e) { progEnd(); say(e.message || 'Something went wrong. Try again.'); }
  progEnd(); busy = false; $('make').disabled = $('file').disabled = false; $('pick-photo').disabled = $('pick-video').disabled = $('pick-slides').disabled = false;
  if (video && !nativeVideo) { video.controls = true; file && reloadVideo(); }
};
// An audio source can be attached to a video element only once.
function reloadVideo() {
  const v = video.cloneNode(); v.controls = true; v.playsInline = true; video.replaceWith(v); video = v;
}


// Sign-in comes first. Until there is a server to sign in to, it can be skipped, so nobody is locked out.
showLogin(!sender() && !localStorage.getItem('clearview-skip'));
