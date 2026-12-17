// Imported CAD parts as triangle meshes: STL (text and binary) and OBJ reading, storage in the project file, splitting
// into surfaces at sharp edges, and ray intersection with a bounding-volume hierarchy.
//
// Stored mesh (document.raytraceMeshes[id]): { format: "raytrace-mesh/1", name, vertices, triangles, points, indices }
// with points (Float32 xyz) and indices (Uint32) as base64. Lengths are in the file's own unit; object.mesh.scale converts to mm.

export const MESH_FORMAT = "raytrace-mesh/1";
export const MAX_TRIANGLES = 200000;
const T_MIN = 1e-7;

const toBase64 = array => {
  const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
};
const fromBase64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0)).buffer;

// ---- file formats ---------------------------------------------------------------------------------------
function readBinaryStl(view, count) {
  const corners = new Float64Array(count * 9);
  for (let i = 0; i < count; i++) for (let k = 0; k < 9; k++) corners[9 * i + k] = view.getFloat32(84 + 50 * i + 12 + 4 * k, true);
  return corners;
}

function readTextStl(text) {
  const out = [], number = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi;
  for (let m = number.exec(text); m; m = number.exec(text)) out.push(Number(m[1]), Number(m[2]), Number(m[3]));
  if (!out.length || out.length % 9) throw new Error("the STL text is damaged or has no triangles");
  return Float64Array.from(out);
}

function readObj(text) {
  const points = [], out = [];
  for (const line of text.split(/\r?\n/)) {
    const part = line.trim().split(/\s+/);
    if (part[0] === "v") points.push(part.slice(1, 4).map(Number));
    else if (part[0] === "f") {
      const corner = part.slice(1).map(s => { const i = parseInt(s, 10); return points[i < 0 ? points.length + i : i - 1]; });
      if (corner.length < 3 || corner.some(p => !p)) throw new Error("the OBJ file refers to a missing point");
      for (let i = 1; i < corner.length - 1; i++) out.push(...corner[0], ...corner[i], ...corner[i + 1]);
    }
  }
  if (!out.length) throw new Error("the OBJ file has no faces");
  return Float64Array.from(out);
}

/** Read an STL or OBJ file (ArrayBuffer) into a stored mesh. Equal corners are merged, zero-area triangles dropped. */
export function importMesh(fileName, buffer) {
  const extension = String(fileName).toLowerCase().split(".").pop(), bytes = new Uint8Array(buffer);
  if (/^(step|stp|iges|igs|sldprt|ipt|x_t|3dm|f3d|prt)$/.test(extension)) {
    throw new Error(`.${extension} files are not supported yet. Export the part from your CAD program as STL (fine resolution) or OBJ`);
  }
  let corners;
  if (extension === "obj") corners = readObj(new TextDecoder().decode(bytes));
  else if (extension === "stl") {
    const view = new DataView(buffer), count = bytes.length >= 84 ? view.getUint32(80, true) : 0;
    // Many binary files also start with "solid", so the size decides.
    corners = count > 0 && bytes.length >= 84 + 50 * count && bytes.length < 84 + 50 * count + 1024 ? readBinaryStl(view, count) : readTextStl(new TextDecoder().decode(bytes));
  } else throw new Error("choose an .stl or .obj file");
  return buildMesh(String(fileName), corners);
}

