// 3D non-sequential ray tracer (raytrace3d-model/1 -> raytrace3d-result/1).
//
// Scene: solid objects made of exact analytic faces (conic caps, cylinders, planes, spheres) and thin plates,
// each placed by position + rotation (X, then Y, then Z, about the object's origin). Rays carry flux (W) and a
// wavelength; at every face the surface property decides absorption / specular reflection / refraction, and the
// rays either split into both branches ("split") or follow one branch chosen at random ("monteCarlo").
// Every watt ends in exactly one bucket: absorbed, escaped (left the scene) or lost (below the flux threshold
// or past maxIntersections), so emitted = absorbed + escaped + lost.
//
// Pure JS with no DOM access: runs on the main thread (tests, single rays) and in js/trace3d-worker.js.

import { absorbs, absorptionPerMm, outsideValidRange, refractiveIndex, wavelengthColor, LINES } from "./materials.js";
import { cieXYZ, compileSpectrum, planckRelative } from "./spectra.js";
import { asphericCap, cpcGeometry, fresnelProfile, revolvedFaces } from "./shapes3d.js";
import { compileMesh, meshHits } from "./mesh3d.js";
import { compileScatter, scatterBranches } from "./scatter3d.js";

export { compileSpectrum, planckRelative };

export const T_MIN = 1e-7;          // mm: ignore hits closer than this (self-intersection guard)
const COINCIDENT = 1e-7;            // mm: hits this close are the same point (cemented interfaces)

const num = (value, fallback) => (Number.isFinite(Number(value)) && value !== null && value !== "" ? Number(value) : fallback);
const str = value => (typeof value === "string" ? value : "");
const num3 = (value, fallback = [0, 0, 0]) => (Array.isArray(value) ? [0, 1, 2].map(i => num(value[i], fallback[i])) : [...fallback]);

// ---- vector / matrix helpers ------------------------------------------------------------------------
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = a => { const l = Math.sqrt(dot(a, a)); return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
const neg = a => [-a[0], -a[1], -a[2]];

/** Rotation matrix (row-major 3x3) for rotationDeg [rx, ry, rz], applied X first, then Y, then Z: R = Rz·Ry·Rx. */
export function rotationMatrix([rx, ry, rz]) {
  const r = Math.PI / 180;
  const [cx, sx, cy, sy, cz, sz] = [Math.cos(rx * r), Math.sin(rx * r), Math.cos(ry * r), Math.sin(ry * r), Math.cos(rz * r), Math.sin(rz * r)];
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}
const mul = (R, v) => [dot(R[0], v), dot(R[1], v), dot(R[2], v)];
const mulT = (R, v) => [
  R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2],
  R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2],
  R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2],
];

/** Two vectors perpendicular to d (unit) and to each other: for d = +z they are +x and +y. */
export function basis(d) {
  const a = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(a, d));
  return [u, cross(d, u)];
}

// ---- seeded random numbers (xoshiro128**, seeded by splitmix32) -----------------------------------------
const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;
export function createRng(seed = 1) {
  let s = (Math.trunc(seed) >>> 0) || 1;
  const split = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = split(), b = split(), c = split(), d = split();
  return () => {
    const result = Math.imul(rotl(Math.imul(b, 5) >>> 0, 7), 9) >>> 0;
    const t = (b << 9) >>> 0;
    c = (c ^ a) >>> 0; d = (d ^ b) >>> 0; b = (b ^ c) >>> 0; a = (a ^ d) >>> 0;
    c = (c ^ t) >>> 0; d = rotl(d, 11);
    return result / 4294967296;
  };
}

// ---- geometry -----------------------------------------------------------------------------------------
/** Sag of a conic surface z(r²) = c r² / (1 + √(1 − (1+k) c² r²)), NaN beyond its extent. */
export function conicSag(c, k, r2) {
  const q = 1 - (1 + k) * c * c * r2;
  return q < 0 ? NaN : c * r2 / (1 + Math.sqrt(q));
}

/** Real roots of A t² + B t + C = 0 (numerically stable form). */
function quadRoots(A, B, C) {
  if (A === 0) return B !== 0 ? [-C / B] : [];
  const disc = B * B - 4 * A * C;
  if (disc < 0) return [];
  const sq = Math.sqrt(disc);
  const q = -0.5 * (B + (B >= 0 ? sq : -sq));
  if (q === 0) return [0];
  return [q / A, C / q];
}

// Each face works in object-local coordinates: hit(p, d) -> [{ t, n (outward unit normal), uv }],
// extent = [u0, u1, v0, v1] of its uv chart (null if it has no flat chart), tess() -> triangles.

function conicCap(name, z0, c, k, rMax, sign) {
  const e = 1 + k, rMax2 = rMax * rMax * (1 + 1e-12);
  const at = (x, y) => {
    const z = z0 + conicSag(c, k, x * x + y * y);
    const g = [2 * c * x, 2 * c * y, 2 * c * e * (z - z0) - 2];
    return { p: [x, y, z], n: scale(norm(g), sign) };
  };
  return {
    name, extent: [-rMax, rMax, -rMax, rMax],
    hit(p, d) {
      const px = p[0], py = p[1], pz = p[2] - z0;
      if (c === 0) {
        if (d[2] === 0) return [];
        const t = -pz / d[2];
        if (t <= T_MIN) return [];
        const x = px + t * d[0], y = py + t * d[1];
        return x * x + y * y > rMax2 ? [] : [{ t, n: [0, 0, -sign], uv: [x, y] }];
      }
      const A = c * (d[0] * d[0] + d[1] * d[1] + e * d[2] * d[2]);
      const B = 2 * (c * (px * d[0] + py * d[1] + e * pz * d[2]) - d[2]);
      const C = c * (px * px + py * py + e * pz * pz) - 2 * pz;
      const out = [];
      for (const t of quadRoots(A, B, C)) {
        if (t <= T_MIN) continue;
        const x = px + t * d[0], y = py + t * d[1], z = pz + t * d[2], r2 = x * x + y * y;
        if (r2 > rMax2) continue;
        const s = conicSag(c, k, r2);
        if (!(Math.abs(z - s) <= 1e-6 * (1 + Math.abs(s)))) continue;     // keep the branch through the vertex
        out.push({ t, n: scale(norm([2 * c * x, 2 * c * y, 2 * c * e * z - 2]), sign), uv: [x, y] });
      }
      return out;
    },
    tess() {
      const rings = 10, seg = 48, tris = [];
      const P = (i, j) => { const r = rMax * i / rings, f = 2 * Math.PI * j / seg; return at(r * Math.cos(f), r * Math.sin(f)); };
      for (let i = 0; i < rings; i++) for (let j = 0; j < seg; j++) {
        const a = P(i, j), b = P(i + 1, j), cc = P(i + 1, j + 1), dd = P(i, j + 1);
        tris.push([a, b, cc]);
        if (i > 0) tris.push([a, cc, dd]);
      }
      return tris;
    },
  };
}

function cylinderSide(name, r, z0, z1) {
  return {
    name, extent: [-Math.PI * r, Math.PI * r, z0, z1],
    hit(p, d) {
      const A = d[0] * d[0] + d[1] * d[1];
      if (A === 0) return [];
      const B = 2 * (p[0] * d[0] + p[1] * d[1]), C = p[0] * p[0] + p[1] * p[1] - r * r;
      const out = [];
      for (const t of quadRoots(A, B, C)) {
        if (t <= T_MIN) continue;
        const x = p[0] + t * d[0], y = p[1] + t * d[1], z = p[2] + t * d[2];
        if (z < z0 - 1e-12 || z > z1 + 1e-12) continue;
        out.push({ t, n: [x / r, y / r, 0], uv: [r * Math.atan2(y, x), z] });
      }
      return out;
    },
    tess() {
      const seg = 48, tris = [];
      const P = (j, z) => { const f = 2 * Math.PI * j / seg; return { p: [r * Math.cos(f), r * Math.sin(f), z], n: [Math.cos(f), Math.sin(f), 0] }; };
      for (let j = 0; j < seg; j++) {
        const a = P(j, z0), b = P(j + 1, z0), c = P(j + 1, z1), d = P(j, z1);
        tris.push([a, b, c], [a, c, d]);
      }
      return tris;
    },
  };
}

/** Plane face: axis 0/1/2 with the plane at `offset`, outward normal sign, uv axes and bounds (rect or circle). */
function planeFace(name, axis, offset, outward, [ua, va], bound) {
  const n = [0, 0, 0]; n[axis] = outward;
  const extent = bound.r !== undefined ? [-bound.r, bound.r, -bound.r, bound.r] : [-bound.hu, bound.hu, -bound.hv, bound.hv];
  const point = (u, v) => { const q = [0, 0, 0]; q[axis] = offset; q[ua] = u; q[va] = v; return { p: q, n }; };
  return {
    name, extent,
    hit(p, d) {
      if (d[axis] === 0) return [];
      const t = (offset - p[axis]) / d[axis];
      if (t <= T_MIN) return [];
      const u = p[ua] + t * d[ua], v = p[va] + t * d[va];
      const inside = bound.r !== undefined ? u * u + v * v <= bound.r * bound.r * (1 + 1e-12)
        : Math.abs(u) <= bound.hu * (1 + 1e-12) && Math.abs(v) <= bound.hv * (1 + 1e-12);
      if (!inside) return [];
      const q = [0, 0, 0]; q[axis] = offset; q[ua] = u; q[va] = v;
      return [{ t, n, uv: [u, v] }];
    },
    tess() {
      if (bound.r !== undefined) {
        const seg = 48, tris = [], c = point(0, 0);
        for (let j = 0; j < seg; j++) {
          const f0 = 2 * Math.PI * j / seg, f1 = 2 * Math.PI * (j + 1) / seg;
          tris.push([c, point(bound.r * Math.cos(f0), bound.r * Math.sin(f0)), point(bound.r * Math.cos(f1), bound.r * Math.sin(f1))]);
        }
        return tris;
      }
      const a = point(-bound.hu, -bound.hv), b = point(bound.hu, -bound.hv), c = point(bound.hu, bound.hv), d = point(-bound.hu, bound.hv);
      return [[a, b, c], [a, c, d]];
    },
  };
}

