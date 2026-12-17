// Guided start for 3D projects: a short checklist on the project page (nothing selected in the tree) that shows what
// the model already has and what to do next. It also hides the platform's note to schema developers.

const STYLE_ID = "raytrace-guide-css";
const CSS = `
.rt-guide { margin: 4px 0 14px; padding: 12px 14px; border: 1px solid #24364a; border-radius: 8px; background: #0f1a26; font-size: 13px; line-height: 1.45; }
.rt-guide h3 { margin: 0 0 8px; font-size: 14px; font-weight: 600; }
.rt-guide ol { margin: 0; padding: 0; list-style: none; }
.rt-guide li { display: grid; grid-template-columns: 22px 1fr; gap: 6px; padding: 5px 0; }
.rt-guide li > span:first-child { color: #86a4bc; }
.rt-guide li[data-done="true"] > span:first-child { color: #55cbb7; }
.rt-guide small { display: block; color: #86a4bc; font-size: 12px; }
.rt-developer-note { display: none !important; }
`;
const DEVELOPER_NOTE = "This model uses the generic schema editor";

/** Steps with their state; pure, so the tests can check it. */
export function guideSteps(document, traced) {
  const model = document?.model || {}, list = key => (Array.isArray(model[key]) ? model[key] : []);
  const ids = new Set(list("objects").map(o => o?.id)), materials = new Set(list("materials").map(m => m?.id));
  const count = (n, one, many = `${one}s`) => (n ? `${n} ${n === 1 ? one : many}` : "none yet");
  const thin = o => o.kind === "plate" || o.kind === "dish" || (o.kind === "cpc" && o.cpc?.filled !== true) || (o.kind === "revolved" && o.revolved?.solid === false);
  const solids = list("objects").filter(o => o && !thin(o)), without = solids.filter(o => !materials.has(o.material));
  const results = list("analyses").filter(a => a?.kind === "intensity" || ids.has(a?.object));
  return [
    { done: list("sources").length > 0, title: `Light: ${count(list("sources").length, "source")}`, hint: "Right-click Sources to add sunlight, a beam or a point source." },
    { done: list("objects").length > 0 && !without.length, title: `Optics: ${count(list("objects").length, "object")}`,
      hint: without.length ? `Choose a material for ${without.map(o => o.name || o.id).join(", ")}. Right-click Materials to add a glass.` : "Right-click Objects to add lenses, mirrors, CPCs, detectors or a CAD part. Select one to set each surface." },
    { done: results.length > 0, title: `Results to record: ${count(results.length, "map")}`, hint: "Right-click Analyses: light on a surface (W/mm²) or light by direction (W/sr)." },
    { done: traced, title: traced ? "Full trace: up to date" : "Run the full trace", hint: "The 3D view is a quick preview. The full trace gives the final numbers with their errors, and is kept with the project." },
  ];
}

export function createGuide(host, run) {
  const doc = host?.ownerDocument;
  if (!doc) return null;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement("style"); style.id = STYLE_ID; style.textContent = CSS; doc.head.append(style);
  }
  const section = doc.createElement("section");
  section.className = "rt-guide"; section.hidden = true; section.setAttribute("aria-label", "Getting started");
  host.prepend(section);

  const note = (host.closest(".editor") || host).querySelector("#editor-note") || doc.querySelector("#editor-note");
  const tidy = () => note.classList.toggle("rt-developer-note", note.textContent.startsWith(DEVELOPER_NOTE));
  if (note) { tidy(); new MutationObserver(tidy).observe(note, { childList: true, characterData: true, subtree: true }); }

  let shown = "";
  return {
    update(document, selectedPath, traced) {
      const visible = !selectedPath.length;
      const steps = visible ? guideSteps(document, traced) : [], key = JSON.stringify(steps);
      section.hidden = !visible;
      if (!visible || key === shown) return;
      shown = key;
      const heading = doc.createElement("h3"); heading.textContent = steps.every(s => s.done) ? "Your model is ready" : "Getting started";
      const list = doc.createElement("ol");
      for (const [i, step] of steps.entries()) {
        const item = doc.createElement("li"), mark = doc.createElement("span"), text = doc.createElement("div"), hint = doc.createElement("small");
        item.dataset.done = String(step.done);
        mark.textContent = step.done ? "✓" : `${i + 1}.`; mark.setAttribute("aria-label", step.done ? "done" : "to do");
        text.textContent = step.title; hint.textContent = step.hint; text.append(hint); item.append(mark, text); list.append(item);
      }
      const button = doc.createElement("button");
      button.type = "button"; button.className = "primary"; button.textContent = "Run full trace"; button.style.marginTop = "8px"; button.addEventListener("click", run);
      section.replaceChildren(heading, list, button);
    },
  };
}
