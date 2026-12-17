// Surfaces box in the Settings column: one row per surface of the selected object with the property it uses, linked to
// the 3D view (click a surface there to mark it here, and the other way round), and the file chooser for CAD parts.
// For a selected irradiance map it offers the surfaces of the map's object.
import { compileMesh, importMesh } from "./mesh3d.js";

const STYLE_ID = "raytrace-surfaces-css";
const CSS = `
.rt-surfaces { margin: 4px 0 14px; padding: 10px 12px; border: 1px solid #24364a; border-radius: 8px; background: #0f1a26; font-size: 12px; line-height: 1.4; }
.rt-surfaces h3 { margin: 0 0 4px; font-size: 13px; font-weight: 600; }
.rt-surfaces p { margin: 4px 0 8px; color: #86a4bc; }
.rt-surfaces p.rt-error { color: #e26976; }
.rt-surfaces .rt-rows { max-height: 260px; overflow: auto; }
.rt-surfaces .rt-row { display: grid; grid-template-columns: 18px minmax(64px, 1fr) minmax(110px, 1.6fr); gap: 8px; align-items: center; padding: 3px 4px; border-radius: 4px; }
.rt-surfaces .rt-row[data-marked="true"] { background: #3a2417; }
.rt-surfaces .rt-row label { cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rt-surfaces .rt-row small { color: #86a4bc; }
.rt-surfaces select { width: 100%; min-width: 0; }
.rt-surfaces .rt-drop { border: 1px dashed #3b5670; border-radius: 6px; padding: 10px; margin: 6px 0 10px; text-align: center; }
.rt-surfaces .rt-drop[data-over="true"] { border-color: #55cbb7; }
.rt-surfaces .rt-bulk { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
`;
const MAX_ROWS = 300;

/** Ready-made properties offered next to the project's own ones; chosen ones are added to the project. */
export const PRESETS = [
  { id: "mirror", name: "Mirror (95 %)", kind: "mirror", reflectance: 0.95 },
  { id: "absorber", name: "Absorber", kind: "absorber" },
  { id: "white", name: "White diffuser", kind: "mirror", reflectance: 0.95, scatter: { model: "lambertian" } },
  { id: "fresnel", name: "Uncoated (Fresnel)", kind: "fresnel" },
];

/** Property id for a choice in a surface list; a preset ("preset:…") is added to the model when it is first used. */
export function resolveChoice(model, value) {
  if (!value.startsWith("preset:")) return value;
  const preset = PRESETS.find(p => p.id === value.slice(7));
  const list = model.surfaceProperties = Array.isArray(model.surfaceProperties) ? model.surfaceProperties : [];
  const same = list.find(p => p?.kind === preset.kind && p.reflectance === preset.reflectance && JSON.stringify(p.scatter) === JSON.stringify(preset.scatter));
  if (same) return same.id;
  let id = preset.id, k = 2;
  while (list.some(p => p?.id === id)) id = `${preset.id}-${k++}`;
  list.push({ ...structuredClone(preset), id });
  return id;
}

/** Give surfaces of an object a property ("" = the object's own). Empty overrides are removed again. */
export function assignSurfaces(model, objectIndex, faces, value) {
  const object = model.objects[objectIndex], id = resolveChoice(model, value), next = { ...(object.faceProperties || {}) };
  for (const face of faces) if (id) next[face] = id; else delete next[face];
  if (Object.keys(next).length) object.faceProperties = next; else delete object.faceProperties;
}

/** Put an imported part into the document and point the object at it. Parts no object uses any more are dropped. */
export function attachMesh(document, objectIndex, mesh) {
  let hash = 0x811c9dc5;
  for (const text of [mesh.points, mesh.indices]) for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  const id = `part-${(hash >>> 0).toString(16).padStart(8, "0")}`, object = document.model.objects[objectIndex];
  object.mesh = { scale: 1, edgeAngleDeg: 20, smooth: true, ...(object.mesh || {}), meshId: id };
  delete object.faceProperties;                                                 // other surfaces, other numbers
  const used = new Set(document.model.objects.map(o => o?.mesh?.meshId).filter(Boolean));
  document.raytraceMeshes = Object.fromEntries(Object.entries({ ...(document.raytraceMeshes || {}), [id]: mesh }).filter(([key]) => used.has(key)));
  return id;
}

