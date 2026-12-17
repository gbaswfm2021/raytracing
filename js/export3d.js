// CSV export of raytrace3d-result/1 (pure functions; js/app3d.js turns the text into a download).

const cell = value => {
  const text = value === null || value === undefined ? "" : String(value);
  // Names are typed by users: stop a spreadsheet from reading one as a formula, and quote separators.
  const safe = typeof value === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const csv = rows => rows.map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";

export const safeFileName = name => String(name || "result").replace(/[^\p{L}\p{N}._-]+/gu, "_").replace(/^[._]+|_+$/g, "") || "result";

const provenance = result => [
  ["Trace", result.rayCountCap === null ? "full" : `live preview (at most ${result.rayCountCap} rays per source and wavelength)`],
  ["Rays traced", result.totals.raysTraced],
  ["Passes averaged", result.rounds],
  ["Ray handling", result.rayHandling],
  ["Errors", "one standard error; empty = not statistical (regular ray grid)"],
  ...result.warnings.map(w => ["Warning", w]),
];

export const pathText = path => [...path.steps.map(s => `${s.object} ${s.face} (${s.event === "transmit" ? "through" : "reflected"})`),
  path.end.type === "absorbed" ? `absorbed at ${path.end.object} ${path.end.face}` : path.end.type === "bulk" ? `absorbed inside ${path.end.object}`
    : path.end.type === "escaped" ? "leaves the system" : "dropped (too weak or too many hits)"].join(" → ");

/** Totals, one row per object face that rays reached, and the strongest paths. Numbers keep full precision. */
export function fluxReportCsv(result) {
  const t = result.totals;
  const rows = [...provenance(result), [], ["Total", "W", "Error (W)"], ["Emitted", t.emittedW], ["Absorbed", t.absorbedW, t.absorbedStdErrW], ["Escaped", t.escapedW, t.escapedStdErrW], ["Lost", t.lostW, t.lostStdErrW], [],
    ["Object", "Face", "Incident (W)", "Absorbed (W)", "Reflected (W)", "Transmitted (W)", "Hits", "Incident error (W)", "Absorbed error (W)"]];
  for (const o of result.objects) {
    for (const [face, s] of Object.entries(o.faces)) {
      if (s.hits) rows.push([o.name, face, s.incidentW, s.absorbedW, s.reflectedW, s.transmittedW, s.hits, s.incidentStdErrW, s.absorbedStdErrW]);
    }
    if (o.volumeAbsorbedW > 0) rows.push([o.name, "(inside the material)", null, o.volumeAbsorbedW]);
  }
  rows.push([], ["Path", "Power (W)", "Rays"], ...result.paths.map(p => [pathText(p), p.fluxW, p.rays]));
  if (result.otherPathsW > 0) rows.push([`all other paths (${result.pathCount - result.paths.length})`, result.otherPathsW]);
  return csv(rows);
}

/** Irradiance map: pixel-centre coordinates along the edges, W/mm² inside; first data row is the lowest v. */
export function irradianceCsv(analysis, result) {
  const [nx, ny] = analysis.pixels, [u0, u1, v0, v1] = analysis.extentMm;
  const u = Array.from({ length: nx }, (_, i) => u0 + (i + 0.5) * (u1 - u0) / nx);
  const rows = [["Map", analysis.name], ["Object", analysis.object], ["Face", analysis.face], ...provenance(result),
    ["Total (W)", analysis.totalW, "Error", analysis.totalStdErrW], ["Peak (W/mm²)", analysis.peakWPerMm2, "Error", analysis.peakStdErrWPerMm2], [], ["v (mm) \\ u (mm)", ...u]];
  for (let iy = 0; iy < ny; iy++) rows.push([v0 + (iy + 0.5) * (v1 - v0) / ny, ...analysis.wPerMm2.slice(iy * nx, (iy + 1) * nx)]);
  return csv(rows);
}

/** Far field: bin-centre angles along the edges (polar across, azimuth down), W/sr inside, azimuth average on top. */
export function intensityCsv(analysis, result) {
  const [nt, np] = analysis.bins, theta = Array.from({ length: nt }, (_, i) => (i + 0.5) * analysis.thetaMaxDeg / nt);
  const rows = [["Far field", analysis.name], ["Axis", ...analysis.axis], ...provenance(result), ["Total (W)", analysis.totalW, "Error", analysis.totalStdErrW],
    ["Peak (W/sr)", analysis.peakWPerSr], ["Half angle at half maximum (deg)", analysis.halfAngleDeg], [], ["azimuth (deg) \\ polar (deg)", ...theta], ["average", ...analysis.profileWPerSr]];
  for (let ip = 0; ip < np; ip++) rows.push([(ip + 0.5) * 360 / np, ...analysis.wPerSr.slice(ip * nt, (ip + 1) * nt)]);
  return csv(rows);
}
