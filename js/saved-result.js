// The latest full 3D trace, stored in the project file's optional root field `raytraceResult` (raytrace3d-saved/1):
//   { format, completedAt, modelKey, result }   result = raytrace3d-result/1 with its large arrays as base64 Float32.
// modelKey identifies the inputs, so a result is only shown as current for the model it was computed from.

export const SAVED_FORMAT = "raytrace3d-saved/1";
const MAX_POINTS = 20000, MAX_CHARACTERS = 8e6;
const ARRAYS = ["wPerMm2", "xyz", "wPerSr", "profileWPerSr"];

/** JSON with sorted keys: the same model gives the same text whatever order a save wrote its fields in. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(v => canonical(v === undefined ? null : v)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Short fingerprint (64 bits) of document.model. It detects edits; it is not a security hash. */
export function modelKey(document) {
  const text = canonical(document?.model ?? null);
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b ^ c, 0x85ebca6b); b ^= b >>> 13;
  }
  return [a, b].map(x => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

function encode(values) {
  const bytes = new Uint8Array(Float32Array.from(values).buffer);
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { length: values.length, float32: btoa(text) };
}
function decode(stored) {
  const text = atob(stored.float32), bytes = Uint8Array.from(text, c => c.charCodeAt(0));
  if (bytes.length !== 4 * stored.length) throw new Error("a stored map is incomplete");
  return Array.from(new Float32Array(bytes.buffer));
}

/** Record for document.raytraceResult. Throws if the maps are too large to keep in a project file. */
export function packResult(result, document, completedAt = new Date().toISOString()) {
  let points = 0;
  const displayRays = [];
  for (const ray of result.displayRays) {
    if ((points += ray.points.length) > MAX_POINTS) break;
    displayRays.push({ ...ray, points: ray.points.map(p => p.map(x => Number(x.toPrecision(7)))) });
  }
  const build = keepColour => ({ format: SAVED_FORMAT, completedAt, modelKey: modelKey(document), result: { ...result, displayRays,
    analyses: result.analyses.map(a => Object.fromEntries(Object.entries(a)
      .filter(([key]) => keepColour || key !== "xyz").map(([key, v]) => [key, ARRAYS.includes(key) && Array.isArray(v) ? encode(v) : v]))) } });
  for (const keepColour of [true, false]) {
    const record = build(keepColour);
    if (JSON.stringify(record).length <= MAX_CHARACTERS) return record;
  }
  throw new Error("the maps are too large to store in the project; use fewer pixels");
}

/** { result, modelKey, completedAt } from a stored record. Throws when it is not a usable one. */
export function unpackResult(record) {
  if (record?.format !== SAVED_FORMAT) throw new Error("its format is not supported by this version");
  const r = record.result;
  if (r?.schema !== "raytrace3d-result/1" || !Array.isArray(r.analyses) || !Array.isArray(r.displayRays) || !Array.isArray(r.objects)
    || !Array.isArray(r.wavelengths) || !Array.isArray(r.warnings) || !Array.isArray(r.raysPerSource) || !r.totals) throw new Error("it is incomplete");
  const analyses = r.analyses.map(a => Object.fromEntries(Object.entries(a).map(([key, v]) => [key, v && typeof v === "object" && typeof v.float32 === "string" ? decode(v) : v])));
  return { result: { ...r, analyses }, modelKey: String(record.modelKey), completedAt: record.completedAt };
}