/** Stored mesh from triangle corners (9 numbers per triangle). */
export function buildMesh(name, corners) {
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < corners.length; i++) {
    if (!Number.isFinite(corners[i])) throw new Error("the file contains invalid coordinates");
    min[i % 3] = Math.min(min[i % 3], corners[i]); max[i % 3] = Math.max(max[i % 3], corners[i]);
  }
  const size = Math.max(...max.map((v, i) => v - min[i]));
  if (!(size > 0)) throw new Error("the part has no size");
  const cell = size * 1e-6, ids = new Map(), points = [], indices = [];
  // Merge within one cell, also looking at neighbouring cells so a corner near a cell border still finds its partner.
  const idOf = (x, y, z) => {
    const c = [x, y, z].map(v => Math.floor(v / cell));
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let e = -1; e <= 1; e++) {
      const id = ids.get(`${c[0] + a},${c[1] + b},${c[2] + e}`);
      if (id !== undefined && Math.hypot(points[3 * id] - x, points[3 * id + 1] - y, points[3 * id + 2] - z) <= cell) return id;
    }
    const id = points.length / 3;
    points.push(x, y, z); ids.set(c.join(), id);
    return id;
  };
  for (let i = 0; i < corners.length; i += 9) {
    const [a, b, c] = [0, 3, 6].map(k => idOf(corners[i + k], corners[i + k + 1], corners[i + k + 2]));
    if (a !== b && b !== c && a !== c) indices.push(a, b, c);
  }
  const triangles = indices.length / 3;
  if (!triangles) throw new Error("the part has no usable triangles");
  if (triangles > MAX_TRIANGLES) throw new Error(`the part has ${triangles} triangles; the limit is ${MAX_TRIANGLES}. Export it with a coarser resolution`);
  return { format: MESH_FORMAT, name, vertices: points.length / 3, triangles, points: toBase64(Float32Array.from(points)), indices: toBase64(Uint32Array.from(indices)) };
}

// ---- surfaces -------------------------------------------------------------------------------------------
const cache = new Map();                                    // compiled meshes, newest last

/**
 * Surfaces and search tree of a stored mesh. Triangles belong to one surface while neighbours meet at less than
 * creaseDeg; surfaces are numbered "face 1", "face 2", … from the largest. With smooth, normals vary across a curved surface.
 */