/** Convex planar polygon: plane through p0 with outward normal n, in-plane axes e1/e2, vertices in (e1, e2) coordinates. */
function polygonFace(name, p0, n, e1, e2, poly) {
  const us = poly.map(q => q[0]), vs = poly.map(q => q[1]);
  const inside = (u, v) => {
    let sign = 0;
    for (let i = 0; i < poly.length; i++) {
      const [ax, ay] = poly[i], [bx, by] = poly[(i + 1) % poly.length];
      const c = (bx - ax) * (v - ay) - (by - ay) * (u - ax);
      if (Math.abs(c) <= 1e-12 * (1 + Math.abs(bx - ax) + Math.abs(by - ay))) continue;
      if (sign === 0) sign = Math.sign(c); else if (Math.sign(c) !== sign) return false;
    }
    return true;
  };
  const point = ([u, v]) => ({ p: add(p0, add(scale(e1, u), scale(e2, v))), n });
  return {
    name, extent: [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)],
    hit(p, d) {
      const denom = dot(d, n);
      if (denom === 0) return [];
      const t = dot(sub(p0, p), n) / denom;
      if (t <= T_MIN) return [];
      const q = sub(add(p, scale(d, t)), p0), u = dot(q, e1), v = dot(q, e2);
      return inside(u, v) ? [{ t, n, uv: [u, v] }] : [];
    },
    tess() {
      const tris = [];
      for (let i = 1; i < poly.length - 1; i++) tris.push([point(poly[0]), point(poly[i]), point(poly[i + 1])]);
      return tris;
    },
  };
}

/**
 * Isosceles triangular prism, extruded along local y (height), cross-section in the x–z plane: apex at +x,
 * the two equal faces "entrance" (z < 0 side) and "exit" (z > 0 side), the "base" face at −x.
 */
function prismFaces(apexDeg, side, height) {
  const half = apexDeg * Math.PI / 360, t = side * Math.cos(half), b = 2 * side * Math.sin(half), hy = height / 2;
  const A = [t / 2, 0], B = [-t / 2, -b / 2], C = [-t / 2, b / 2];                 // (x, z)
  const centroid = [(A[0] + B[0] + C[0]) / 3, 0];
  const side3 = (name, P, Q) => {
    const e1 = norm([Q[0] - P[0], 0, Q[1] - P[1]]), e2 = [0, 1, 0];
    let n = cross(e1, e2);
    const mid = [(P[0] + Q[0]) / 2, 0, (P[1] + Q[1]) / 2];
    if (dot(n, sub(mid, [centroid[0], 0, centroid[1]])) < 0) n = neg(n);
    const L = Math.hypot(Q[0] - P[0], Q[1] - P[1]);
    return polygonFace(name, [P[0], 0, P[1]], n, e1, e2, [[0, -hy], [L, -hy], [L, hy], [0, hy]]);
  };
  const tri = [A, B, C];
  return [
    side3("entrance", A, B), side3("exit", C, A), side3("base", B, C),
    polygonFace("top", [0, hy, 0], [0, 1, 0], [1, 0, 0], [0, 0, 1], tri),
    polygonFace("bottom", [0, -hy, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1], tri),
  ];
}

function sphereFace(name, R) {
  return {
    name, extent: null,
    hit(p, d) {
      const out = [];
      for (const t of quadRoots(1, 2 * dot(p, d), dot(p, p) - R * R)) {
        if (t <= T_MIN) continue;
        const q = add(p, scale(d, t));
        out.push({ t, n: scale(q, 1 / R), uv: [Math.atan2(q[1], q[0]), Math.acos(Math.max(-1, Math.min(1, q[2] / R)))] });
      }
      return out;
    },
    tess() {
      const lat = 24, lon = 48, tris = [];
      const P = (i, j) => { const th = Math.PI * i / lat, f = 2 * Math.PI * j / lon; const n = [Math.sin(th) * Math.cos(f), Math.sin(th) * Math.sin(f), Math.cos(th)]; return { p: scale(n, R), n }; };
      for (let i = 0; i < lat; i++) for (let j = 0; j < lon; j++) {
        const a = P(i, j), b = P(i + 1, j), c = P(i + 1, j + 1), d = P(i, j + 1);
        tris.push([a, b, c], [a, c, d]);
      }
      return tris;
    },
  };
}

/** Face names each object kind provides (for analyses and faceProperties). */
export const FACES = Object.freeze({
  lens: ["front", "back", "edge"],
  block: ["front", "back", "left", "right", "bottom", "top"],
  cylinder: ["front", "back", "side"],
  sphere: ["surface"],
  plate: ["front"],
  prism: ["entrance", "exit", "base", "top", "bottom"],
  dish: ["front"],
  fresnel: ["flat", "edge", "facets", "steps"],
});

