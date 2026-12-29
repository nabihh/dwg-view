// Turns a parsed DwgDatabase into flat draw primitives. No DOM: runs in the worker and in Node tests.
import { IDENTITY, mul, translate, rotate, scale, apply, ocs, M, L, A, Z, sweep, arcPath, bulgeTo, tessellate, bspline, throughPoints, inside } from './geom.js';
import { parseMText, decodeControlCodes } from './mtext.js';

export const PASS = { HATCH: 0, PATTERN: 1, WIPEOUT: 2, FILL: 3, STROKE: 4 };
const MAX_DEPTH = 12;
const MAX_COMMAND_NUMBERS = 24e6; // memory guard for iPhone
const TAU = Math.PI * 2;
const FG = 7; // ACI 7: white on dark, black on light
// Blocks at least this heavy are stored once and drawn at each place they are inserted.
const SHARE_MIN = 120; // path numbers
const newSink = () => ({ batches: new Map(), fills: [], texts: [], dots: [], snaps: [], infinite: [], insts: [], weight: 0 });
/** Uniform scale, rotation and mirroring only: line widths stay even when drawn through it. */
const conformal = (t) => {
  const a = t[0] * t[0] + t[1] * t[1], b = t[2] * t[2] + t[3] * t[3];
  return a > 0 && Math.abs(a - b) <= a * 0.02 && Math.abs(t[0] * t[2] + t[1] * t[3]) <= a * 0.01;
};

const pt = (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y);
const upper = (s) => String(s ?? '').toUpperCase();

