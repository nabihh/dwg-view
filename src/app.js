import { createRenderer } from './renderer.js';
import { inside } from './geom.js';
import { UNITS, unitFromHeader, formatLength } from './units.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const canvas = $('view');
const renderer = createRenderer(canvas);

const store = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* private mode */
    }
  },
};

let scene = null;
let fitScale = 1;
let measure = { on: false, points: [], aim: null };
let unit = null;
let snapGrid = null;

// ---- view -------------------------------------------------------------------
const toScreen = (p, v = renderer.view) => [p[0] * v.s + v.x, -p[1] * v.s + v.y];
const toWorld = (x, y, v = renderer.view) => [(x - v.x) / v.s, (v.y - y) / v.s];

function visibleExtents() {
  const on = (o) => scene.layers[o.layer].visible && (o.gate < 0 || scene.layers[o.gate].visible);
  const e = scene.extents;
  const out = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (b) => {
    out[0] = Math.min(out[0], Math.max(b[0], e[0]));
    out[1] = Math.min(out[1], Math.max(b[1], e[1]));
    out[2] = Math.max(out[2], Math.min(b[2], e[2]));
    out[3] = Math.max(out[3], Math.min(b[3], e[3]));
  };
  for (const b of scene.batches) if (on(b)) b.chunks.forEach((c) => add(c.box));
  for (const f of scene.fills) if (on(f)) add(f.box);
  for (const t of scene.texts) if (on(t)) add(t.box);
  const used = scene.defs.map((d) => [...d.batches, ...d.fills, ...d.texts, ...d.dots].some(on));
  for (const i of scene.insts) if (used[i.def]) add(i.box);
  return out[2] >= out[0] && out[3] >= out[1] ? out : e;
}

function fit() {
  if (!scene) return;
  const hidden = scene.layers.some((l, i) => l.visible !== scene.initial[i]);
  const e = hidden ? visibleExtents() : scene.extents;
  const w = stage.clientWidth, h = stage.clientHeight;
  const top = 64, bottom = 96, side = 14;
  const dw = Math.max(e[2] - e[0], 1e-6), dh = Math.max(e[3] - e[1], 1e-6);
  let s = Math.min((w - side * 2) / dw, (h - top - bottom) / dh);
  if (!Number.isFinite(s) || s > 1e7) s = 1;
  fitScale = s;
  stopInertia();
  renderer.setView({ s, x: w / 2 - ((e[0] + e[2]) / 2) * s, y: top + (h - top - bottom) / 2 + ((e[1] + e[3]) / 2) * s });
}

/** Zoom by `k` keeping screen point (cx, cy) fixed, then move by (dx, dy). */
function zoomPan(cx, cy, k, dx = 0, dy = 0) {
  const v = renderer.view;
  const s = Math.min(Math.max(v.s * k, fitScale / 40), fitScale * 5000);
  k = s / v.s;
  renderer.setView({ s, x: cx - (cx - v.x) * k + dx, y: cy - (cy - v.y) * k + dy });
}

let size = null;
new ResizeObserver(() => {
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return;
  const v = renderer.view;
  if (size) renderer.setView({ s: v.s, x: v.x + (w - size[0]) / 2, y: v.y + (h - size[1]) / 2 });
  size = [w, h];
  renderer.resize(w, h, Math.min(window.devicePixelRatio || 1, 3));
}).observe(stage);

// ---- snapping ----------------------------------------------------------------
function buildSnapGrid() {
  const e = scene.extents;
  const cell = Math.max(e[2] - e[0], e[3] - e[1], 1e-6) / 200;
  const map = new Map();
  const s = scene.snaps;
  for (let i = 0; i < s.length; i += 4) {
    const key = `${Math.floor(s[i] / cell)},${Math.floor(s[i + 1] / cell)}`;
    let list = map.get(key);
    if (!list) map.set(key, (list = []));
    list.push(i);
  }
  snapGrid = { cell, map };
}

