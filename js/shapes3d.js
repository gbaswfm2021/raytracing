// Exact faces for concentrator and design shapes: aspheric caps, surfaces of revolution from a profile (cones, rings,
// cylinders; also Fresnel lenses), curved mirrors and compound parabolic concentrators (CPCs).
// Face interface as in trace3d.js, in object-local coordinates:
//   hit(p, d) -> [{ t, n (outward unit normal), uv }], extent = [u0, u1, v0, v1] or null, tess() -> triangles of { p, n }.

const T_MIN = 1e-7;                                   // mm, same self-intersection guard as trace3d.js
const SEGMENTS = 64;
const unit = ([x, y, z]) => { const l = Math.sqrt(x * x + y * y + z * z) || 1; return [x / l, y / l, z / l]; };

/** Real roots of A t² + B t + C = 0 (numerically stable form). */
function quadratic(A, B, C) {
  if (Math.abs(A) < 1e-300) return B !== 0 ? [-C / B] : [];
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const q = -0.5 * (B + (B >= 0 ? 1 : -1) * Math.sqrt(disc));
  return q === 0 ? [0] : [q / A, C / q];
}

/** Root of f in [a, b] where f changes sign (bisection with secant steps). */
function bracketed(f, a, b, fa, fb) {
  for (let i = 0; i < 200 && b - a > 1e-15 * (1 + Math.abs(a) + Math.abs(b)); i++) {
    let m = i % 3 === 2 ? (a + b) / 2 : a - fa * (b - a) / (fb - fa);
    if (!(m > a && m < b)) m = (a + b) / 2;
    const fm = f(m);
    if (fm === 0) return m;
    if ((fm < 0) === (fa < 0)) { a = m; fa = fm; } else { b = m; fb = fm; }
  }
  return Math.abs(fa) < Math.abs(fb) ? a : b;
}

/** All real roots in [lo, hi] of c[0] + c[1] t + … : between neighbouring roots of the derivative there is at most one. */
export function polynomialRoots(c, lo, hi) {
  let n = c.length - 1;
  while (n > 0 && c[n] === 0) n--;
  if (n < 1) return [];
  const f = t => { let v = c[n]; for (let i = n - 1; i >= 0; i--) v = v * t + c[i]; return v; };
  if (n <= 2) return (n === 1 ? [-c[0] / c[1]] : quadratic(c[2], c[1], c[0])).filter(t => t >= lo && t <= hi);
  const turning = polynomialRoots(c.slice(1, n + 1).map((v, i) => v * (i + 1)), lo, hi).sort((a, b) => a - b);
  const edges = [lo, ...turning, hi], out = [];
  for (let i = 1; i < edges.length; i++) {
    const a = edges[i - 1], b = edges[i], fa = f(a), fb = f(b);
    if (fa === 0) out.push(a); else if ((fa < 0) !== (fb < 0) && fb !== 0) out.push(bracketed(f, a, b, fa, fb));
  }
  if (f(hi) === 0) out.push(hi);
  return out;
}

/** Part of the ray inside r ≤ rMax and z0 ≤ z ≤ z1, as [t0, t1], or null. */
function clip(p, d, rMax, z0, z1) {
  let a = T_MIN, b = Infinity;
  if (d[2] === 0) { if (p[2] < z0 || p[2] > z1) return null; } else {
    const t0 = (z0 - p[2]) / d[2], t1 = (z1 - p[2]) / d[2];
    a = Math.max(a, Math.min(t0, t1)); b = Math.min(b, Math.max(t0, t1));
  }
  const A = d[0] * d[0] + d[1] * d[1], C = p[0] * p[0] + p[1] * p[1] - rMax * rMax;
  if (A === 0) { if (C > 0) return null; } else {
    const B = p[0] * d[0] + p[1] * d[1], disc = B * B - A * C;
    if (disc < 0) return null;
    const s = Math.sqrt(disc);
    a = Math.max(a, (-B - s) / A); b = Math.min(b, (-B + s) / A);
  }
  return b > a && b < Infinity ? [a, b] : null;
}

const ringTess = (rings, at) => {
  const tris = [];
  for (let i = 0; i < rings; i++) for (let j = 0; j < SEGMENTS; j++) {
    const f0 = 2 * Math.PI * j / SEGMENTS, f1 = 2 * Math.PI * (j + 1) / SEGMENTS;
    const a = at(i / rings, f0), b = at((i + 1) / rings, f0), c = at((i + 1) / rings, f1), d = at(i / rings, f1);
    tris.push([a, b, c], [a, c, d]);
  }
  return tris;
};

