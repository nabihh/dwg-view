// 2D affine matrices [a, b, c, d, e, f]:  x' = a*x + c*y + e,  y' = b*x + d*y + f
export const IDENTITY = [1, 0, 0, 1, 0, 0];

export const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

export const translate = (x, y) => [1, 0, 0, 1, x, y];
export const rotate = (a) => [Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0];
export const scale = (x, y) => [x, 0, 0, y, 0, 0];
export const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const num = (v, d = 0) => (Number.isFinite(v) ? v : d);

/** Object coordinate system of an entity with extrusion `n` (AutoCAD arbitrary axis algorithm), projected to XY. */
export function ocs(n, elevation = 0) {
  if (!n) return IDENTITY;
  const x = num(n.x), y = num(n.y), z = num(n.z, 1);
  const len = Math.hypot(x, y, z);
  if (!len || (Math.abs(x / len) < 1e-9 && Math.abs(y / len) < 1e-9 && z > 0)) return IDENTITY;
  const N = [x / len, y / len, z / len];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const W = Math.abs(N[0]) < 1 / 64 && Math.abs(N[1]) < 1 / 64 ? [0, 1, 0] : [0, 0, 1];
  let ax = cross(W, N);
  const al = Math.hypot(...ax);
  ax = ax.map((v) => v / al);
  const ay = cross(N, ax);
  return [ax[0], ax[1], ay[0], ay[1], N[0] * num(elevation), N[1] * num(elevation)];
}

// Path command codes. A path is a flat number array.
export const M = 0; // M x y
export const L = 1; // L x y
export const A = 2; // A cx cy rx ry rotation start end anticlockwise
export const Z = 3;

const TAU = Math.PI * 2;

/** Positive sweep in (0, 2π] going counter-clockwise from a0 to a1. */
export function sweep(a0, a1) {
  let s = (a1 - a0) % TAU;
  if (s <= 1e-10) s += TAU;
  return s;
}

/**
 * Append the image under `m` of an elliptical arc  P(t) = c + u cos t + v sin t,
 * t going from t0 by `dt` (signed). The result stays an exact ellipse.
 */
export function arcPath(out, m, cx, cy, ux, uy, vx, vy, t0, dt, startCmd = M) {
  const [ccx, ccy] = apply(m, cx, cy);
  const Ux = m[0] * ux + m[2] * uy, Uy = m[1] * ux + m[3] * uy;
  const Vx = m[0] * vx + m[2] * vy, Vy = m[1] * vx + m[3] * vy;
  // principal axes
  const phi = 0.5 * Math.atan2(2 * (Ux * Vx + Uy * Vy), Ux * Ux + Uy * Uy - Vx * Vx - Vy * Vy);
  const ax = Ux * Math.cos(phi) + Vx * Math.sin(phi), ay = Uy * Math.cos(phi) + Vy * Math.sin(phi);
  const bx = -Ux * Math.sin(phi) + Vx * Math.cos(phi), by = -Uy * Math.sin(phi) + Vy * Math.cos(phi);
  const rx = Math.hypot(ax, ay), ry = Math.hypot(bx, by);
  if (!(rx > 0) && !(ry > 0)) return null;
  const rot = Math.atan2(ay, ax);
  const flip = ax * by - ay * bx < 0 ? -1 : 1;
  const s0 = flip * (t0 - phi);
  const ds = flip * dt;
  const pt = (s) => [
    ccx + rx * Math.cos(s) * Math.cos(rot) - ry * Math.sin(s) * Math.sin(rot),
    ccy + rx * Math.cos(s) * Math.sin(rot) + ry * Math.sin(s) * Math.cos(rot),
  ];
  const p0 = pt(s0), p1 = pt(s0 + ds);
  if (startCmd !== null) out.push(startCmd, p0[0], p0[1]);
  out.push(A, ccx, ccy, rx, ry, rot, s0, s0 + ds, ds < 0 ? 1 : 0);
  return { start: p0, end: p1, center: [ccx, ccy] };
}