export function flatten(db, onProgress = () => {}) {
  const layers = [];
  const layerIndex = new Map();
  const addLayer = (name, info) => {
    const key = upper(name);
    if (layerIndex.has(key)) return layerIndex.get(key);
    layerIndex.set(key, layers.length);
    layers.push({ name, color: FG, visible: true, frozen: false, ltype: 'Continuous', count: 0, ...info });
    return layers.length - 1;
  };
  addLayer('0');
  for (const l of db.tables.LAYER.entries) {
    if (!l.name) continue;
    const i = addLayer(l.name);
    Object.assign(layers[i], {
      color: l.colorIndex > 0 && l.colorIndex < 256 ? l.colorIndex : 0x1000000 | (l.color & 0xffffff),
      visible: !l.off && !l.frozen,
      frozen: !!l.frozen,
      ltype: l.lineType || 'Continuous',
    });
  }

  const linetypes = new Map(db.tables.LTYPE.entries.map((t) => [upper(t.name), (t.pattern || []).map((e) => e.elementLength)]));
  const blocks = new Map();
  const blocksByHandle = new Map();
  for (const b of db.tables.BLOCK_RECORD.entries) {
    blocks.set(upper(b.name), b);
    blocksByHandle.set(b.handle, b);
  }
  const textStyles = new Map(db.tables.STYLE.entries.map((s) => [upper(s.name), s]));
  const dimStyles = new Map(db.tables.DIMSTYLE.entries.map((s) => [upper(s.name), s]));
  // XCLIP boundaries hang off the insert: its dictionary -> ACAD_FILTER -> SPATIAL
  const byHandle = (list) => new Map((list || []).map((o) => [o.handle, o]));
  const dictionaries = byHandle(db.objects?.DICTIONARY);
  const filters = byHandle(db.objects?.SPATIAL_FILTER);

  /** The clip polygon of an insert, in the coordinates of its block definition; null if unclipped. */
  const clipOf = (e) => {
    const dict = dictionaries.get(dictionaries.get(e.ownerDictionaryHardId)?.entries?.ACAD_FILTER);
    const f = filters.get(dict?.entries?.SPATIAL);
    // no filter, or XCLIP switched off (the boundary stays in the file)
    if (!f?.vertices || f.vertices.length < 2 || f.clipBoundaryVisible === false) return null;
    let v = f.vertices;
    if (v.length === 2) v = [v[0], { x: v[1].x, y: v[0].y }, v[1], { x: v[0].x, y: v[1].y }]; // rectangle
    // Vertices are in the boundary's own space: undo `matrix` to get to the drawing as it was
    // when clipped, then `invertBlockMatrix` to get into the block. Both are 3x4, row by row.
    const plane = (k) => (k?.length === 12 ? [k[0], k[4], k[1], k[5], k[3], k[7]] : IDENTITY);
    const t = plane(f.matrix);
    const det = t[0] * t[3] - t[1] * t[2];
    if (!det) return null;
    const back = [t[3] / det, -t[1] / det, -t[2] / det, t[0] / det, (t[2] * t[5] - t[3] * t[4]) / det, (t[1] * t[4] - t[0] * t[5]) / det];
    const toBlock = mul(plane(f.invertBlockMatrix), back);
    const out = v.map((p) => apply(toBlock, p.x, p.y));
    return out.every((p) => p.every(Number.isFinite)) ? out : null;
  };

  const ltscale = db.header.LTSCALE > 0 ? db.header.LTSCALE : 1;

  let sink = newSink(); // where geometry goes: the drawing, or a shared block being built
  const top_ = sink;
  const defs = new Map();
  const warnings = new Map();
  const warn = (what, n = 1) => warnings.set(what, (warnings.get(what) || 0) + n);
  let budget = MAX_COMMAND_NUMBERS;

  // ---- attribute resolution ----------------------------------------------
  // ctx describes the block reference we are inside (null at top level).
  const resolve = (e, ctx) => {
    let layer = layerIndex.get(upper(e.layer || '0'));
    if (layer === undefined) layer = addLayer(e.layer);
    if (ctx && layer === 0) layer = ctx.layer;
    let color;
    if (e.color !== undefined && e.color !== null) color = 0x1000000 | e.color;
    else if (e.colorIndex === 0) color = ctx ? ctx.color : FG;
    else if (e.colorIndex > 0 && e.colorIndex < 256) color = e.colorIndex;
    else color = layers[layer].color;
    let lt = upper(e.lineType || 'BYLAYER');
    if (lt === 'BYBLOCK') lt = ctx ? ctx.lt : 'CONTINUOUS';
    else if (lt === 'BYLAYER') lt = upper(layers[layer].ltype);
    return { layer, color, lt, ltScale: (e.lineTypeScale > 0 ? e.lineTypeScale : 1) * ltscale, gate: ctx ? ctx.gate : -1 };
  };

  const dashFor = (st) => {
    const p = linetypes.get(st.lt);
    if (!p || p.length < 2) return null;
    const out = []; // canvas dash arrays alternate on, off, on, off…
    for (const v of p) {
      const len = Math.abs(v) * st.ltScale;
      const wantsOn = out.length % 2 === 0;
      if (v >= 0 === wantsOn) out.push(len);
      else if (!out.length) out.push(0, len);
      else out[out.length - 1] += len;
    }
    if (out.length % 2) out.push(0);
    const gaps = out.some((v, i) => i % 2 && v > 0);
    return gaps ? out : null;
  };

  const emit = (st, cmds, { pass = PASS.STROKE, width = 0, dash } = {}) => {
    if (cmds.length < 3 || budget <= 0) return;
    for (let i = 0; i < cmds.length; i++) if (!Number.isFinite(cmds[i])) return;
    budget -= cmds.length;
    sink.weight += cmds.length;
    const d = dash === undefined ? dashFor(st) : dash;
    const key = `${pass}|${st.layer}|${st.gate}|${st.color}|${width ? width.toPrecision(3) : 0}|${d ? d.map((v) => v.toPrecision(3)).join(',') : ''}`;
    let b = sink.batches.get(key);
    if (!b) sink.batches.set(key, (b = { pass, layer: st.layer, gate: st.gate, color: st.color, width, dash: d, items: [] }));
    b.items.push(cmds);
    layers[st.layer].count++;
  };

  const fill = (st, cmds, { pass = PASS.FILL, alpha = 1, color = st.color } = {}) => {
    if (cmds.length < 3 || budget <= 0 || !cmds.every(Number.isFinite)) return;
    budget -= cmds.length;
    sink.weight += cmds.length;
    sink.fills.push({ pass, layer: st.layer, gate: st.gate, color, alpha, cmds });
    layers[st.layer].count++;
  };

  let inDimension = 0; // extension lines and arrows are not things people measure to
  const snap = (st, x, y) => {
    if (!inDimension && Number.isFinite(x) && Number.isFinite(y) && sink.snaps.length < 1.2e6) sink.snaps.push(x, y, st.layer, st.gate);
  };
  const snapW = (st, m, p) => snap(st, ...apply(m, p.x, p.y));

  const polyline = (st, m, points, { closed = false, opts, snapping = true } = {}) => {
    if (points.length < 2) return;
    const cmds = [];
    points.forEach((p, i) => {
      const q = apply(m, p[0], p[1]);
      cmds.push(i ? L : M, q[0], q[1]);
      if (snapping) snap(st, q[0], q[1]);
    });
    if (closed) cmds.push(Z);
    emit(st, cmds, opts);
  };

  const circle = (st, m, c, r, a0, dt) => {
    const cmds = [];
    const res = arcPath(cmds, m, c.x, c.y, r, 0, 0, r, a0, dt);
    if (!res) return;
    emit(st, cmds);
    snap(st, ...res.center);
    if (Math.abs(dt) < TAU - 1e-6) snap(st, ...res.start), snap(st, ...res.end);
    else for (let i = 0; i < 4; i++) snapW(st, m, { x: c.x + r * Math.cos((i * TAU) / 4), y: c.y + r * Math.sin((i * TAU) / 4) });
  };

  const solidTriangle = (st, m, tip, dir, size) => {
    const l = Math.hypot(dir[0], dir[1]);
    if (!l || !(size > 0)) return;
    const ux = dir[0] / l, uy = dir[1] / l;
    const p = [
      [tip.x, tip.y],
      [tip.x + ux * size - uy * size * 0.17, tip.y + uy * size + ux * size * 0.17],
      [tip.x + ux * size + uy * size * 0.17, tip.y + uy * size - ux * size * 0.17],
    ].map((q) => apply(m, q[0], q[1]));
    fill(st, [M, ...p[0], L, ...p[1], L, ...p[2], Z]);
  };

  /** A polyline segment whose width changes along its length (arrows drawn as polylines). */
  const taperedSegment = (st, m, a, b, [w0, w1]) => {
    const c = [M, a.x, a.y];
    bulgeTo(c, IDENTITY, a.x, a.y, b.x, b.y, a.bulge);
    const p = tessellate(c, Math.PI / 24)[0];
    if (!(w0 > 0 || w1 > 0)) return polyline(st, m, p, { snapping: false });
    const len = [0];
    for (let i = 1; i < p.length; i++) len.push(len[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    const total = len[len.length - 1];
    if (!total) return;
    const left = [], right = [];
    p.forEach(([x, y], i) => {
      const q = p[Math.min(i + 1, p.length - 1)], r = p[Math.max(i - 1, 0)];
      const d = Math.hypot(q[0] - r[0], q[1] - r[1]) || 1;
      const h = (w0 + ((w1 - w0) * len[i]) / total) / 2;
      const nx = (-(q[1] - r[1]) / d) * h, ny = ((q[0] - r[0]) / d) * h;
      left.push(apply(m, x + nx, y + ny));
      right.unshift(apply(m, x - nx, y - ny));
    });
    const ring = [...left, ...right].flatMap((q, i) => [i ? L : M, q[0], q[1]]).concat(Z);
    fill(st, ring);
    emit(st, ring, { dash: null }); // keeps thin ends visible when zoomed out
  };

  // ---- text ----------------------------------------------------------------
  const fontOf = (styleName) => upper(textStyles.get(upper(styleName))?.font);

  /** `m` maps text-local units (1 = text height, x right, y up, origin at the anchor) to world. */
  const addText = (st, m, t) => {
    if (!m.every(Number.isFinite) || !t.lines.some((l) => l.text.trim())) return;
    if (Math.hypot(m[0], m[1]) < 1e-12) return;
    sink.weight += 30;
    sink.texts.push({ layer: st.layer, gate: st.gate, color: st.color, m, ...t });
    layers[st.layer].count++;
  };

  const singleLineText = (st, outer, e, str) => {
    const h = e.textHeight;
    if (!(h > 0) || !str) return;
    const world = mul(outer, ocs(e.extrusionDirection));
    const halign = e.halign || 0, valign = e.valign || 0;
    const aligned = (halign || valign) && pt(e.endPoint);
    let anchor = aligned ? e.endPoint : e.startPoint;
    let rot = e.rotation || 0;
    let fit = 0;
    let align = ['left', 'center', 'right', 'left', 'center', 'left'][halign] || 'left';
    let base = ['baseline', 'bottom', 'middle', 'top'][valign] || 'baseline';
    let sx = e.xScale > 0 ? e.xScale : 1;
    let height = h;
    if ((halign === 3 || halign === 5) && pt(e.startPoint) && pt(e.endPoint)) {
      // aligned / fit: between the two points
      anchor = e.startPoint;
      const dx = e.endPoint.x - e.startPoint.x, dy = e.endPoint.y - e.startPoint.y;
      rot = Math.atan2(dy, dx);
      fit = Math.hypot(dx, dy);
      align = 'left';
      base = 'baseline';
    }
    if (halign === 4) base = 'middle';
    if (!pt(anchor)) return;
    let m = mul(world, translate(anchor.x, anchor.y));
    m = mul(m, rotate(rot));
    if (e.obliqueAngle) m = mul(m, [1, 0, Math.tan(e.obliqueAngle), 1, 0, 0]);
    m = mul(m, scale(height * sx * (e.generationFlag & 2 ? -1 : 1), height * (e.generationFlag & 4 ? -1 : 1)));
    addText(st, m, { lines: [{ text: str }], align, base, fit: fit ? fit / (height * sx) : 0, stretch: halign === 3, font: fontOf(e.styleName) });
  };

  const mtext = (st, outer, o) => {
    const h = o.height;
    if (!(h > 0) || !pt(o.point) || !o.text) return;
    const lines = parseMText(o.text);
    const attach = o.attach >= 1 && o.attach <= 9 ? o.attach : 1;
    let m = mul(outer, translate(o.point.x, o.point.y));
    m = mul(m, rotate(o.rotation || 0));
    m = mul(m, scale(h, h));
    addText(st, m, {
      lines,
      attach,
      wrap: o.width > 0 ? o.width / h : 0,
      spacing: (o.spacing > 0 ? o.spacing : 1) * (5 / 3),
      font: fontOf(o.style),
      background: o.background,
    });
  };

  // ---- hatch ---------------------------------------------------------------
  const hatchPaths = (e) => {
    const paths = [];
    for (const path of e.boundaryPaths || []) {
      const c = [];
      if (path.vertices) {
        const v = path.vertices;
        if (v.length < 2) continue;
        c.push(M, v[0].x, v[0].y);
        for (let i = 0; i < v.length; i++) {
          const a = v[i], b = v[(i + 1) % v.length];
          bulgeTo(c, IDENTITY, a.x, a.y, b.x, b.y, path.hasBulge ? a.bulge : 0);
        }
        c.push(Z);
      } else {
        let cursor = null;
        const to = (p) => {
          const gap = cursor ? Math.hypot(p[0] - cursor[0], p[1] - cursor[1]) : Infinity;
          if (!cursor) c.push(M, p[0], p[1]);
          else if (gap > 1e-9) c.push(L, p[0], p[1]);
        };
        for (const edge of path.edges || []) {
          if (edge.type === 1) {
            to([edge.start.x, edge.start.y]);
            c.push(L, edge.end.x, edge.end.y);
            cursor = [edge.end.x, edge.end.y];
          } else if (edge.type === 2 || edge.type === 3) {
            const ccw = edge.isCCW !== false && edge.isCCW !== 0;
            const dt = sweep(edge.startAngle, edge.endAngle) * (ccw ? 1 : -1);
            const t0 = ccw ? edge.startAngle : -edge.startAngle;
            let ux, uy, vx, vy;
            if (edge.type === 2) {
              (ux = edge.radius), (uy = 0), (vx = 0), (vy = edge.radius);
            } else {
              // `end` is the major axis end point relative to the centre
              (ux = edge.end.x), (uy = edge.end.y);
              (vx = -uy * edge.lengthOfMinorAxis), (vy = ux * edge.lengthOfMinorAxis);
            }
            const tmp = [];
            const r = arcPath(tmp, IDENTITY, edge.center.x, edge.center.y, ux, uy, vx, vy, t0, dt, null);
            if (!r) continue;
            to(r.start);
            c.push(...tmp);
            cursor = r.end;
          } else if (edge.type === 4) {
            const p = edge.controlPoints?.length
              ? bspline(edge.degree, edge.knots, edge.controlPoints, null)
              : throughPoints(edge.fitDatum || [], false);
            if (!p.length) continue;
            to(p[0]);
            for (let i = 1; i < p.length; i++) c.push(L, p[i][0], p[i][1]);
            cursor = p[p.length - 1];
          }
        }
        if (c.length) c.push(Z);
      }
      if (c.length) paths.push({ cmds: c, flag: path.boundaryPathTypeFlag || 0 });
    }
    return paths;
  };

  const transformPath = (m, cmds) => {
    const out = [];
    for (let i = 0; i < cmds.length; ) {
      const c = cmds[i];
      if (c === M || c === L) {
        out.push(c, ...apply(m, cmds[i + 1], cmds[i + 2]));
        i += 3;
      } else if (c === A) {
        const [cx, cy, rx, ry, rot, a0, a1] = cmds.slice(i + 1, i + 8);
        const cr = Math.cos(rot), sr = Math.sin(rot);
        arcPath(out, m, cx, cy, rx * cr, rx * sr, -ry * sr, ry * cr, a0, a1 - a0, null);
        i += 9;
      } else {
        out.push(Z);
        i += 1;
      }
    }
    return out;
  };

  /** Pattern lines clipped to the boundary (even-odd), in hatch coordinates. Null if too dense. */
  const patternLines = (e, rings) => {
    const edges = [];
    for (const r of rings)
      for (let i = 0; i < r.length; i++) {
        const a = r[i], b = r[(i + 1) % r.length];
        if (a[0] !== b[0] || a[1] !== b[1]) edges.push(a, b);
      }
    const out = [];
    let count = 0;
    let work = 0;
    for (const line of e.definitionLines || []) {
      const dx = Math.cos(line.angle), dy = Math.sin(line.angle);
      const nx = -dy, ny = dx;
      const spacing = line.offset.x * nx + line.offset.y * ny;
      if (Math.abs(spacing) < 1e-9) continue;
      let lo = Infinity, hi = -Infinity;
      for (const p of edges) {
        const d = (p[0] - line.base.x) * nx + (p[1] - line.base.y) * ny;
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
      let k0 = Math.ceil(lo / spacing), k1 = Math.floor(hi / spacing);
      if (spacing < 0) [k0, k1] = [Math.ceil(hi / spacing), Math.floor(lo / spacing)];
      if (!Number.isFinite(k0) || !Number.isFinite(k1) || k1 - k0 > 4000) return null;
      work += Math.max(0, k1 - k0 + 1) * (edges.length / 2);
      if (work > 4e6) return null;
      const dashes = line.dashLengths || [];
      const period = dashes.reduce((s, v) => s + Math.abs(v), 0);
      for (let k = k0; k <= k1; k++) {
        const ox = line.base.x + k * line.offset.x, oy = line.base.y + k * line.offset.y;
        const hits = [];
        for (let i = 0; i < edges.length; i += 2) {
          const a = edges[i], b = edges[i + 1];
          const da = (a[0] - ox) * nx + (a[1] - oy) * ny;
          const db_ = (b[0] - ox) * nx + (b[1] - oy) * ny;
          if (da > 0 === db_ > 0) continue;
          const f = da / (da - db_);
          hits.push((a[0] + (b[0] - a[0]) * f - ox) * dx + (a[1] + (b[1] - a[1]) * f - oy) * dy);
        }
        hits.sort((p, q) => p - q);
        for (let i = 0; i + 1 < hits.length; i += 2) {
          const seg = (s, t) => {
            out.push(M, ox + dx * s, oy + dy * s, L, ox + dx * t, oy + dy * t);
            count++;
          };
          if (!dashes.length || period < 1e-9 || (hits[i + 1] - hits[i]) / period > 500) seg(hits[i], hits[i + 1]);
          else {
            let t = Math.floor(hits[i] / period) * period;
            while (t < hits[i + 1]) {
              for (const d of dashes) {
                const len = Math.abs(d);
                if (d >= 0) {
                  const s = Math.max(t, hits[i]), f = Math.min(t + (len || period * 0.02), hits[i + 1]);
                  if (f > s) seg(s, f);
                }
                t += len;
              }
            }
          }
          if (count > 15000) return null;
        }
      }
    }
    return out;
  };

  const hatch = (st, outer, e) => {
    const m = mul(outer, ocs(e.extrusionDirection));
    let paths = hatchPaths(e);
    if (!paths.length) return;
    // Island style: 0 hatches alternate rings, 1 only the outermost ring, 2 ignores islands.
    if (e.hatchStyle > 0 && paths.length > 1 && paths.length < 400) {
      const rings = paths.map((p) => tessellate(p.cmds, Math.PI / 12)[0] || []);
      const depth = rings.map((r, i) => rings.filter((o, j) => j !== i && r.length && inside(r[0], o) && inside(r[Math.floor(r.length / 2)], o)).length);
      paths = paths.filter((_, i) => depth[i] <= (e.hatchStyle === 1 ? 1 : 0));
    }
    const local = paths.flatMap((p) => p.cmds);
    const world = transformPath(m, local);
    if (e.gradientFlag) {
      const c = e.gradientColors?.[0]?.rgb;
      fill(st, world, { pass: PASS.HATCH, alpha: 0.6, color: c !== undefined ? 0x1000000 | (c & 0xffffff) : st.color });
    } else if (e.solidFill === 1) {
      fill(st, world, { pass: PASS.HATCH });
    } else {
      const lines = patternLines(e, tessellate(local, Math.PI / 24));
      if (lines === null) fill(st, world, { pass: PASS.HATCH, alpha: 0.28 });
      else if (lines.length) emit(st, transformPath(m, lines), { pass: PASS.PATTERN, dash: null });
    }
  };

  // ---- dimensions ----------------------------------------------------------
  const dimStyleOf = (name) => {
    const s = dimStyles.get(upper(name));
    const k = s?.DIMSCALE > 0 ? s.DIMSCALE : 1;
    return { arrow: (s?.DIMASZ || 2.5) * k, text: (s?.DIMTXT || 2.5) * k, dec: s?.DIMDEC ?? 2, lfac: Math.abs(s?.DIMLFAC || 1) };
  };

  // Used only when the file carries no drawn geometry for the dimension.
  const sketchDimension = (st, m, e) => {
    const s = dimStyleOf(e.styleName);
    const a = e.subDefinitionPoint1, b = e.subDefinitionPoint2, d = e.definitionPoint;
    const line = (p, q) => pt(p) && pt(q) && polyline(st, m, [[p.x, p.y], [q.x, q.y]]);
    if (pt(a) && pt(b) && pt(d) && !pt(e.centerPoint)) {
      const ang = e.subclassMarker === 'AcDbRotatedDimension' ? e.rotationAngle || 0 : Math.atan2(b.y - a.y, b.x - a.x);
      const ux = Math.cos(ang), uy = Math.sin(ang);
      const foot = (p) => {
        const t = (p.x - d.x) * ux + (p.y - d.y) * uy;
        return { x: d.x + ux * t, y: d.y + uy * t };
      };
      const fa = foot(a), fb = foot(b);
      line(a, fa), line(b, fb), line(fa, fb);
      solidTriangle(st, m, fa, [fb.x - fa.x, fb.y - fa.y], s.arrow);
      solidTriangle(st, m, fb, [fa.x - fb.x, fa.y - fb.y], s.arrow);
    } else if (pt(e.centerPoint)) line(e.centerPoint, d);
    let value = e.measurement;
    if (!(value > 0) && pt(a) && pt(b) && pt(d) && !pt(e.centerPoint)) {
      const ang = e.subclassMarker === 'AcDbRotatedDimension' ? e.rotationAngle || 0 : Math.atan2(b.y - a.y, b.x - a.x);
      value = Math.abs((b.x - a.x) * Math.cos(ang) + (b.y - a.y) * Math.sin(ang));
    }
    const shownValue = value > 0 ? String(+(value * s.lfac).toFixed(s.dec)) : '';
    // "<>" in the override text stands for the measured value
    const str = e.text ? e.text.replace('<>', shownValue) : shownValue;
    mtext(st, m, { text: str, height: s.text, point: e.textPoint, attach: 5 });
  };

  // ---- entities ------------------------------------------------------------
  const insertBlock = (e, st, m, block, depth, stack) => {
    if (depth > MAX_DEPTH || stack.has(block)) return;
    const eLayer = layerIndex.get(upper(e.layer || '0')) ?? 0;
    const ctx = {
      layer: st.layer,
      color: st.color,
      lt: st.lt,
      // Freezing a layer hides the whole block reference; "off" only affects what is drawn on it.
      gate: layers[eLayer].frozen && st.gate < 0 ? st.layer : st.gate,
    };
    stack.add(block);
    for (const child of block.entities) draw(child, m, ctx, depth + 1, stack);
    stack.delete(block);
  };

  /** The block's geometry in its own coordinates, built once per distinct inherited style. */
  const sharedBlock = (e, st, block, depth, stack, always) => {
    const frozen = layers[layerIndex.get(upper(e.layer || '0')) ?? 0].frozen;
    const key = `${block.handle}|${upper(block.name)}|${st.layer}|${st.color}|${st.lt}|${st.gate}|${frozen}`;
    let def = defs.get(key);
    if (def || (def === null && !always)) return def;
    const outer = sink;
    const before = budget;
    sink = newSink();
    try {
      insertBlock(e, st, translate(-(block.basePoint?.x || 0), -(block.basePoint?.y || 0)), block, depth, stack);
      // light blocks and construction lines are simply copied into place
      def = always || (!sink.infinite.length && (sink.weight >= SHARE_MIN || sink.insts.length)) ? sink : null;
      if (!def) budget = before;
    } finally {
      sink = outer;
    }
    defs.set(key, def);
    return def;
  };

  const draw = (e, m, ctx, depth, stack) => {
    if (!e || e.isVisible === false || budget <= 0) return;
    try {
      drawUnsafe(e, m, ctx, depth, stack);
    } catch (err) {
      warn('object(s) could not be drawn');
      console.log('skipped', e.type, e.handle, err?.message);
    }
  };

  const drawUnsafe = (e, m, ctx, depth, stack) => {
    const st = resolve(e, ctx);
    switch (e.type) {
      case 'LINE':
        if (pt(e.startPoint) && pt(e.endPoint))
          polyline(st, m, [[e.startPoint.x, e.startPoint.y], [e.endPoint.x, e.endPoint.y]]);
        break;
      case 'CIRCLE':
        circle(st, mul(m, ocs(e.extrusionDirection, e.center?.z)), e.center, e.radius, 0, TAU);
        break;
      case 'ARC':
        circle(st, mul(m, ocs(e.extrusionDirection, e.center?.z)), e.center, e.radius, e.startAngle, sweep(e.startAngle, e.endAngle));
        break;
      case 'ELLIPSE': {
        const u = e.majorAxisEndPoint;
        const flip = e.extrusionDirection?.z < 0 ? -1 : 1;
        const cmds = [];
        const dt = sweep(e.startAngle, e.endAngle);
        const r = arcPath(cmds, m, e.center.x, e.center.y, u.x, u.y, -u.y * e.axisRatio * flip, u.x * e.axisRatio * flip, e.startAngle, dt);
        if (!r) break;
        emit(st, cmds);
        snap(st, ...r.center);
        if (dt < TAU - 1e-6) snap(st, ...r.start), snap(st, ...r.end);
        break;
      }
      case 'LWPOLYLINE':
      case 'POLYLINE2D': {
        let v = e.vertices || [];
        // spline-fit 2D polylines keep their frame control points (flag 16); don't draw those
        // Meshes also list face records (flag 128 without 64), which are indices, not points.
        const mesh = e.type === 'POLYLINE2D' && !!(e.flag & 64);
        if (e.type === 'POLYLINE2D') v = v.filter((p) => !(p.flag & 16) && !(p.flag & 128 && !(p.flag & 64)));
        if (v.length < 2) break;
        const world = mul(m, ocs(e.extrusionDirection));
        const closed = mesh || !!(e.flag & (e.type === 'LWPOLYLINE' ? 512 : 1));
        const cmds = [];
        const first = apply(world, v[0].x, v[0].y);
        cmds.push(M, ...first);
        for (let i = 0; i < v.length - (closed ? 0 : 1); i++) {
          const a = v[i], b = v[(i + 1) % v.length];
          bulgeTo(cmds, world, a.x, a.y, b.x, b.y, a.bulge);
        }
        for (const p of v) snapW(st, world, p);
        const widthsOf = (p) => [p.startWidth || e.startWidth || e.constantWidth || 0, p.endWidth || (p.startWidth ? 0 : e.endWidth) || e.constantWidth || 0];
        const tapered = !e.constantWidth && v.some((p, i) => {
          if (!closed && i === v.length - 1) return false;
          const [a, b] = widthsOf(p);
          return Math.abs(a - b) > 1e-9 || Math.abs(a - widthsOf(v[0])[0]) > 1e-9;
        });
        if (tapered) {
          for (let i = 0; i < v.length - (closed ? 0 : 1); i++) taperedSegment(st, world, v[i], v[(i + 1) % v.length], widthsOf(v[i]));
          break;
        }
        if (closed) cmds.push(Z);
        const w = e.constantWidth || v[0].startWidth || e.startWidth || 0;
        const k = Math.sqrt(Math.abs(world[0] * world[3] - world[1] * world[2]));
        emit(st, cmds, { width: w > 0 ? w * k : 0 });
        break;
      }
      case 'POLYLINE3D':
        polyline(st, m, (e.vertices || []).filter((p) => !(p.flag & 16)).map((p) => [p.x, p.y]), { closed: !!(e.flag & 1) });
        break;
      case 'SPLINE': {
        let p = e.controlPoints?.length ? bspline(e.degree, e.knots, e.controlPoints, e.weights) : [];
        if (!p.length) p = throughPoints(e.fitPoints || [], !!(e.flag & 1));
        polyline(st, m, p, { snapping: false });
        if (p.length) snap(st, ...apply(m, ...p[0])), snap(st, ...apply(m, ...p[p.length - 1]));
        break;
      }
      case 'POINT': {
        const p = e.position || e.point || e.location;
        if (!pt(p) || layers[st.layer].name.toUpperCase() === 'DEFPOINTS') break;
        const q = apply(m, p.x, p.y);
        if (q.every(Number.isFinite)) {
          sink.dots.push({ layer: st.layer, gate: st.gate, color: st.color, x: q[0], y: q[1] });
          layers[st.layer].count++;
        }
        snap(st, ...q);
        break;
      }
      case 'SOLID':
      case 'TRACE': {
        const world = mul(m, ocs(e.extrusionDirection));
        const c = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].filter(pt).map((p) => apply(world, p.x, p.y));
        if (c.length < 3) break;
        fill(st, c.flatMap((p, i) => [i ? L : M, p[0], p[1]]).concat(Z));
        c.forEach((p) => snap(st, ...p));
        break;
      }
      case '3DFACE': {
        const c = [e.corner1, e.corner2, e.corner3, e.corner4].filter(pt);
        for (let i = 0; i < c.length; i++) {
          if (e.flag & (1 << i)) continue;
          const a = c[i], b = c[(i + 1) % c.length];
          polyline(st, m, [[a.x, a.y], [b.x, b.y]]);
        }
        break;
      }
      case 'TEXT':
        singleLineText(st, m, e, decodeControlCodes(e.text));
        break;
      case 'ATTDEF': {
        const t = e.text && typeof e.text === 'object' ? e.text : e;
        // Inside a block reference the ATTRIBs replace the definitions, except constant ones.
        const flags = e.flags || 0;
        if (flags & 1 || (ctx && !(flags & 2))) break;
        singleLineText(st, m, t, decodeControlCodes(ctx ? t.text : e.tag || t.text));
        break;
      }
      case 'ATTRIB': {
        if (e.flags & 1) break;
        const t = e.text && typeof e.text === 'object' ? e.text : e;
        singleLineText(st, m, t, decodeControlCodes(t.text));
        break;
      }
      case 'MTEXT': {
        const d = e.direction;
        mtext(st, m, {
          text: e.text,
          height: e.textHeight,
          point: e.insertionPoint,
          attach: e.attachmentPoint,
          rotation: pt(d) && (d.x || d.y) ? Math.atan2(d.y, d.x) : e.rotation,
          width: e.rectWidth,
          spacing: e.lineSpacing,
          style: e.styleName,
          background: e.backgroundFill & 3 ? (e.backgroundFill & 2 ? 'canvas' : (e.backgroundFillColor ?? 'canvas')) : undefined,
        });
        break;
      }
      case 'ARCALIGNEDTEXT':
        mtext(st, m, {
          text: e.text,
          height: e.textSize,
          attach: 5,
          point: { x: e.center.x + e.radius * Math.cos((e.startAngle + e.endAngle) / 2), y: e.center.y + e.radius * Math.sin((e.startAngle + e.endAngle) / 2) },
        });
        break;
      case 'TOLERANCE':
        mtext(st, m, { text: decodeControlCodes(String(e.text || '').replace(/\{\\F[^;]*;(\w)\}/g, '⌖').replace(/%%v/g, ' | ')), height: dimStyleOf(e.styleName).text, point: e.insertionPoint, attach: 4 });
        break;
      case 'HATCH':
        hatch(st, m, e);
        break;
      case 'INSERT': {
        const block = blocks.get(upper(e.name));
        // Attributes are already in the coordinates of the space that holds the insert.
        const attribs = (keep = () => true) =>
          (e.attribs || []).filter(keep).forEach((a) => draw(a, m, { layer: st.layer, color: st.color, lt: st.lt, gate: st.gate }, depth, stack));
        if (!block) {
          attribs();
          break;
        }
        if (block.flags & 4 && !block.entities.length) {
          warn(`external reference “${block.name}” is a separate file and is not shown`);
          break;
        }
        const world = mul(m, ocs(e.extrusionDirection));
        const p = e.insertionPoint;
        const boundary = clipOf(e);
        // relative to the base point, like the shared block's geometry
        const clip = boundary && boundary.map(([x, y]) => [x - (block.basePoint?.x || 0), y - (block.basePoint?.y || 0)]);
        let outline = null; // clip polygon where this insert places it, for its attributes
        const cols = Math.min(e.columnCount || 1, 200), rows = Math.min(e.rowCount || 1, 200);
        for (let r = 0; r < rows; r++)
          for (let c = 0; c < cols; c++) {
            let t = mul(world, translate(p.x, p.y));
            t = mul(t, rotate(e.rotation || 0));
            t = mul(t, translate(c * (e.columnSpacing || 0), r * (e.rowSpacing || 0)));
            t = mul(t, scale(e.xScale || 1, e.yScale || 1));
            snapW(st, world, p);
            // a clipped block is always kept as its own placement, so it can be masked when drawn
            const share = !stack.has(block) && depth < MAX_DEPTH && (clip || (!inDimension && conformal(t)));
            const def = share ? sharedBlock(e, st, block, depth, stack, !!clip) : null;
            if (clip) outline = clip.map(([x, y]) => apply(t, x, y));
            if (def) sink.insts.push({ def, m: t, clip });
            else insertBlock(e, st, mul(t, translate(-(block.basePoint?.x || 0), -(block.basePoint?.y || 0))), block, depth, stack);
          }
        attribs((a) => {
          const at = (a.text && typeof a.text === 'object' ? a.text : a).startPoint;
          return !outline || !pt(at) || inside(apply(m, at.x, at.y), outline.map((q) => apply(m, q[0], q[1])));
        });
        break;
      }
      case 'DIMENSION': {
        const block = e.name && blocks.get(upper(e.name));
        inDimension++;
        try {
          if (block && block.entities.length) insertBlock(e, st, m, block, depth, stack);
          else sketchDimension(st, m, e);
        } finally {
          inDimension--;
        }
        break;
      }
      case 'ACAD_TABLE': {
        const block = blocksByHandle.get(e.blockRecordHandle) || blocks.get(upper(e.name));
        const p = e.startPoint;
        if (!pt(p)) break;
        const d = e.directionVector;
        let t = mul(m, translate(p.x, p.y));
        if (pt(d) && (d.x || d.y)) t = mul(t, rotate(Math.atan2(d.y, d.x)));
        if (block && block.entities.length) {
          insertBlock(e, st, t, block, depth, stack);
          break;
        }
        // no drawn geometry stored: draw the grid and cell texts ourselves
        const widths = e.columnWidthArr || [], heights = e.rowHeightArr || [];
        const W = widths.reduce((a, b) => a + b, 0), H = heights.reduce((a, b) => a + b, 0);
        let y = 0;
        for (let r = 0; r <= heights.length; r++) polyline(st, t, [[0, -y], [W, -y]]), (y += heights[r] || 0);
        let x = 0;
        for (let c = 0; c <= widths.length; c++) polyline(st, t, [[x, 0], [x, -H]]), (x += widths[c] || 0);
        let cy = 0;
        for (let r = 0; r < heights.length; r++) {
          let cx = 0;
          for (let c = 0; c < widths.length; c++) {
            const cell = e.cells?.[r * widths.length + c];
            if (cell?.text) mtext(st, t, { text: cell.text, height: cell.textHeight || heights[r] * 0.5, point: { x: cx + widths[c] / 2, y: -cy - heights[r] / 2 }, attach: 5, width: widths[c] });
            cx += widths[c];
          }
          cy += heights[r];
        }
        break;
      }
      case 'LEADER': {
        const v = (e.vertices || []).filter(pt);
        if (v.length < 2) break;
        polyline(st, m, e.isSpline ? throughPoints(v, false) : v.map((p) => [p.x, p.y]), { snapping: !e.isSpline });
        if (e.isSpline) snapW(st, m, v[0]), snapW(st, m, v[v.length - 1]);
        if (e.isArrowheadEnabled) solidTriangle(st, m, v[0], [v[1].x - v[0].x, v[1].y - v[0].y], dimStyleOf(e.styleName).arrow);
        break;
      }
      case 'MULTILEADER': {
        const k = e.contentScale > 0 ? e.contentScale : 1;
        for (const section of e.leaderSections || []) {
          const land = section.lastLeaderLinePoint;
          for (const line of section.leaderLines || []) {
            const v = [...(line.vertices || []), land].filter(pt);
            if (v.length < 2) continue;
            polyline(st, m, v.map((p) => [p.x, p.y]));
            solidTriangle(st, m, v[0], [v[1].x - v[0].x, v[1].y - v[0].y], (e.arrowheadSize || 2.5) * k);
          }
          const d = section.doglegVector;
          if (pt(land) && pt(d) && e.doglegEnabled !== false) {
            const len = (section.doglegLength || e.doglegLength || 0) * k;
            polyline(st, m, [[land.x, land.y], [land.x + d.x * len, land.y + d.y * len]]);
          }
        }
        if (e.textContent) {
          const at = e.textAnchor || e.contentBasePosition;
          const d = e.textDirection;
          mtext(st, m, {
            text: e.textContent,
            height: (e.textHeight || 2.5) * k,
            point: at,
            attach: e.textAttachmentPoint === 3 ? 3 : e.textAttachmentPoint === 2 ? 2 : 1,
            rotation: pt(d) && (d.x || d.y) ? Math.atan2(d.y, d.x) : 0,
            width: e.textWidth,
          });
        }
        break;
      }
      case 'MLINE': {
        const v = e.vertices || [];
        const n = v[0]?.lines?.length || 0;
        for (let k = 0; k < n; k++) {
          const p = v.map((x) => {
            const off = x.lines[k]?.segmentParams?.[0] || 0;
            return [x.vertex.x + (x.miterDirection?.x || 0) * off, x.vertex.y + (x.miterDirection?.y || 0) * off];
          });
          polyline(st, m, p, { closed: !!(e.flags & 2) });
        }
        break;
      }
      case 'WIPEOUT': {
        const p = imageOutline(e);
        if (p) fill(st, p.flatMap((q, i) => [i ? L : M, ...apply(m, q[0], q[1])]).concat(Z), { pass: PASS.WIPEOUT, color: -1 });
        break;
      }
      case 'IMAGE':
      case 'OLE2FRAME': {
        const p = e.type === 'IMAGE' ? imageOutline(e) : e.upperLeft && e.lowerRight ? [[e.upperLeft.x, e.upperLeft.y], [e.lowerRight.x, e.upperLeft.y], [e.lowerRight.x, e.lowerRight.y], [e.upperLeft.x, e.lowerRight.y]] : null;
        if (p) polyline(st, m, p, { closed: true });
        warn('embedded picture(s) shown as an outline only');
        break;
      }
      case 'XLINE':
      case 'RAY': {
        const o = e.firstPoint || e.point || e.basePoint || e.startPoint;
        const d = e.unitDirection || e.direction || e.vector;
        if (pt(o) && pt(d)) {
          const a = apply(m, o.x, o.y), b = apply(m, o.x + d.x, o.y + d.y);
          sink.infinite.push({ st, a, d: [b[0] - a[0], b[1] - a[1]], ray: e.type === 'RAY' });
        }
        break;
      }
      case '3DSOLID':
      case 'REGION':
      case 'SURFACE':
      case 'BODY':
        warn('3D solid / region object(s) are not shown');
        break;
      case 'VIEWPORT':
      case 'SEQEND':
        break;
      default:
        warn(`“${e.type}” object(s) are not supported`);
    }
  };

  function imageOutline(e) {
    const o = e.position || e.insertionPoint, u = e.uPixel || e.uVector, v = e.vPixel || e.vVector, size = e.imageSize;
    if (!pt(o) || !pt(u) || !pt(v)) return null;
    let clip = e.clippingBoundaryPath || e.clipBoundary || [];
    // The library reads these 2D vertices with a 3D stride; re-pair the numbers.
    if (clip.length && clip[0].z !== undefined) {
      const flat = clip.flatMap((p) => [p.x, p.y, p.z]);
      clip = clip.map((_, i) => ({ x: flat[i * 2], y: flat[i * 2 + 1] }));
    }
    const w = size?.x || 1, h = size?.y || 1;
    let pts = clip.length > 2 ? clip.map((p) => [p.x, p.y]) : clip.length === 2 ? [[clip[0].x, clip[0].y], [clip[1].x, clip[0].y], [clip[1].x, clip[1].y], [clip[0].x, clip[1].y]] : null;
    if (!pts) pts = [[-0.5, -0.5], [w - 0.5, -0.5], [w - 0.5, h - 0.5], [-0.5, h - 0.5]];
    // clip coordinates are in pixels, origin at the centre of the first pixel, y downwards
    return pts.map(([px, py]) => {
      const a = px + 0.5, b = h - (py + 0.5);
      return [o.x + u.x * a + v.x * b, o.y + u.y * a + v.y * b];
    });
  }

  // ---- top level -------------------------------------------------------------
  const spaces = db.tables.BLOCK_RECORD.entries;
  let space = spaces.find((b) => upper(b.name) === '*MODEL_SPACE');
  let paper = false;
  if (!space?.entities.length) {
    const alt = spaces
      .filter((b) => upper(b.name).startsWith('*PAPER_SPACE'))
      .sort((a, b) => b.entities.length - a.entities.length)[0];
    if (alt?.entities.some((e) => e.type !== 'VIEWPORT')) (space = alt), (paper = true);
  }
  const top = space?.entities || [];
  top.forEach((e, i) => {
    if (i % 2000 === 0) onProgress(i / top.length);
    draw(e, IDENTITY, null, 0, new Set());
  });
  if (budget <= 0) warn('very large drawing: some objects were left out to save memory');

  return finish({ layers, ...top_, batches: [...top_.batches.values()], warnings, paper, units: db.header.INSUNITS || 0 });
}

// ---- post-processing: extents, re-centring, spatial chunks ---------------------
function cmdBounds(c) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  };
  for (let i = 0; i < c.length; ) {
    const k = c[i];
    if (k === M || k === L) add(c[i + 1], c[i + 2]), (i += 3);
    else if (k === A) {
      for (const r of tessellate(c.slice(i, i + 9), Math.PI / 8)) for (const p of r) add(p[0], p[1]);
      i += 9;
    } else i += 1;
  }
  return [x0, y0, x1, y1];
}