/** environment: { meshes (document.raytraceMeshes), index(λ) of the object's material, warnings }. */
function buildGeometry(o, label, environment) {
  const kind = o.kind;
  if (kind === "lens") {
    const L = o.lens || {};
    const R1 = num(L.radius1, 0), R2 = num(L.radius2, 0), k1 = num(L.conic1, 0), k2 = num(L.conic2, 0);
    const t = num(L.thickness, 5), r = num(L.diameter, 25) / 2;
    const c1 = R1 ? 1 / R1 : 0, c2 = R2 ? 1 / R2 : 0;
    const terms = list => (Array.isArray(list) ? list.map(Number) : []).map(v => (Number.isFinite(v) ? v : 0));
    const a1 = terms(L.asphere1), a2 = terms(L.asphere2), curved = a1.some(v => v !== 0) || a2.some(v => v !== 0);
    if (curved) {
      if (!(r > 0)) throw new Error(`${label}: the diameter must be positive.`);
      const front = asphericCap("front", 0, c1, k1, a1, r, +1), back = asphericCap("back", t, c2, k2, a2, r, -1);
      if (!front || !back) throw new Error(`${label}: the diameter is larger than a surface allows.`);
      const at = (cap, f) => cap.tess().flat().reduce((best, v) => (Math.abs(Math.hypot(v.p[0], v.p[1]) - f * r) < Math.abs(best[0] - f * r) ? [Math.hypot(v.p[0], v.p[1]), v.p[2]] : best), [Infinity, 0])[1];
      for (const f of [0, 0.25, 0.5, 0.75, 1]) if (!(at(back, f) > at(front, f))) throw new Error(`${label}: the surfaces cross (increase thickness or reduce diameter).`);
      return { solid: true, radius: Math.hypot(r, Math.max(...front.zRange.map(Math.abs), ...back.zRange.map(Math.abs))),
        faces: [front, back, cylinderSide("edge", r, at(front, 1), at(back, 1))] };
    }
    const z0 = conicSag(c1, k1, r * r), z1 = t + conicSag(c2, k2, r * r);
    if (!(r > 0) || !Number.isFinite(z0) || !Number.isFinite(z1)) throw new Error(`${label}: the diameter is larger than a surface allows.`);
    if (!(z1 > z0)) throw new Error(`${label}: the edge thickness is not positive (increase thickness or reduce diameter).`);
    return { solid: true, radius: Math.hypot(r, Math.max(Math.abs(z0), Math.abs(z1), t)),
      faces: [conicCap("front", 0, c1, k1, r, +1), conicCap("back", t, c2, k2, r, -1), cylinderSide("edge", r, z0, z1)] };
  }
  if (kind === "block") {
    const [w, h, dz] = num3(o.block?.size, [10, 10, 10]).map(Math.abs);
    if (!(w > 0 && h > 0 && dz > 0)) throw new Error(`${label}: block sizes must be positive.`);
    const [hx, hy, hz] = [w / 2, h / 2, dz / 2];
    return { solid: true, radius: Math.hypot(hx, hy, hz), faces: [
      planeFace("front", 2, -hz, -1, [0, 1], { hu: hx, hv: hy }), planeFace("back", 2, hz, 1, [0, 1], { hu: hx, hv: hy }),
      planeFace("left", 0, -hx, -1, [2, 1], { hu: hz, hv: hy }), planeFace("right", 0, hx, 1, [2, 1], { hu: hz, hv: hy }),
      planeFace("bottom", 1, -hy, -1, [0, 2], { hu: hx, hv: hz }), planeFace("top", 1, hy, 1, [0, 2], { hu: hx, hv: hz }),
    ] };
  }
  if (kind === "cylinder") {
    const r = num(o.cylinder?.diameter, 10) / 2, len = num(o.cylinder?.length, 10);
    if (!(r > 0 && len > 0)) throw new Error(`${label}: cylinder diameter and length must be positive.`);
    return { solid: true, radius: Math.hypot(r, len), faces: [
      planeFace("front", 2, 0, -1, [0, 1], { r }), planeFace("back", 2, len, 1, [0, 1], { r }), cylinderSide("side", r, 0, len)] };
  }
  if (kind === "sphere") {
    const R = num(o.sphere?.diameter, 10) / 2;
    if (!(R > 0)) throw new Error(`${label}: sphere diameter must be positive.`);
    return { solid: true, radius: R, faces: [sphereFace("surface", R)] };
  }
  if (kind === "prism") {
    const P = o.prism || {};
    const apex = num(P.apexAngleDeg, 60), side = num(P.sideLength, 30), height = num(P.height, 20);
    if (!(apex > 0 && apex < 180 && side > 0 && height > 0)) throw new Error(`${label}: prism needs 0 < apex angle < 180° and positive sizes.`);
    return { solid: true, radius: Math.hypot(side, height / 2), faces: prismFaces(apex, side, height) };
  }
  if (kind === "plate") {
    const P = o.plate || {};
    const bound = P.shape === "circle" ? { r: num(P.diameter, 10) / 2 } : { hu: num(P.width, 10) / 2, hv: num(P.height, 10) / 2 };
    if (!((bound.r ?? Math.min(bound.hu, bound.hv)) > 0)) throw new Error(`${label}: plate size must be positive.`);
    return { solid: false, radius: bound.r ?? Math.hypot(bound.hu, bound.hv), faces: [planeFace("front", 2, 0, 1, [0, 1], bound)] };
  }
  if (kind === "dish") {
    const D = o.dish || {}, R = num(D.radius, -100), r = num(D.diameter, 50) / 2, hole = Math.max(0, num(D.holeDiameter, 0)) / 2, c = R ? 1 / R : 0, k = num(D.conic, -1);
    const edge = conicSag(c, k, r * r);
    if (!(r > hole) || !Number.isFinite(edge)) throw new Error(`${label}: the mirror diameter does not fit its radius of curvature or hole.`);
    const cap = conicCap("front", 0, c, k, r, +1), open = uv => uv[0] * uv[0] + uv[1] * uv[1] >= hole * hole;
    return { solid: false, radius: Math.hypot(r, edge), faces: [hole > 0
      ? { ...cap, hit: (p, d) => cap.hit(p, d).filter(h => open(h.uv)), tess: () => cap.tess().filter(tri => tri.every(v => open([v.p[0] * (1 + 1e-9), v.p[1] * (1 + 1e-9)]))) } : cap] };
  }
  if (kind === "cpc") {
    const C = o.cpc || {}, shape = ["round", "square", "trough"].includes(C.shape) ? C.shape : "round";
    const exitSize = num(C.exitSize, 10), acceptanceDeg = num(C.acceptanceHalfAngleDeg, 30), lengthFraction = num(C.lengthFraction, 1), across = num(C.troughLength, 50);
    if (!(exitSize > 0 && acceptanceDeg > 0 && acceptanceDeg < 90 && lengthFraction > 0 && lengthFraction <= 1 && across > 0)) {
      throw new Error(`${label}: a CPC needs a positive exit size, an acceptance half-angle between 0° and 90° and a length fraction up to 1.`);
    }
    const g = cpcGeometry({ shape, exitSize, acceptanceDeg, lengthFraction, across, filled: C.filled === true });
    return { solid: C.filled === true, radius: g.radius, faces: g.faces };
  }
  if (kind === "fresnel") {
    const F = o.fresnel || {}, radius = num(F.diameter, 50) / 2, focal = num(F.focalLength, 50), pitch = num(F.pitch, 0.5), base = num(F.baseThickness, 2);
    const n = environment.index(num(F.designWavelengthNm, 550));
    if (!(radius > 0 && focal > 0 && pitch > 0 && base > 0)) throw new Error(`${label}: a Fresnel lens needs positive sizes and a positive focal length.`);
    if (radius / pitch > 2000) throw new Error(`${label}: more than 2000 grooves; use a larger pitch.`);
    const { points, names, depth } = fresnelProfile({ radius, focal, pitch, base, n });
    // β, the turning angle of the outermost facet, must stay below what a single refraction can do.
    if (!(n > 1) || points.some(p => !Number.isFinite(p[0]) || p[0] < 0) || Math.atan2(radius, focal) >= Math.acos(1 / n) * 0.999) {
      throw new Error(`${label}: the focal length is too short for this diameter and material (the outer grooves cannot bend light that far).`);
    }
    return { solid: true, radius: Math.hypot(radius, base + depth), faces: revolvedFaces(points, i => names[i]) };
  }
  if (kind === "revolved") {
    const V = o.revolved || {}, solid = V.solid !== false;
    const points = (Array.isArray(V.profile) ? V.profile : []).map(p => [num(p?.[0], NaN), num(p?.[1], NaN)]);
    if (points.length < 2 || points.some(p => !Number.isFinite(p[0]) || !(p[1] >= 0))) throw new Error(`${label}: the profile needs at least two points [z, r] with r ≥ 0.`);
    if (solid) {
      if (points[0][1] > 0) points.unshift([points[0][0], 0]);
      if (points.at(-1)[1] > 0) points.push([points.at(-1)[0], 0]);
      let area = 0;
      for (let i = 0; i < points.length; i++) { const [z0, r0] = points[i], [z1, r1] = points[(i + 1) % points.length]; area += z0 * r1 - z1 * r0; }
      if (Math.abs(area) < 1e-12) throw new Error(`${label}: the profile encloses no volume.`);
      if (area > 0) points.reverse();                                        // the outside must be on the left
    }
    return { solid, radius: Math.max(...points.map(p => Math.hypot(...p))), faces: revolvedFaces(points, i => `segment ${i + 1}`) };
  }
  if (kind === "mesh") {
    const M = o.mesh || {}, scaleToMm = num(M.scale, 1);
    if (!(scaleToMm > 0)) throw new Error(`${label}: the scale must be positive.`);
    const stored = environment.meshes?.[M.meshId];
    if (!stored) return { solid: false, radius: 0, faces: [], missing: M.meshId ? "its CAD data is not in this project; import the file again" : "choose its CAD file" };
    let mesh;
    try { mesh = compileMesh(stored, { scale: scaleToMm, creaseDeg: Math.min(180, Math.max(0.1, num(M.edgeAngleDeg, 20))), smooth: M.smooth !== false }); }
    catch (error) { return { solid: false, radius: 0, faces: [], missing: error.message }; }
    if (!mesh.closed) environment.warnings.push(`${label} is not a closed solid, so it is treated as a thin shell: light can be reflected or absorbed but not refracted.`);
    return { solid: mesh.closed, radius: mesh.radius, faces: mesh.faces, mesh };
  }
  throw new Error(`${label}: unknown object kind "${kind}".`);
}

// ---- surface properties ------------------------------------------------------------------------------
const DEFAULT_GLASS = Object.freeze({ id: "(default)", name: "Uncoated (Fresnel)", kind: "fresnel" });
const DEFAULT_MIRROR = Object.freeze({ id: "(default)", name: "Ideal mirror (100 %)", kind: "mirror", reflectance: 1 });
const DEFAULT_ABSORBER = Object.freeze({ id: "(default)", name: "Absorber", kind: "absorber" });

function normalizeProperty(p, warnings) {
  const kind = ["fresnel", "mirror", "absorber", "table", "coating"].includes(p.kind) ? p.kind : "fresnel";
  const out = { id: p.id, name: p.name || p.id, kind, scatter: compileScatter(p.scatter, p.name || p.id, warnings) };
  if (kind === "coating") out.coating = compileCoating(p.coating?.points, out.name, warnings);
  if (kind === "mirror") out.reflectance = Math.min(1, Math.max(0, num(p.reflectance, 1)));
  if (kind === "table") {
    let A = Math.max(0, num(p.absorptance, 0)), R = Math.max(0, num(p.reflectance, 0)), T = Math.max(0, num(p.transmittance, 1));
    const total = A + R + T;
    if (Math.abs(total - 1) > 1e-9) {
      warnings.push(`Surface property ${out.name}: A + R + T = ${total}; scaled to 1.`);
      if (total > 0) { A /= total; R /= total; T /= total; } else T = 1;
    }
    Object.assign(out, { absorptance: A, reflectance: R, transmittance: T });
  }
  return out;
}

/**
 * Coating data [[nm, angle of incidence in degrees, R, T], …] → (λ, cos θ) ↦ [R, T]: linear in wavelength within each
 * measured angle, then linear in angle, constant beyond the ends. What is neither reflected nor transmitted is absorbed.
 */
export function compileCoating(points, name, warnings = []) {
  const rows = (Array.isArray(points) ? points : []).map(p => [0, 1, 2, 3].map(i => Number(p?.[i])));
  if (!rows.length || rows.some(r => r.some(v => !Number.isFinite(v)))) throw new Error(`Surface property ${name}: the coating needs rows of wavelength (nm), angle (deg), R and T.`);
  if (rows.some(r => r[2] < 0 || r[3] < 0 || r[2] + r[3] > 1 + 1e-9)) warnings.push(`Surface property ${name}: some rows have R + T above 1 or negative values; they are limited to 0–1.`);
  const angles = new Map();
  for (const [l, a, R, T] of rows) {
    const r = Math.max(0, R), t = Math.max(0, T), s = Math.max(1, r + t);
    angles.set(a, [...(angles.get(a) || []), [l, r / s, t / s]]);
  }
  const tables = [...angles].sort((a, b) => a[0] - b[0]).map(([a, list]) => [a, list.sort((x, y) => x[0] - y[0])]);
  const mix = (list, x) => {
    let i = list.findIndex(row => row[0] >= x);
    if (i === 0) return list[0]; if (i < 0) return list.at(-1);
    const a = list[i - 1], b = list[i], f = (x - a[0]) / (b[0] - a[0]);
    return a.map((v, k) => v + f * (b[k] - v));
  };
  return (lambdaNm, cosI) => {
    const angle = Math.acos(Math.min(1, Math.abs(cosI))) * 180 / Math.PI;
    const found = mix(tables.map(([a, list]) => { const [, R, T] = mix(list, lambdaNm); return [a, R, T]; }), angle);
    return [found[1], found[2]];
  };
}

/** Unpolarised Fresnel reflectance; 1 for total internal reflection. */
export function fresnelReflectance(n1, n2, cosI) {
  const eta = n1 / n2, k = 1 - eta * eta * (1 - cosI * cosI);
  if (k < 0) return 1;
  const cosT = Math.sqrt(k);
  const rs = (n1 * cosI - n2 * cosT) / (n1 * cosI + n2 * cosT);
  const rp = (n1 * cosT - n2 * cosI) / (n1 * cosT + n2 * cosI);
  return (rs * rs + rp * rp) / 2;
}