export function compileMesh(stored, { scale = 1, creaseDeg = 20, smooth = true } = {}) {
  if (stored?.format !== MESH_FORMAT) throw new Error("the imported part is missing or damaged; import it again");
  const key = `${scale}|${creaseDeg}|${smooth}|${stored.points.length}|${stored.points}|${stored.indices}`;
  const known = cache.get(key);
  if (known) { cache.delete(key); cache.set(key, known); return known; }
  const P = Float64Array.from(new Float32Array(fromBase64(stored.points)), v => v * scale), I = new Uint32Array(fromBase64(stored.indices));
  const count = I.length / 3;
  if (I.length !== 3 * stored.triangles || P.length !== 3 * stored.vertices || I.some(i => i >= stored.vertices)) throw new Error("the imported part is damaged; import it again");

  // Make every triangle turn the same way as its neighbours, then outwards.
  const edgeKey = (a, b) => (a < b ? a * 4294967296 + b : b * 4294967296 + a), edges = new Map();
  for (let t = 0; t < count; t++) for (let k = 0; k < 3; k++) {
    const e = edgeKey(I[3 * t + k], I[3 * t + (k + 1) % 3]);
    const list = edges.get(e); if (list) list.push(t); else edges.set(e, [t]);
  }
  let closed = true;
  for (const list of edges.values()) if (list.length !== 2) { closed = false; break; }
  const directed = (t, a, b) => [0, 1, 2].some(k => I[3 * t + k] === a && I[3 * t + (k + 1) % 3] === b);
  const seen = new Uint8Array(count);
  for (let start = 0; start < count; start++) {
    if (seen[start]) continue;
    const shell = [start]; seen[start] = 1;
    for (let q = 0; q < shell.length; q++) {
      const t = shell[q];
      for (let k = 0; k < 3; k++) {
        const a = I[3 * t + k], b = I[3 * t + (k + 1) % 3], list = edges.get(edgeKey(a, b));
        if (list.length !== 2) continue;
        const other = list[0] === t ? list[1] : list[0];
        if (seen[other]) continue;
        if (directed(other, a, b)) { const x = I[3 * other + 1]; I[3 * other + 1] = I[3 * other + 2]; I[3 * other + 2] = x; }
        seen[other] = 1; shell.push(other);
      }
    }
    let volume = 0;
    for (const t of shell) {
      const [a, b, c] = [0, 1, 2].map(k => 3 * I[3 * t + k]);
      volume += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1]) + P[a + 1] * (P[b + 2] * P[c] - P[b] * P[c + 2]) + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
    }
    if (closed && volume < 0) for (const t of shell) { const x = I[3 * t + 1]; I[3 * t + 1] = I[3 * t + 2]; I[3 * t + 2] = x; }
  }

  const N = new Float64Array(3 * count), area = new Float64Array(count);
  for (let t = 0; t < count; t++) {
    const [a, b, c] = [0, 1, 2].map(k => 3 * I[3 * t + k]);
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.sqrt(x * x + y * y + z * z);
    area[t] = l / 2; if (l > 0) { N[3 * t] = x / l; N[3 * t + 1] = y / l; N[3 * t + 2] = z / l; }
  }

  const limit = Math.cos(creaseDeg * Math.PI / 180), group = new Int32Array(count).fill(-1), groups = [];
  for (let start = 0; start < count; start++) {
    if (group[start] >= 0) continue;
    const members = [start], id = groups.length; group[start] = id;
    for (let q = 0; q < members.length; q++) {
      const t = members[q];
      for (let k = 0; k < 3; k++) {
        const list = edges.get(edgeKey(I[3 * t + k], I[3 * t + (k + 1) % 3]));
        if (list.length !== 2) continue;
        const other = list[0] === t ? list[1] : list[0];
        if (group[other] >= 0 || N[3 * t] * N[3 * other] + N[3 * t + 1] * N[3 * other + 1] + N[3 * t + 2] * N[3 * other + 2] < limit) continue;
        group[other] = id; members.push(other);
      }
    }
    groups.push({ members, area: members.reduce((s, t) => s + area[t], 0) });
  }
  // Largest first; equal areas (the sides of a block) keep the order of the file, whatever rounding does to their sums.
  const order = groups.map((_, i) => i).sort((a, b) => (Math.abs(groups[a].area - groups[b].area) > 1e-6 * (groups[a].area + groups[b].area) ? groups[b].area - groups[a].area : a - b));
  const rank = new Int32Array(groups.length); order.forEach((g, i) => { rank[g] = i; });
  for (let t = 0; t < count; t++) group[t] = rank[group[t]];

  const faces = order.map((g, i) => {
    const { members, area: total } = groups[g], mean = [0, 0, 0], centre = [0, 0, 0];
    let flat = true;
    for (const t of members) for (let k = 0; k < 3; k++) {
      mean[k] += N[3 * t + k] * area[t]; centre[k] += (P[3 * I[3 * t] + k] + P[3 * I[3 * t + 1] + k] + P[3 * I[3 * t + 2] + k]) / 3 * area[t] / (total || 1);
    }
    const l = Math.hypot(...mean), first = 3 * members.reduce((best, t) => (area[t] > area[best] ? t : best), members[0]);
    for (const t of members) if (area[t] > 1e-9 * total && N[3 * t] * N[first] + N[3 * t + 1] * N[first + 1] + N[3 * t + 2] * N[first + 2] < 1 - 1e-9) { flat = false; break; }
    // Flat chart for irradiance maps: the plane across the mean normal (none when the surface closes on itself).
    let chart = null, extent = null;
    if (l > 0.05 * total) {
      const n = mean.map(v => v / l), pick = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      let u = [pick[1] * n[2] - pick[2] * n[1], pick[2] * n[0] - pick[0] * n[2], pick[0] * n[1] - pick[1] * n[0]];
      const ul = Math.hypot(...u); u = u.map(v => v / ul);
      const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
      chart = { centre, u, v }; extent = [Infinity, -Infinity, Infinity, -Infinity];
      for (const t of members) for (let k = 0; k < 3; k++) {
        const q = 3 * I[3 * t + k], d = [P[q] - centre[0], P[q + 1] - centre[1], P[q + 2] - centre[2]];
        const a = d[0] * u[0] + d[1] * u[1] + d[2] * u[2], b = d[0] * v[0] + d[1] * v[1] + d[2] * v[2];
        extent[0] = Math.min(extent[0], a); extent[1] = Math.max(extent[1], a); extent[2] = Math.min(extent[2], b); extent[3] = Math.max(extent[3], b);
      }
    }
    return { name: `face ${i + 1}`, members, areaMm2: total, flat, chart, extent };
  });

  // Corner normals, averaged by corner angle within one surface.
  const corner = smooth && faces.some(f => !f.flat) ? new Float64Array(9 * count) : null;
  if (corner) for (const face of faces) {
    if (face.flat) { for (const t of face.members) for (let k = 0; k < 9; k++) corner[9 * t + k] = N[3 * t + k % 3]; continue; }
    const sums = new Map();
    for (const t of face.members) for (let k = 0; k < 3; k++) {
      const a = 3 * I[3 * t + k], b = 3 * I[3 * t + (k + 1) % 3], c = 3 * I[3 * t + (k + 2) % 3];
      const u = [P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], v = [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]];
      const w = Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (Math.hypot(...u) * Math.hypot(...v) || 1))));
      const s = sums.get(a) || [0, 0, 0]; for (let i = 0; i < 3; i++) s[i] += w * N[3 * t + i]; sums.set(a, s);
    }
    for (const t of face.members) for (let k = 0; k < 3; k++) {
      const s = sums.get(3 * I[3 * t + k]), l = Math.hypot(...s) || 1;
      for (let i = 0; i < 3; i++) corner[9 * t + 3 * k + i] = s[i] / l;
    }
  }

  const tree = buildTree(P, I, count);
  let radius = 0; const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) {
    radius = Math.max(radius, Math.hypot(P[i], P[i + 1], P[i + 2]));
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], P[i + k]); max[k] = Math.max(max[k], P[i + k]); }
  }
  const mesh = { P, I, N, corner, group, closed, radius, min, max, triangles: count, tree,
    faces: faces.map((f, index) => ({ name: f.name, extent: f.extent, areaMm2: f.areaMm2, flat: f.flat, chart: f.chart, index, members: f.members,
      tess: () => f.members.map(t => [0, 1, 2].map(k => ({ p: [0, 1, 2].map(i => P[3 * I[3 * t + k] + i]), n: [0, 1, 2].map(i => (corner ? corner[9 * t + 3 * k + i] : N[3 * t + i])) }))) })) };
  cache.set(key, mesh);
  if (cache.size > 8) cache.delete(cache.keys().next().value);
  return mesh;
}