function textBounds(t) {
  const n = t.lines.length;
  const longest = Math.max(...t.lines.map((l) => l.text.length));
  let w = t.fit || longest * 0.95;
  if (t.wrap && w > t.wrap) w = t.wrap;
  const rows = t.wrap ? Math.max(n, Math.ceil((longest * 0.95) / t.wrap) + n - 1) : n;
  const h = rows * (t.spacing || 1.4) + 0.6;
  let x0 = 0, y0 = -0.4, y1 = 1.2;
  if (t.attach) {
    x0 = -w * (((t.attach - 1) % 3) / 2);
    const row = Math.floor((t.attach - 1) / 3);
    y1 = (h * row) / 2 + 0.3;
    y0 = y1 - h - 0.3;
  } else {
    if (t.align === 'center') x0 = -w / 2;
    else if (t.align === 'right') x0 = -w;
    if (t.base === 'middle') (y0 = -0.9), (y1 = 0.9);
    else if (t.base === 'top') (y0 = -1.4), (y1 = 0.2);
  }
  const c = [[x0, y0], [x0 + w, y0], [x0 + w, y1], [x0, y1]].map((p) => apply(t.m, p[0], p[1]));
  return [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))];
}

const union = (a, b) => {
  if (b[0] < a[0]) a[0] = b[0];
  if (b[1] < a[1]) a[1] = b[1];
  if (b[2] > a[2]) a[2] = b[2];
  if (b[3] > a[3]) a[3] = b[3];
  return a;
};
const empty = () => [Infinity, Infinity, -Infinity, -Infinity];

