// Stage 3 checks: CPC, Fresnel lens, aspheres, revolved profiles, curved mirrors, CAD meshes, arrays, scatter,
// coatings and area sources, each against an exact or independently computed answer. Run by tests/run.html.
import { compileCoating, compileScene, followRay, traceScene } from "../js/trace3d.js";
import { aspheric, asphericCap, cpcGeometry, cpcMeridian, polynomialRoots } from "../js/shapes3d.js";
import { buildMesh, compileMesh, importMesh, meshHits } from "../js/mesh3d.js";
import { compileScatter, scatteredShare } from "../js/scatter3d.js";

const deg = Math.PI / 180, near = (a, b, e) => Math.abs(a - b) <= e;
const materials = [{ id: "air", name: "n = 1", formula: "constant", n: 1 }, { id: "g", name: "Glass", formula: "constant", n: 1.5 }];
const properties = [{ id: "m", name: "Perfect mirror", kind: "mirror", reflectance: 1 }, { id: "k", name: "Black", kind: "absorber" }];
const scene = (objects, sources, analyses = [], settings = {}, extra = {}) => ({ ...extra, model: { materials, surfaceProperties: [...properties, ...(settings.properties || [])],
  wavelengths: [{ id: "w", label: "w", lambdaNm: 550, weight: 1 }], objects, sources, analyses, settings: { ambientMaterial: "air", fluxThreshold: 1e-9, maxIntersections: 2000, ...settings } } });
const beam = (direction, position, size, rayCount, shape = "circle") => ({ id: "b", name: "Beam", kind: "grid", position, direction, powerW: 1, rayCount,
  grid: { shape, diameter: size, width: size, height: size, sampling: "random" } });
const absorbedAt = (r, id, face = "front") => r.objects.find(o => o.id === id).faces[face].absorbedW;

/** Corners of simple solids for mesh tests. */
function blockCorners([w, h, d]) {
  const v = [[-w, -h, -d], [w, -h, -d], [w, h, -d], [-w, h, -d], [-w, -h, d], [w, -h, d], [w, h, d], [-w, h, d]].map(p => p.map(x => x / 2));
  return [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]].flatMap(t => t.flatMap(i => v[i]));
}
function sphereCorners(R, n) {
  const P = (i, j) => { const a = Math.PI * i / n, b = Math.PI * j / n; return [R * Math.sin(a) * Math.cos(b), R * Math.sin(a) * Math.sin(b), R * Math.cos(a)]; }, out = [];
  for (let i = 0; i < n; i++) for (let j = 0; j < 2 * n; j++) {
    if (i > 0) out.push(...P(i, j), ...P(i + 1, j), ...P(i, j + 1));
    if (i < n - 1) out.push(...P(i, j + 1), ...P(i + 1, j), ...P(i + 1, j + 1));
  }
  return out;
}
function cylinderCorners(R, L, n) {
  const out = [], P = (j, z) => [R * Math.cos(2 * Math.PI * j / n), R * Math.sin(2 * Math.PI * j / n), z];
  for (let j = 0; j < n; j++) out.push(...P(j, 0), ...P(j + 1, 0), ...P(j + 1, L), ...P(j, 0), ...P(j + 1, L), ...P(j, L), 0, 0, 0, ...P(j + 1, 0), ...P(j, 0), 0, 0, L, ...P(j, L), ...P(j + 1, L));
  return out;
}
const textStl = (c, name = "part") => `solid ${name}\n${Array.from({ length: c.length / 9 }, (_, t) => `facet normal 0 0 0\nouter loop\n${[0, 3, 6].map(k => `vertex ${c.slice(9 * t + k, 9 * t + k + 3).join(" ")}`).join("\n")}\nendloop\nendfacet`).join("\n")}\nendsolid`;
const encoded = text => new TextEncoder().encode(text).buffer;
function binaryStl(c) {
  const n = c.length / 9, view = new DataView(new ArrayBuffer(84 + 50 * n));
  "solid but binary".split("").forEach((ch, i) => view.setUint8(i, ch.charCodeAt(0)));
  view.setUint32(80, n, true);
  for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) view.setFloat32(84 + 50 * t + 12 + 4 * k, c[9 * t + k], true);
  return view.buffer;
}