/** Branches at a face: [{ kind: absorb|reflect|transmit, fraction, d? }], fractions summing to 1. */
// ng: true normal where it differs from nOut (smoothed CAD surfaces); it decides which side light goes to.
// rng is needed for scattering only; without it (single-ray checks) surfaces stay specular.
function interact(prop, d, nOut, n1, n2, solid, ng, lambdaNm, rng) {
  const gf = ng ? (dot(d, ng) > 0 ? neg(ng) : ng) : null;
  let nf = (ng ? dot(d, ng) : dot(d, nOut)) > 0 ? neg(nOut) : nOut;                // normal facing the incoming ray
  if (gf && dot(d, nf) >= 0) nf = gf;
  const cosI = -dot(nf, d);
  const reflectDir = () => {
    const r = norm(sub(d, scale(nf, 2 * dot(d, nf))));
    return gf && dot(r, gf) <= 0 ? norm(sub(d, scale(gf, 2 * dot(d, gf)))) : r;
  };
  const refractDir = () => {
    if (!solid || n1 === n2) return d;
    const eta = n1 / n2, k = 1 - eta * eta * (1 - cosI * cosI);
    if (k < 0) return null;
    const r = norm(add(scale(d, eta), scale(nf, eta * cosI - Math.sqrt(k))));
    if (!gf || dot(r, gf) < 0) return r;
    const c = -dot(gf, d), q = 1 - eta * eta * (1 - c * c);
    return q < 0 ? null : norm(add(scale(d, eta), scale(gf, eta * c - Math.sqrt(q))));
  };
  const out = [];
  const push = (kind, fraction, dir) => { if (fraction > 0) out.push(dir ? { kind, fraction, d: dir } : { kind, fraction }); };
  if (prop.kind === "absorber") push("absorb", 1);
  else if (prop.kind === "mirror") { push("reflect", prop.reflectance, reflectDir()); push("absorb", 1 - prop.reflectance); }
  else if (prop.kind === "table" || prop.kind === "coating") {
    const t = refractDir();
    const [R, T] = prop.coating ? prop.coating(lambdaNm, cosI) : [prop.reflectance, prop.transmittance];
    push("absorb", prop.coating ? 1 - R - T : prop.absorptance);
    if (t) { push("reflect", R, reflectDir()); push("transmit", T, t); }
    else push("reflect", R + T, reflectDir());       // TIR: the transmitted part reflects
  } else {                                                                            // fresnel
    const t = refractDir();
    if (!t) push("reflect", 1, reflectDir());
    else if (!solid || n1 === n2) push("transmit", 1, t);
    else { const R = fresnelReflectance(n1, n2, cosI); push("reflect", R, reflectDir()); push("transmit", 1 - R, t); }
  }
  return prop.scatter && rng ? scatterBranches(prop.scatter, out, gf || nf, rng) : out;
}

