// Surface scatter for the 3D tracer, applied to whatever light a surface reflects or transmits:
//   lambertian  fully diffuse: intensity ∝ cos θ on the side the light goes to
//   gaussian    small random tilts (slope error, light haze): standard deviation sigmaDeg in each of two directions
//   abg         Harvey/ABg: BSDF = A / (B + |β − β₀|^g), β = direction parallel to the surface; the rest stays specular

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const unit = v => { const l = Math.sqrt(dot(v, v)) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const mix = (a, x, b, y, c, z) => [0, 1, 2].map(i => a[i] * x + b[i] * y + c[i] * z);
function axes(n) {
  const a = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = unit([a[1] * n[2] - a[2] * n[1], a[2] * n[0] - a[0] * n[2], a[0] * n[1] - a[1] * n[0]]);
  return [u, [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]]];
}

const STEPS = 4000, distance = i => 2 * (i / STEPS) ** 6;                      // fine steps near the specular direction

/** ABg total integrated scatter for a specular direction with |β₀| = b: ∫ BSDF d²β over the unit disk. */
function integrated({ A, B, g }, b) {
  let sum = 0;
  for (let i = 0; i < STEPS; i++) {
    const r0 = distance(i), r1 = distance(i + 1), r = (r0 + r1) / 2;
    const arc = r <= 1 - b ? 2 * Math.PI : r >= 1 + b ? 0 : 2 * Math.acos(Math.max(-1, Math.min(1, (r * r + b * b - 1) / (2 * r * b))));
    sum += A / (B + r ** g) * r * arc * (r1 - r0);
  }
  return sum;
}

/** Ready-to-use scatter model, or null for a specular surface. */
export function compileScatter(s, name, warnings = []) {
  const value = (v, fallback) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? fallback : Number(v));
  if (s?.model === "lambertian") return { model: "lambertian" };
  if (s?.model === "gaussian") {
    const sigma = Math.max(0, value(s.sigmaDeg, 0)) * Math.PI / 180;
    return sigma > 0 ? { model: "gaussian", sigma } : null;
  }
  if (s?.model !== "abg") return null;
  const p = { A: Math.max(0, value(s.A, 0)), B: value(s.B, 0.001), g: Math.max(0, value(s.g, 2)) };
  if (!(p.A > 0)) return null;
  if (!(p.B > 0)) throw new Error(`Surface property ${name}: ABg scatter needs B above 0.`);
  const tis = Float64Array.from({ length: 65 }, (_, i) => integrated(p, i / 64));
  if (tis.some(v => v > 1)) warnings.push(`Surface property ${name}: the ABg values scatter more than all the light at some angles; limited to 100 %.`);
  const cumulative = new Float64Array(STEPS + 1);
  for (let i = 0; i < STEPS; i++) { const r0 = distance(i), r1 = distance(i + 1), r = (r0 + r1) / 2; cumulative[i + 1] = cumulative[i] + r / (p.B + r ** p.g) * (r1 - r0); }
  return { model: "abg", tis, cumulative };
}

/** Share of the light that an ABg surface scatters, for a specular direction at |β₀| = b. */
export function scatteredShare(scatter, b) {
  const x = Math.min(1, b) * 64, i = Math.min(63, Math.floor(x));
  return Math.min(1, scatter.tis[i] + (x - i) * (scatter.tis[i + 1] - scatter.tis[i]));
}

/** Replace the specular branches by scattered ones. facing: normal towards the incoming light. */
export function scatterBranches(scatter, branches, facing, rng) {
  const out = [];
  for (const b of branches) {
    if (!b.d) { out.push(b); continue; }
    const n = b.kind === "reflect" ? facing : [-facing[0], -facing[1], -facing[2]];
    if (scatter.model === "lambertian") {
      const [u, v] = axes(n), r = Math.sqrt(rng()), f = 2 * Math.PI * rng();
      out.push({ ...b, d: unit(mix(u, r * Math.cos(f), v, r * Math.sin(f), n, Math.sqrt(Math.max(1e-12, 1 - r * r)))) });
    } else if (scatter.model === "gaussian") {
      const [u, v] = axes(b.d);
      let d = b.d;
      for (let i = 0; i < 20; i++) {
        const r = scatter.sigma * Math.sqrt(-2 * Math.log(1 - rng())), f = 2 * Math.PI * rng();
        const tilted = unit(mix(u, Math.sin(Math.min(r, 1.5)) * Math.cos(f), v, Math.sin(Math.min(r, 1.5)) * Math.sin(f), b.d, Math.cos(Math.min(r, 1.5))));
        if (dot(tilted, n) > 0) { d = tilted; break; }
      }
      out.push({ ...b, d });
    } else {
      const across = dot(b.d, n), beta = [0, 1, 2].map(i => b.d[i] - across * n[i]), share = scatteredShare(scatter, Math.sqrt(dot(beta, beta)));
      if (share < 1) out.push({ ...b, fraction: b.fraction * (1 - share) });
      if (!(share > 0)) continue;
      const [u, v] = axes(n), total = scatter.cumulative[STEPS];
      for (let attempt = 0; ; attempt++) {
        const want = rng() * total;
        let lo = 0, hi = STEPS;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (scatter.cumulative[m] <= want) lo = m; else hi = m; }
        const part = (want - scatter.cumulative[lo]) / (scatter.cumulative[hi] - scatter.cumulative[lo] || 1);
        const r = distance(lo) + part * (distance(hi) - distance(lo)), f = 2 * Math.PI * rng();
        const q = [0, 1, 2].map(i => beta[i] + r * (Math.cos(f) * u[i] + Math.sin(f) * v[i])), q2 = dot(q, q);
        if (q2 >= 1 && attempt < 1000) continue;
        const z = Math.sqrt(Math.max(1e-12, 1 - Math.min(1, q2)));
        out.push({ ...b, fraction: b.fraction * share, d: unit([0, 1, 2].map(i => q[i] + z * n[i])) });
        break;
      }
    }
  }
  return out;
}