// ---- aspheric cap ---------------------------------------------------------------------------------------
/** Sag of conic + even polynomial: conic(c, k) + A4 r⁴ + A6 r⁶ + … */
export function aspheric(c, k, coefficients) {
  const sag = r2 => {
    const q = 1 - (1 + k) * c * c * r2;
    let poly = 0;
    for (let i = coefficients.length - 1; i >= 0; i--) poly = (poly + coefficients[i]) * r2;
    return q < 0 ? NaN : c * r2 / (1 + Math.sqrt(q)) + poly * r2;
  };
  const slopeOverR = r2 => {                                                   // (dz/dr)/r
    let poly = 0;
    for (let i = coefficients.length - 1; i >= 0; i--) poly = poly * r2 + (2 * i + 4) * coefficients[i];
    return c / Math.sqrt(1 - (1 + k) * c * c * r2) + poly * r2;
  };
  return { sag, slopeOverR };
}

/** Aspheric cap at z0; sign +1: outward normal towards −z (a front face), −1: towards +z. */
export function asphericCap(name, z0, c, k, coefficients, rMax, sign) {
  const { sag, slopeOverR } = aspheric(c, k, coefficients);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i <= 400; i++) { const z = z0 + sag((rMax * i / 400) ** 2); if (!Number.isFinite(z)) return null; lo = Math.min(lo, z); hi = Math.max(hi, z); }
  const margin = 1e-6 + 0.01 * (hi - lo), normal = (x, y) => { const s = slopeOverR(x * x + y * y); return unit([sign * s * x, sign * s * y, -sign]); };
  return {
    name, extent: [-rMax, rMax, -rMax, rMax], zRange: [lo, hi],
    hit(p, d) {
      const span = clip(p, d, rMax, lo - margin, hi + margin);
      if (!span) return [];
      const f = t => { const x = p[0] + t * d[0], y = p[1] + t * d[1]; return p[2] + t * d[2] - z0 - sag(Math.min(x * x + y * y, rMax * rMax)); };
      const out = [], steps = 48;
      let a = span[0], fa = f(a);
      for (let i = 1; i <= steps; i++) {
        const b = span[0] + (span[1] - span[0]) * i / steps, fb = f(b);
        if ((fa < 0) !== (fb < 0)) {
          const t = bracketed(f, a, b, fa, fb), x = p[0] + t * d[0], y = p[1] + t * d[1];
          if (t > T_MIN) out.push({ t, n: normal(x, y), uv: [x, y] });
        }
        a = b; fa = fb;
      }
      return out;
    },
    tess: () => ringTess(16, (f, phi) => { const x = f * rMax * Math.cos(phi), y = f * rMax * Math.sin(phi); return { p: [x, y, z0 + sag(x * x + y * y)], n: normal(x, y) }; }),
  };
}

// ---- surfaces of revolution -----------------------------------------------------------------------------
/** One straight piece of a profile, (z0, r0) → (z1, r1), turned about z. Walking the profile, the outside is on the left in (z, r). */
function coneSegment([z0, r0], [z1, r1]) {
  const dz = z1 - z0, dr = r1 - r0, l = Math.hypot(dz, dr), nz = -dr / l, nr = dz / l, flat = Math.abs(dz) < 1e-12 * l;
  const [zLo, zHi] = z0 < z1 ? [z0, z1] : [z1, z0], [rLo, rHi] = r0 < r1 ? [r0, r1] : [r1, r0];
  const slope = flat ? 0 : dr / dz, eps = 1e-11 * (1 + rHi + Math.abs(zHi));
  return {
    hit(p, d, out) {
      if (flat) {
        if (d[2] === 0) return;
        const t = (z0 - p[2]) / d[2];
        if (t <= T_MIN) return;
        const x = p[0] + t * d[0], y = p[1] + t * d[1], r = Math.hypot(x, y);
        if (r >= rLo - eps && r <= rHi + eps) out.push({ t, n: [0, 0, nz], uv: [x, y] });
        return;
      }
      const g = r0 + slope * (p[2] - z0), h = slope * d[2];
      for (const t of quadratic(d[0] * d[0] + d[1] * d[1] - h * h, 2 * (p[0] * d[0] + p[1] * d[1] - g * h), p[0] * p[0] + p[1] * p[1] - g * g)) {
        if (t <= T_MIN) continue;
        const z = p[2] + t * d[2];
        if (z < zLo - eps || z > zHi + eps || g + h * t < 0) continue;
        const x = p[0] + t * d[0], y = p[1] + t * d[1], r = Math.hypot(x, y) || 1;
        out.push({ t, n: [nr * x / r, nr * y / r, nz], uv: [x, y] });
      }
    },
    tess: () => ringTess(1, (f, phi) => { const r = r0 + f * dr, c = Math.cos(phi), s = Math.sin(phi); return { p: [r * c, r * s, z0 + f * dz], n: [nr * c, nr * s, nz] }; }),
    cylinder: Math.abs(dr) < 1e-12 * l, rLo, rHi, zLo, zHi,
  };
}