/** Shift all coordinates so the drawing sits near 0,0 (canvas uses 32-bit floats). */
function shift(c, ox, oy) {
  const out = Float32Array.from(c);
  for (let i = 0; i < out.length; ) {
    const k = out[i];
    if (k === M || k === L || k === A) (out[i + 1] -= ox), (out[i + 2] -= oy);
    i += k === A ? 9 : k === Z ? 1 : 3;
  }
  return out;
}

/** Extents of the drawing, ignoring stray objects parked very far from everything else. */
export function robustExtents(boxes) {
  const all = empty();
  for (const b of boxes) union(all, b);
  if (boxes.length < 20) return all;
  const q = (k, f) => {
    const v = boxes.map((b) => (b[k] + b[k + 2]) / 2).sort((a, b) => a - b);
    return v[Math.floor((v.length - 1) * f)];
  };
  const core = [q(0, 0.02), q(1, 0.02), q(0, 0.98), q(1, 0.98)];
  const span = Math.max(core[2] - core[0], core[3] - core[1]);
  if (!(span > 0)) return all;
  const pad = span * 1.5;
  const near = empty();
  let kept = 0;
  for (const b of boxes) {
    const x = (b[0] + b[2]) / 2, y = (b[1] + b[3]) / 2;
    if (x >= core[0] - pad && x <= core[2] + pad && y >= core[1] - pad && y <= core[3] + pad && Math.max(b[2] - b[0], b[3] - b[1]) <= span * 4) union(near, b), kept++;
  }
  const size = (e) => Math.max(e[2] - e[0], e[3] - e[1]);
  return kept > boxes.length * 0.9 && size(all) > size(near) * 2.5 ? near : all;
}

