'use strict';

/* ---------- Settings you can edit (all positions are in pixels of the original photo) ---------- */
const CONFIG = {
  image: 'assets/eye.png',
  crop: { x: 50, y: 110, w: 850, h: 320 },   // part of the photo to show. null = whole photo
  eyes: [
    // x, y, r = iris centre and radius.  lid = ellipse of the eye opening the iris slides inside.
    { x: 250, y: 297, r: 48, lid: { x: 237, y: 305, rx: 100, ry: 46 } },
    { x: 727, y: 325, r: 51, lid: { x: 706, y: 336, rx: 128, ry: 52 } }
  ],
  maxX: 0.85,      // how far an iris can slide sideways, in iris radii
  maxY: 0.40,      // ...and up or down
  idleMs: 3000     // wander around after this long without input
};

const $ = s => document.querySelector(s);
const canvas = $('#eye'), ctx = canvas.getContext('2d');
const say = t => { $('#hint').textContent = t; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

const S = {
  img: null, key: '', crop: null, eyes: [], data: null,
  calib: 0, marked: [], center: null, pointer: { x: 0, y: 0 },
  aim: { kind: 'dir', x: 0, y: 0 }, lastInput: 0, dirty: true
};

/* ---------- Storage (marked eyes are remembered per image) ---------- */
const plain = () => S.eyes.map(({ x, y, r, lid }) => ({ x, y, r, lid }));
const save = () => { try { localStorage.setItem('binary-eye2:' + S.key, JSON.stringify(plain())); } catch {} };
const restore = () => { try { return JSON.parse(localStorage.getItem('binary-eye2:' + S.key)); } catch { return null; } };

/* ---------- Image loading ---------- */
function loadImage(src) {
  return new Promise(res => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = src;
  });
}

function setImage(im, key, eyes, crop) {
  S.img = im; S.key = key; S.crop = crop || null;
  S.eyes = (restore() || eyes || []).map(e => ({ ...e, off: { x: 0, y: 0 } }));
  build();
  if (!S.eyes.length) startCalib();
}

async function init() {
  const im = await loadImage(CONFIG.image);
  if (im) return setImage(im, CONFIG.image, CONFIG.eyes, CONFIG.crop);
  setImage(sampleEye(), 'sample', [{ x: 600, y: 362, r: 150, lid: { x: 600, y: 362, rx: 360, ry: 142 } }], null);
  say('Sample eye. Add your photo as assets/eye.png (and edit CONFIG), or press Load image.');
}

/* ---------- Turn the image into a grid of cells ---------- */
function build() {
  const im = S.img; if (!im) return;
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const W = innerWidth, H = innerHeight - 56;          // leave room for the button bar
  canvas.width = W * dpr; canvas.height = (H + 56) * dpr;
  canvas.style.width = W + 'px'; canvas.style.height = (H + 56) + 'px';
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const iw = im.naturalWidth || im.width, ih = im.naturalHeight || im.height;
  const c = S.crop || { x: 0, y: 0, w: iw, h: ih };
  const cell = +$('#detail').value, cw = cell, ch = cell * 1.5;
  const ps = Math.min(W / c.w, H / c.h), dw = c.w * ps, dh = c.h * ps;
  const gw = Math.max(8, Math.floor(dw / cw)), gh = Math.max(8, Math.floor(dh / ch));

  let src = document.createElement('canvas'); src.width = c.w; src.height = c.h;
  src.getContext('2d').drawImage(im, c.x, c.y, c.w, c.h, 0, 0, c.w, c.h);
  let sw = c.w, sh = c.h;                               // halve step by step for clean downscaling
  while (sw / 2 > gw * 2) {
    sw = Math.ceil(sw / 2); sh = Math.ceil(sh / 2);
    const t = document.createElement('canvas'); t.width = sw; t.height = sh;
    t.getContext('2d').drawImage(src, 0, 0, sw, sh); src = t;
  }
  const o = document.createElement('canvas'); o.width = gw; o.height = gh;
  const oc = o.getContext('2d', { willReadFrequently: true });
  oc.imageSmoothingQuality = 'high';
  oc.drawImage(src, 0, 0, gw, gh);

  Object.assign(S, { W, H, c, ps, dw, dh, gw, gh, cwp: dw / gw, chp: dh / gh,
    ox: (W - dw) / 2, oy: (H - dh) / 2, data: oc.getImageData(0, 0, gw, gh).data });
  localContrast(S.data, gw, gh, Math.max(3, Math.round(gw / 45)), 1.7);

  // Auto-levels: stretch the photo's brightness so shapes stay readable, plus a fixed noise grid for picking 0 or 1.
  const hist = new Float32Array(256);
  for (let k = 0; k < S.data.length; k += 4) hist[Math.round(.299 * S.data[k] + .587 * S.data[k + 1] + .114 * S.data[k + 2])]++;
  const total = gw * gh; let acc = 0, lo = 0, hi = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc < total * .03) lo = v; if (acc < total * .985) hi = v; }
  S.lo = lo; S.span = Math.max(30, hi - lo);
  S.noise = new Float32Array(gw * gh);
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) { const v = Math.sin(i * 12.9898 + j * 78.233) * 43758.5453; S.noise[j * gw + i] = v - Math.floor(v); }
  S.eyes.forEach(e => { e.off = { x: 0, y: 0 }; findSclera(e); });
  S.dirty = true;
}