/** Faces from a profile; nameOf(i) gives the face name of piece i (pieces with the same name form one face). */
export function revolvedFaces(points, nameOf) {
  const groups = new Map();
  for (let i = 1; i < points.length; i++) {
    if (Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]) < 1e-12) continue;
    const name = nameOf(i - 1);
    groups.set(name, [...(groups.get(name) || []), coneSegment(points[i - 1], points[i])]);
  }
  return [...groups].map(([name, pieces]) => {
    const r = Math.max(...pieces.map(s => s.rHi)), low = Math.min(...pieces.map(s => s.zLo)), high = Math.max(...pieces.map(s => s.zHi)), pad = 1e-6 * (1 + r + Math.abs(low) + Math.abs(high));
    return { name, extent: pieces.every(s => s.cylinder) ? null : [-r, r, -r, r],
      hit(p, d) {
        const out = [];
        if (pieces.length < 4) { for (const s of pieces) s.hit(p, d, out); return out; }
        // Many grooves: only try those at radii the ray passes while it is between the lowest and highest z.
        const span = clip(p, d, r + pad, low - pad, high + pad);
        if (!span) return out;
        const x = t => p[0] + t * d[0], y = t => p[1] + t * d[1], radiusAt = t => Math.hypot(x(t), y(t)), A = d[0] * d[0] + d[1] * d[1];
        const closest = A > 0 ? Math.max(span[0], Math.min(span[1], -(p[0] * d[0] + p[1] * d[1]) / A)) : span[0];
        const from = radiusAt(closest) - pad, to = Math.max(radiusAt(span[0]), radiusAt(span[1])) + pad;
        for (const s of pieces) if (s.rHi >= from && s.rLo <= to) s.hit(p, d, out);
        return out;
      },
      tess: () => pieces.flatMap(s => s.tess()) };
  });
}

/**
 * Profile of a Fresnel lens: flat front at z = 0, grooves on the back. Each facet sends a ray that enters along the axis
 * to the focus, `focal` behind the groove plane, exactly (at its middle, for index n): tan α = sin β / (n − cos β).
 */
export function fresnelProfile({ radius, focal, pitch, base, n }) {
  const grooves = Math.max(1, Math.round(radius / pitch)), step = radius / grooves;
  const points = [[0, 0], [0, radius], [base, radius]], names = ["flat", "edge"];
  for (let i = grooves - 1; i >= 0; i--) {
    const inner = i * step, beta = Math.atan2(inner + step / 2, focal), depth = step * Math.sin(beta) / (n - Math.cos(beta));
    points.push([base + depth, inner]); names.push("facets");
    if (i > 0) { points.push([base, inner]); names.push("steps"); }
  }
  return { points, names, depth: Math.max(...points.map(p => p[0])) - base, grooves };
}

// ---- compound parabolic concentrator --------------------------------------------------------------------
/**
 * CPC meridian with exit half-width a and acceptance half-angle θ (Welford & Winston). With x the distance from the axis
 * and h the height above the exit: G = (x c + h s)² + 2a(1+s)² x − 2a c(2+s) h − a²(1+s)(3+s) = 0, s = sin θ, c = cos θ.
 */
export function cpcMeridian(a, thetaDeg) {
  const s = Math.sin(thetaDeg * Math.PI / 180), c = Math.cos(thetaDeg * Math.PI / 180);
  const k1 = 2 * a * (1 + s) ** 2, k2 = -2 * a * c * (2 + s), k3 = -a * a * (1 + s) * (3 + s);
  return { s, c, k1, k2, k3, fullLength: (a + a / s) * c / s, entranceHalfWidth: a / s,
    width(h) { return Math.max(...quadratic(c * c, 2 * h * s * c + k1, h * h * s * s + k2 * h + k3)); },
    gradient(x, h) { const m = x * c + h * s; return [2 * c * m + k1, 2 * s * m + k2]; } };
}