// ---- intersection ---------------------------------------------------------------------------------------
/** Boxes as 6 numbers per node; child = first child (the second follows), or −1 − first for a leaf of `size` triangles. */
function buildTree(P, I, count) {
  const order = Uint32Array.from({ length: count }, (_, i) => i), centre = new Float64Array(3 * count), low = new Float64Array(3 * count), high = new Float64Array(3 * count);
  for (let t = 0; t < count; t++) for (let k = 0; k < 3; k++) {
    const a = P[3 * I[3 * t] + k], b = P[3 * I[3 * t + 1] + k], c = P[3 * I[3 * t + 2] + k];
    low[3 * t + k] = Math.min(a, b, c); high[3 * t + k] = Math.max(a, b, c); centre[3 * t + k] = (low[3 * t + k] + high[3 * t + k]) / 2;
  }
  const box = [], child = [], size = [];
  const node = () => { box.push(0, 0, 0, 0, 0, 0); child.push(0); size.push(0); return child.length - 1; };
  const work = [[node(), 0, count]];
  while (work.length) {
    const [id, from, to] = work.pop(), b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++) for (let k = 0; k < 3; k++) {
      const t = 3 * order[i] + k;
      b[k] = Math.min(b[k], low[t]); b[k + 3] = Math.max(b[k + 3], high[t]); c[k] = Math.min(c[k], centre[t]); c[k + 3] = Math.max(c[k + 3], centre[t]);
    }
    const pad = 1e-9 * (1 + Math.max(...b.map(Math.abs)));
    for (let k = 0; k < 3; k++) { box[6 * id + k] = b[k] - pad; box[6 * id + k + 3] = b[k + 3] + pad; }
    const spread = [c[3] - c[0], c[4] - c[1], c[5] - c[2]], axis = spread.indexOf(Math.max(...spread));
    if (to - from <= 4 || !(spread[axis] > 0)) { child[id] = -1 - from; size[id] = to - from; continue; }
    const part = order.slice(from, to).sort((x, y) => centre[3 * x + axis] - centre[3 * y + axis]);
    order.set(part, from);
    const middle = (from + to) >> 1, first = node(); node();
    child[id] = first;
    work.push([first, from, middle], [first + 1, middle, to]);
  }
  return { order, box: Float64Array.from(box), child: Int32Array.from(child), size: Uint32Array.from(size) };
}