// Unsharp mask: pushes each pixel away from its local average so small details (eyes, lashes) stand out.
function localContrast(d, w, h, R, k) {
  for (let ch = 0; ch < 3; ch++) {
    const a = new Float32Array(w * h), t = new Float32Array(w * h), b = new Float32Array(w * h);
    for (let p = 0; p < w * h; p++) a[p] = d[p * 4 + ch];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {          // horizontal box blur
      let s = 0, n = 0;
      for (let u = Math.max(0, x - R); u <= Math.min(w - 1, x + R); u++) { s += a[y * w + u]; n++; }
      t[y * w + x] = s / n;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {          // vertical box blur
      let s = 0, n = 0;
      for (let v = Math.max(0, y - R); v <= Math.min(h - 1, y + R); v++) { s += t[v * w + x]; n++; }
      b[y * w + x] = s / n;
    }
    for (let p = 0; p < w * h; p++) d[p * 4 + ch] = a[p] + k * (a[p] - b[p]);
  }
}

// Colours of the white of the eye on each side of the iris, used to fill where the iris used to be.
function findSclera(e) {
  const { c, ps, gw, gh, cwp, chp, data } = S;
  const ir = e.r * ps, px = (e.x - c.x) * ps, py = (e.y - c.y) * ps;
  const lx = (e.lid.x - c.x) * ps, ly = (e.lid.y - c.y) * ps, lrx = e.lid.rx * ps, lry = e.lid.ry * ps;
  const side = { l: [], r: [] };
  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const X = (i + .5) * cwp, Y = (j + .5) * chp, ux = X - px, uy = Y - py;
    if (Math.abs(uy) < ir * .4 && Math.abs(ux) > ir * 1.1 && Math.abs(ux) < ir * 1.7 &&
        ((X - lx) / lrx) ** 2 + ((Y - ly) / lry) ** 2 <= 1) {
      const k = (j * gw + i) * 4; side[ux < 0 ? 'l' : 'r'].push([data[k], data[k + 1], data[k + 2]]);
    }
  }
  const avg = a => {
    if (!a.length) return null;
    a.sort((p, q) => (p[0] + p[1] + p[2]) - (q[0] + q[1] + q[2]));
    const top = a.slice(Math.floor(a.length * .5));
    return [0, 1, 2].map(k => top.reduce((s, p) => s + p[k], 0) / top.length);
  };
  const l = avg(side.l), r = avg(side.r), dflt = [200, 200, 195];
  e.scl = { l: l || r || dflt, r: r || l || dflt };
}

/* ---------- Drawing ---------- */
const styles = new Map();
function style(r, g, b, a) {
  const key = ((r >> 4) << 12) | ((g >> 4) << 8) | ((b >> 4) << 4) | Math.round(a * 15);
  let s = styles.get(key);
  if (!s) { s = `rgba(${(r >> 4) * 17},${(g >> 4) * 17},${(b >> 4) * 17},${(Math.round(a * 15) / 15).toFixed(2)})`; styles.set(key, s); }
  return s;
}