/** Segment from p0 to p1 with an AutoCAD bulge (tan of a quarter of the included angle). */
export function bulgeTo(out, m, x0, y0, x1, y1, bulge) {
  const chord = Math.hypot(x1 - x0, y1 - y0);
  if (!bulge || !Number.isFinite(bulge) || chord < 1e-12 || Math.abs(bulge) < 1e-6) {
    const p = apply(m, x1, y1);
    out.push(L, p[0], p[1]);
    return;
  }
  const theta = 4 * Math.atan(bulge);
  const k = (1 - bulge * bulge) / (4 * bulge);
  const cx = (x0 + x1) / 2 - (y1 - y0) * k;
  const cy = (y0 + y1) / 2 + (x1 - x0) * k;
  const r = Math.hypot(x0 - cx, y0 - cy);
  arcPath(out, m, cx, cy, r, 0, 0, r, Math.atan2(y0 - cy, x0 - cx), theta, null);
}

/** Points along a path, for bounding boxes and hatch clipping. Returns an array of rings [[x,y],...]. */
export function tessellate(cmds, step = Math.PI / 36) {
  const rings = [];
  let ring = null;
  for (let i = 0; i < cmds.length; ) {
    const c = cmds[i];
    if (c === M) {
      ring = [[cmds[i + 1], cmds[i + 2]]];
      rings.push(ring);
      i += 3;
    } else if (c === L) {
      if (!ring) rings.push((ring = []));
      ring.push([cmds[i + 1], cmds[i + 2]]);
      i += 3;
    } else if (c === A) {
      const [cx, cy, rx, ry, rot, a0, a1] = cmds.slice(i + 1, i + 8);
      const n = Math.max(2, Math.ceil(Math.abs(a1 - a0) / step));
      if (!ring) rings.push((ring = []));
      const cr = Math.cos(rot), sr = Math.sin(rot);
      for (let k = 0; k <= n; k++) {
        const t = a0 + ((a1 - a0) * k) / n;
        const x = rx * Math.cos(t), y = ry * Math.sin(t);
        ring.push([cx + x * cr - y * sr, cy + x * sr + y * cr]);
      }
      i += 9;
    } else {
      if (ring && ring.length) ring.push(ring[0]);
      i += 1;
    }
  }
  return rings;
}

/** B-spline (optionally rational) sampled into points. */
export function bspline(degree, knots, ctrl, weights, perSpan = 16) {
  const n = ctrl.length;
  const p = Math.max(1, Math.min(degree || 3, n - 1));
  if (n < 2) return ctrl.map((c) => [c.x, c.y]);
  let U = knots && knots.length === n + p + 1 ? knots : null;
  if (!U) {
    U = [];
    for (let i = 0; i < n + p + 1; i++) U.push(Math.min(Math.max(i - p, 0), n - p));
  }
  const out = [];
  const evaluate = (span, t) => {
    const d = [];
    for (let j = 0; j <= p; j++) {
      const c = ctrl[span - p + j];
      const w = (weights && weights.length === n ? weights[span - p + j] : c.weight) || 1;
      d.push([c.x * w, c.y * w, w]);
    }
    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = span - p + j;
        const den = U[i + p - r + 1] - U[i];
        const a = den ? (t - U[i]) / den : 0;
        for (let k = 0; k < 3; k++) d[j][k] = (1 - a) * d[j - 1][k] + a * d[j][k];
      }
    }
    return [d[p][0] / d[p][2], d[p][1] / d[p][2]];
  };
  const samples = Math.max(4, Math.min(perSpan, Math.ceil(4000 / n)));
  for (let span = p; span < n; span++) {
    const t0 = U[span], t1 = U[span + 1];
    if (!(t1 > t0)) continue;
    for (let s = out.length ? 1 : 0; s <= samples; s++) out.push(evaluate(span, t0 + ((t1 - t0) * s) / samples));
  }
  return out;
}

/** Smooth curve through fit points (Catmull-Rom), for splines that only store those. */
export function throughPoints(pts, closed) {
  if (pts.length < 3) return pts.map((p) => [p.x, p.y]);
  const out = [[pts[0].x, pts[0].y]];
  const at = (i) => (closed ? pts[(i + pts.length) % pts.length] : pts[Math.max(0, Math.min(pts.length - 1, i))]);
  const last = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < last; i++) {
    const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2);
    for (let s = 1; s <= 12; s++) {
      const t = s / 12, t2 = t * t, t3 = t2 * t;
      const f = (k) =>
        0.5 * (2 * p1[k] + (p2[k] - p0[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (3 * p1[k] - p0[k] - 3 * p2[k] + p3[k]) * t3);
      out.push([f('x'), f('y')]);
    }
  }
  return out;
}

/** Point in polygon (even-odd). */
export function inside([x, y], ring) {
  let odd = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[i], [bx, by] = ring[j];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) odd = !odd;
  }
  return odd;
}