/** Nearest visible end point within a finger's reach of screen point (x, y). */
function snapAt(x, y, radius = 22) {
  const [wx, wy] = toWorld(x, y);
  const r = radius / renderer.view.s;
  const { cell, map } = snapGrid;
  const s = scene.snaps;
  let best = null, bestD = r * r;
  const consider = (list) => {
    for (const i of list) {
      const d = (s[i] - wx) ** 2 + (s[i + 1] - wy) ** 2;
      if (d > bestD) continue;
      if (!scene.layers[s[i + 2]].visible || (s[i + 3] >= 0 && !scene.layers[s[i + 3]].visible)) continue;
      (bestD = d), (best = [s[i], s[i + 1]]);
    }
  };
  const x0 = Math.floor((wx - r) / cell), x1 = Math.floor((wx + r) / cell);
  const y0 = Math.floor((wy - r) / cell), y1 = Math.floor((wy + r) / cell);
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > map.size) map.forEach(consider);
  else
    for (let i = x0; i <= x1; i++)
      for (let j = y0; j <= y1; j++) {
        const list = map.get(`${i},${j}`);
        if (list) consider(list);
      }
  // end points inside shared blocks, for the placements under the finger
  for (const { def, m, box, clips } of scene.insts) {
    if (wx < box[0] - r || wx > box[2] + r || wy < box[1] - r || wy > box[3] + r) continue;
    const q = scene.defs[def].snaps;
    for (let i = 0; i < q.length; i += 4) {
      const x1 = m[0] * q[i] + m[2] * q[i + 1] + m[4], y1 = m[1] * q[i] + m[3] * q[i + 1] + m[5];
      const d = (x1 - wx) ** 2 + (y1 - wy) ** 2;
      if (d > bestD) continue;
      if (!scene.layers[q[i + 2]].visible || (q[i + 3] >= 0 && !scene.layers[q[i + 3]].visible)) continue;
      if (clips && !clips.every((ring) => inside([x1, y1], ring))) continue; // clipped away
      (bestD = d), (best = [x1, y1]);
    }
  }
  return best ? { p: best, snapped: true } : { p: [wx, wy], snapped: false };
}

// ---- measuring --------------------------------------------------------------
function marker(c, x, y, snapped, color) {
  c.lineWidth = 2;
  c.strokeStyle = color;
  c.beginPath();
  if (snapped) c.rect(x - 6, y - 6, 12, 12);
  else c.arc(x, y, 5, 0, Math.PI * 2);
  c.moveTo(x - 11, y);
  c.lineTo(x - 3, y);
  c.moveTo(x + 3, y);
  c.lineTo(x + 11, y);
  c.moveTo(x, y - 11);
  c.lineTo(x, y - 3);
  c.moveTo(x, y + 3);
  c.lineTo(x, y + 11);
  c.stroke();
}

renderer.setOverlay((c, dpr) => {
  if (!measure.on) return;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  const accent = document.documentElement.dataset.theme === 'light' ? '#c4420c' : '#ffb020';
  const pts = [...measure.points];
  if (measure.aim && pts.length < 2) pts.push(measure.aim);
  else if (measure.aim) pts.splice(0, 2, measure.aim);
  const screen = pts.map((m) => toScreen(m.p));
  if (screen.length === 2) {
    c.strokeStyle = accent;
    c.lineWidth = 2;
    c.setLineDash([6, 4]);
    c.beginPath();
    c.moveTo(...screen[0]);
    c.lineTo(...screen[1]);
    c.stroke();
    c.setLineDash([]);
    const text = formatLength(distance(pts[0], pts[1]), unit);
    c.font = '600 14px -apple-system, system-ui, sans-serif';
    const w = c.measureText(text).width + 16;
    const mx = (screen[0][0] + screen[1][0]) / 2, my = (screen[0][1] + screen[1][1]) / 2;
    c.fillStyle = accent;
    c.beginPath();
    c.rect(mx - w / 2, my - 26, w, 20);
    c.fill();
    c.fillStyle = document.documentElement.dataset.theme === 'light' ? '#fff' : '#14171c';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, mx, my - 15.5);
  }
  pts.forEach((m, i) => marker(c, ...screen[i], m.snapped, accent));
});

const distance = (a, b) => Math.hypot(a.p[0] - b.p[0], a.p[1] - b.p[1]);