/** Flat wall (extruded along y) of a trough or square CPC, on the side `sigma` of local axis `axis` (0 = x, 1 = y). */
function cpcWall(name, m, length, axis, sigma, halfAcross) {
  const other = 1 - axis, at = (x, across, h) => {
    const [gx, gh] = m.gradient(x, h), p = [0, 0, length - h], n = [0, 0, -gh];
    p[axis] = sigma * x; p[other] = across; n[axis] = sigma * gx;
    return { p, n: unit(n) };
  };
  return {
    name, extent: [-halfAcross(length), halfAcross(length), 0, length],
    hit(p, d) {
      const x0 = sigma * p[axis], dx = sigma * d[axis], h0 = length - p[2], dh = -d[2];
      const u0 = x0 * m.c + h0 * m.s, du = dx * m.c + dh * m.s, out = [];
      for (const t of quadratic(du * du, 2 * u0 * du + m.k1 * dx + m.k2 * dh, u0 * u0 + m.k1 * x0 + m.k2 * h0 + m.k3)) {
        if (t <= T_MIN) continue;
        const x = x0 + t * dx, h = h0 + t * dh, across = p[other] + t * d[other];
        if (!(x > 0) || h < -1e-11 * length || h > length * (1 + 1e-11) || Math.abs(across) > halfAcross(h) * (1 + 1e-11)) continue;
        out.push({ t, n: at(x, across, h).n, uv: [across, length - h] });
      }
      return out;
    },
    tess() {
      const tris = [], steps = 24, P = (i, side) => { const h = length * i / steps; return at(m.width(h), side * halfAcross(h), h); };
      for (let i = 0; i < steps; i++) tris.push([P(i, -1), P(i + 1, -1), P(i + 1, 1)], [P(i, -1), P(i + 1, 1), P(i, 1)]);
      return tris;
    },
  };
}

/** Wall of a round CPC: the meridian turned about the axis. With r = √(x² + y²), G = P(t) + Q(t) r = 0 gives P² = Q² r², a quartic. */
function cpcRound(name, m, length) {
  const rMax = m.width(length);
  return {
    name, extent: [-rMax, rMax, -rMax, rMax],
    hit(p, d) {
      const span = clip(p, d, rMax * (1 + 1e-9), -1e-9 * length, length * (1 + 1e-9));
      if (!span) return [];
      const o = [p[0] + span[0] * d[0], p[1] + span[0] * d[1], p[2] + span[0] * d[2]], h0 = length - o[2], dh = -d[2];      // shift the start: better conditioned
      const R = [o[0] * o[0] + o[1] * o[1], 2 * (o[0] * d[0] + o[1] * d[1]), d[0] * d[0] + d[1] * d[1]];
      const P = [m.c * m.c * R[0] + m.s * m.s * h0 * h0 + m.k2 * h0 + m.k3, m.c * m.c * R[1] + 2 * m.s * m.s * h0 * dh + m.k2 * dh, m.c * m.c * R[2] + m.s * m.s * dh * dh];
      const Q = [2 * m.s * m.c * h0 + m.k1, 2 * m.s * m.c * dh];
      const Q2 = [Q[0] * Q[0], 2 * Q[0] * Q[1], Q[1] * Q[1]], poly = [0, 0, 0, 0, 0];
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) poly[i + j] += P[i] * P[j] - Q2[i] * R[j];
      const G = t => P[0] + t * (P[1] + t * P[2]) + (Q[0] + t * Q[1]) * Math.sqrt(Math.max(0, R[0] + t * (R[1] + t * R[2])));
      const size = Math.abs(m.k3) + Math.abs(P[0]), out = [];
      for (let t of polynomialRoots(poly, 0, span[1] - span[0])) {
        if (Math.abs(G(t)) > 1e-6 * size) continue;                                  // root of the squared equation only
        for (let i = 0; i < 3; i++) {                                                // polish on the original equation
          const e = 1e-6, slope = (G(t + e) - G(t - e)) / (2 * e);
          if (slope) t -= G(t) / slope;
        }
        const x = o[0] + t * d[0], y = o[1] + t * d[1], h = h0 + t * dh, r = Math.hypot(x, y);
        if (span[0] + t <= T_MIN || h < -1e-11 * length || h > length * (1 + 1e-11) || !(r > 0)) continue;
        const [gr, gh] = m.gradient(r, h);
        out.push({ t: span[0] + t, n: unit([gr * x / r, gr * y / r, -gh]), uv: [x, y] });
      }
      return out;
    },
    tess: () => ringTess(24, (f, phi) => { const h = length * f, r = m.width(h), [gr, gh] = m.gradient(r, h); return { p: [r * Math.cos(phi), r * Math.sin(phi), length - h], n: unit([gr * Math.cos(phi), gr * Math.sin(phi), -gh]) }; }),
  };
}