// ---- scene compilation --------------------------------------------------------------------------------
export function compileScene(document) {
  const model = document?.model || {};
  const settings = model.settings || {};
  const warnings = [];

  const materials = new Map();
  for (const m of Array.isArray(model.materials) ? model.materials : []) if (m && str(m.id)) materials.set(m.id, m);
  const material = (id, owner) => {
    const m = materials.get(id);
    if (!m) throw new Error(`${owner} refers to unknown material "${id}".`);
    return m;
  };
  const ambient = str(settings.ambientMaterial) ? material(settings.ambientMaterial, "Ambient medium")
    : { id: "n=1", name: "n = 1", formula: "constant", n: 1 };

  const properties = new Map();
  for (const p of Array.isArray(model.surfaceProperties) ? model.surfaceProperties : []) {
    if (p && str(p.id)) properties.set(p.id, normalizeProperty(p, warnings));
  }
  const property = (id, owner) => {
    const p = properties.get(id);
    if (!p) throw new Error(`${owner} refers to unknown surface property "${id}".`);
    return p;
  };

  let sceneIndex = 0;
  const objects = (Array.isArray(model.objects) ? model.objects : []).flatMap((o, modelIndex) => {
    const id = str(o?.id) || `object${modelIndex}`, name = str(o?.name) || id, label = `Object ${name}`;
    const geometry = buildGeometry(o || {}, label, { warnings, meshes: document?.raytraceMeshes,
      index: lambdaNm => { const m = materials.get(str(o?.material)); return m ? refractiveIndex(m, lambdaNm) : 1.5; } });
    // An unfinished object must not stop the whole scene: it is still drawn, but rays ignore it (skipped).
    const solidMaterial = geometry.solid ? materials.get(str(o.material)) || null : null;
    const skipped = Boolean(geometry.missing) || (geometry.solid && !solidMaterial);
    if (geometry.missing) warnings.push(`${name} is left out of the trace: ${geometry.missing}.`);
    else if (skipped) warnings.push(`${name} is left out of the trace: ${str(o.material) ? `its material "${o.material}" does not exist` : "choose a material for it"}.`);
    const defaultProp = str(o.surfaceProperty) ? property(o.surfaceProperty, label) : geometry.solid ? DEFAULT_GLASS : o.kind === "dish" || o.kind === "cpc" ? DEFAULT_MIRROR : DEFAULT_ABSORBER;
    const faceProps = {};
    for (const [face, propId] of Object.entries(o.faceProperties || {})) {
      if (!str(propId)) continue;
      if (!geometry.faces.some(f => f.name === face)) { warnings.push(`${label} has no face "${face}"; its surface property is ignored.`); continue; }
      faceProps[face] = property(propId, `${label} face ${face}`);
    }
    const base = {
      modelIndex, id, name, kind: o.kind, solid: geometry.solid, faces: geometry.faces, mesh: geometry.mesh || null, radius: geometry.radius,
      R: rotationMatrix(num3(o.rotationDeg)),
      material: solidMaterial, skipped,
      defaultProp, faceProps, propertyOf(face) { return faceProps[face] || defaultProp; },
    };
    // Copies in a grid across the object's own x and y. They share one entry in every report (first = the entry's index).
    const counts = [0, 1].map(i => Math.max(1, Math.trunc(num(o.array?.counts?.[i], 1)))), spacing = [0, 1].map(i => num(o.array?.spacing?.[i], 0));
    if (counts[0] * counts[1] > 2500) throw new Error(`${label}: an array can have at most 2500 copies.`);
    const first = sceneIndex, position = num3(o.position), copies = [];
    for (let j = 0; j < counts[1]; j++) for (let i = 0; i < counts[0]; i++) {
      const shift = mul(base.R, [(i - (counts[0] - 1) / 2) * spacing[0], (j - (counts[1] - 1) / 2) * spacing[1], 0]);
      copies.push({ ...base, index: sceneIndex++, first, position: counts[0] * counts[1] > 1 ? add(position, shift) : position });
    }
    return copies;
  });
  const objectById = new Map(objects.filter(o => o.index === o.first).map(o => [o.id, o]));

  const declared = (Array.isArray(model.wavelengths) ? model.wavelengths : []).filter(w => w && Number.isFinite(Number(w.lambdaNm)));
  const wavelengths = (declared.length ? declared : [{ id: "d", label: "d", lambdaNm: LINES.d, weight: 1 }]).map((w, i) => {
    const lambdaNm = Number(w.lambdaNm);
    return { id: str(w.id) || `w${i}`, label: str(w.label) || `${lambdaNm} nm`, lambdaNm, weight: Math.max(0, num(w.weight, 1)),
      color: /^#[0-9a-fA-F]{6}$/.test(str(w.color)) ? w.color : wavelengthColor(lambdaNm) };
  });
  const used = [ambient, ...objects.map(o => o.material).filter(Boolean)].filter((m, i, all) => all.indexOf(m) === i);
  for (const w of wavelengths) for (const m of used) {
    if (outsideValidRange(m, w.lambdaNm)) warnings.push(`λ = ${w.lambdaNm} nm is outside the valid range of ${m.name || m.id}.`);
  }

  const sources = (Array.isArray(model.sources) ? model.sources : []).map((s, index) => {
    const id = str(s?.id) || `source${index}`;
    const direction = norm(num3(s?.direction, [0, 0, 1]));
    if (dot(direction, direction) === 0) throw new Error(`Source ${s?.name || id}: direction must not be zero.`);
    const [u, v] = basis(direction);
    return {
      id, name: str(s?.name) || id, kind: s?.kind === "point" || s?.kind === "area" ? s.kind : "grid", position: num3(s?.position), direction, u, v,
      powerW: Math.max(0, num(s?.powerW, 1)), rayCount: Math.max(1, Math.min(1e7, Math.trunc(num(s?.rayCount, 1000)))),
      grid: { shape: s?.grid?.shape === "rectangle" ? "rectangle" : "circle", diameter: Math.max(0, num(s?.grid?.diameter, 10)),
        width: Math.max(0, num(s?.grid?.width, 10)), height: Math.max(0, num(s?.grid?.height, 10)),
        sampling: s?.grid?.sampling === "regular" ? "regular" : "random",
        divergenceRad: Math.min(90, Math.max(0, num(s?.grid?.divergenceHalfAngleDeg, 0))) * Math.PI / 180 },
      spectrum: compileSpectrum(s?.spectrum, `Source ${s?.name || id}`),
      area: { shape: s?.area?.shape === "rectangle" ? "rectangle" : "circle", diameter: Math.max(0, num(s?.area?.diameter, 1)), width: Math.max(0, num(s?.area?.width, 1)),
        height: Math.max(0, num(s?.area?.height, 1)), coneHalfAngleDeg: Math.min(90, Math.max(0, num(s?.area?.coneHalfAngleDeg, 90))) },
      point: { coneHalfAngleDeg: Math.min(180, Math.max(0, num(s?.point?.coneHalfAngleDeg, 180))),
        sampling: s?.point?.sampling === "regular" ? "regular" : "random" },
    };
  });

  for (const src of sources) {
    if (!src.spectrum) continue;
    for (const m of used) {
      if (outsideValidRange(m, src.spectrum.minNm) || outsideValidRange(m, src.spectrum.maxNm)) {
        warnings.push(`Source ${src.name}: spectrum ${src.spectrum.minNm}–${src.spectrum.maxNm} nm goes outside the valid range of ${m.name || m.id}.`);
      }
    }
  }

  const analyses = (Array.isArray(model.analyses) ? model.analyses : []).flatMap((a, index) => {
    const id = str(a?.id) || `analysis${index}`, label = `Analysis ${a?.name || id}`;
    if (a?.kind === "intensity") {
      const axis = norm(num3(a.intensity?.axis, [0, 0, 1]));
      if (dot(axis, axis) === 0) throw new Error(`${label}: the axis must not be zero.`);
      const [u, v] = basis(axis), bins = Array.isArray(a.intensity?.bins) ? a.intensity.bins : [];
      const bin = (value, fallback, max) => Math.max(1, Math.min(max, Math.trunc(num(value, fallback))));
      return [{ id, name: str(a.name) || id, kind: "intensity", axis, u, v,
        thetaMax: Math.min(180, Math.max(0.01, num(a.intensity?.thetaMaxDeg, 90))) * Math.PI / 180,
        nx: bin(bins[0], 90, 1800), ny: bin(bins[1], 36, 720) }];
    }
    const object = objectById.get(a?.object);
    if (!object) {
      warnings.push(`${label} is left out: ${str(a?.object) ? `its object "${a.object}" does not exist` : "choose an object for it"}.`);
      return [];
    }
    const face = object.faces.find(f => f.name === (str(a.face) || "front"));
    const leaveOut = reason => { warnings.push(`${label} is left out: ${reason}.`); return []; };
    if (!face) return leaveOut(`${object.name} has no surface "${a.face || "front"}"${object.faces.length ? ` (it has ${object.faces.slice(0, 8).map(f => f.name).join(", ")}${object.faces.length > 8 ? ", …" : ""})` : ""}`);
    const size = Array.isArray(a.sizeMm) && a.sizeMm.length === 2 ? a.sizeMm.map(Number) : null;
    const extent = size && size.every(x => x > 0) ? [-size[0] / 2, size[0] / 2, -size[1] / 2, size[1] / 2] : face.extent;
    if (!extent) return leaveOut(`${face.name} of ${object.name} curves around too far for a flat map; its power is in the flux report`);
    const [nx, ny] = num3(a.pixels, [64, 64, 0]).slice(0, 2).map(n => Math.max(1, Math.min(1000, Math.trunc(n))));
    return [{ id, name: str(a.name) || id, kind: "irradiance", objectId: object.id, face: face.name, extent, nx, ny,
      display: a.display === "color" ? "color" : "power" }];
  });

  let sceneRadius = 1;
  for (const o of objects) sceneRadius = Math.max(sceneRadius, Math.sqrt(dot(o.position, o.position)) + o.radius);
  for (const s of sources) sceneRadius = Math.max(sceneRadius, Math.sqrt(dot(s.position, s.position)));

  const scene = {
    objects, ambient, wavelengths, sources, analyses, warnings, sceneRadius,
    settings: {
      rayHandling: settings.rayHandling === "monteCarlo" ? "monteCarlo" : "split",
      fluxThreshold: Math.max(0, num(settings.fluxThreshold, 1e-4)),
      maxIntersections: Math.max(1, Math.trunc(num(settings.maxIntersections, 200))),
      randomSeed: Math.trunc(num(settings.randomSeed, 1)),
      displayRays: Math.max(0, Math.trunc(num(settings.displayRays, 200))),
      previewRayCap: Math.max(1, Math.trunc(num(settings.previewRayCap, 2000))),
      targetError: Math.max(0, num(settings.targetErrorPercent, 0)) / 100,
      maxRounds: Math.max(1, Math.min(10000, Math.trunc(num(settings.maxRounds, 100)))),
    },
  };
  scene.absorbing = used.some(absorbs);
  scene.indices = wavelengths.map(w => indexTable(scene, w.lambdaNm));
  warnings.push(...overlapWarnings(objects));
  return scene;
}

/** True if world point p is inside solid o (parity of crossings along a fixed, generic direction). */
function insideSolid(o, p) {
  const hits = [];
  objectHits(o, p, OVERLAP_PROBE, hits);
  return hits.length % 2 === 1;
}
const OVERLAP_PROBE = norm([0.5773, 0.5774, 0.5775]);

/**
 * Warnings for solids that overlap. Surface points of each solid, moved 1e-4 mm inwards, are tested against the
 * other solids: touching faces (cemented lenses) give no hits, real overlaps give many.
 */
export function overlapWarnings(objects) {
  const solids = objects.filter(o => o.solid && !o.skipped), known = new Map(), reported = new Set();
  const samplesOf = o => {
    if (known.has(o)) return known.get(o);
    const points = [];
    for (const face of o.faces) {
      const tris = face.tess(), step = Math.max(1, Math.floor(tris.length / 60));
      // Triangle centres (never on a face's rim, where touching solids share points), projected onto the exact
      // analytic surface (a flat triangle's centre sits off a curved face by its chord sag), then 1e-4 mm inwards.
      for (let i = 0; i < tris.length; i += step) {
        const [a, b, c] = tris[i];
        const centre = scale(add(add(a.p, b.p), c.p), 1 / 3), n = norm(add(add(a.n, b.n), c.n));
        const exact = o.mesh ? { t: 1, n } : face.hit(sub(centre, scale(n, 1)), n).reduce((best, h) => (!best || Math.abs(h.t - 1) < Math.abs(best.t - 1) ? h : best), null);
        if (!exact) continue;
        const onSurface = add(sub(centre, scale(n, 1)), scale(n, exact.t));
        points.push(add(mul(o.R, sub(onSurface, scale(exact.n, 1e-4))), o.position));
      }
    }
    known.set(o, points);
    return points;
  };
  const warnings = [];
  let pairs = 0;
  for (let i = 0; i < solids.length; i++) for (let j = i + 1; j < solids.length; j++) {
    const a = solids[i], b = solids[j];
    const gap = Math.sqrt(dot(sub(a.position, b.position), sub(a.position, b.position)));
    if (gap > a.radius + b.radius || reported.has(`${a.first},${b.first}`)) continue;
    if (++pairs > 200) { warnings.push("Overlaps were only checked for the first 200 neighbouring pairs of solids."); return warnings; }
    const count = samplesOf(a).filter(p => insideSolid(b, p)).length + samplesOf(b).filter(p => insideSolid(a, p)).length;
    if (count >= 2) reported.add(`${a.first},${b.first}`);
    if (count >= 2) warnings.push(a.first === b.first ? `The copies of ${a.name} overlap; increase the array spacing.` : `Objects ${a.name} and ${b.name} overlap; the tracer assumes solids do not overlap (touching faces are fine).`);
  }
  return warnings;
}

/** Nearest object hit by a ray (for picking in the 3D view): { index, id, face, point } or null. */
export function pickObject(scene, origin, direction) {
  const hits = [];
  const d = norm(direction);
  for (const o of scene.objects) objectHits(o, origin, d, hits);
  if (!hits.length) return null;
  const best = hits.reduce((a, b) => (b.t < a.t ? b : a));
  return { index: best.object.modelIndex, name: best.object.name, id: best.object.id, face: best.face.name, point: add(origin, scale(d, best.t)) };
}

/** Refractive indices (and absorption, 1/mm, when any material absorbs) of the ambient medium and each solid. */
export function indexTable(scene, lambdaNm) {
  return { lambdaNm, ambient: refractiveIndex(scene.ambient, lambdaNm),
    objects: scene.objects.map(o => (o.material ? refractiveIndex(o.material, lambdaNm) : null)),
    alpha: scene.absorbing ? { ambient: absorptionPerMm(scene.ambient, lambdaNm),
      objects: scene.objects.map(o => (o.material ? absorptionPerMm(o.material, lambdaNm) : 0)) } : null };
}

// ---- one interaction ------------------------------------------------------------------------------------
function objectHits(o, p, d, out) {
  // Skip objects whose bounding sphere the ray misses (with a margin far above rounding errors).
  const x = o.position[0] - p[0], y = o.position[1] - p[1], z = o.position[2] - p[2], along = x * d[0] + y * d[1] + z * d[2];
  const distance2 = x * x + y * y + z * z, limit = o.radius * o.radius * (1 + 1e-6) + 1e-9 + 1e-10 * distance2;
  if (distance2 > limit && (along < 0 || distance2 - along * along / dot(d, d) > limit)) return;
  if (o.mesh) {
    for (const h of meshHits(o.mesh, mulT(o.R, sub(p, o.position)), mulT(o.R, d))) out.push({ t: h.t, object: o, face: o.faces[h.face], n: mul(o.R, h.n), ng: mul(o.R, h.ng), uv: h.uv });
    return;
  }
  const pl = mulT(o.R, sub(p, o.position)), dl = mulT(o.R, d);
  for (const face of o.faces) for (const h of face.hit(pl, dl)) out.push({ t: h.t, object: o, face, n: mul(o.R, h.n), uv: h.uv });
}

/** Nearest interaction of a ray in medium `inside` (object index, −1 = ambient); null if it leaves the scene. */
export function stepRay(scene, p, d, inside, nTable, rng) {
  const all = [];
  for (const o of scene.objects) if (!o.skipped) objectHits(o, p, d, all);
  if (!all.length) return null;
  let best = Infinity;
  for (const h of all) if (h.t < best) best = h.t;
  const near = all.filter(h => h.t - best < COINCIDENT);
  const primary = near.find(h => h.object.index === inside) || near.reduce((a, b) => (b.t < a.t ? b : a));
  const o = primary.object, nOut = primary.n, side = primary.ng || nOut;                // side: true normal, tells in from out
  const n1 = inside >= 0 ? nTable.objects[inside] : nTable.ambient;
  let n2 = n1, nextInside = inside;
  if (o.solid) {
    if (dot(d, side) < 0) { nextInside = o.index; n2 = nTable.objects[o.index]; }
    else {
      const partner = near.find(h => h !== primary && h.object.solid && h.object.index !== o.index && dot(d, h.ng || h.n) < 0);
      nextInside = partner ? partner.object.index : -1;
      n2 = partner ? nTable.objects[nextInside] : nTable.ambient;
    }
  }
  const branches = interact(o.propertyOf(primary.face.name), d, nOut, n1, n2, o.solid, primary.ng, nTable.lambdaNm, rng)
    .map(b => ({ ...b, inside: b.kind === "transmit" ? nextInside : inside }));
  return { point: add(p, scale(d, primary.t)), object: o, face: primary.face, uv: primary.uv, branches };
}

/**
 * Follow one ray deterministically (transmitted branch when there is one, else reflected) at one wavelength.
 * Used for single-ray checks (paraxial focus, 2D comparison). Returns { points, finalDir, status }.
 */
export function followRay(sceneOrDocument, origin, direction, lambdaNm, { maxSteps = 100 } = {}) {
  const scene = sceneOrDocument?.objects ? sceneOrDocument : compileScene(sceneOrDocument);
  const nTable = indexTable(scene, lambdaNm);
  let p = origin, d = norm(direction), inside = -1;
  const points = [p];
  for (let i = 0; i < maxSteps; i++) {
    const step = stepRay(scene, p, d, inside, nTable);
    if (!step) return { points, finalDir: d, status: "escaped" };
    points.push(step.point);
    const b = step.branches.find(x => x.kind === "transmit") || step.branches.find(x => x.kind === "reflect");
    if (!b) return { points, finalDir: d, status: "absorbed", object: step.object.id, face: step.face.name };
    p = step.point; d = b.d; inside = b.inside;
  }
  return { points, finalDir: d, status: "maxSteps" };
}

// ---- sources --------------------------------------------------------------------------------------------
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** Direction uniformly distributed within a cone of half-angle `half` (rad) around d. */
function coneDirection(d, u, v, half, rng) {
  if (!(half > 0)) return d;
  const cosT = 1 - (1 - Math.cos(half)) * rng(), sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT)), f = 2 * Math.PI * rng();
  return norm(add(scale(d, cosT), scale(add(scale(u, Math.cos(f)), scale(v, Math.sin(f))), sinT)));
}