function updateMeasurePanel() {
  $('measure-panel').hidden = !measure.on || !scene;
  $('measure-button').setAttribute('aria-pressed', measure.on);
  const [a, b] = measure.points;
  const out = $('measure-value'), hint = $('measure-hint');
  if (a && b) {
    out.textContent = formatLength(distance(a, b), unit);
    hint.textContent = `↔ ${formatLength(Math.abs(b.p[0] - a.p[0]), unit)}   ↕ ${formatLength(Math.abs(b.p[1] - a.p[1]), unit)}`;
  } else {
    out.textContent = a ? 'Tap the second point' : 'Tap the first point';
    hint.textContent = 'Squares mark snapped end points. Hold to aim with a magnifier.';
  }
  $('measure-clear').hidden = !a;
  renderer.redrawOverlay();
}

function addPoint(x, y) {
  if (measure.points.length >= 2) measure.points = [];
  measure.points.push(snapAt(x, y));
  navigator.vibrate?.(8);
  updateMeasurePanel();
}

const loupe = $('loupe');
function showLoupe(x, y) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const px = 132;
  if (loupe.width !== px * dpr) loupe.width = loupe.height = px * dpr;
  loupe.hidden = false;
  loupe.classList.toggle('right', x < stage.clientWidth / 2);
  const aim = snapAt(x, y, 18);
  measure.aim = aim;
  const [sx, sy] = toScreen(aim.p);
  const v = renderer.drawPatch(loupe, sx, sy, 3);
  const c = loupe.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  marker(c, ...toScreen(aim.p, v), aim.snapped, document.documentElement.dataset.theme === 'light' ? '#c4420c' : '#ffb020');
  renderer.redrawOverlay();
}

// ---- gestures ----------------------------------------------------------------
const pointers = new Map();
let gesture = null;
let holdTimer = 0;
let inertia = 0;
let lastTap = null;

function stopInertia() {
  cancelAnimationFrame(inertia);
  inertia = 0;
}

const local = (e) => {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
};

canvas.addEventListener('pointerdown', (e) => {
  if (!scene) return;
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  const p = local(e);
  const wasCoasting = !!inertia;
  stopInertia();
  pointers.set(e.pointerId, p);
  clearTimeout(holdTimer);
  if (pointers.size === 1) {
    gesture = { start: p, time: performance.now(), moved: false, multi: false, aiming: false, coast: wasCoasting, trail: [] };
    if (measure.on)
      holdTimer = setTimeout(() => {
        if (!gesture || gesture.moved || gesture.multi) return;
        gesture.aiming = true;
        showLoupe(...pointers.values().next().value);
      }, 280);
  } else if (gesture) {
    gesture.multi = true;
    gesture.aiming = false;
    measure.aim = null;
    loupe.hidden = true;
  }
});

canvas.addEventListener('pointermove', (e) => {
  const prev = pointers.get(e.pointerId);
  if (!prev || !gesture) return;
  const p = local(e);
  if (gesture.aiming) {
    pointers.set(e.pointerId, p);
    showLoupe(...p);
    return;
  }
  if (!gesture.moved && !gesture.multi && Math.hypot(p[0] - gesture.start[0], p[1] - gesture.start[1]) < 8) return;
  gesture.moved = true;
  clearTimeout(holdTimer);
  renderer.setGesturing(true);
  const before = [...pointers.values()].slice(0, 2);
  pointers.set(e.pointerId, p);
  const after = [...pointers.values()].slice(0, 2);
  const mid = (q) => (q.length < 2 ? q[0] : [(q[0][0] + q[1][0]) / 2, (q[0][1] + q[1][1]) / 2]);
  const spread = (q) => (q.length < 2 ? 0 : Math.hypot(q[0][0] - q[1][0], q[0][1] - q[1][1]));
  const a = mid(before), b = mid(after);
  const k = spread(before) > 10 && spread(after) > 10 ? spread(after) / spread(before) : 1;
  zoomPan(a[0], a[1], k, b[0] - a[0], b[1] - a[1]);
  if (pointers.size === 1) {
    gesture.trail.push([performance.now(), p[0], p[1]]);
    if (gesture.trail.length > 6) gesture.trail.shift();
  } else gesture.trail.length = 0;
});