/**
 * Optional settings the form only shows once they exist. Each entry adds its fields with harmless starting values, or
 * removes them again. at: where in the item (a group such as "lens"), fields: what is added there.
 */
const OPTIONS = {
  materials: [
    { label: "absorption (k)", fields: { k: 0 } },
    { label: "absorption (data-sheet transmittance)", fields: { internalTransmittance: { thicknessMm: 10, points: [[400, 1], [700, 1]] } } },
  ],
  surfaceProperties: [{ label: "scatter", when: p => p.kind !== "absorber", fields: { scatter: { model: "none", sigmaDeg: 0.5, A: 0.0002, B: 0.0001, g: 2 } } }],
  objects: [
    { label: "copies in a grid", fields: { array: { counts: [1, 1], spacing: [0, 0] } } },
    { label: "aspheric terms", when: o => o.kind === "lens", at: "lens", fields: { asphere1: [0, 0], asphere2: [0, 0] } },
  ],
  sources: [
    { label: "its own spectrum", fields: { spectrum: { kind: "wavelengths", temperatureK: 5778, minNm: 380, maxNm: 780 } } },
    { label: "divergence", when: s => s.kind === "grid", at: "grid", fields: { divergenceHalfAngleDeg: 0 } },
  ],
  analyses: [{ label: "map size and colour", when: a => a.kind !== "intensity", fields: { sizeMm: [10, 10], display: "power" } }],
  settings: [{ label: "accuracy target", fields: { targetErrorPercent: 0, maxRounds: 100 } }],
};

/** Optional settings of an item: [{ label, present, toggle(item) }]. */
export function optionsFor(kind, item) {
  return (OPTIONS[kind] || []).filter(o => !o.when || o.when(item)).map(o => {
    const names = Object.keys(o.fields), holder = o.at ? item[o.at] || {} : item;
    const present = names.some(n => holder[n] !== undefined);
    return { label: o.label, present, toggle(target) {
      const at = o.at ? (target[o.at] = target[o.at] || {}) : target;
      for (const n of names) if (present) delete at[n]; else if (at[n] === undefined) at[n] = structuredClone(o.fields[n]);
    } };
  });
}