/** Ray starts { p, d } for a source; `cap` limits the count (preview). */
export function sampleSource(src, rng, cap = Infinity) {
  const count = Math.max(1, Math.min(src.rayCount, cap));
  const out = [];
  const at = (x, y) => add(src.position, add(scale(src.u, x), scale(src.v, y)));
  if (src.kind === "area") {
    // Equal brightness in every direction up to the cone's edge (90° = a Lambertian emitter): sin²θ is uniform.
    const a = src.area, limit = Math.sin(a.coneHalfAngleDeg * Math.PI / 180) ** 2;
    for (let i = 0; i < count; i++) {
      const r = a.diameter / 2 * Math.sqrt(rng()), f = 2 * Math.PI * rng(), g = 2 * Math.PI * rng(), sin2 = limit * rng(), sinT = Math.sqrt(sin2);
      const start = a.shape === "circle" ? at(r * Math.cos(f), r * Math.sin(f)) : at((rng() - 0.5) * a.width, (rng() - 0.5) * a.height);
      out.push({ p: start, d: norm(add(scale(src.direction, Math.sqrt(1 - sin2)), scale(add(scale(src.u, Math.cos(g)), scale(src.v, Math.sin(g))), sinT))) });
    }
    return out;
  }
  if (src.kind === "point") {
    const cosA = Math.cos(src.point.coneHalfAngleDeg * Math.PI / 180);
    for (let i = 0; i < count; i++) {
      const [a, b] = src.point.sampling === "regular" ? [(i + 0.5) / count, null] : [rng(), rng()];
      const cosT = 1 - (1 - cosA) * a, sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
      const f = b === null ? i * GOLDEN_ANGLE : 2 * Math.PI * b;
      out.push({ p: src.position, d: norm(add(scale(src.direction, cosT), scale(add(scale(src.u, Math.cos(f)), scale(src.v, Math.sin(f))), sinT))) });
    }
    return out;
  }
  const g = src.grid;
  if (g.divergenceRad > 0) {
    // Extended source such as the sun: same footprint, each ray tilted at random within the divergence cone.
    return sampleSource({ ...src, grid: { ...g, divergenceRad: 0 } }, rng, cap)
      .map(start => ({ p: start.p, d: coneDirection(src.direction, src.u, src.v, g.divergenceRad, rng) }));
  }
  if (g.shape === "circle") {
    const R = g.diameter / 2;
    if (g.sampling === "regular") {
      if (R === 0) return [{ p: src.position, d: src.direction }];
      const s = Math.sqrt(Math.PI * R * R / count), m = Math.ceil(R / s);
      for (let j = -m; j <= m; j++) for (let i = -m; i <= m; i++) {
        const x = i * s, y = j * s;
        if (x * x + y * y <= R * R * (1 + 1e-12)) out.push({ p: at(x, y), d: src.direction });
      }
      return out.length ? out : [{ p: src.position, d: src.direction }];
    }
    for (let i = 0; i < count; i++) {
      const r = R * Math.sqrt(rng()), f = 2 * Math.PI * rng();
      out.push({ p: at(r * Math.cos(f), r * Math.sin(f)), d: src.direction });
    }
    return out;
  }
  if (g.sampling === "regular") {
    const nx = Math.max(1, Math.round(Math.sqrt(count * (g.width || 1) / (g.height || 1)))), ny = Math.max(1, Math.round(count / nx));
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) out.push({ p: at(((i + 0.5) / nx - 0.5) * g.width, ((j + 0.5) / ny - 0.5) * g.height), d: src.direction });
    return out;
  }
  for (let i = 0; i < count; i++) out.push({ p: at((rng() - 0.5) * g.width, (rng() - 0.5) * g.height), d: src.direction });
  return out;
}

// ---- statistics -----------------------------------------------------------------------------------------
// Every launched ray (one start position with all its wavelengths and branches) is one independent sample. A tally adds
// up what each sample contributes, so the variance of a sum is known without repeating the run. A block is the
// n samples of one source in one round; blocks are independent, so their variances add.
const newTally = () => ({ sum: 0, sample: -1, current: 0, blockSum: 0, blockSquares: 0, variance: 0 });
function tallyAdd(t, sample, value) {
  if (t.sample !== sample) { t.blockSquares += t.current * t.current; t.current = 0; t.sample = sample; }
  t.current += value; t.blockSum += value; t.sum += value;
}
const blockVariance = (squares, sum, n) => (n > 1 ? Math.max(0, (squares - sum * sum / n) * n / (n - 1)) : 0);
function tallyClose(t, n) {
  t.blockSquares += t.current * t.current;
  t.variance += blockVariance(t.blockSquares, t.blockSum, n);
  t.sample = -1; t.current = 0; t.blockSum = 0; t.blockSquares = 0;
}

// ---- ray paths ------------------------------------------------------------------------------------------
const MAX_PATH_NODES = 20000, PATHS_RETURNED = 40;
/** Tree of surface sequences: each ray carries its node, so a path costs one map lookup per surface. */
function createPathTree() {
  const root = { parent: null, step: null, children: new Map(), ends: new Map() };
  const other = { parent: null, step: null, children: null, ends: new Map() };      // paths beyond the size limit
  let nodes = 1;
  return {
    root,
    child(node, step) {
      if (node === other) return other;
      const key = `${step.object},${step.face},${step.event}`;
      let next = node.children.get(key);
      if (!next) {
        if (nodes >= MAX_PATH_NODES) return other;
        nodes++; node.children.set(key, next = { parent: node, step, children: new Map(), ends: new Map() });
      }
      return next;
    },
    end(node, type, object, face, fluxW) {
      const key = `${type},${object},${face}`;
      const e = node.ends.get(key);
      if (e) { e.fluxW += fluxW; e.rays++; } else node.ends.set(key, { type, object, face, fluxW, rays: 1 });
    },
    list(scene, factor) {
      const all = [], nameOf = i => (i >= 0 ? scene.objects[i].name : "ambient medium"), faceOf = (i, f) => (f >= 0 ? scene.objects[i].faces[f].name : null);
      const visit = node => {
        for (const e of node.ends.values()) all.push({ node, e });
        for (const next of node.children?.values() || []) visit(next);
      };
      visit(root); if (other.ends.size) visit(other);
      all.sort((a, b) => b.e.fluxW - a.e.fluxW);
      const shown = all.filter(x => x.node !== other).slice(0, PATHS_RETURNED);
      const paths = shown.map(({ node, e }) => {
        const steps = [];
        for (let n = node; n?.step; n = n.parent) steps.push({ object: nameOf(n.step.object), face: faceOf(n.step.object, n.step.face), event: n.step.event });
        return { fluxW: e.fluxW * factor, rays: e.rays, steps: steps.reverse(),
          end: { type: e.type, object: e.type === "absorbed" || e.type === "bulk" ? nameOf(e.object) : null, face: e.type === "absorbed" ? faceOf(e.object, e.face) : null } };
      });
      const total = all.reduce((s, x) => s + x.e.fluxW, 0) * factor;
      return { paths, pathCount: all.length, otherPathsW: Math.max(0, total - paths.reduce((s, p) => s + p.fluxW, 0)) };
    },
  };
}