function release(e, cancelled) {
  if (!pointers.delete(e.pointerId) || !gesture) return;
  if (pointers.size) return;
  clearTimeout(holdTimer);
  const g = gesture;
  gesture = null;
  if (g.aiming) {
    loupe.hidden = true;
    measure.aim = null;
    if (!cancelled) addPoint(...local(e));
    else renderer.redrawOverlay();
    return;
  }
  const now = performance.now();
  if (!cancelled && !g.moved && !g.multi && !g.coast && now - g.time < 600) {
    const p = local(e);
    if (measure.on) addPoint(...p);
    else if (lastTap && now - lastTap.time < 300 && Math.hypot(p[0] - lastTap.p[0], p[1] - lastTap.p[1]) < 30) {
      zoomPan(p[0], p[1], 2.5);
      lastTap = null;
    } else lastTap = { time: now, p };
  }
  // flick to coast
  const t = g.trail;
  if (!cancelled && !g.multi && t.length > 2 && now - t[t.length - 1][0] < 60) {
    const first = t[0], last = t[t.length - 1];
    const dt = Math.max(last[0] - first[0], 1);
    let vx = (last[1] - first[1]) / dt, vy = (last[2] - first[2]) / dt;
    if (Math.hypot(vx, vy) > 0.3) {
      let prev = now;
      const coast = (time) => {
        const step = Math.max(0, Math.min(time - prev, 40));
        prev = time;
        const v = renderer.view;
        renderer.setView({ s: v.s, x: v.x + vx * step, y: v.y + vy * step });
        const decay = Math.exp(-step / 300);
        (vx *= decay), (vy *= decay);
        if (Math.hypot(vx, vy) > 0.02) inertia = requestAnimationFrame(coast);
        else (inertia = 0), renderer.setGesturing(false);
      };
      inertia = requestAnimationFrame(coast);
      return;
    }
  }
  renderer.setGesturing(false);
}
canvas.addEventListener('pointerup', (e) => release(e, false));
canvas.addEventListener('pointercancel', (e) => release(e, true));

let wheelTimer = 0;
canvas.addEventListener(
  'wheel',
  (e) => {
    if (!scene) return;
    e.preventDefault();
    renderer.setGesturing(true);
    zoomPan(...local(e), Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => renderer.setGesturing(false), 120);
  },
  { passive: false }
);
// stop Safari from zooming the whole page
for (const type of ['gesturestart', 'gesturechange', 'gestureend']) document.addEventListener(type, (e) => e.preventDefault());

// ---- layers -------------------------------------------------------------------
function layerRows() {
  const list = $('layer-list');
  const query = $('layer-search').value.trim().toLowerCase();
  const order = scene.layers
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => l.name.toLowerCase().includes(query))
    .sort((a, b) => !!b.l.count - !!a.l.count || a.l.name.localeCompare(b.l.name, undefined, { numeric: true }));
  list.replaceChildren(
    ...order.map(({ l, i }) => {
      const row = document.createElement('label');
      row.className = 'layer' + (l.count ? '' : ' unused');
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = renderer.colorCss(l.color);
      const name = document.createElement('span');
      name.className = 'name';
      name.dir = 'auto';
      name.textContent = l.name;
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.setAttribute('role', 'switch');
      toggle.checked = l.visible;
      toggle.addEventListener('change', () => {
        scene.layers[i].visible = toggle.checked;
        renderer.invalidate();
      });
      row.append(swatch, name, toggle);
      return row;
    })
  );
}

function openSheet(id, open = $(id).hidden) {
  for (const sheet of document.querySelectorAll('.sheet')) sheet.hidden = sheet.id !== id || !open;
  $('layers-button').setAttribute('aria-pressed', id === 'layers' && open);
  if (id === 'layers' && open) layerRows();
}

const setAll = (visible) => {
  const q = $('layer-search').value.trim().toLowerCase();
  for (const l of scene.layers) if (l.name.toLowerCase().includes(q)) l.visible = visible;
  layerRows();
  renderer.invalidate();
};

// ---- loading ------------------------------------------------------------------
let worker = null;
let loadingName = '';
function toast(message, ms = 6000) {
  const t = $('toast');
  t.textContent = message;
  t.hidden = !message;
  clearTimeout(toast.timer);
  if (message && ms) toast.timer = setTimeout(() => (t.hidden = true), ms);
}

function busy(text) {
  if (text && loadingName) store.set('loading', `${loadingName}: ${text}`);
  else if (!text) store.set('loading', '');
  $('loading').hidden = !text;
  if (text) $('loading-text').textContent = text;
}

