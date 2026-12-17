# Stage 3 proposal: from demo to a professional illumination tool

Status: **Parts 0 and 1 done (2026-12-16); Parts 2 and 3 mostly done (2026-12-17); solar concentrators are the first target.** Parts 4 and 5 are
proposals.

## Aim
A tool someone can use for real optical design work without falling back on a commercial package, for a defined set of
problems: concentrators, collimators, light guides, stray light and detectors. Full parity with TracePro is not the aim
(it has decades of CAD and scatter-data work behind it). Every feature ships with a check against a known answer.

## Where the app stood (audit before Parts 0 and 1, 2026-12-16)
Solid: exact conic/flat geometry, dispersion, Fresnel splitting, TIR, energy balance, irradiance and true-colour maps,
continuous spectra, reproducible runs, background worker.

Missing for real work:
| Area | Gap |
|---|---|
| Physics | No absorption inside materials, no scatter, no coating data vs wavelength and angle, no polarisation |
| Sources | Collimated and point only: no extended or surface emitters, no measured ray files |
| Results | No far-field intensity, no ray-path sorting, no noise estimate; results are lost on closing the project |
| Geometry | Six basic shapes: no aspheres beyond conics, no CPC or Fresnel lens, no arrays, no CAD or mesh import |
| Speed | One thread, and every ray is tested against every face |
| Design | No parameter sweeps, optimisation or tolerancing |

## Part 0: stop it behaving like a demo (done)
- Adding an object or a map used to blank the 3D view until it was complete. It is now drawn, left out of the trace and
  named in a warning. New solids start with a material of the project, new maps with a detector.
- After an error, the last working geometry stays visible and old results are marked as old.
- CSV export of the flux report and of each irradiance map.

## Part 1: results you can trust and keep (done)
- Save the latest full trace with the project, marked out of date after an edit (as other FullMeta apps do).
- Statistical error for every total and map, and "trace until the error is below x %".
- Absorption in materials (Beer-Lambert, from k or a transmittance table).
- Far-field intensity (W/sr) with polar plot; ray-path table (which surfaces the light took, and its power).
- Replace the developer text on the project page with a short guided start.
- Checks: slab transmittance with absorption and multiple reflections; Lambertian and cone intensity; error bars against
  repeated seeds.

### Implementation notes, Part 1
- `raytrace3d-model/1` is unchanged for existing projects: every addition is optional, and the four older examples give
  bit-for-bit the same maps, totals and drawn rays as before.
- **Absorption:** `material.k`, or `material.internalTransmittance` (data-sheet table). Fresnel reflection keeps the real
  index (accurate while k is small, so not for metals). Light leaving the scene through an absorbing ambient medium is
  not attenuated on that last, undefined stretch. The 2D app ignores absorption.
- **Errors:** one launched position with all its wavelengths and branches is one sample; variances come from a single run.
  Null for regular ray grids, whose error is not statistical. The peak of a noisy map is biased upwards; its error does
  not include that.
- **Accuracy target:** `settings.targetErrorPercent` / `maxRounds` repeat the launch; only map and far-field *totals* are
  watched, not single pixels.
- **Far field:** `analyses[].kind = "intensity"`, light leaving the system only.
- **Ray paths:** the 40 strongest are returned; everything else is summed, so the table always adds up to the source power.
- **Saved result:** root field `raytraceResult` (`raytrace3d-saved/1`, `js/saved-result.js`), tied to the model by a
  fingerprint. Saved at once if nothing else is unsaved, else offered with a Save project button.
- Not done: filtering the drawn rays by path; angular distribution of the light *arriving* at a receiver.

## Part 2: real surfaces and sources (done except ray files)
- Scatter: Lambertian, Gaussian, ABg. Coatings: R/T tables against wavelength and angle.
- Surface (Lambertian) emitters, extended sources, ray-file import.
- Checks: integrating sphere, view factors between disks, total integrated scatter.

## Part 3: real geometry (done except STEP)
- CPC (circular, square, crossed), Fresnel lens, even aspheres, arrays, apertures.
- STL/OBJ import with a bounding-volume hierarchy. STEP import needs a CAD kernel, so it is a separate decision.
- Checks: CPC acceptance edge and concentration limit; a mesh sphere converging to the exact sphere.

### Implementation notes, Parts 2 and 3
- **Shapes** (`js/shapes3d.js`) are exact surfaces: CPC (round, square = two crossed troughs, trough; hollow or filled; cut
  short), Fresnel lens (each groove aimed at the focus), even aspheres, curved mirrors with a hole, and any turned profile.
  Checked: a trough CPC passes 100 % just inside its acceptance angle and 0 % just outside; round and square CPCs agree with
  faceted copies traced by the mesh code; a Fresnel facet's middle ray hits the focus to 1e-12 rad.
- **CAD parts** (`js/mesh3d.js`): STL (text, binary) and OBJ, up to 200 000 triangles, stored in the project
  (`raytraceMeshes`, outside `model`). Neighbouring triangles meeting at less than `edgeAngleDeg` form one surface; surfaces are
  numbered by area, so a changed file or edge angle renumbers them. Curved surfaces use smoothed normals, which makes an
  imported ball lens over 5 times more accurate than flat triangles; exact shapes remain better for imaging. Parts that are
  not closed act as thin shells.
- **Per-surface properties** (`js/surfaces3d.js`): the Surfaces box in Settings, linked to clicks in the 3D view. It changes the
  open document directly because the platform has no API for that, and then selects the tree item again: the form keeps its
  own copy of the item and would otherwise write old values back.
- **More settings** buttons add optional fields, because the platform's form only shows fields that already exist.
- **Surfaces:** scatter (`js/scatter3d.js`: Lambertian, Gaussian, ABg) and coatings by wavelength and angle.
  **Sources:** glowing area (Lambertian within a cone). **Copies in a grid** share one report entry.
- A plate touching a solid is not hit by light leaving that solid (both at the same point). For a cell in optical contact, give
  the solid's exit surface the absorber; otherwise leave a small gap.
- Not done: STEP/IGES (needs a CAD kernel such as OpenCascade compiled to WebAssembly, several MB, LGPL), ray files,
  polarisation, metals' complex index, Boolean operations, editing the mesh.

## Part 4: speed
- **GPU in the browser (WebGPU) first:** nothing to install and no executable for Windows to block. Checked: the app's browser
  sees the graphics card. GPUs compute in single precision, so geometry needs care and the CPU engine stays the reference.
- A native engine behind the same model and result formats, as other FullMeta apps have, where WebGPU is not available or
  double precision is needed.
- Checks: both engines give the same answer within the stated statistical error; published rays/s.

## Part 5: design
- Parameter sweeps, optimisation (linking the existing FullMeta optimiser if possible) and tolerancing.

## What could make it better than a clone
**Metasurfaces as a surface type:** rays take their direction, phase gradient and efficiency (vs wavelength, angle and
polarisation) from an RCWA library. Together with the FullMeta RCWA app this gives one open path from unit cell to system,
for example a metalens concentrator with secondary optics. Limit: local periodicity, no interference between rays.

## Decisions needed
1. Next step (recommended: CPC and Fresnel-lens shapes with the sun source, then Part 2).
2. GPU (WebGPU), native engine, or both.
3. Native engine language and packaging, agreed with the other FullMeta apps.