// ---- full trace -----------------------------------------------------------------------------------------
/**
 * Trace every source at every wavelength. options.rayCountCap limits rays per source per wavelength (preview).
 * With settings.targetErrorPercent, the whole launch is repeated with new random rays until every map and intensity
 * total has at most that standard error (or settings.maxRounds is reached); results are the average of the rounds.
 * Returns a raytrace3d-result/1 object. Its *StdErrW fields are one standard error, or null when the rays are placed on a
 * regular grid (that error is systematic, not statistical).
 */
export function traceScene(document, options = {}) {
  const started = Date.now();
  const scene = compileScene(document);
  const s = scene.settings;
  const rng = createRng(s.randomSeed);
  const totals = { emittedW: 0, absorbedW: 0, escapedW: 0, lostW: 0, raysTraced: 0, segments: 0 };
  const faceStats = new Map();
  const statOf = key => {
    let st = faceStats.get(key);
    if (!st) faceStats.set(key, st = { incidentW: 0, absorbedW: 0, reflectedW: 0, transmittedW: 0, hits: 0, incident: newTally(), absorbed: newTally() });
    return st;
  };
  const tallies = { absorbed: newTally(), escaped: newTally(), lost: newTally() };
  const volumeW = new Float64Array(scene.objects.length + 1);               // absorbed inside each solid; last: ambient medium
  const paths = createPathTree();
  let sample = -1;
  const randomised = scene.sources.every(src => src.kind === "area" || (src.kind === "point" ? src.point : src.grid).sampling === "random");
  const analyses = scene.analyses.map(a => {
    const size = a.nx * a.ny;
    return a.kind === "intensity" ? { ...a, grid: new Float64Array(size), hits: 0, tally: newTally() }
      : { ...a, grid: new Float64Array(size), xyz: new Float64Array(3 * size), hits: 0, tally: newTally(),
        // per-pixel version of a tally (see newTally)
        pixel: { sample: new Int32Array(size).fill(-1), current: new Float64Array(size), sum: new Float64Array(size), squares: new Float64Array(size), variance: new Float64Array(size) } };
  });
  const maps = analyses.filter(a => a.kind === "irradiance"), intensities = analyses.filter(a => a.kind === "intensity");
  const depositDirection = (a, d, flux) => {
    const theta = Math.acos(Math.max(-1, Math.min(1, dot(d, a.axis))));
    if (theta > a.thetaMax) return;
    let phi = Math.atan2(dot(d, a.v), dot(d, a.u)); if (phi < 0) phi += 2 * Math.PI;
    const it = Math.min(a.nx - 1, Math.floor(theta / a.thetaMax * a.nx)), ip = Math.min(a.ny - 1, Math.floor(phi / (2 * Math.PI) * a.ny));
    a.grid[ip * a.nx + it] += flux; a.hits++;
    tallyAdd(a.tally, sample, flux);
  };
  const analysesAt = new Map();
  for (const a of maps) {
    const key = `${a.objectId}/${a.face}`;
    analysesAt.set(key, [...(analysesAt.get(key) || []), a]);
  }
  const deposit = (a, [u, v], flux, xyz) => {
    const [u0, u1, v0, v1] = a.extent;
    if (u < u0 || u > u1 || v < v0 || v > v1) return;
    const ix = Math.min(a.nx - 1, Math.floor((u - u0) / (u1 - u0) * a.nx));
    const iy = Math.min(a.ny - 1, Math.floor((v - v0) / (v1 - v0) * a.ny));
    const k = iy * a.nx + ix;
    a.grid[k] += flux; a.hits++;
    tallyAdd(a.tally, sample, flux);
    const px = a.pixel;
    if (px.sample[k] !== sample) { px.squares[k] += px.current[k] * px.current[k]; px.current[k] = 0; px.sample[k] = sample; }
    px.current[k] += flux; px.sum[k] += flux;
    a.xyz[3 * k] += flux * xyz[0]; a.xyz[3 * k + 1] += flux * xyz[1]; a.xyz[3 * k + 2] += flux * xyz[2];
  };
  const totalWeight = scene.wavelengths.reduce((sum, w) => sum + w.weight, 0);
  if (!(totalWeight > 0) && scene.sources.some(src => !src.spectrum)) throw new Error("All wavelength weights are zero.");
  const escapeLength = Math.max(10, 0.5 * scene.sceneRadius);
  const display = [];
  const MAX_DISPLAY_POINTS = 60000;
  let displayPoints = 0;
  const raysPerSource = [];

  /** Trace one launched ray and all its branches. tag = { wavelength, lambdaNm?, color? } for drawing. */
  const traceOne = (start, flux0, nTable, tag, show, lambdaNm) => {
    const xyz = cieXYZ(lambdaNm);                      // for true-colour irradiance maps
    totals.emittedW += flux0; totals.raysTraced++;
    if (onProgress && totals.raysTraced % 500 === 0 && Date.now() - lastProgress > 200) { lastProgress = Date.now(); onProgress(Math.min(1, totals.raysTraced / (planned * expectedRounds))); }
    const newPoly = (p, fluxW) => { const poly = { ...tag, fluxW, points: [p] }; display.push(poly); displayPoints++; return poly; };
    const threshold = flux0 * s.fluxThreshold;
    const stack = [{ p: start.p, d: start.d, flux: flux0, inside: -1, depth: 0, node: paths.root, poly: show && displayPoints < MAX_DISPLAY_POINTS ? newPoly(start.p, flux0) : null }];
    while (stack.length) {
      const ray = stack.pop();
      const step = stepRay(scene, ray.p, ray.d, ray.inside, nTable, rng);
      if (!step) {
        // The way out is not attenuated, even in an absorbing ambient medium: it has no defined length.
        totals.escapedW += ray.flux; tallyAdd(tallies.escaped, sample, ray.flux);
        paths.end(ray.node, "escaped", -1, -1, ray.flux);
        for (const a of intensities) depositDirection(a, ray.d, ray.flux);
        if (ray.poly) { ray.poly.points.push(add(ray.p, scale(ray.d, escapeLength))); displayPoints++; }
        continue;
      }
      totals.segments++;
      if (ray.poly) { ray.poly.points.push(step.point); displayPoints++; }
      const alpha = nTable.alpha ? (ray.inside >= 0 ? nTable.alpha.objects[ray.inside] : nTable.alpha.ambient) : 0;
      if (alpha > 0) {
        const path = sub(step.point, ray.p), left = ray.flux * Math.exp(-alpha * Math.sqrt(dot(path, path))), taken = ray.flux - left;
        totals.absorbedW += taken; tallyAdd(tallies.absorbed, sample, taken);
        const medium = ray.inside >= 0 ? scene.objects[ray.inside].first : -1;
        volumeW[medium >= 0 ? medium : scene.objects.length] += taken;
        paths.end(ray.node, "bulk", medium, -1, taken);
        ray.flux = left;
      }
      const key = `${step.object.id}/${step.face.name}`;
      const stat = statOf(key), faceIndex = step.object.faces.indexOf(step.face);
      stat.incidentW += ray.flux; stat.hits++; tallyAdd(stat.incident, sample, ray.flux);
      for (const a of analysesAt.get(key) || []) deposit(a, step.uv, ray.flux, xyz);
      let branches = step.branches;
      if (s.rayHandling === "monteCarlo") {
        let u = rng(), chosen = branches[branches.length - 1];
        for (const b of branches) { if (u < b.fraction) { chosen = b; break; } u -= b.fraction; }
        branches = [{ ...chosen, fraction: 1 }];
      }
      const ordered = [...branches].sort((a, b) => b.fraction - a.fraction);
      let continued = false;
      for (const b of ordered) {
        const f = ray.flux * b.fraction;
        if (b.kind === "absorb") {
          totals.absorbedW += f; stat.absorbedW += f; tallyAdd(tallies.absorbed, sample, f); tallyAdd(stat.absorbed, sample, f);
          paths.end(ray.node, "absorbed", step.object.first, faceIndex, f);
          continue;
        }
        stat[b.kind === "reflect" ? "reflectedW" : "transmittedW"] += f;
        const node = paths.child(ray.node, { object: step.object.first, face: faceIndex, event: b.kind });
        if (f < threshold || ray.depth + 1 >= s.maxIntersections) {
          totals.lostW += f; tallyAdd(tallies.lost, sample, f); paths.end(node, "lost", -1, -1, f);
          continue;
        }
        let poly = null;
        if (ray.poly && displayPoints < MAX_DISPLAY_POINTS) {
          if (!continued) { poly = ray.poly; continued = true; } else poly = newPoly(step.point, f);
        }
        stack.push({ p: step.point, d: b.d, flux: f, inside: b.inside, depth: ray.depth + 1, node, poly });
      }
    }
  };

  // Progress (full traces in the worker): planned launches, reported at most every 200 ms.
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  const planned = Math.max(1, scene.sources.reduce((sum, src) => sum + Math.min(src.rayCount, options.rayCountCap ?? Infinity) * (src.spectrum ? 1 : scene.wavelengths.length), 0));
  let lastProgress = Date.now();

  const spectra = [];
  // One round launches every source once; see settings.targetErrorPercent above.
  const target = randomised && options.rayCountCap === undefined ? s.targetError : 0;
  const closeBlock = n => {
    for (const t of [...Object.values(tallies), ...analyses.map(a => a.tally)]) tallyClose(t, n);
    for (const st of faceStats.values()) { tallyClose(st.incident, n); tallyClose(st.absorbed, n); }
    for (const { pixel: px } of maps) for (let k = 0; k < px.sum.length; k++) {
      if (px.sample[k] < 0) continue;
      px.variance[k] += blockVariance(px.squares[k] + px.current[k] * px.current[k], px.sum[k], n);
      px.sample[k] = -1; px.current[k] = px.sum[k] = px.squares[k] = 0;
    }
  };
  /** Largest relative standard error among the maps' and intensities' totals (without any: absorbed and escaped). */
  const worstError = () => {
    const watched = (analyses.length ? analyses.map(a => a.tally) : [tallies.absorbed, tallies.escaped]).filter(t => t.sum > 0);
    return watched.reduce((worst, t) => Math.max(worst, Math.sqrt(t.variance) / t.sum), 0);
  };
  let rounds = 0, expectedRounds = 1, reached = null;
  for (;;) {
    rounds++;
    for (const src of scene.sources) launch(src, rounds === 1);
    if (!(target > 0)) break;
    const error = worstError();
    reached = error <= target;
    if (reached || rounds >= s.maxRounds) break;
    expectedRounds = Math.min(s.maxRounds, Math.max(rounds + 1, Math.ceil(rounds * (error / target) ** 2)));
  }
  if (reached === false) scene.warnings.push(`The requested accuracy (${s.targetError * 100} %) was not reached in ${rounds} rounds. Raise the rays per source or the maximum rounds.`);

  function launch(src, first) {
    const starts = sampleSource(src, rng, options.rayCountCap ?? Infinity);
    if (first) raysPerSource.push({ id: src.id, rays: starts.length });
    const stride = first && s.displayRays > 0 ? Math.max(1, Math.ceil(starts.length / s.displayRays)) : Infinity;
    if (src.spectrum) {
      // Continuous spectrum: each ray draws its own wavelength (probability ∝ spectral power, equal flux per ray).
      const id = `${src.id}:spectrum`;
      if (first) spectra.push({ id, label: `${src.name}: ${src.spectrum.description}`, lambdaNm: null, weight: null, color: null,
        spectrum: { kind: src.spectrum.kind, minNm: src.spectrum.minNm, maxNm: src.spectrum.maxNm } });
      const flux0 = src.powerW / starts.length;
      if (!(flux0 > 0)) return;
      starts.forEach((start, i) => {
        sample++;
        const lambdaNm = src.spectrum.sample(rng());
        traceOne(start, flux0, indexTable(scene, lambdaNm), { wavelength: id, lambdaNm, color: wavelengthColor(lambdaNm) }, i % stride === 0, lambdaNm);
      });
      closeBlock(starts.length);
      return;
    }
    starts.forEach((start, i) => {
      sample++;
      scene.wavelengths.forEach((w, li) => {
        const flux0 = src.powerW * (w.weight / totalWeight) / starts.length;
        if (flux0 > 0) traceOne(start, flux0, scene.indices[li], { wavelength: w.id }, i % stride === 0, w.lambdaNm);
      });
    });
    closeBlock(starts.length);
  }

  // Average over the rounds (a factor of exactly 1 for a single round).
  const perRound = 1 / rounds;
  const stdErr = t => (randomised && t ? Math.sqrt(t.variance) * perRound : null);
  for (const key of ["emittedW", "absorbedW", "escapedW", "lostW"]) totals[key] *= perRound;
  Object.assign(totals, { absorbedStdErrW: stdErr(tallies.absorbed), escapedStdErrW: stdErr(tallies.escaped), lostStdErrW: stdErr(tallies.lost) });
  for (const a of analyses) { for (let k = 0; k < a.grid.length; k++) a.grid[k] *= perRound; if (a.xyz) for (let k = 0; k < a.xyz.length; k++) a.xyz[k] *= perRound; }
  const faceReport = st => (st ? { incidentW: st.incidentW * perRound, absorbedW: st.absorbedW * perRound, reflectedW: st.reflectedW * perRound, transmittedW: st.transmittedW * perRound,
    hits: st.hits, incidentStdErrW: stdErr(st.incident), absorbedStdErrW: stdErr(st.absorbed) }
    : { incidentW: 0, absorbedW: 0, reflectedW: 0, transmittedW: 0, hits: 0, incidentStdErrW: randomised ? 0 : null, absorbedStdErrW: randomised ? 0 : null });
  return {
    schema: "raytrace3d-result/1",
    solver: "browser (trace3d.js)",
    rayHandling: s.rayHandling,
    rayCountCap: Number.isFinite(options.rayCountCap) ? options.rayCountCap : null,
    raysPerSource,
    rounds, targetError: target || null, targetReached: reached,
    totals,
    wavelengths: [...(scene.sources.some(src => !src.spectrum) ? scene.wavelengths.map(({ id, label, lambdaNm, weight, color }) => ({ id, label, lambdaNm, weight, color })) : []), ...spectra],
    objects: scene.objects.filter(o => o.index === o.first).map(o => ({ id: o.id, name: o.name, volumeAbsorbedW: volumeW[o.index] * perRound,
      faces: Object.fromEntries(o.faces.map(f => [f.name, faceReport(faceStats.get(`${o.id}/${f.name}`))])) })),
    ambientAbsorbedW: volumeW[scene.objects.length] * perRound,
    ...paths.list(scene, perRound),
    analyses: analyses.map(a => {
      if (a.kind === "intensity") return intensityResult(a, stdErr(a.tally));
      const [u0, u1, v0, v1] = a.extent;
      const du = (u1 - u0) / a.nx, dv = (v1 - v0) / a.ny, area = du * dv;
      let totalW = 0, peak = 0, peakAt = -1, cu = 0, cv = 0;
      const wPerMm2 = new Array(a.grid.length);
      for (let iy = 0; iy < a.ny; iy++) for (let ix = 0; ix < a.nx; ix++) {
        const flux = a.grid[iy * a.nx + ix];
        wPerMm2[iy * a.nx + ix] = flux / area;
        totalW += flux; if (flux / area > peak) { peak = flux / area; peakAt = iy * a.nx + ix; }
        cu += flux * (u0 + (ix + 0.5) * du); cv += flux * (v0 + (iy + 0.5) * dv);
      }
      return { id: a.id, name: a.name, kind: a.kind, object: a.objectId, face: a.face, display: a.display, pixels: [a.nx, a.ny], extentMm: a.extent,
        wPerMm2, totalW, totalStdErrW: stdErr(a.tally), peakWPerMm2: peak,
        peakStdErrWPerMm2: randomised ? (peakAt >= 0 ? Math.sqrt(a.pixel.variance[peakAt]) * perRound / area : 0) : null, centroidMm: totalW > 0 ? [cu / totalW, cv / totalW] : null, hits: a.hits,
        // CIE XYZ per pixel (flux × colour-matching function, summed; 3 values per pixel, row-major) for true-colour display
        xyz: Array.from(a.xyz, v => v / area) };
    }),
    displayRays: display,
    warnings: scene.warnings,
    elapsedMs: Date.now() - started,
  };
}