function cancelLoad() {
  worker?.terminate();
  worker = null;
  busy('');
}

async function open(file) {
  cancelLoad();
  openSheet('layers', false);
  toast('');
  loadingName = `${file.name} (${(file.size / 1048576).toFixed(1)} MB)`;
  busy('Opening…');
  const fail = (message) => {
    cancelLoad();
    toast(message, 10000);
  };
  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    return fail('The file could not be read. If it is in iCloud, download it in the Files app first.');
  }
  worker = new Worker(new URL('worker.js', import.meta.url), { type: 'module' });
  worker.onerror = (e) => {
    e.preventDefault();
    fail('The drawing reader stopped. The file may be too large for this phone.');
  };
  worker.onmessage = ({ data }) => {
    if (data.stage) return busy(data.stage);
    if (data.error) return fail(data.error);
    cancelLoad(); // frees the parser's memory
    show(data.scene, file.name);
  };
  const wasmDir = new URL('.', import.meta.url).href.replace(/\/$/, '');
  worker.postMessage({ buffer, wasmDir }, [buffer]);
}

function show(next, name) {
  scene = next;
  scene.initial = scene.layers.map((l) => l.visible);
  unit = store.get('unit') && !unitFromHeader(scene.units) ? store.get('unit') : unitFromHeader(scene.units);
  $('unit').value = unit ?? '';
  buildSnapGrid();
  measure = { on: false, points: [], aim: null };
  updateMeasurePanel();
  $('empty').hidden = true;
  $('file-name').textContent = name;
  $('file-name').hidden = false;
  for (const id of ['layers-button', 'measure-button', 'fit-button']) $(id).disabled = false;
  $('layer-search').value = '';
  renderer.setScene(scene);
  fit();
  const notes = [...scene.warnings];
  if (scene.paper) notes.unshift('model space is empty, showing a paper layout');
  if (notes.length) toast(`Note: ${notes.join('. ')}.`, 8000);
}

// ---- controls -------------------------------------------------------------------
$('file').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = ''; // so the same file can be picked again
  if (file) open(file);
});
for (const id of ['open-button', 'empty-open']) $(id).addEventListener('click', () => $('file').click());
$('cancel').addEventListener('click', cancelLoad);
$('fit-button').addEventListener('click', fit);
$('layers-button').addEventListener('click', () => openSheet('layers'));
$('layers-close').addEventListener('click', () => openSheet('layers', false));
$('layer-search').addEventListener('input', layerRows);
$('layers-all').addEventListener('click', () => setAll(true));
$('layers-none').addEventListener('click', () => setAll(false));
$('toast').addEventListener('click', () => toast(''));
$('measure-button').addEventListener('click', () => {
  measure.on = !measure.on;
  measure.points = [];
  openSheet('layers', false);
  updateMeasurePanel();
});
$('measure-clear').addEventListener('click', () => {
  measure.points = [];
  updateMeasurePanel();
});
$('unit').append(new Option('units?', ''), ...UNITS.map((u) => new Option(u.label, u.id)));
$('unit').addEventListener('change', (e) => {
  unit = e.target.value || null;
  store.set('unit', unit ?? '');
  updateMeasurePanel();
});

function setTheme(name) {
  document.documentElement.dataset.theme = name;
  document.querySelector('meta[name=theme-color]').content = name === 'light' ? '#ffffff' : '#14171c';
  renderer.setTheme(name);
  store.set('theme', name);
  if (scene && !$('layers').hidden) layerRows();
}
$('theme-button').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light'));
setTheme(store.get('theme') === 'light' ? 'light' : 'dark');

const interrupted = store.get('loading');
if (interrupted) {
  store.set('loading', '');
  toast(`The page closed while opening a drawing, probably out of memory. It got as far as “${interrupted}”.`, 0);
}

const standalone = window.navigator.standalone || matchMedia('(display-mode: standalone)').matches;
$('install-hint').hidden = !!standalone;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
  navigator.serviceWorker.ready.then(() => ($('offline-ready').hidden = false));
}

// used by the automated screenshot tests
window.viewer = { renderer, open, fit, get scene() { return scene; }, toScreen, snapAt };