export function createSurfacesPanel(host, { edit, mark }) {
  const doc = host?.ownerDocument;
  if (!doc) return null;
  if (!doc.getElementById(STYLE_ID)) { const style = doc.createElement("style"); style.id = STYLE_ID; style.textContent = CSS; doc.head.append(style); }
  const section = doc.createElement("section");
  section.className = "rt-surfaces"; section.hidden = true; section.setAttribute("aria-label", "Surfaces");
  const more = doc.createElement("section");
  more.className = "rt-surfaces"; more.hidden = true; more.setAttribute("aria-label", "More settings");
  host.prepend(section, more);
  let moreShown = "";
  const el = (tag, text, props = {}) => Object.assign(doc.createElement(tag), text === undefined ? {} : { textContent: text }, props);
  let shown = "", message = null, busy = false, last = null;

  const apply = async change => { const problem = await edit(change); message = problem ? { text: problem, error: true } : null; shown = ""; if (last) update(...last); };

  function propertySelect(model, value, emptyLabel, onChange) {
    const select = el("select");
    select.append(new Option(emptyLabel, ""));
    const own = el("optgroup"); own.label = "In this project";
    for (const p of model.surfaceProperties || []) if (p?.id) own.append(new Option(p.name || p.id, p.id));
    if (own.children.length) select.append(own);
    const ready = el("optgroup"); ready.label = "Add to the project";
    for (const p of PRESETS) ready.append(new Option(p.name, `preset:${p.id}`));
    select.append(ready);
    if (value && ![...select.options].some(o => o.value === value)) select.append(new Option(`Unknown (${value})`, value));
    select.value = value || "";
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  async function read(file, index) {
    if (!file || busy) return;
    busy = true; message = { text: `Reading ${file.name}…` }; shown = ""; update(...last);
    await new Promise(resolve => setTimeout(resolve, 30));                       // let the message appear
    try {
      const mesh = importMesh(file.name, await file.arrayBuffer()), problem = await edit(open => attachMesh(open, index, mesh));
      message = problem ? { text: problem, error: true } : null;
    } catch (error) { message = { text: `${file.name} could not be imported: ${error.message}.`, error: true }; }
    busy = false; shown = ""; update(...last);
  }

  function fileChooser(object, index, part) {
    const drop = el("div"); drop.className = "rt-drop";
    const input = el("input", undefined, { type: "file", accept: ".stl,.obj,.step,.stp", hidden: true });
    const button = el("button", part ? "Replace file…" : "Choose STL or OBJ file…", { type: "button", disabled: busy });
    button.addEventListener("click", () => input.click());
    input.addEventListener("change", () => read(input.files[0], index));
    drop.append(button, input, el("div", "or drop it here"));
    for (const type of ["dragenter", "dragover"]) drop.addEventListener(type, event => { event.preventDefault(); drop.dataset.over = "true"; });
    for (const type of ["dragleave", "drop"]) drop.addEventListener(type, event => { event.preventDefault(); drop.dataset.over = "false"; });
    drop.addEventListener("drop", event => read(event.dataTransfer?.files?.[0], index));
    const out = [drop];
    if (part) {
      const size = part.max.map((v, i) => Number((v - part.min[i]).toPrecision(4))).join(" × ");
      out.push(el("p", `${object.meshName}: ${size} mm, ${part.triangles} triangles, ${part.faces.length} surface${part.faces.length === 1 ? "" : "s"}${part.closed ? "" : ", not closed"}. STL and OBJ files do not say their unit: if the size is wrong, change Scale below.`));
    }
    return out;
  }

  function objectRows(document, index, object, compiled, focus) {
    const model = document.model, nodes = [el("h3", "Surfaces")];
    let part = null;
    if (object.kind === "mesh") {
      const stored = document.raytraceMeshes?.[object.mesh?.meshId];
      try { if (stored) part = compileMesh(stored, { scale: Number(object.mesh.scale) || 1, creaseDeg: Math.min(180, Math.max(0.1, Number(object.mesh.edgeAngleDeg) || 20)), smooth: object.mesh.smooth !== false }); } catch { /* reported by the trace */ }
      nodes.push(...fileChooser({ meshName: stored?.name }, index, part));
    }
    if (message) { const p = el("p", message.text); if (message.error) p.className = "rt-error"; p.setAttribute("role", "status"); nodes.push(p); }
    const faces = compiled?.faces || [];
    if (!faces.length) return nodes;
    const overrides = object.faceProperties || {}, names = new Map((model.surfaceProperties || []).map(p => [p?.id, p?.name || p?.id]));
    const own = object.surfaceProperty ? names.get(object.surfaceProperty) || object.surfaceProperty : compiled.defaultProp.name;
    nodes.push(el("p", "Click a surface in the 3D view or tick it here, then choose its property."));
    const rows = el("div"); rows.className = "rt-rows";
    // Marked surfaces first when there are too many to list.
    const listed = faces.length > MAX_ROWS ? [...faces.filter(f => focus.faces.has(f.name)), ...faces.filter(f => !focus.faces.has(f.name))].slice(0, MAX_ROWS) : faces;
    for (const face of listed) {
      const row = el("div"); row.className = "rt-row"; row.dataset.marked = String(focus.faces.has(face.name)); row.dataset.face = face.name;
      const tick = el("input", undefined, { type: "checkbox", checked: focus.faces.has(face.name) }), label = el("label", face.name);
      tick.setAttribute("aria-label", `Mark ${face.name}`);
      tick.addEventListener("change", () => { const next = new Set(last[3].faces); if (tick.checked) next.add(face.name); else next.delete(face.name); mark(next); });
      label.addEventListener("click", () => mark(focus.faces.size === 1 && focus.faces.has(face.name) ? [] : [face.name]));
      if (face.areaMm2) label.append(" ", el("small", `${Number(face.areaMm2.toPrecision(3))} mm²${face.flat ? "" : ", curved"}`));
      const select = propertySelect(model, overrides[face.name], `Same as object: ${own}`, value => apply(open => assignSurfaces(open.model, index, [face.name], value)));
      select.setAttribute("aria-label", `Property of ${face.name}`);
      row.append(tick, label, select); rows.append(row);
    }
    nodes.push(rows);
    if (faces.length > listed.length) nodes.push(el("p", `Showing ${listed.length} of ${faces.length} surfaces (the largest, and any you click in the 3D view).`));
    if (faces.length > 1) {
      const bulk = el("div"); bulk.className = "rt-bulk";
      const marked = [...focus.faces].filter(name => faces.some(f => f.name === name)), target = marked.length > 1 ? marked : faces.map(f => f.name);
      const select = propertySelect(model, "", "Same as object", value => apply(open => assignSurfaces(open.model, index, target, value)));
      select.prepend(new Option("choose…", "-")); select.value = "-";
      const caption = marked.length > 1 ? `Set the ${marked.length} marked to` : "Set all to";
      select.setAttribute("aria-label", caption);
      bulk.append(el("span", caption), select); nodes.push(bulk);
    }
    return nodes;
  }

  function mapRows(index, analysis, compiled) {
    const nodes = [el("h3", "Surface to record")];
    if (message?.error) nodes.push(el("p", message.text, { className: "rt-error" }));
    if (!compiled) return [...nodes, el("p", "Choose an object below first.")];
    const select = el("select");
    for (const face of compiled.faces) select.append(new Option(face.extent ? face.name : `${face.name} (curves too far for a map)`, face.name));
    if (![...select.options].some(o => o.value === analysis.face)) select.prepend(new Option(`${analysis.face || "none"}: not a surface of ${compiled.name}`, analysis.face || ""));
    select.value = analysis.face || ""; select.setAttribute("aria-label", "Surface to record");
    select.addEventListener("change", () => apply(open => { open.model.analyses[index].face = select.value; }));
    return [...nodes, select];
  }

  /** Buttons that add or remove the selected item's optional settings. */
  function updateMore(document, selectedPath) {
    const [, kind, at] = selectedPath, item = selectedPath.length >= 3 ? document?.model?.[kind]?.[Number(at)] : kind === "settings" ? document?.model?.settings : null;
    const options = item ? optionsFor(kind, item) : [], key = JSON.stringify([selectedPath, options]);
    more.hidden = !options.length;
    if (more.hidden || key === moreShown) { moreShown = key; return; }
    moreShown = key;
    const row = el("div"); row.className = "rt-bulk"; row.style.cssText = "flex-wrap:wrap;margin-top:4px";
    for (const [i, option] of options.entries()) {
      const button = el("button", `${option.present ? "Remove" : "Add"} ${option.label}`, { type: "button" });
      button.addEventListener("click", () => { apply(open => {
        const target = selectedPath.length >= 3 ? open.model[kind][Number(at)] : open.model.settings;
        optionsFor(kind, target)[i].toggle(target);
      }); });
      row.append(button);
    }
    more.replaceChildren(el("h3", "More settings"), row);
  }

  function update(document, selectedPath, cache, focus) {
    last = [document, selectedPath, cache, focus];
    updateMore(document, selectedPath);
    const [, kind, at] = selectedPath, index = Number(at), item = selectedPath.length >= 3 ? document?.model?.[kind]?.[index] : null;
    const object = kind === "objects" ? item : null, map = kind === "analyses" && item?.kind !== "intensity" ? item : null;
    section.hidden = !object && !map;
    if (section.hidden) { shown = ""; message = null; return; }
    const compiled = cache?.error ? null : cache?.scene?.objects.find(o => (object ? o.modelIndex === index : o.id === map.object));
    const key = JSON.stringify([kind, index, item, document.model.surfaceProperties, [...focus.faces], compiled?.faces.length, compiled?.faces[0]?.name, document.raytraceMeshes ? Object.keys(document.raytraceMeshes) : 0, message, busy]);
    if (key === shown) return;
    if (section.dataset.item !== `${kind}/${index}`) { message = busy ? message : null; section.dataset.item = `${kind}/${index}`; }
    shown = key;
    const scroll = section.querySelector(".rt-rows")?.scrollTop || 0;
    section.replaceChildren(...(object ? objectRows(document, index, object, compiled, focus) : mapRows(index, map, compiled)));
    const rows = section.querySelector(".rt-rows"), first = rows?.querySelector('[data-marked="true"]');
    if (rows) { rows.scrollTop = scroll; if (first && focus.faces.size === 1) { const top = first.offsetTop - rows.offsetTop; if (top < rows.scrollTop || top > rows.scrollTop + rows.clientHeight - 24) rows.scrollTop = top - 40; } }
  }
  return { update };
}
