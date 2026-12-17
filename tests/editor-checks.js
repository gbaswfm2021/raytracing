// Editor wiring checks: drive package.js the way the model editor does (tree menus, insertions,
// reference dropdowns, schema validation) without clicking. Run by tests/run.html.
import { createApplicationPackage, withDefaultReferences } from "../package.js";
import { traceScene } from "../js/trace3d.js";
import { buildMesh } from "../js/mesh3d.js";
import { assignSurfaces, attachMesh, optionsFor } from "../js/surfaces3d.js";
import { configureModelSchema } from "../../../platform/model-rust/js/api.js";

const base = new URL("../", import.meta.url);
const getJson = async path => (await fetch(new URL(path, base), { cache: "no-store" })).json();

export async function runEditorChecks(check) {
  const doubletPath = "examples/raytrace_achromat_doublet/raytrace_model.json";
  const doublet = await getJson(doubletPath);
  // The sample's schema path is relative to projects/<name>/, so open it from there.
  const modelLocation = new URL(`../../projects/raytrace_achromat_doublet/raytrace_model.json`, base);
  const pkg = await createApplicationPackage({ model: doublet, modelLocation });
  let counter = 0;
  const plans = pkg.treeActionPlans({
    model: doublet, catalogs: pkg.treeActionCatalogs().catalogs,
    makeId: stem => `${stem}_${++counter}`, makeName: (_path, name) => name,
  });

  const materials = plans.menuTarget(null, ["model", "materials"]);
  const materialMenu = plans.menuEntries(materials).map(e => e.label).filter(Boolean);
  check("materials menu lists library + custom", materialMenu.some(l => l.includes("N-BK7")) && materialMenu.some(l => l.includes("Calcium fluoride"))
    && materialMenu.includes("Add custom material"), { materialMenu });
  const bk7 = plans.insertionForAction("add-library-material:N-BK7", materials)?.item;
  check("library N-BK7 copy gets a free id", bk7?.id === "N-BK7-2" && bk7?.formula === "sellmeier" && bk7?.B?.length === 3, { bk7 });
  const caf2 = plans.insertionForAction("add-library-material:CaF2", materials)?.item;
  check("library CaF2 copy keeps its id", caf2?.id === "CaF2", { id: caf2?.id });
  const custom = plans.insertionForAction("add-material", materials)?.item;
  check("custom material template", custom && custom.formula === "constant" && custom.n === 1.5 && !("B" in custom) && typeof custom.id === "string", { custom });

  const waves = plans.menuTarget(null, ["model", "wavelengths"]);
  const e = plans.insertionForAction("add-spectral-line:e", waves)?.item;
  const f2 = plans.insertionForAction("add-spectral-line:F", waves)?.item;
  check("spectral line presets", e?.id === "e" && e?.lambdaNm === 546.074 && f2?.id === "F-2", { e, f2 });
  const customWave = plans.insertionForAction("add-wavelength", waves)?.item;
  check("custom wavelength template", customWave?.lambdaNm === 550 && customWave?.weight === 1, { customWave });

  const surface = plans.insertionForAction("add-surface", plans.menuTarget(null, ["model", "surfaces"]))?.item;
  check("new surface uses materialAfter, not nAfter", surface?.materialAfter === "" && !("nAfter" in surface), { surface });

  const reference = pkg.modelSchema.$defs.surface.properties.materialAfter["x-fullmeta-modelReference"];
  const options = pkg.referenceOptions({ reference, currentValue: "N-BK7", fieldLabel: "Material after surface", model: doublet });
  check("materialAfter dropdown", options?.[0]?.label === "Ambient medium" && ["air", "N-BK7", "N-SF11"].every(id => options.some(o => o.value === id)),
    { options: options?.map(o => `${o.value}: ${o.label}`) });

  // The editor configures the WASM model contract with the active schema before validating; do the same.
  configureModelSchema(pkg.modelSchema, pkg.schemaDocuments || []);
  for (const path of [doubletPath, "examples/raytrace_singlet_bk7/raytrace_model.json", "examples/raytrace_biconvex_lens/raytrace_model.json", "templates/lens-2d.json"]) {
    const issues = await pkg.validateDocument({ value: await getJson(path) });
    const list = Array.isArray(issues) ? issues : issues?.errors || issues?.issues || [];
    check(`schema validation: ${path}`, list.length === 0, { issues: list.slice(0, 5) });
  }

  // ---- 3D project (raytracing3d.schema.json) ----
  const splitter = await getJson("examples/raytrace3d_beam_splitter/raytrace_model.json");
  const pkg3 = await createApplicationPackage({ model: splitter, modelLocation: new URL("../../projects/raytrace3d_beam_splitter/raytrace_model.json", base) });
  check("3D package uses the 3D schema", pkg3.modelSchema.$id.endsWith("raytracing3d.schema.json") && pkg3.launcher.profiles.length === 2, { id: pkg3.modelSchema.$id });
  const plans3 = pkg3.treeActionPlans({ model: splitter, catalogs: pkg3.treeActionCatalogs().catalogs,
    cloneItem: item => ({ ...structuredClone(item), id: `${item.id}_copy` }),   // the editor passes cloneWithUniqueIds
    makeId: stem => `${stem}_${++counter}`, makeName: (_path, name) => name });
  const objects = plans3.menuTarget(null, ["model", "objects"]);
  const objectMenu = plans3.menuEntries(objects).map(e => e.label);
  const lens = plans3.insertionForAction("add-lens", objects)?.item;
  const plate = plans3.insertionForAction("add-plate", objects)?.item;
  check("3D objects menu and templates", objectMenu.includes("Add Lens") && lens?.kind === "lens" && lens?.lens?.diameter === 25
    && typeof lens.id === "string" && plate?.kind === "plate", { objectMenu, lens, plate });
  // A new solid or map must trace at once: it starts with a real material / detector of this project.
  const glassIds = splitter.model.materials.map(m => m.id).filter(id => id !== splitter.model.settings.ambientMaterial);
  const withGlass = structuredClone(splitter);
  withGlass.model.materials.push({ id: "glass-x", name: "Glass", formula: "constant", n: 1.5 });
  const newLens = withDefaultReferences({ kind: "lens", material: "" }, withGlass), newMap = withDefaultReferences({ kind: "irradiance", object: "" }, splitter);
  check("new objects and maps get usable defaults", newLens.material === (glassIds[0] || "glass-x")
    && splitter.model.objects.some(o => o.id === newMap.object && o.kind === "plate") && lens.material === (glassIds[0] || ""), { newLens, newMap, inserted: lens.material, glassIds });
  const mirrorProp = plans3.insertionForAction("add-prop-mirror", plans3.menuTarget(null, ["model", "surfaceProperties"]))?.item;
  const pointSource = plans3.insertionForAction("add-point-source", plans3.menuTarget(null, ["model", "sources"]))?.item;
  const irr = plans3.insertionForAction("add-irradiance", plans3.menuTarget(null, ["model", "analyses"]))?.item;
  const far = plans3.insertionForAction("add-intensity", plans3.menuTarget(null, ["model", "analyses"]))?.item;
  const withFar = structuredClone(splitter);
  withFar.model.analyses.push(far); withFar.raytraceResult = { format: "raytrace3d-saved/1" };
  withFar.model.settings.targetErrorPercent = 1; withFar.model.materials[0].k = 0;
  configureModelSchema(pkg3.modelSchema, pkg3.schemaDocuments || []);
  const farIssues = await pkg3.validateDocument({ value: withFar }), farList = Array.isArray(farIssues) ? farIssues : farIssues?.errors || farIssues?.issues || [];
  check("far field template and new optional fields validate", far?.kind === "intensity" && far.intensity.bins.length === 2 && farList.length === 0, { far, issues: farList.slice(0, 5) });
  check("3D surface property / source / analysis templates", mirrorProp?.kind === "mirror" && pointSource?.point?.coneHalfAngleDeg === 10
    && irr?.kind === "irradiance", { mirrorProp, pointSource, irr });
  const lib3 = plans3.insertionForAction("add-library-material:N-BK7", plans3.menuTarget(null, ["model", "materials"]))?.item;
  check("3D material library menu", lib3?.id === "N-BK7", { id: lib3?.id });
  // Right-click on an item: Duplicate / Rename / Delete (wavelengths: no Rename); duplicate gets a new id.
  const itemTarget = plans3.menuTarget(["model", "objects", 1], null);
  const itemMenu = plans3.menuEntries(itemTarget).map(e => e.action).filter(Boolean);
  const waveMenu = plans3.menuEntries(plans3.menuTarget(["model", "wavelengths", 0], null)).map(e => e.action).filter(Boolean);
  const dup = plans3.insertionForAction("duplicate-item", itemTarget);
  check("item menu: duplicate / rename / delete", ["duplicate-item", "rename", "delete"].every(a => itemMenu.includes(a))
    && !itemMenu.includes("add-lens") && waveMenu.includes("delete") && !waveMenu.includes("rename")
    && dup?.item?.kind === splitter.model.objects[1].kind && dup.item.id !== splitter.model.objects[1].id && dup.afterIndex === 1,
    { itemMenu, waveMenu, duplicateId: dup?.item?.id, afterIndex: dup?.afterIndex });
  const sunSource = plans3.insertionForAction("add-sun-source", plans3.menuTarget(null, ["model", "sources"]))?.item;
  const prismObj = plans3.insertionForAction("add-prism", objects)?.item;
  check("sunlight source and prism templates", sunSource?.spectrum?.kind === "blackbody" && sunSource?.grid?.divergenceHalfAngleDeg === 0.267
    && prismObj?.prism?.apexAngleDeg === 60, { sunSource, prismObj });
  const twoD = plans.menuEntries(plans.menuTarget(["model", "surfaces", 0], null)).map(e => e.action).filter(Boolean);
  check("2D item menu has delete", twoD.includes("delete") && twoD.includes("duplicate-item"), { twoD });

  const created = pkg3.createModelDocument({ modelId: "new3d", profileId: "nonseq-3d", folder: "projects/new3d" });
  check("Create project: 3D profile", created.modelFormat === "raytrace3d-model/1" && created["x-fullmeta-schema"] === "../../applications/raytracing/raytracing3d.schema.json",
    { modelFormat: created.modelFormat, schema: created["x-fullmeta-schema"] });

  configureModelSchema(pkg3.modelSchema, pkg3.schemaDocuments || []);
  // Every object, property, source and map in the menus validates and traces as soon as it is added (a CAD part needs its file first).
  {
    const start = { ...structuredClone(splitter), model: { ...structuredClone(splitter.model), objects: [], analyses: [] } }, problems = [];
    start.model.materials.push({ id: "glass-x", name: "Glass", formula: "constant", n: 1.5 });
    for (const collection of ["objects", "surfaceProperties", "sources", "analyses"]) {
      const target = plans3.menuTarget(null, ["model", collection]);
      for (const { action, label } of plans3.menuEntries(target).filter(entry => entry.action)) {
        const model = structuredClone(start), item = withDefaultReferences(structuredClone(plans3.insertionForAction(action, target).item), start);
        if (item.kind === "irradiance") item.object = "t";
        if (collection === "surfaceProperties") model.model.objects.push({ id: "t", name: "T", kind: "block", position: [0, 0, 0], rotationDeg: [0, 0, 0], material: "glass-x", surfaceProperty: item.id, block: { size: [5, 5, 5] } });
        if (collection === "analyses") { model.model.objects.push({ id: "t", name: "T", kind: "plate", position: [0, 0, 5], rotationDeg: [0, 0, 0], plate: { shape: "circle", diameter: 5 } }); }
        model.model[collection].push(item);
        const issues = await pkg3.validateDocument({ value: model }), list = Array.isArray(issues) ? issues : issues?.errors || issues?.issues || [];
        let warnings; try { warnings = traceScene(model, { rayCountCap: 50 }).warnings; } catch (error) { warnings = [String(error)]; }
        if (item.kind === "mesh") warnings = warnings.filter(w => !w.includes("choose its CAD file"));
        if (list.length || warnings.length) problems.push({ label, issues: list.slice(0, 2), warnings });
      }
    }
    check("every menu item works when added", problems.length === 0, { problems });
  }
  // The Surfaces box: presets are added once, "same as object" removes the override, unused CAD data is dropped, options can be undone.
  {
    const doc = structuredClone(splitter), before = JSON.stringify(doc.model.objects[0]), n = doc.model.surfaceProperties.length;
    assignSurfaces(doc.model, 0, ["front"], "preset:white"); assignSurfaces(doc.model, 1, ["front"], "preset:white");
    const added = doc.model.surfaceProperties.length - n, used = doc.model.objects[0].faceProperties.front;
    assignSurfaces(doc.model, 0, ["front"], "");
    doc.model.objects.push({ id: "p", kind: "mesh", mesh: { meshId: "" } });
    const tetra = k => buildMesh(`t${k}`, [0, 0, 0, 0, 1, 0, k, 0, 0, 0, 0, 0, k, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, k, 0, 0, 0, 1, 0, 0, 0, 1]), at = doc.model.objects.length - 1;
    attachMesh(doc, at, tetra(1)); const second = attachMesh(doc, at, tetra(2));
    const options = Object.entries({ materials: doc.model.materials[0], surfaceProperties: { kind: "mirror" }, objects: { kind: "lens", lens: {} }, sources: { kind: "grid", grid: {} }, analyses: { kind: "irradiance" }, settings: {} })
      .every(([kind, item]) => { const was = JSON.stringify(item); optionsFor(kind, item).forEach((_, i) => { optionsFor(kind, item)[i].toggle(item); }); const full = optionsFor(kind, item).every(o => o.present); optionsFor(kind, item).forEach((_, i) => optionsFor(kind, item)[i].toggle(item)); return full && JSON.stringify(item) === was; });
    check("surface assignment and optional settings", added === 1 && used === "white" && JSON.stringify(doc.model.objects[0]) === before && Object.keys(doc.raytraceMeshes).join() === second && options, { added, used, meshes: Object.keys(doc.raytraceMeshes), options });
  }
  for (const path of ["examples/raytrace3d_solar_cpc/raytrace_model.json", "examples/raytrace3d_fresnel_cpc/raytrace_model.json", "examples/raytrace3d_cad_light_guide/raytrace_model.json", "examples/raytrace3d_singlet/raytrace_model.json", "examples/raytrace3d_parabolic_mirror/raytrace_model.json", "examples/raytrace3d_sunlight_prism/raytrace_model.json",
    "examples/raytrace3d_beam_splitter/raytrace_model.json", "templates/nonseq-3d.json"]) {
    const issues = await pkg3.validateDocument({ value: await getJson(path) });
    const list = Array.isArray(issues) ? issues : issues?.errors || issues?.issues || [];
    const { warnings } = traceScene(await getJson(path), { rayCountCap: 100 });
    check(`schema validation and clean trace: ${path}`, list.length === 0 && warnings.length === 0, { issues: list.slice(0, 5), warnings });
  }
}