const stack = new Int32Array(128);
/** Every hit of a ray: { t, face (index), n (shading normal), ng (true normal of the triangle), uv }. */
export function meshHits(mesh, p, d) {
  const { P, I, N, corner, group, tree } = mesh, { order, box, child, size } = tree, out = [];
  const ix = 1 / d[0], iy = 1 / d[1], iz = 1 / d[2];
  let top = 0; stack[top++] = 0;
  while (top) {
    const id = stack[--top], b = 6 * id;
    let t0 = 0, t1 = Infinity, a = (box[b] - p[0]) * ix, c = (box[b + 3] - p[0]) * ix;
    // A ray lying in a slab plane gives 0·∞ = NaN, which these comparisons ignore.
    if (a > c) { const x = a; a = c; c = x; } if (a > t0) t0 = a; if (c < t1) t1 = c;
    a = (box[b + 1] - p[1]) * iy; c = (box[b + 4] - p[1]) * iy; if (a > c) { const x = a; a = c; c = x; } if (a > t0) t0 = a; if (c < t1) t1 = c;
    a = (box[b + 2] - p[2]) * iz; c = (box[b + 5] - p[2]) * iz; if (a > c) { const x = a; a = c; c = x; } if (a > t0) t0 = a; if (c < t1) t1 = c;
    if (t0 > t1) continue;
    if (child[id] >= 0) { stack[top++] = child[id]; stack[top++] = child[id] + 1; continue; }
    const from = -1 - child[id];
    for (let i = from; i < from + size[id]; i++) {
      const t = order[i], A = 3 * I[3 * t], B = 3 * I[3 * t + 1], C = 3 * I[3 * t + 2];
      const e1x = P[B] - P[A], e1y = P[B + 1] - P[A + 1], e1z = P[B + 2] - P[A + 2], e2x = P[C] - P[A], e2y = P[C + 1] - P[A + 1], e2z = P[C + 2] - P[A + 2];
      const qx = d[1] * e2z - d[2] * e2y, qy = d[2] * e2x - d[0] * e2z, qz = d[0] * e2y - d[1] * e2x, det = e1x * qx + e1y * qy + e1z * qz;
      if (Math.abs(det) < 1e-300) continue;
      const f = 1 / det, sx = p[0] - P[A], sy = p[1] - P[A + 1], sz = p[2] - P[A + 2], u = f * (sx * qx + sy * qy + sz * qz);
      if (u < -1e-10 || u > 1 + 1e-10) continue;
      const rx = sy * e1z - sz * e1y, ry = sz * e1x - sx * e1z, rz = sx * e1y - sy * e1x, v = f * (d[0] * rx + d[1] * ry + d[2] * rz);
      if (v < -1e-10 || u + v > 1 + 1e-10) continue;
      const time = f * (e2x * rx + e2y * ry + e2z * rz);
      if (time <= T_MIN) continue;
      const ng = [N[3 * t], N[3 * t + 1], N[3 * t + 2]], face = group[t];
      // A shared edge belongs to both triangles: count the crossing once.
      if (out.some(h => Math.abs(h.t - time) < 1e-9 * (1 + time) && (h.ng[0] * d[0] + h.ng[1] * d[1] + h.ng[2] * d[2]) * (ng[0] * d[0] + ng[1] * d[1] + ng[2] * d[2]) > 0)) continue;
      let n = ng;
      if (corner && !mesh.faces[face].flat) {
        const w = 1 - u - v, k = 9 * t;
        const x = w * corner[k] + u * corner[k + 3] + v * corner[k + 6], y = w * corner[k + 1] + u * corner[k + 4] + v * corner[k + 7], z = w * corner[k + 2] + u * corner[k + 5] + v * corner[k + 8];
        const l = Math.sqrt(x * x + y * y + z * z);
        if (l > 0) n = [x / l, y / l, z / l];
      }
      const { chart } = mesh.faces[face];
      let uv = [0, 0];
      if (chart) {
        const x = p[0] + time * d[0] - chart.centre[0], y = p[1] + time * d[1] - chart.centre[1], z = p[2] + time * d[2] - chart.centre[2];
        uv = [x * chart.u[0] + y * chart.u[1] + z * chart.u[2], x * chart.v[0] + y * chart.v[1] + z * chart.v[2]];
      }
      out.push({ t: time, face, n, ng, uv });
    }
  }
  return out;
}