/** Group path items into spatial chunks so zoomed-in redraws can skip most of the drawing. */
function pack(list, ox, oy, cell) {
  const batches = [];
  for (const b of list) {
    const chunks = new Map();
    b.items.forEach((c, i) => {
      const box = b.boxes[i];
      if (!box.every(Number.isFinite)) return;
      const big = box[2] - box[0] > cell || box[3] - box[1] > cell;
      const key = big ? 'big' : `${Math.floor((box[0] - ox) / cell)},${Math.floor((box[1] - oy) / cell)}`;
      let ch = chunks.get(key);
      if (!ch || ch.data.length > 6000) {
        if (ch) chunks.set(`${key}#${chunks.size}`, ch);
        chunks.set(key, (ch = { data: [], box: empty() }));
      }
      for (let k = 0; k < c.length; k++) ch.data.push(c[k]);
      union(ch.box, box);
    });
    batches.push({
      pass: b.pass, layer: b.layer, gate: b.gate, color: b.color, width: b.width, dash: b.dash,
      chunks: [...chunks.values()].map((c) => ({ data: shift(c.data, ox, oy), box: [c.box[0] - ox, c.box[1] - oy, c.box[2] - ox, c.box[3] - oy] })),
    });
    b.items = b.boxes = null;
  }
  return batches.sort((a, b) => a.pass - b.pass);
}