/** Rectangle or disk at height z with outward normal ±z. */
function cap(name, z, outward, bound) {
  const round = bound.r !== undefined, hu = round ? bound.r : bound.hu, hv = round ? bound.r : bound.hv, n = [0, 0, outward], at = (x, y) => ({ p: [x, y, z], n });
  return {
    name, extent: [-hu, hu, -hv, hv],
    hit(p, d) {
      if (d[2] === 0) return [];
      const t = (z - p[2]) / d[2], x = p[0] + t * d[0], y = p[1] + t * d[1];
      if (t <= T_MIN || (round ? x * x + y * y > hu * hu * (1 + 1e-11) : Math.abs(x) > hu * (1 + 1e-11) || Math.abs(y) > hv * (1 + 1e-11))) return [];
      return [{ t, n, uv: [x, y] }];
    },
    tess: () => (round ? ringTess(1, (f, phi) => at(f * hu * Math.cos(phi), f * hu * Math.sin(phi))) : [[at(-hu, -hv), at(hu, -hv), at(hu, hv)], [at(-hu, -hv), at(hu, hv), at(-hu, hv)]]),
  };
}

/** End wall of a filled trough: the CPC cross-section at y = ±half. */
function cpcEnd(name, m, length, y0) {
  const n = [0, Math.sign(y0), 0];
  return {
    name, extent: [-m.width(length), m.width(length), 0, length],
    hit(p, d) {
      if (d[1] === 0) return [];
      const t = (y0 - p[1]) / d[1], x = p[0] + t * d[0], h = length - p[2] - t * d[2];
      return t > T_MIN && h >= -1e-11 * length && h <= length * (1 + 1e-11) && Math.abs(x) <= m.width(Math.max(0, Math.min(length, h))) * (1 + 1e-11) ? [{ t, n, uv: [x, length - h] }] : [];
    },
    tess() {
      const tris = [], steps = 24, P = (i, s) => { const h = length * i / steps; return { p: [s * m.width(h), y0, length - h], n }; };
      for (let i = 0; i < steps; i++) tris.push([P(i, -1), P(i + 1, -1), P(i + 1, 1)], [P(i, -1), P(i + 1, 1), P(i, 1)]);
      return tris;
    },
  };
}

/**
 * CPC with its entrance at z = 0 and its exit at z = length, light going towards +z.
 * shape: round (turned), square (two crossed troughs), trough (extruded `across` mm along y). filled: a solid with
 * entrance and exit faces; otherwise only the reflecting walls.
 */
export function cpcGeometry({ shape, exitSize, acceptanceDeg, lengthFraction, across, filled }) {
  const m = cpcMeridian(exitSize / 2, acceptanceDeg), length = m.fullLength * lengthFraction, half = h => m.width(Math.max(0, h));
  const top = m.width(length), a = exitSize / 2;
  let faces;
  if (shape === "round") faces = [cpcRound("wall", m, length)];
  else if (shape === "square") faces = [["left", 0, -1], ["right", 0, 1], ["bottom", 1, -1], ["top", 1, 1]].map(([name, axis, sign]) => cpcWall(name, m, length, axis, sign, half));
  else faces = [["left", -1], ["right", 1]].map(([name, sign]) => cpcWall(name, m, length, 0, sign, () => across / 2));
  if (filled) {
    const bound = w => (shape === "round" ? { r: w } : { hu: w, hv: shape === "square" ? w : across / 2 });
    faces = [cap("entrance", 0, -1, bound(top)), cap("exit", length, 1, bound(a)), ...faces];
    if (shape === "trough") faces.push(cpcEnd("bottom", m, length, -across / 2), cpcEnd("top", m, length, across / 2));
  }
  return { faces, length, entranceSize: 2 * top, radius: Math.hypot(length, top, shape === "round" ? 0 : shape === "square" ? top : across / 2) };
}
