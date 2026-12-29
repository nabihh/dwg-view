// Canvas 2D renderer. The drawing is painted progressively into a back buffer; while the user
// is pinching or panning, the last finished frame is moved and scaled, so gestures stay smooth
// no matter how big the drawing is.
import { M, L, A, mul, inside } from './geom.js';
import { aciRgb } from './colors.js';

export const THEMES = {
  dark: { bg: '#14171c', fg: '#e8eaed' },
  light: { bg: '#ffffff', fg: '#16181b' },
};

const CAP = 0.716; // cap height of the UI sans serif, relative to font size
const FONT_PX = 100;
const RTL = /[\u0591-\u08ff\ufb1d-\ufdfd\ufe70-\ufefc]/;
const STRONG = /[A-Za-z\u00c0-\u024f\u0591-\u08ff\ufb1d-\ufdfd\ufe70-\ufefc]/;

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false });
  let back = document.createElement('canvas');
  let front = document.createElement('canvas'); // last finished frame
  let scene = null;
  let theme = THEMES.dark;
  let themeName = 'dark';
  let width = 1, height = 1, dpr = 1;
  let view = { s: 1, x: 0, y: 0 }; // screen = (wx*s + x, -wy*s + y), CSS px
  let frontView = null;
  let job = null;
  let version = 0; // bumps when content (not view) changes
  let frontVersion = -1;
  let gesturing = false;
  let lastCost = 0;
  let raf = 0;
  let overlay = null;
  const paths = new WeakMap();
  const colorCache = new Map();

  const css = (color, alpha = 1) => {
    const key = `${color}|${alpha}|${themeName}`;
    let v = colorCache.get(key);
    if (v) return v;
    let r, g, b;
    if (color === 7 || color === 255 || color <= 0) v = theme.fg;
    else {
      [r, g, b] = color >= 0x1000000 ? [(color >> 16) & 255, (color >> 8) & 255, color & 255] : aciRgb(color);
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (themeName === 'light') {
        if (r > 235 && g > 235 && b > 235) [r, g, b] = [22, 24, 27];
        else if (lum > 0.55) {
          const k = 0.55 / lum; // keep yellow, cyan, light green readable on white
          (r *= k), (g *= k), (b *= k);
        }
      } else {
        if (r < 30 && g < 30 && b < 30) [r, g, b] = [232, 234, 237];
        else if (lum < 0.22) {
          const k = (0.22 - lum) / (1 - lum); // lift dark blue etc. off the background
          (r += (255 - r) * k), (g += (255 - g) * k), (b += (255 - b) * k);
        }
      }
      v = `rgb(${r | 0},${g | 0},${b | 0})`;
    }
    if (alpha < 1) {
      const m = v.startsWith('#') ? [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16)) : v.match(/\d+/g);
      v = `rgba(${m[0]},${m[1]},${m[2]},${alpha})`;
    }
    colorCache.set(key, v);
    return v;
  };

  const pathOf = (obj) => {
    let p = paths.get(obj);
    if (p) return p;
    p = new Path2D();
    const d = obj.data;
    obj.size = d.length;
    for (let i = 0; i < d.length; ) {
      const c = d[i];
      if (c === M) p.moveTo(d[i + 1], d[i + 2]), (i += 3);
      else if (c === L) p.lineTo(d[i + 1], d[i + 2]), (i += 3);
      else if (c === A) p.ellipse(d[i + 1], d[i + 2], d[i + 3], d[i + 4], d[i + 5], d[i + 6], d[i + 7], !!d[i + 8]), (i += 9);
      else p.closePath(), (i += 1);
    }
    paths.set(obj, p);
    obj.data = null; // the path holds it now; don't keep two copies
    return p;
  };

  const shown = (o) => scene.layers[o.layer].visible && (o.gate < 0 || scene.layers[o.gate].visible);
  const hit = (box, vb) => box[2] >= vb[0] && box[0] <= vb[2] && box[3] >= vb[1] && box[1] <= vb[3];

  // ---- text -----------------------------------------------------------------
  const layouts = new WeakMap();
  const fontString = (t, line) => `${line.bold ? 'bold ' : ''}${FONT_PX}px ${/TIMES|ROMAN[^S]/.test(t.font || '') ? 'Times, serif' : 'Arial, "Helvetica Neue", "Geeza Pro", "Noto Naskh Arabic", sans-serif'}`;
  const direction = (s) => {
    const first = s.match(STRONG);
    return first && RTL.test(first[0]) ? 'rtl' : 'ltr';
  };

  /** Lines with positions in FONT_PX units, y down. */
  function layout(c, t) {
    let l = layouts.get(t);
    if (l) return l;
    const unit = FONT_PX * CAP; // font units per 1 text height
    c.save();
    const out = [];
    for (const line of t.lines) {
      const size = line.size || 1;
      c.font = fontString(t, line);
      const wrap = t.wrap ? (t.wrap * unit) / size : 0;
      if (wrap && c.measureText(line.text).width > wrap * 1.02) {
        let cur = '';
        for (const word of line.text.split(/( +)/)) {
          const next = cur + word;
          if (cur.trim() && word.trim() && c.measureText(next).width > wrap * 1.02) {
            out.push({ ...line, text: cur.trimEnd(), size, dir: direction(line.text) });
            cur = word;
          } else cur = next;
        }
        out.push({ ...line, text: cur, size, dir: direction(line.text) });
      } else out.push({ ...line, size, dir: direction(line.text) });
    }
    for (const line of out) {
      c.font = fontString(t, line);
      line.width = c.measureText(line.text).width * line.size;
    }
    c.restore();
    if (t.attach) {
      const col = (t.attach - 1) % 3, row = Math.floor((t.attach - 1) / 3);
      const boxW = t.wrap ? t.wrap * unit : Math.max(0, ...out.map((q) => q.width));
      const left = -boxW * (col / 2);
      let y = 0;
      out.forEach((line, i) => {
        y += i ? unit * (t.spacing || 5 / 3) * line.size : unit * line.size;
        line.y = y;
        const align = line.align || ['left', 'center', 'right'][col];
        line.anchor = align;
        line.x = align === 'left' ? left : align === 'center' ? left + boxW / 2 : left + boxW;
      });
      const total = y;
      const dy = row === 0 ? 0 : row === 1 ? -total / 2 : -total - unit * 0.25;
      out.forEach((line) => (line.y += dy));
      l = { lines: out, box: [left, dy - unit * 0.2, boxW, total + unit * 0.55], squeeze: 1 };
    } else {
      const line = out[0];
      line.anchor = t.align;
      line.x = 0;
      line.y = t.base === 'middle' ? unit / 2 : t.base === 'top' ? unit : t.base === 'bottom' ? -unit * 0.28 : 0;
      let squeeze = 1;
      if (t.fit && line.width > 0) squeeze = (t.fit * unit) / line.width;
      l = { lines: out, squeeze, uniform: t.stretch };
    }
    layouts.set(t, l);
    return l;
  }

  /** Mask drawing to a placement's XCLIP boundaries. Pair with c.restore(). */
  function clipTo(c, inst, v, pr) {
    c.save();
    c.setTransform(v.s * pr, 0, 0, -v.s * pr, v.x * pr, v.y * pr);
    for (const ring of inst.clips) {
      c.beginPath();
      ring.forEach((p, i) => (i ? c.lineTo(p[0], p[1]) : c.moveTo(p[0], p[1])));
      c.closePath();
      c.clip();
    }
  }

  function drawText(c, t, v, pr, m = t.m) {
    const [a, b, cc, d, e, f] = m;
    const px = Math.hypot(cc, d) * v.s * pr; // height on screen, device px
    const l = layout(c, t);
    const unit = FONT_PX * CAP;
    let kx = 1 / unit, ky = 1 / unit;
    if (l.squeeze !== 1) (kx *= l.squeeze), l.uniform && (ky *= l.squeeze);
    // world <- text units <- font pixels (y down), then world -> screen
    c.setTransform(a * kx * v.s * pr, -b * kx * v.s * pr, -cc * ky * v.s * pr, d * ky * v.s * pr, (e * v.s + v.x) * pr, (-f * v.s + v.y) * pr);
    if (t.background !== undefined && l.box) {
      c.fillStyle = t.background === 'canvas' ? theme.bg : css(0x1000000 | (t.background & 0xffffff));
      c.fillRect(...l.box);
    }
    for (const line of l.lines) {
      c.fillStyle = css(line.color ?? t.color);
      if (px * line.size < 3.5) {
        // too small to read: a faint bar shows where the text is
        c.globalAlpha = 0.35;
        const x = line.anchor === 'center' ? line.x - line.width / 2 : line.anchor === 'right' ? line.x - line.width : line.x;
        c.fillRect(x, line.y - unit * line.size * 0.7, line.width, unit * line.size * 0.6);
        c.globalAlpha = 1;
        continue;
      }
      c.font = fontString(t, line);
      c.direction = line.dir;
      c.textAlign = line.anchor;
      c.textBaseline = 'alphabetic';
      if (line.size === 1) c.fillText(line.text, line.x, line.y);
      else {
        c.save();
        c.translate(line.x, line.y);
        c.scale(line.size, line.size);
        c.fillText(line.text, 0, 0);
        c.restore();
      }
    }
  }

  // ---- painting ---------------------------------------------------------------
  function* paint(c, v, pr, w, h) {
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.fillStyle = theme.bg;
    c.fillRect(0, 0, w * pr, h * pr);
    if (!scene) return;
    const vb = [(-v.x - 20) / v.s, (v.y - h - 20) / v.s, (w - v.x + 20) / v.s, (v.y + 20) / v.s];
    const world = () => c.setTransform(v.s * pr, 0, 0, -v.s * pr, v.x * pr, v.y * pr);
    const hair = 1 / v.s; // one CSS px
    let work = 0;
    c.lineJoin = 'round';
    // `k` is the scale of the block placement being drawn (1 for the drawing itself)
    function* shapes(fills, batches, pass, set, k, cull) {
      const px = hair / k;
      for (const f of fills) {
        if (f.pass !== pass || !shown(f) || (cull && !hit(f.box, vb))) continue;
        set();
        c.fillStyle = f.color === -1 ? theme.bg : css(f.color, f.alpha);
        c.fill(pathOf(f), 'evenodd');
        work += f.size;
        if (work > 3000) (work = 0), yield;
      }
      for (const b of batches) {
        if (b.pass !== pass || !shown(b)) continue;
        let dash = null;
        if (b.dash) {
          const period = b.dash.reduce((s, x) => s + x, 0) * v.s * k;
          // below a few pixels a dash pattern reads as solid and only costs time
          if (period > 4 && period < 4000) dash = b.dash.map((x) => (x === 0 ? px * 1.2 : x));
        }
        for (const chunk of b.chunks) {
          if (cull && !hit(chunk.box, vb)) continue;
          set();
          c.strokeStyle = css(b.color);
          c.lineWidth = b.width ? Math.max(b.width, px) : px * (pass === 1 ? 0.7 : 1);
          c.lineCap = b.width ? 'butt' : 'round'; // round caps make zero-length POINT segments visible
          c.setLineDash(dash || []);
          const path = pathOf(chunk);
          c.stroke(path);
          work += chunk.size;
          if (work > 6000) (work = 0), yield;
        }
      }
    }
    // placements on screen and big enough to see
    const insts = scene.insts.filter((i) => hit(i.box, vb) && Math.max(i.box[2] - i.box[0], i.box[3] - i.box[1]) * v.s > 0.6);
    for (let pass = 0; pass <= 4; pass++) {
      yield* shapes(scene.fills, scene.batches, pass, world, 1, true);
      for (const inst of insts) {
        const def = scene.defs[inst.def];
        const [a, b, cc, d, e, f] = inst.m;
        const s = v.s * pr;
        const set = () => c.setTransform(a * s, -b * s, cc * s, -d * s, (e * v.s + v.x) * pr, (-f * v.s + v.y) * pr);
        const run = shapes(def.fills, def.batches, pass, set, Math.sqrt(Math.abs(a * d - b * cc)), false);
        if (!inst.clips) yield* run;
        else {
          clipTo(c, inst, v, pr);
          // never pause while masked: an abandoned frame would leave the mask on the canvas
          while (!run.next().done);
          c.restore();
          c.setLineDash([]);
          if ((work += 500) > 6000) (work = 0), yield;
        }
      }
    }
    c.setLineDash([]);
    c.setTransform(pr, 0, 0, pr, 0, 0);
    const dot = (d, x, y) => {
      c.fillStyle = css(d.color);
      c.fillRect(x * v.s + v.x - 1, -y * v.s + v.y - 1, 2, 2);
    };
    for (const d of scene.dots) {
      if (!shown(d)) continue;
      dot(d, d.x, d.y);
      if ((work += 4) > 6000) (work = 0), yield;
    }
    for (const inst of insts)
      for (const d of scene.defs[inst.def].dots) {
        if (!shown(d)) continue;
        const [a, b, cc, dd, e, f] = inst.m;
        const x = a * d.x + cc * d.y + e, y = b * d.x + dd * d.y + f;
        if (inst.clips && !inst.clips.every((ring) => inside([x, y], ring))) continue;
        dot(d, x, y);
        if ((work += 4) > 6000) (work = 0), yield;
      }
    for (const t of scene.texts) {
      if (!shown(t) || !hit(t.box, vb)) continue;
      drawText(c, t, v, pr);
      if ((work += 300) > 3000) (work = 0), yield;
    }
    for (const inst of insts) {
      for (const t of scene.defs[inst.def].texts) {
        if (!shown(t)) continue;
        if (inst.clips) clipTo(c, inst, v, pr);
        drawText(c, t, v, pr, mul(inst.m, t.m));
        if (inst.clips) c.restore();
        if ((work += 300) > 3000) (work = 0), yield;
      }
    }
  }

  // ---- frame loop -------------------------------------------------------------
  const sameView = (a, b) => a && a.s === b.s && a.x === b.x && a.y === b.y;
  const current = () => sameView(frontView, view) && frontVersion === version;

  function startJob() {
    const v = { ...view };
    job = { v, version, gen: paint(back.getContext('2d', { alpha: false }), v, dpr, width, height), time: 0 };
  }

  function step(budget) {
    const t0 = performance.now();
    let done = false;
    while (!done && performance.now() - t0 < budget) done = job.gen.next().done;
    job.time += performance.now() - t0;
    if (!done) return;
    [front, back] = [back, front];
    if (back.width !== front.width || back.height !== front.height) (back.width = front.width), (back.height = front.height);
    frontView = job.v;
    frontVersion = job.version;
    lastCost = job.time;
    job = null;
  }

  function present() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (frontView) {
      const k = view.s / frontView.s;
      ctx.setTransform(k, 0, 0, k, (view.x - frontView.x * k) * dpr, (view.y - frontView.y * k) * dpr);
      ctx.drawImage(front, 0, 0);
    }
    overlay?.(ctx, dpr);
  }

  function frame() {
    raf = 0;
    if (!current()) {
      if (job && (job.version !== version || (!gesturing && !sameView(job.v, view)))) job = null;
      if (!gesturing || lastCost < 14) {
        if (!job) startJob();
        step(gesturing ? 16 : 12);
      } else if (job) step(6);
    } else job = null;
    present();
    if (!current() && (!gesturing || lastCost < 14 || job)) request();
  }

  function request() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  return {
    get view() {
      return view;
    },
    setView(v) {
      view = v;
      request();
    },
    setScene(s) {
      scene = s;
      frontView = null;
      job = null;
      lastCost = 0;
      version++;
      request();
    },
    setTheme(name) {
      themeName = name;
      theme = THEMES[name];
      version++;
      request();
    },
    invalidate() {
      version++;
      request();
    },
    setGesturing(g) {
      gesturing = g;
      request();
    },
    setOverlay(fn) {
      overlay = fn;
    },
    redrawOverlay: request,
    resize(w, h, ratio) {
      (width = w), (height = h), (dpr = ratio);
      for (const c of [canvas, back, front]) (c.width = Math.round(w * ratio)), (c.height = Math.round(h * ratio));
      frontView = null;
      job = null;
      version++;
      request();
    },
    colorCss: css,
    /** True once the screen shows the current view at full quality. */
    isSettled: () => current() && !raf,
    /** Render a magnified patch around a screen point, for the measuring loupe. */
    drawPatch(target, sx, sy, zoom) {
      const size = target.width / dpr;
      const v = { s: view.s * zoom, x: size / 2 - (sx - view.x) * zoom, y: size / 2 - (sy - view.y) * zoom };
      const gen = paint(target.getContext('2d'), v, dpr, size, size);
      const t0 = performance.now();
      while (!gen.next().done) if (performance.now() - t0 > 30) break;
      return v;
    },
  };
}