/** Computes item boxes for one sink and appends them to `out`. */
function measureItems(s, out) {
  for (const b of s.batches.values()) {
    b.boxes = b.items.map(cmdBounds);
    for (const box of b.boxes) out.push(box);
  }
  for (const f of s.fills) out.push((f.box = cmdBounds(f.cmds)));
  for (const t of s.texts) out.push((t.box = textBounds(t)));
  for (const d of s.dots) out.push([d.x, d.y, d.x, d.y]);
}

const corners = (m, b) => {
  const c = [apply(m, b[0], b[1]), apply(m, b[2], b[1]), apply(m, b[2], b[3]), apply(m, b[0], b[3])];
  return [Math.min(...c.map((p) => p[0])), Math.min(...c.map((p) => p[1])), Math.max(...c.map((p) => p[0])), Math.max(...c.map((p) => p[1]))];
};

const packFill = (f, ox, oy) => ({ pass: f.pass, layer: f.layer, gate: f.gate, color: f.color, alpha: f.alpha, data: shift(f.cmds, ox, oy), box: [f.box[0] - ox, f.box[1] - oy, f.box[2] - ox, f.box[3] - oy] });

function finish(s) {
  // Unroll the tree of shared blocks into one flat list of placements.
  const defList = [], placed = [];
  const ownBox = (def) => {
    if (!def.box) {
      const own = [];
      measureItems(def, own);
      def.box = own.filter((b) => b.every(Number.isFinite)).reduce(union, empty());
    }
    return def.box;
  };
  const contentBox = (def) =>
    (def.content ??= def.insts.reduce((box, c) => {
      const inner = contentBox(c.def);
      return inner[2] >= inner[0] ? union(box, corners(c.m, inner)) : box;
    }, [...ownBox(def)]));
  const missed = new Set();
  const usable = (inst) => {
    if (!inst.clip) return false;
    const a = contentBox(inst.def);
    const b = [0, 0, 0, 0];
    b[0] = Math.min(...inst.clip.map((q) => q[0]));
    b[1] = Math.min(...inst.clip.map((q) => q[1]));
    b[2] = Math.max(...inst.clip.map((q) => q[0]));
    b[3] = Math.max(...inst.clip.map((q) => q[1]));
    const overlaps = b[0] <= a[2] && b[2] >= a[0] && b[1] <= a[3] && b[3] >= a[1];
    if (!overlaps) missed.add(inst);
    return overlaps;
  };
  const place = (def, m, clips) => {
    if (placed.length >= 2e5) return;
    if (def.index === undefined) {
      def.index = defList.length;
      defList.push(def);
      ownBox(def);
    }
    if (def.box[2] >= def.box[0]) {
      // only what is inside the clip boundaries counts towards the extents
      const box = (clips || []).reduce((b, ring) => {
        const xs = ring.map((q) => q[0]), ys = ring.map((q) => q[1]);
        return [Math.max(b[0], Math.min(...xs)), Math.max(b[1], Math.min(...ys)), Math.min(b[2], Math.max(...xs)), Math.min(b[3], Math.max(...ys))];
      }, corners(m, def.box));
      if (box[2] >= box[0] && box[3] >= box[1]) placed.push({ def: def.index, m, box, clips });
    }
    for (const child of def.insts) descend(child, mul(m, child.m), clips);
  };
  const descend = (inst, m, clips) => place(inst.def, m, usable(inst) ? [...(clips || []), inst.clip.map(([x, y]) => apply(m, x, y))] : clips);
  for (const inst of s.insts) descend(inst, inst.m);
  if (missed.size) s.warnings.set('clipped block(s) shown in full because the boundary could not be placed', missed.size);

  const sink = { ...s, batches: new Map(s.batches.map((b, i) => [i, b])) };
  const itemBoxes = [];
  measureItems(sink, itemBoxes);
  for (const p of placed) itemBoxes.push(p.box);
  const good = itemBoxes.filter((b) => b.every(Number.isFinite));
  let extents = good.length ? robustExtents(good) : [0, 0, 100, 100];

  // construction lines: long enough to cross the whole drawing, not counted in the extents
  const diag = Math.hypot(extents[2] - extents[0], extents[3] - extents[1]) || 100;
  const cx = (extents[0] + extents[2]) / 2, cy = (extents[1] + extents[3]) / 2;
  const extra = new Map();
  for (const { st, a, d, ray } of s.infinite) {
    const l = Math.hypot(d[0], d[1]);
    if (!l) continue;
    const reach = diag * 3 + Math.hypot(a[0] - cx, a[1] - cy);
    const ux = (d[0] / l) * reach, uy = (d[1] / l) * reach;
    const key = `${st.layer}|${st.color}`;
    let b = extra.get(key);
    if (!b) extra.set(key, (b = { pass: PASS.STROKE, layer: st.layer, gate: st.gate, color: st.color, width: 0, dash: null, items: [], boxes: [] }));
    const c = [M, ray ? a[0] : a[0] - ux, ray ? a[1] : a[1] - uy, L, a[0] + ux, a[1] + uy];
    b.items.push(c);
    b.boxes.push(cmdBounds(c));
    s.layers[st.layer].count++;
  }
  s.batches.push(...extra.values());

  const ox = cx, oy = cy;
  const size = Math.max(extents[2] - extents[0], extents[3] - extents[1]) || 1;
  const local = (b) => [b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy];
  const moved = (m) => [m[0], m[1], m[2], m[3], m[4] - ox, m[5] - oy];

  // shared blocks stay in their own coordinates
  const defs = defList.map((d) => ({
    batches: pack(d.batches.values(), 0, 0, Infinity),
    fills: d.fills.map((f) => packFill(f, 0, 0)),
    texts: d.texts,
    dots: d.dots,
    snaps: Float32Array.from(d.snaps),
  }));
  const snaps = Float64Array.from(s.snaps);
  for (let i = 0; i < snaps.length; i += 4) (snaps[i] -= ox), (snaps[i + 1] -= oy);

  return {
    layers: s.layers,
    batches: pack(s.batches, ox, oy, size / 6),
    fills: s.fills.map((f) => packFill(f, ox, oy)),
    texts: s.texts.map((t) => ({ ...t, m: moved(t.m), box: local(t.box) })),
    dots: s.dots.map((d) => ({ ...d, x: d.x - ox, y: d.y - oy })),
    snaps,
    defs,
    insts: placed.map((p) => ({ def: p.def, m: moved(p.m), box: local(p.box), clips: p.clips?.map((ring) => ring.map(([x, y]) => [x - ox, y - oy])) })),
    origin: [ox, oy],
    extents: local(extents),
    units: s.units,
    paper: s.paper,
    warnings: [...s.warnings].map(([what, n]) => (what.startsWith('external') || what.startsWith('very') ? what : `${n} ${what}`)),
  };
}