/**
 * Far-field result: wPerSr per direction bin (row = azimuth about the axis, column = polar angle), its average over
 * azimuth, and the half angle where that average first falls to half of its maximum (null if it never does).
 */
function intensityResult(a, totalStdErrW) {
  const dTheta = a.thetaMax / a.nx, dPhi = 2 * Math.PI / a.ny;
  const solidAngle = it => dPhi * (Math.cos(it * dTheta) - Math.cos((it + 1) * dTheta));
  const wPerSr = new Array(a.grid.length), profile = new Array(a.nx).fill(0);
  let totalW = 0, peak = 0;
  for (let ip = 0; ip < a.ny; ip++) for (let it = 0; it < a.nx; it++) {
    const k = ip * a.nx + it;
    wPerSr[k] = a.grid[k] / solidAngle(it); totalW += a.grid[k]; peak = Math.max(peak, wPerSr[k]);
    profile[it] += wPerSr[k] / a.ny;
  }
  const deg = 180 / Math.PI, top = Math.max(...profile), from = profile.indexOf(top);
  let half = null;
  for (let it = from + 1; it < a.nx && top > 0; it++) if (profile[it] <= top / 2) {
    const f = (profile[it - 1] - top / 2) / (profile[it - 1] - profile[it]);
    half = (it - 0.5 + f) * dTheta * deg; break;
  }
  return { id: a.id, name: a.name, kind: "intensity", axis: a.axis, thetaMaxDeg: a.thetaMax * deg, bins: [a.nx, a.ny], wPerSr, profileWPerSr: profile,
    totalW, totalStdErrW, peakWPerSr: peak, halfAngleDeg: half, hits: a.hits };
}

/** Triangles of every face in world coordinates, for the viewer: [{ objectId, face, positions, normals }]. */
export function tessellateScene(scene) {
  const meshes = [];
  for (const o of scene.objects) for (const face of o.faces) {
    if (o.mesh) {                                                              // imported parts can be large: fill the arrays directly
      const { P, I, N, corner } = o.mesh, count = face.members.length, positions = new Float32Array(count * 9), normals = new Float32Array(count * 9);
      face.members.forEach((t, j) => { for (let c = 0; c < 3; c++) {
        const q = 3 * I[3 * t + c], at = 9 * t + 3 * c, p = [P[q], P[q + 1], P[q + 2]], n = corner ? [corner[at], corner[at + 1], corner[at + 2]] : [N[3 * t], N[3 * t + 1], N[3 * t + 2]];
        for (let i = 0; i < 3; i++) { positions[9 * j + 3 * c + i] = dot(o.R[i], p) + o.position[i]; normals[9 * j + 3 * c + i] = dot(o.R[i], n); }
      } });
      meshes.push({ objectId: o.id, objectIndex: o.index, face: face.name, property: o.propertyOf(face.name), solid: o.solid, skipped: o.skipped, positions, normals });
      continue;
    }
    const tris = face.tess();
    const positions = new Float32Array(tris.length * 9), normals = new Float32Array(tris.length * 9);
    let k = 0;
    for (const tri of tris) for (const v of tri) {
      const p = add(mul(o.R, v.p), o.position), n = mul(o.R, v.n);
      positions.set(p, k); normals.set(n, k); k += 3;
    }
    meshes.push({ objectId: o.id, objectIndex: o.index, face: face.name, property: o.propertyOf(face.name), solid: o.solid, skipped: o.skipped, positions, normals });
  }
  return meshes;
}