export async function runShapeChecks(check) {
  // 1. Polynomial roots, including a double root.
  {
    const product = roots => roots.reduce((c, r) => [...c, 0].map((_, i) => (i ? c[i - 1] : 0) - r * (c[i] ?? 0)), [1]);
    const found = polynomialRoots(product([-2, 0.5, 1, 3]), -10, 10), part = polynomialRoots(product([-2, 0.5, 1, 3]), 0, 2);
    check("quartic roots", found.length === 4 && [-2, 0.5, 1, 3].every((r, i) => near(found[i], r, 1e-12)) && part.length === 2, { found, part });
  }

  // 2. CPC geometry: exit/entrance ratio sin θ, textbook length, and points of the parametric curve lie on the implicit one.
  {
    const a = 5, th = 25, s = Math.sin(th * deg), c = Math.cos(th * deg), m = cpcMeridian(a, th), f = a * (1 + s);
    let worst = 0;
    for (let i = 0; i <= 20; i++) {
      const phi = 2 * th * deg + (90 + th - 2 * th) * deg * i / 20, x = 2 * f * Math.sin(phi - th * deg) / (1 - Math.cos(phi)) - a, h = 2 * f * Math.cos(phi - th * deg) / (1 - Math.cos(phi));
      worst = Math.max(worst, Math.abs(m.width(h) - x));
    }
    check("CPC profile matches the textbook curve", worst < 1e-10 && near(m.width(0), a, 1e-12) && near(m.width(m.fullLength), a / s, 1e-10) && near(m.fullLength, (a + a / s) * c / s, 1e-12), { worst, length: m.fullLength });
  }

  // 3. CPC optics. A full trough is ideal: everything inside the acceptance angle arrives, nothing outside does. Cut short, it
  // still passes everything inside and some beyond. A square (crossed) CPC is not ideal: see check 4.
  const cpc = (shape, extra = {}) => ({ id: "c", name: "CPC", kind: "cpc", position: [0, 0, 0], material: "g", surfaceProperty: "m", cpc: { shape, exitSize: 10, acceptanceHalfAngleDeg: 30, lengthFraction: 1, troughLength: 4000, filled: false, ...extra } });
  const collect = (shape, angle, axis = 0, extra = {}) => {
    const g = cpcGeometry({ shape, exitSize: 10, acceptanceDeg: 30, lengthFraction: extra.lengthFraction ?? 1, across: 4000, filled: false }), d = [0, 0, Math.cos(angle * deg)]; d[axis] = Math.sin(angle * deg);
    const start = [0, 0, -50]; start[axis] = -50 * Math.tan(angle * deg);             // the whole tilted beam starts outside
    const size = shape === "round" ? g.entranceSize : g.entranceSize, src = beam(d, start, size, 4000, shape === "round" ? "circle" : "rectangle");
    // The source plane is perpendicular to the beam; aim a wide beam and count only what enters the aperture.
    const objects = [cpc(shape, extra), { id: "det", name: "Receiver", kind: "plate", position: [0, 0, g.length + 1e-6], surfaceProperty: "k", plate: { shape: shape === "round" ? "circle" : "rectangle", diameter: 10.00001, width: 10.00001, height: shape === "trough" ? 1e5 : 10.00001 } },
      { id: "in", name: "Aperture", kind: "plate", position: [0, 0, -5e-4], surfaceProperty: "open", plate: { shape: shape === "round" ? "circle" : "rectangle", diameter: size, width: size, height: size } }];
    const open = { properties: [{ id: "open", name: "Open", kind: "table", absorptance: 0, reflectance: 0, transmittance: 1 }] };
    // What enters: the same beam on the empty aperture (with the CPC, rejected light crosses it a second time).
    const entering = traceScene(scene([objects[2]], [src], [], open)).objects[0].faces.front.incidentW, r = traceScene(scene(objects, [src], [], open));
    return { share: absorbedAt(r, "det") / entering, entering, lost: r.totals.lostW, escaped: r.totals.escapedW };
  };
  {
    const inside = collect("trough", 29.7), outside = collect("trough", 30.3), sqOut = collect("square", 31, 1), axis = collect("round", 0), steep = collect("round", 36), half = collect("trough", 29.7, 0, { lengthFraction: 0.5 }), beyond = collect("trough", 36, 0, { lengthFraction: 0.5 });
    check("CPC cut-off at the acceptance angle", inside.share > 0.998 && outside.share < 0.002 && sqOut.share < 0.002 && near(axis.share, 1, 1e-9) && steep.share < 0.01 && half.share > 0.998 && beyond.share > 0.05 && beyond.share < 0.9,
      { inside, outside, sqOut, axis, steep, half, beyond });
  }
  // 4. The round CPC's walls agree with a finely faceted copy of itself (independent intersection code).
  {
    const g = cpcGeometry({ shape: "round", exitSize: 10, acceptanceDeg: 20, lengthFraction: 0.8, across: 1, filled: false }), wall = g.faces[0], corners = wall.tess().flatMap(t => t.flatMap(v => v.p));
    const mesh = compileMesh(buildMesh("cpc", corners), { creaseDeg: 60 });
    let worst = 0, compared = 0, normals = 0;
    for (let i = 0; i < 300; i++) {
      const p = [8 * Math.cos(i), 8 * Math.sin(i), -3], d = [Math.sin(i * 1.7) * 0.6, Math.cos(i * 2.3) * 0.6, 1], l = Math.hypot(...d), u = d.map(x => x / l);
      const a = wall.hit(p, u), b = meshHits(mesh, p, u);
      for (const h of a) { const z = p[2] + h.t * u[2]; if (z < 0.5 || z > g.length - 0.5) continue; const other = b.reduce((m, x) => Math.min(m, Math.abs(x.t - h.t)), Infinity); if (other > 1) continue; worst = Math.max(worst, other); compared++;
        const q = p.map((x, k) => x + h.t * u[k]), r = Math.hypot(q[0], q[1]); normals = Math.max(normals, Math.abs(h.n[0] * q[1] - h.n[1] * q[0]) / r); }
    }
    check("round CPC wall agrees with a faceted copy", compared > 100 && worst < 0.3 && normals < 1e-9, { compared, worst, normals });
    // Square CPC: collected share at 20° against a triangle copy of the same four walls.
    const sq = cpcGeometry({ shape: "square", exitSize: 10, acceptanceDeg: 30, lengthFraction: 1, across: 1, filled: false }), raytraceMeshes = { w: buildMesh("walls", sq.faces.flatMap(f => f.tess().flatMap(t => t.flatMap(v => v.p)))) };
    const share = (object, extra) => absorbedAt(traceScene(scene([object, { id: "det", name: "Receiver", kind: "plate", position: [0, 0, sq.length + 1e-6], surfaceProperty: "k", plate: { shape: "rectangle", width: 10, height: 10 } }],
      [beam([0, Math.sin(20 * deg), Math.cos(20 * deg)], [0, -50 * Math.tan(20 * deg), -50], 20, 6000, "rectangle")], [], {}, extra)), "det");
    const exact = share(cpc("square")), copy = share({ id: "c", name: "Copy", kind: "mesh", position: [0, 0, 0], surfaceProperty: "m", mesh: { meshId: "w", scale: 1, edgeAngleDeg: 30, smooth: true } }, { raytraceMeshes });
    check("square CPC agrees with a faceted copy", exact > 0.5 && exact < 1 && Math.abs(exact - copy) < 0.01, { exact, copy });
  }
  // 5. Filled CPC: total internal reflection carries the light; with a black exit face everything that enters is absorbed there.
  {
    const solid = cpc("round", { filled: true, acceptanceHalfAngleDeg: 20 }); solid.surfaceProperty = ""; solid.faceProperties = { exit: "k" };
    const r = traceScene(scene([solid], [beam([0, 0, 1], [0, 0, -5], 20, 2000)]));
    check("filled CPC guides light by total internal reflection", near(absorbedAt(r, "c", "exit"), 0.96, 1e-6) && near(r.totals.emittedW - r.totals.absorbedW - r.totals.escapedW - r.totals.lostW, 0, 1e-12), { exit: absorbedAt(r, "c", "exit"), totals: r.totals });
  }

  // 6. Fresnel lens: the ray through the middle of each facet goes exactly through the focus; the rest lands within about a groove.
  {
    const lens = { id: "f", name: "Fresnel", kind: "fresnel", position: [0, 0, 0], material: "g", fresnel: { diameter: 50, focalLength: 60, pitch: 0.5, baseThickness: 2, designWavelengthNm: 550 } }, doc = scene([lens], []), compiled = compileScene(doc);
    let worst = 0;
    for (const i of [0, 1, 10, 30, 49]) { const r = followRay(compiled, [(i + 0.5) * 0.5, 0, -5], [0, 0, 1], 550), p = r.points.at(-1), d = r.finalDir, beta = Math.atan2((i + 0.5) * 0.5, 60); worst = Math.max(worst, Math.abs(Math.atan2(-d[0], d[2]) - beta)); }
    const r = traceScene(scene([lens, { id: "spot", name: "Spot", kind: "plate", position: [0, 0, 62], surfaceProperty: "k", plate: { shape: "circle", diameter: 1.2 } }], [beam([0, 0, 1], [0, 0, -5], 49.9, 4000)], [], { fluxThreshold: 1e-4 }));
    check("Fresnel lens focuses", worst < 1e-12 && absorbedAt(r, "spot") > 0.8, { worst, spot: absorbedAt(r, "spot") });
  }

  // 7. Aspheres: zero coefficients reproduce the conic lens; a polynomial surface satisfies its own equation and slope.
  {
    const lens = extra => ({ id: "l", name: "L", kind: "lens", position: [0, 0, 0], material: "g", lens: { radius1: 60, conic1: -0.5, radius2: -80, conic2: 0, thickness: 8, diameter: 30, ...extra } });
    const plain = compileScene(scene([lens({})], [])), tiny = compileScene(scene([lens({ asphere1: [1e-30], asphere2: [0] })], []));
    let difference = 0;
    for (const x of [0.1, 5, 11, 14]) { const a = followRay(plain, [x, 2, -20], [0.02, 0.01, 1], 550), b = followRay(tiny, [x, 2, -20], [0.02, 0.01, 1], 550); difference = Math.max(difference, ...a.finalDir.map((v, i) => Math.abs(v - b.finalDir[i])), ...a.points.at(-1).map((v, i) => Math.abs(v - b.points.at(-1)[i]))); }
    const A = [2e-5, -3e-8], face = asphericCap("x", 1, 1 / 50, 0, A, 12, -1), { sag } = aspheric(1 / 50, 0, A), hit = face.hit([3, -4, -20], [0.1, 0.2, Math.sqrt(1 - 0.05)])[0], q = [3 + 0.1 * hit.t, -4 + 0.2 * hit.t, -20 + Math.sqrt(0.95) * hit.t];
    const h = 1e-5, sx = (sag((q[0] + h) ** 2 + q[1] ** 2) - sag((q[0] - h) ** 2 + q[1] ** 2)) / (2 * h);
    check("aspheric surfaces", difference < 1e-10 && near(q[2], 1 + sag(q[0] ** 2 + q[1] ** 2), 1e-11) && near(-hit.n[0] / hit.n[2], sx, 1e-8), { difference, residual: q[2] - 1 - sag(q[0] ** 2 + q[1] ** 2) });
  }
  // 8. A revolved profile shaped like a cylinder behaves exactly like the cylinder; a cone reflects as expected.
  {
    const same = kind => followRay(compileScene(scene([{ id: "x", name: "X", position: [0, 0, 0], rotationDeg: [10, 5, 0], material: "g", ...kind }], [])), [1, 2, -30], [0.1, 0, 1], 550);
    const a = same({ kind: "cylinder", cylinder: { diameter: 20, length: 30 } }), b = same({ kind: "revolved", revolved: { profile: [[0, 10], [30, 10]] } }), c = same({ kind: "revolved", revolved: { profile: [[30, 10], [0, 10]] } });
    const gap = (x, y) => Math.max(...x.points.flatMap((p, i) => p.map((v, k) => Math.abs(v - (y.points[i]?.[k] ?? NaN)))));
    const cone = followRay(compileScene(scene([{ id: "x", name: "X", kind: "revolved", position: [0, 0, 0], surfaceProperty: "m", revolved: { solid: false, profile: [[0, 10], [10, 0]] } }], [])), [5, 0, -10], [0, 0, 1], 550);
    check("revolved profiles", gap(a, b) < 1e-11 && gap(a, c) < 1e-11 && a.points.length === b.points.length && near(cone.points[1][2], 5, 1e-12) && near(cone.points[2][0], -5, 1e-11), { gap: gap(a, b), cone: cone.points });
  }
  // 9. Curved mirror: a parabola focuses a beam travelling along +z at R/2 in front of it; light through the hole is untouched.
  {
    const dish = { id: "d", name: "Dish", kind: "dish", position: [0, 0, 0], surfaceProperty: "m", dish: { radius: -200, conic: -1, diameter: 100, holeDiameter: 10 } }, compiled = compileScene(scene([dish], []));
    const r = followRay(compiled, [30, 10, -150], [0, 0, 1], 550), p = r.points.at(-1), d = r.finalDir, t = (-100 - p[2]) / d[2];
    check("curved mirror with a hole", near(p[0] + t * d[0], 0, 1e-11) && near(p[1] + t * d[1], 0, 1e-11) && followRay(compiled, [2, 1, -150], [0, 0, 1], 550).points.length === 1, { miss: [p[0] + t * d[0], p[1] + t * d[1]] });
  }

  // 10. CAD files: text STL, binary STL and OBJ give the same part; a block has 6 surfaces and a cylinder 3.
  const block = blockCorners([20, 10, 6]);
  {
    const obj = `o part\n${[[-10, -5, -3], [10, -5, -3], [10, 5, -3], [-10, 5, -3], [-10, -5, 3], [10, -5, 3], [10, 5, 3], [-10, 5, 3]].map(v => `v ${v.join(" ")}`).join("\n")}\nf 1 4 3 2\nf 5/1/1 6/2/1 7/3/1 8/4/1\nf 1 2 6 5\nf 2 3 7 6\nf 3 4 8 7\nf -5 -8 -4 -1`;
    const parts = [importMesh("a.stl", encoded(textStl(block))), importMesh("b.STL", binaryStl(block)), importMesh("c.obj", encoded(obj))].map(m => compileMesh(m));
    const tube = compileMesh(buildMesh("cylinder", cylinderCorners(5, 20, 48))), flipped = compileMesh(buildMesh("inside out", Array.from({ length: block.length / 9 }, (_, t) => [...block.slice(9 * t, 9 * t + 3), ...block.slice(9 * t + 6, 9 * t + 9), ...block.slice(9 * t + 3, 9 * t + 6)]).flat()));
    const outward = m => meshHits(m, [0, 0, -50], [0, 0, 1])[0].ng[2] < 0 || meshHits(m, [1, 1, -50], [0, 0, 1]).sort((a, b) => a.t - b.t)[0].ng[2] < 0;
    const refuses = (name, data) => { try { importMesh(name, data); return false; } catch (e) { return e.message; } };
    check("STL and OBJ import", parts.every(m => m.closed && m.triangles === 12 && m.faces.length === 6 && near(m.faces[0].areaMm2, 200, 1e-4) && m.faces.every(f => f.flat)) && tube.closed && tube.faces.length === 3 && tube.faces.filter(f => f.flat).length === 2
      && outward(flipped) && /STL/.test(refuses("x.step", new ArrayBuffer(8))) && refuses("x.stl", encoded("hello")) && refuses("x.png", new ArrayBuffer(8)), { surfaces: parts.map(m => m.faces.length), tube: tube.faces.map(f => [f.name, f.areaMm2, f.flat]) });
  }
  const meshObject = (id, extra = {}) => ({ id: "p", name: "Part", kind: "mesh", position: [3, 1, 0], rotationDeg: [20, 30, 10], material: "g", mesh: { meshId: id, scale: 1, edgeAngleDeg: 20, smooth: true }, ...extra });
  // 11. An imported block traces like the built-in block: same totals, with a property on one surface only.
  {
    const raytraceMeshes = { b: buildMesh("block", block) }, src = [beam([0, 0, 1], [0, 0, -40], 30, 3000)];
    const faceUp = compileMesh(raytraceMeshes.b).faces.filter(f => near(f.areaMm2, 200, 1e-3)).map(f => [f.name, f.tess()[0][0].n[2]]), backName = faceUp.find(f => f[1] > 0)[0];
    const a = traceScene(scene([meshObject("b", { faceProperties: { [backName]: "k" } })], src, [{ id: "i", name: "Map", kind: "irradiance", object: "p", face: backName, pixels: [8, 8] }], {}, { raytraceMeshes }));
    const b = traceScene(scene([{ ...meshObject("b", { faceProperties: { back: "k" } }), kind: "block", block: { size: [20, 10, 6] } }], src, [{ id: "i", name: "Map", kind: "irradiance", object: "p", face: "back", pixels: [8, 8] }]));
    check("imported block equals the built-in block", ["absorbedW", "escapedW", "lostW"].every(k => near(a.totals[k], b.totals[k], 1e-6)) && near(a.analyses[0].totalW, b.analyses[0].totalW, 1e-6) && near(a.analyses[0].peakWPerMm2, b.analyses[0].peakWPerMm2, 0.2 * b.analyses[0].peakWPerMm2) && a.warnings.length === 0,
      { mesh: a.totals, exact: b.totals, maps: [a.analyses[0].totalW, b.analyses[0].totalW] });
  }
  // 12. An imported sphere approaches the exact ball lens, and smoothed surfaces do so much faster than flat triangles.
  {
    const raytraceMeshes = { s: buildMesh("ball", sphereCorners(10, 48)) }, exact = compileScene(scene([{ id: "p", name: "Ball", kind: "sphere", position: [0, 0, 0], material: "g", sphere: { diameter: 20 } }], []));
    const error = smooth => {
      const c = compileScene(scene([{ ...meshObject("s"), position: [0, 0, 0], rotationDeg: [0, 0, 0], mesh: { meshId: "s", scale: 1, edgeAngleDeg: 20, smooth } }], [], [], {}, { raytraceMeshes }));
      let sum = 0, n = 0;
      for (let i = 0; i < 60; i++) { const p = [5 * Math.sin(i * 1.3), 5 * Math.cos(i * 2.1), -30], a = followRay(exact, p, [0, 0, 1], 550), b = followRay(c, p, [0, 0, 1], 550); if (a.points.length !== b.points.length) return { angle: NaN }; sum += Math.hypot(...a.finalDir.map((v, k) => v - b.finalDir[k])) ** 2; n++; }
      return { angle: Math.sqrt(sum / n) / deg, warnings: c.warnings, faces: c.objects[0].faces.length };
    };
    const smooth = error(true), flat = error(false);
    check("imported ball lens", smooth.angle < 0.15 && flat.angle > 5 * smooth.angle && smooth.faces === 1 && smooth.warnings.length === 0, { smoothDeg: smooth.angle, flatDeg: flat.angle, faces: smooth.faces });
  }
  // 13. Open shells and missing files never stop a trace; large parts stay fast.
  {
    const open = { o: buildMesh("open", block.slice(0, 90)) }, r = traceScene(scene([meshObject("o", { surfaceProperty: "m", material: "" })], [beam([0, 0, 1], [0, 0, -40], 5, 50)], [], {}, { raytraceMeshes: open }));
    const none = traceScene(scene([meshObject("nothing")], [beam([0, 0, 1], [0, 0, -40], 5, 50)]));
    const started = performance.now(), big = compileMesh(buildMesh("big", sphereCorners(10, 150))), built = performance.now();
    let hits = 0; for (let i = 0; i < 20000; i++) hits += meshHits(big, [9 * Math.sin(i), 4 * Math.cos(i * 1.7), -30], [0, 0, 1]).length;
    check("open, missing and large parts", r.warnings.some(w => w.includes("not a closed solid")) && none.warnings.some(w => w.includes("import the file again")) && near(none.totals.escapedW, 1, 1e-12) && hits === 40000,
      { triangles: big.triangles, buildMs: built - started, microsecondsPerRay: (performance.now() - built) / 20 });
  }

  // 14. Arrays: 3 × 2 copies of a lens, each with its own beam share, add up to one report entry.
  {
    const plate = { id: "p", name: "Cell", kind: "plate", position: [0, 0, 0], surfaceProperty: "k", plate: { shape: "rectangle", width: 4, height: 4 }, array: { counts: [3, 2], spacing: [10, 10] } };
    const r = traceScene(scene([plate], [beam([0, 0, 1], [0, 0, -10], 30, 60000, "rectangle")])), expected = 6 * 16 / 900;
    check("arrays of objects", compileScene(scene([plate], [])).objects.length === 6 && r.objects.length === 1 && Math.abs(absorbedAt(r, "p") - expected) < 4 * r.objects[0].faces.front.absorbedStdErrW, { got: absorbedAt(r, "p"), expected });
  }

  // 15. Scatter. Lambertian plate: I(0) = P/π, I(60°) half of it. Integrating sphere: wall irradiation P/(1 − R).
  const far = { id: "i", name: "I", kind: "intensity", intensity: { axis: [0, 0, -1], thetaMaxDeg: 90, bins: [9, 4] } };
  {
    const white = { id: "white", name: "White", kind: "mirror", reflectance: 1, scatter: { model: "lambertian" } }, wall = { ...white, id: "wall", reflectance: 0.9 };
    const r = traceScene(scene([{ id: "p", name: "P", kind: "plate", position: [0, 0, 0], surfaceProperty: "white", plate: { shape: "rectangle", width: 10, height: 10 } }], [beam([0.5, 0, 1], [-2, 0, -4], 1, 200000)], [far], { properties: [white] })).analyses[0];
    const cos = i => (Math.sin((i + 1) * 10 * deg) ** 2 - Math.sin(i * 10 * deg) ** 2) / (2 * (Math.cos(i * 10 * deg) - Math.cos((i + 1) * 10 * deg))) / Math.PI;
    const ball = traceScene(scene([{ id: "s", name: "Sphere", kind: "sphere", position: [0, 0, 0], material: "air", surfaceProperty: "wall", sphere: { diameter: 100 } }], [{ id: "q", name: "Q", kind: "point", position: [0, 0, 10], direction: [1, 0, 0], powerW: 1, rayCount: 1500, point: { coneHalfAngleDeg: 20, sampling: "random" } }], [], { properties: [wall], fluxThreshold: 1e-7 }));
    const incident = ball.objects[0].faces.surface.incidentW;
    check("Lambertian surfaces and the integrating sphere", r.profileWPerSr.every((v, i) => Math.abs(v / cos(i) - 1) < (i ? 0.03 : 0.08)) && near(incident, 10, 1e-4), { profile: r.profileWPerSr.map((v, i) => v / cos(i)), incident });
  }
  // 16. Gaussian tilt has the requested size; ABg scatters the share given by its closed form (g = 2, normal incidence: π A ln(1 + 1/B)).
  {
    const mirror = scatter => ({ id: "x", name: "X", kind: "mirror", reflectance: 1, scatter }), plate = { id: "p", name: "P", kind: "plate", position: [0, 0, 0], surfaceProperty: "x", plate: { shape: "rectangle", width: 10, height: 10 } };
    const narrow = { ...far, intensity: { axis: [0, 0, -1], thetaMaxDeg: 8, bins: [160, 1] } }, g = traceScene(scene([plate], [beam([0, 0, 1], [0, 0, -5], 1, 100000)], [narrow], { properties: [mirror({ model: "gaussian", sigmaDeg: 1 })] })).analyses[0];
    let second = 0; g.profileWPerSr.forEach((v, i) => { const t0 = i * 0.05 * deg, t1 = t0 + 0.05 * deg; second += v * 2 * Math.PI * (Math.cos(t0) - Math.cos(t1)) * ((t0 + t1) / 2) ** 2; });
    const A = 0.01, B = 0.001, s = compileScatter({ model: "abg", A, B, g: 2 }, "x"), exact = Math.PI * A * Math.log(1 + 1 / B);
    const r = traceScene(scene([plate], [beam([0, 0, 1], [0, 0, -5], 0.1, 100000)], [{ ...far, intensity: { axis: [0, 0, -1], thetaMaxDeg: 90, bins: [90, 1] } }], { properties: [mirror({ model: "abg", A, B, g: 2 })] })), p = r.analyses[0].profileWPerSr;
    const bsdf = th => A / (B + Math.sin(th * deg) ** 2) * Math.cos(th * deg);
    check("Gaussian and ABg scatter", near(Math.sqrt(second / 2) / deg, 1, 0.02) && near(scatteredShare(s, 0), exact, 1e-4) && near(r.totals.escapedW, 1, 1e-9) && [10, 30, 60].every(t => Math.abs((p[t - 1] + p[t]) / 2 / bsdf(t) - 1) < 0.06),
      { sigma: Math.sqrt(second / 2) / deg, share: scatteredShare(s, 0), exact, ratio: [10, 30, 60].map(t => (p[t - 1] + p[t]) / 2 / bsdf(t)) });
  }
  // 17. Coating table: interpolated in wavelength and angle; used by the trace.
  {
    const points = [[400, 0, 0.2, 0.7], [600, 0, 0.4, 0.5], [400, 60, 0.6, 0.3], [600, 60, 0.8, 0.1]], at = compileCoating(points, "c"), [R, T] = at(500, Math.cos(30 * deg));
    const r = traceScene(scene([{ id: "p", name: "P", kind: "plate", position: [0, 0, 0], surfaceProperty: "c", plate: { shape: "rectangle", width: 10, height: 10 } }], [beam([0, 0, 1], [0, 0, -5], 1, 10)], [], { properties: [{ id: "c", name: "C", kind: "coating", coating: { points } }] })).objects[0].faces.front;
    check("coating tables", near(R, 0.5, 1e-12) && near(T, 0.4, 1e-12) && near(at(300, 1)[0], 0.2, 1e-12) && near(r.reflectedW, 0.35, 1e-12) && near(r.transmittedW, 0.55, 1e-12) && near(r.absorbedW, 0.1, 1e-12), { R, T, r });
  }
  // 18. Lambertian disk source: share reaching a coaxial disk = view factor between two disks.
  {
    const r1 = 5, r2 = 8, h = 12, X = 1 + (1 + (r2 / h) ** 2) / (r1 / h) ** 2, F = (X - Math.sqrt(X * X - 4 * (r2 / r1) ** 2)) / 2;
    const r = traceScene(scene([{ id: "p", name: "P", kind: "plate", position: [0, 0, h], surfaceProperty: "k", plate: { shape: "circle", diameter: 2 * r2 } }], [{ id: "a", name: "A", kind: "area", position: [0, 0, 0], direction: [0, 0, 1], powerW: 1, rayCount: 100000, area: { shape: "circle", diameter: 2 * r1, coneHalfAngleDeg: 90 } }])).objects[0].faces.front;
    check("Lambertian area source matches the view factor", Math.abs(r.absorbedW - F) < 4 * r.absorbedStdErrW, { got: r.absorbedW, expected: F, error: r.absorbedStdErrW });
  }
}