function draw() {
  const { gw, gh, cwp, chp, data, c, ps } = S;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = `${Math.min(chp * .95, cwp / .62)}px ${FONT}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';

  const E = S.eyes.map(e => ({
    ir: e.r * ps, ix: (e.x - c.x) * ps, iy: (e.y - c.y) * ps,
    lx: (e.lid.x - c.x) * ps, ly: (e.lid.y - c.y) * ps, rx: e.lid.rx * ps, ry: e.lid.ry * ps,
    ox: e.off.x, oy: e.off.y, scl: e.scl
  }));

  for (let j = 0; j < gh; j++) for (let i = 0; i < gw; i++) {
    const X = (i + .5) * cwp, Y = (j + .5) * chp;
    let si = i, sj = j, fill = null;
    for (const q of E) {
      const nx = (X - q.lx) / q.rx, ny = (Y - q.ly) / q.ry;
      if (nx * nx + ny * ny > 1) continue;                            // outside this eye opening
      const mx = X - q.ix - q.ox, my = Y - q.iy - q.oy;
      if (mx * mx + my * my <= q.ir * q.ir) {                         // inside the moved iris
        const sx = X - q.ox, sy = Y - q.oy, snx = (sx - q.lx) / q.rx;
        let sny = (sy - q.ly) / q.ry;
        if (snx * snx + sny * sny > 1) {                              // part that used to hide under the lid
          const lim = Math.sqrt(Math.max(0, .72 - snx * snx));
          sny = clamp(sny, -lim, lim);
        }
        si = clamp(Math.floor(sx / cwp), 0, gw - 1);
        sj = clamp(Math.floor((q.ly + sny * q.ry) / chp), 0, gh - 1);
      } else {
        const ux = X - q.ix, uy = Y - q.iy;
        if (ux * ux + uy * uy <= q.ir * q.ir) {                       // where the iris used to be
          const t = clamp((ux / q.ir + 1) / 2, 0, 1);
          fill = [0, 1, 2].map(k => q.scl.l[k] + (q.scl.r[k] - q.scl.l[k]) * t);
        }
      }
      break;
    }
    let r, g, b;
    if (fill) [r, g, b] = fill; else { const k = (sj * gw + si) * 4; r = data[k]; g = data[k + 1]; b = data[k + 2]; }
    const L = Math.pow(clamp(((.299 * r + .587 * g + .114 * b) - S.lo) / S.span, 0, 1), .6), n = 255 / Math.max(r, g, b, 1);
    ctx.fillStyle = style(r * n, g * n, b * n, .08 + .92 * L);
    ctx.fillText(L > S.noise[j * gw + i] ? '1' : '0', S.ox + X, S.oy + Y);
  }

  if (S.calib) {                                                       // marking guides
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5;
    S.marked.forEach(m => { ctx.beginPath(); ctx.arc(S.ox + (m.x - c.x) * ps, S.oy + (m.y - c.y) * ps, m.r * ps, 0, 7); ctx.stroke(); });
    if (S.calib === 2) {
      const k = S.center;
      ctx.beginPath(); ctx.arc(k.sx, k.sy, Math.hypot(S.pointer.x - k.sx, S.pointer.y - k.sy), 0, 7); ctx.stroke();
    }
  }
}

/* ---------- Animation ---------- */
function frame(t) {
  requestAnimationFrame(frame);
  if (!S.data) return;
  if (!S.calib && !reduceMotion && t - S.lastInput > CONFIG.idleMs) {
    S.aim = { kind: 'dir', x: Math.sin(t / 1700) * Math.sin(t / 5300) * .8, y: Math.cos(t / 2300) * .5 };
  }
  for (const e of S.eyes) {
    let vx = 0, vy = 0;
    if (!S.calib) {
      if (S.aim.kind === 'ptr') {
        const ex = S.ox + (e.x - S.c.x) * S.ps, ey = S.oy + (e.y - S.c.y) * S.ps;
        vx = clamp((S.aim.x - ex) / (S.W * .35), -1, 1); vy = clamp((S.aim.y - ey) / (S.H * .35), -1, 1);
      } else { vx = S.aim.x; vy = S.aim.y; }
    }
    const ir = e.r * S.ps;
    const dx = vx * CONFIG.maxX * ir - e.off.x, dy = vy * CONFIG.maxY * ir - e.off.y;
    if (Math.abs(dx) > .05 || Math.abs(dy) > .05) { e.off.x += dx * .18; e.off.y += dy * .18; S.dirty = true; }
  }
  if (S.dirty) { draw(); S.dirty = false; }
}

/* ---------- Input: mouse, touch, tilt ---------- */
function look(x, y) { S.aim = { kind: 'ptr', x, y }; S.lastInput = performance.now(); }
addEventListener('pointermove', e => {
  S.pointer = { x: e.clientX, y: e.clientY };
  if (S.calib) S.dirty = true; else look(e.clientX, e.clientY);
});
canvas.addEventListener('pointerdown', e => {
  S.pointer = { x: e.clientX, y: e.clientY };
  if (S.calib) return calibClick(e);
  look(e.clientX, e.clientY);
});

function tilt(e) {
  if (e.gamma == null) return;
  S.aim = { kind: 'dir', x: clamp(e.gamma / 25, -1, 1), y: clamp(((e.beta || 0) - 50) / 25, -1, 1) };
  S.lastInput = performance.now();
}
$('#tilt').onclick = async () => {
  try {
    if (window.DeviceOrientationEvent && DeviceOrientationEvent.requestPermission &&
        await DeviceOrientationEvent.requestPermission() !== 'granted') return say('Motion access was denied.');
    addEventListener('deviceorientation', tilt);
    say('Tilt your phone and the eyes will follow.');
  } catch { say('Tilt is not available on this device.'); }
};
if (matchMedia('(pointer: coarse)').matches) $('#tilt').hidden = false;

/* ---------- Marking the eyes (for your own photos) ---------- */
function startCalib() {
  S.calib = 1; S.marked = [];
  $('#calib').textContent = 'Done'; $('#calib').setAttribute('aria-pressed', 'true');
  say('Eye 1: tap the centre of the iris.'); S.dirty = true;
}
function finishCalib() {
  if (S.marked.length) {
    S.eyes = S.marked.map(m => ({ ...m, off: { x: 0, y: 0 } }));
    S.eyes.forEach(findSclera); save();
  }
  S.calib = 0; S.marked = [];
  $('#calib').textContent = 'Mark eyes'; $('#calib').setAttribute('aria-pressed', 'false');
  say('Saved. Move your cursor or finger.'); S.dirty = true;
}
function calibClick(e) {
  const p = { x: S.c.x + (e.clientX - S.ox) / S.ps, y: S.c.y + (e.clientY - S.oy) / S.ps };
  if (S.calib === 1) {
    S.center = { ...p, sx: e.clientX, sy: e.clientY }; S.calib = 2;
    say('Now tap the outer edge of that iris.');
  } else {
    const r = Math.hypot(p.x - S.center.x, p.y - S.center.y);
    if (r < 4) return;
    const { x, y } = S.center;
    S.marked.push({ x, y, r, lid: { x, y, rx: r * 2.4, ry: r * .95 } });
    if (S.marked.length < 2) { S.calib = 1; say('Eye 1 saved. Tap the centre of the second eye, or press Done.'); }
    else return finishCalib();
  }
  S.dirty = true;
}
$('#calib').onclick = () => S.calib ? finishCalib() : startCalib();

/* ---------- Your own image ---------- */
function loadFile(f) {
  if (!f || !f.type.startsWith('image/')) return say('That file is not an image.');
  loadImage(URL.createObjectURL(f)).then(im => im ? setImage(im, 'upload:' + f.name + f.size, null, null) : say('Could not read that image.'));
}
$('#load').onclick = () => $('#file').click();
$('#file').onchange = e => loadFile(e.target.files[0]);
addEventListener('dragover', e => e.preventDefault());
addEventListener('drop', e => { e.preventDefault(); loadFile(e.dataTransfer.files[0]); });

$('#detail').oninput = build;
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(build, 120); });

/* ---------- Built-in sample eye (used only if assets/eye.png is missing) ---------- */
function sampleEye() {
  const c = document.createElement('canvas'); c.width = 1200; c.height = 720;
  const g = c.getContext('2d');
  const skin = g.createLinearGradient(0, 0, 0, 720); skin.addColorStop(0, '#b9774f'); skin.addColorStop(1, '#d9a07a');
  g.fillStyle = skin; g.fillRect(0, 0, 1200, 720);
  const eye = () => { g.beginPath(); g.moveTo(170, 370); g.quadraticCurveTo(600, 60, 1030, 370); g.quadraticCurveTo(600, 650, 170, 370); g.closePath(); };
  g.strokeStyle = '#8a4f33'; g.lineWidth = 10; g.beginPath(); g.moveTo(200, 330); g.quadraticCurveTo(600, -10, 1000, 330); g.stroke();
  g.save(); eye(); g.clip();
  g.fillStyle = '#efe9e2'; g.fillRect(0, 0, 1200, 720);
  const ig = g.createRadialGradient(600, 362, 20, 600, 362, 150);
  [[0, '#3d7a5c'], [.6, '#86a85a'], [.9, '#4a5a2e'], [1, '#10201a']].forEach(([o, col]) => ig.addColorStop(o, col));
  g.fillStyle = ig; g.beginPath(); g.arc(600, 362, 150, 0, 7); g.fill();
  g.fillStyle = '#000'; g.beginPath(); g.arc(600, 362, 58, 0, 7); g.fill();
  g.fillStyle = '#fff'; g.beginPath(); g.arc(555, 315, 24, 0, 7); g.fill();
  g.restore();
  g.strokeStyle = '#2a1710'; g.lineWidth = 14; eye(); g.stroke();
  return c;
}

if (innerWidth < 600) $("#detail").value = 4; else $("#detail").value = 6;
init();
requestAnimationFrame(frame);
