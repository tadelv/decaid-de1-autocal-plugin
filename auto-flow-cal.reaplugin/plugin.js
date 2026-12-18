var FLOW_CAL_METADATA = {"id":"auto-flow-cal.reaplugin","version":"2.1.1"};
function createMeasurementHelpers() {
  var ALLOWED_MODELS = ["DE1", "DE1Plus", "DE1Pro", "DE1XL", "DE1Cafe", "DE1XXL", "DE1XXXL"];
  function finite(value) {
    return typeof value === "number" && isFinite(value);
  }
  function isAllowedModel(model) {
    for (var i = 0; i < ALLOWED_MODELS.length; i++) {
      if (ALLOWED_MODELS[i] === model) return true;
    }
    return false;
  }
  function usableSerial(serial) {
    return serial !== null && serial !== undefined && serial !== "" && serial !== "0" && serial !== 0;
  }
  function eligibleSerial(info) {
    if (!info || !isAllowedModel(info.model)) return null;
    return usableSerial(info.serialNumber) ? info.serialNumber : null;
  }
  function canonicalize(value) {
    if (Array.isArray(value)) {
      return "[" + value.map(canonicalize).join(",") + "]";
    }
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().map(function (key) {
        return JSON.stringify(key) + ":" + canonicalize(value[key]);
      }).join(",") + "}";
    }
    return JSON.stringify(value);
  }
  function timestampSeconds(value) {
    var number;
    if (typeof value === "number") {
      number = value;
    } else if (typeof value === "string") {
      if (value.trim() === "") return null;
      number = Number(value);
      if (!finite(number)) number = Date.parse(value) / 1000;
    } else {
      return null;
    }
    if (!finite(number)) return null;
    if (Math.abs(number) > 100000000000) number = number / 1000;
    return finite(number) ? number : null;
  }
  function scaleFromMeasurement(measurement) {
    if (!measurement || typeof measurement !== "object") return null;
    if (measurement.scale && typeof measurement.scale === "object") return measurement.scale;
    if (measurement.timestamp !== undefined &&
        (measurement.weight !== undefined || measurement.weightFlow !== undefined)) return measurement;
    return null;
  }
  function dedupeScaleByTimestamp(measurements) {
    var result = [];
    if (!Array.isArray(measurements)) return result;
    for (var i = 0; i < measurements.length; i++) {
      var raw = scaleFromMeasurement(measurements[i]);
      if (!raw) continue;
      var timestamp = timestampSeconds(raw.timestamp);
      if (timestamp === null) continue;
      var duplicate = false;
      for (var j = 0; j < result.length; j++) {
        if (result[j].timestamp === timestamp) {
          duplicate = true;
          break;
        }
      }
      if (!duplicate) {
        result.push({
          timestamp: timestamp,
          weight: raw.weight,
          weightFlow: raw.weightFlow
        });
      }
    }
    result.sort(function (a, b) { return a.timestamp - b.timestamp; });
    return result;
  }
  function interpolateLinear(samples, time, key) {
    if (!Array.isArray(samples) || samples.length === 0 || !finite(time)) return null;
    for (var i = 0; i + 1 < samples.length; i++) {
      var a = samples[i];
      var b = samples[i + 1];
      if (!finite(a.timestamp) || !finite(b.timestamp) || b.timestamp <= a.timestamp) continue;
      if (time < a.timestamp || time > b.timestamp) continue;
      if (!finite(a[key]) || !finite(b[key])) return null;
      var fraction = (time - a.timestamp) / (b.timestamp - a.timestamp);
      return a[key] + fraction * (b[key] - a[key]);
    }
    if (samples.length === 1 && time === samples[0].timestamp && finite(samples[0][key])) return samples[0][key];
    return null;
  }
  return { canonicalize: canonicalize, timestampSeconds: timestampSeconds, dedupeScaleByTimestamp: dedupeScaleByTimestamp, interpolateLinear: interpolateLinear, isEligibleDE1: eligibleSerial };
}
function createExperimentalFlowFitter(helpers, options = {}) {
const zeroOnly = options.primaryZeroOnly === true;
const method = zeroOnly ? 'fixed_zero_lag_v2' : 'fixed_zero_lag_v1';
const LAGS = [-0.5, -0.25, 0, 0.25, 0.5, 0.75, 1];
const finite = Number.isFinite;
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function at(samples, time, field, maxGap) {
  for (let i = 0; i + 1 < samples.length; i++) {
    const a = samples[i], b = samples[i + 1];
    if (time < a.timestamp || time > b.timestamp) continue;
    if (b.timestamp - a.timestamp > maxGap || b.timestamp <= a.timestamp) return null;
    return helpers.interpolateLinear([a, b], time, field);
  }
  return null;
}

function curve(samples, start, end, field, maxGap) {
  const points = [{ timestamp: start, [field]: at(samples, start, field, maxGap) },
    ...samples.filter(s => s.timestamp > start && s.timestamp < end),
    { timestamp: end, [field]: at(samples, end, field, maxGap) }];
  if (points.some(s => !finite(s[field]))) return null;
  let integral = 0;
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].timestamp - points[i - 1].timestamp;
    if (!(dt > 0) || dt > maxGap) return null;
    integral += dt * (points[i][field] + points[i - 1][field]) / 2;
  }
  return integral / (end - start);
}

function regression(rows) {
  let weights = rows.map(r => r.weight);
  let multiplier;
  const delta = Math.max(0.2, median(rows.map(r => r.y)) * 0.1);
  for (let iteration = 0; iteration < 12; iteration++) {
    multiplier = rows.reduce((sum, r, i) => sum + weights[i] * r.x * r.y, 0) /
      rows.reduce((sum, r, i) => sum + weights[i] * r.x * r.x, 0);
    weights = rows.map(r => r.weight * Math.min(1, delta / Math.max(1e-9, Math.abs(r.y - multiplier * r.x))));
  }
  const loss = m => rows.reduce((sum, r) => {
    const error = Math.abs(r.y - m * r.x);
    return sum + r.weight * (error <= delta ? error * error / 2 : delta * (error - delta / 2));
  }, 0) / rows.reduce((sum, r) => sum + r.weight * r.y * r.y, 0);
  const rmse = m => Math.sqrt(rows.reduce((sum, r) => sum + r.weight * (r.y - m * r.x) ** 2, 0) /
    rows.reduce((sum, r) => sum + r.weight, 0));
  return { multiplier, loss: loss(multiplier), rmse };
}

function fitFlow(shot) {
  const historical = shot?.workflow?.machine?.flowCalibration;
  const fail = reason => ({ fitted: false, fitMethod: method, reason });
  if (!finite(historical) || historical <= 0) return fail('missing_historical_multiplier');
  const measurements = Array.isArray(shot?.measurements) ? shot.measurements : [];
  const scale = helpers.dedupeScaleByTimestamp(measurements)
    .filter(s => finite(s.weight) && finite(s.weightFlow));
  if (scale.length < 3) return fail('no_scale_data');
  const machine = measurements.map(m => m.machine).filter(Boolean).map(m => ({
    ...m, timestamp: helpers.timestampSeconds(m.timestamp),
  }));
  if (machine.some((m, i) => !finite(m.timestamp) || (i > 0 && m.timestamp <= machine[i - 1].timestamp))) {
    return fail('invalid_machine_timestamps');
  }
  const espresso = m => m.state === 'espresso' || m.state?.state === 'espresso';
  // Use the last recorded extraction step, not the highest frame number or whole shot.
  let last = machine.length - 1;
  while (last >= 0 && !espresso(machine[last])) last--;
  if (last < 0 || !Number.isInteger(machine[last].profileFrame)) return fail('last_step_unknown');
  const frame = machine[last].profileFrame;
  let first = last;
  while (first > 0 && espresso(machine[first - 1]) && machine[first - 1].profileFrame === frame) first--;
  const step = machine.slice(first, last + 1);
  if (step.length < 3 || step.some(m => !finite(m.flow) || !finite(m.pressure))) return fail('insufficient_last_step');

  const blocks = [];
  for (let start = step[0].timestamp; start + 1 <= step[step.length - 1].timestamp; start += 0.5) {
    const end = start + 1;
    const flow = curve(step, start, end, 'flow', 0.5);
    if (!(flow >= 0.3)) continue;
    const pressure = [at(step, start, 'pressure', 0.5),
      ...step.filter(m => m.timestamp > start && m.timestamp < end).map(m => m.pressure),
      at(step, end, 'pressure', 0.5)];
    if (pressure.some(p => !finite(p))) continue;
    const range = Math.max(...pressure) - Math.min(...pressure);
    const ys = LAGS.map(lag => {
      // Do not borrow another step's output just to improve the fit.
      if (start + lag < step[0].timestamp || end + lag > step[step.length - 1].timestamp) return null;
      const weightStart = at(scale, start + lag, 'weight', 1);
      const weightEnd = at(scale, end + lag, 'weight', 1);
      const y = curve(scale, start + lag, end + lag, 'weightFlow', 1);
      if (!(weightStart >= 5) || !(weightEnd > weightStart) || !(y >= 0.3)) return null;
      return y;
    });
    // V2 primary support must not depend on optional lag diagnostics.
    if (zeroOnly ? ys[2] === null : ys.some(y => y === null)) continue;
    blocks.push({ start, end, x: flow / historical, weight: 1 / (1 + (range / 0.5) ** 2), ys });
  }
  const duration = blocks.length ? blocks[blocks.length - 1].end - blocks[0].start : 0;
  const coverage = blocks.reduce((sum, b, i) => sum + (i && b.start < blocks[i - 1].end ? b.end - blocks[i - 1].end : 1), 0);
  if (blocks.length < 3 || coverage < 2) return fail('insufficient_last_step_evidence');
  const diagnosticBlocks = blocks.filter(b => b.ys.every(y => y !== null));
  const diagnosticCoverage = diagnosticBlocks.reduce((sum, b, i) => sum +
    (i && b.start < diagnosticBlocks[i - 1].end ? b.end - diagnosticBlocks[i - 1].end : 1), 0);
  const fits = diagnosticBlocks.length >= 3 && diagnosticCoverage >= 2 ? LAGS.map((lag, index) => ({ lag,
    ...regression(diagnosticBlocks.map(b => ({ ...b, y: b.ys[index] }))),
  })) : [];
  fits.sort((a, b) => (a.loss + Math.abs(a.lag) * 1e-6) - (b.loss + Math.abs(b.lag) * 1e-6));
  const flowVariation = (Math.max(...blocks.map(b => b.x)) - Math.min(...blocks.map(b => b.x))) /
    median(blocks.map(b => b.x));
  // Match the displayed curves; a per-shot lag must not change calibration.
  const best = zeroOnly ? { lag: 0, ...regression(blocks.map(b => ({ ...b, y: b.ys[2] }))) }
    : fits.find(f => f.lag === 0);
  const diagnosticBest = flowVariation < 0.1 ? fits.find(f => f.lag === 0) : fits[0];
  if (!finite(best.multiplier) || best.multiplier < 0.35 || best.multiplier > 2) return fail('out_of_range');
  const multipliers = fits.map(f => f.multiplier);
  const warnings = [];
  if (zeroOnly && !diagnosticBest) warnings.push('lag_diagnostics_unavailable');
  if (multipliers.length && (Math.max(...multipliers) - Math.min(...multipliers)) / best.multiplier > 0.1) warnings.push('timing_sensitive');
  if (best.loss > 0.02) warnings.push('high_residual');
  const meanPressureWeight = blocks.reduce((sum, b) => sum + b.weight, 0) / blocks.length;
  if (meanPressureWeight < 0.5) warnings.push('pressure_transitions_dominate');
  return { fitted: true, experimental: true, fitMethod: method, profileFrame: frame, meanPressureWeight,
    multiplier: best.multiplier, lagSeconds: best.lag, blocks: blocks.length,
    windowStart: blocks[0].start - machine[0].timestamp,
    windowEnd: blocks[blocks.length - 1].end - machine[0].timestamp,
    spanSeconds: duration, coverageSeconds: coverage,
    rmseBefore: best.rmse(historical), rmseAfter: best.rmse(best.multiplier),
    normalizedHuberLoss: best.loss,
    multiplierRangeAcrossLags: multipliers.length ? [Math.min(...multipliers), Math.max(...multipliers)] : null,
    lagDiagnostics: { available: !!diagnosticBest, identifiable: !!diagnosticBest && flowVariation >= 0.1,
      bestLagSeconds: diagnosticBest ? diagnosticBest.lag : null, bestMultiplier: diagnosticBest ? diagnosticBest.multiplier : null,
      rmseAfter: diagnosticBest ? diagnosticBest.rmse(diagnosticBest.multiplier) : null,
      atSearchBoundary: !!diagnosticBest && (diagnosticBest.lag === LAGS[0] || diagnosticBest.lag === LAGS[LAGS.length - 1]) }, warnings };
}

return fitFlow;
}
var experimentalFitFlow = createExperimentalFlowFitter(createMeasurementHelpers(), {"primaryZeroOnly":true});
var FLOW_PANEL_CSS = "html,body {margin:0;background:transparent;font-family:Inter,system-ui,sans-serif}\n[hidden] {display:none!important}\n.card {\n  --bg:#fff; --fg:#121212; --muted:#59636e; --line:#dce1e6; --button:#eef0f2;\n  --primary:#0964d9; --focus:#0964d9; --warning:#934700;\n  box-sizing:border-box;width:460px;max-width:100vw;max-height:100vh;overflow:auto;\n  padding:20px;background:var(--bg);color:var(--fg);border-radius:16px;box-shadow:0 8px 32px #0004\n}\n.dark {\n  color-scheme:dark; --bg:#1c2026; --fg:#f7f8fa; --muted:#bbc4ce; --line:#434950; --button:#30363e;\n  --primary:#0877eb; --focus:#70c3ff; --warning:#ffc27a\n}\nh1 {font-size:24px;margin:0 0 6px;line-height:1.2;padding-right:34px}\n.muted {color:var(--muted);font-size:15px;line-height:1.4;margin:0;overflow-wrap:anywhere}\n.value {font-size:56px;line-height:1.15;font-weight:700;letter-spacing:-2px;margin:12px 0 0;font-variant-numeric:tabular-nums}\n#mode {margin:12px 0;font-size:17px;font-weight:600}\ndl {margin:0}\ndl>div {display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-top:1px solid var(--line);font-size:17px}\ndt {color:var(--muted)}\ndd {margin:0;text-align:right;overflow-wrap:anywhere}\n#profile-title {padding-right:10px}\nform {margin:14px 0}\nlabel {display:block;font-size:15px;margin-bottom:8px}\n.choice {margin:0;padding:12px 4px;display:flex;align-items:center;gap:16px;font-size:18px;border-top:1px solid var(--line);cursor:pointer}\n.choice input {flex:none;margin:0;width:24px;height:24px;appearance:none;border:2px solid var(--muted);border-radius:50%;cursor:pointer}\n.choice input:checked {border-color:var(--focus);background:var(--focus);box-shadow:inset 0 0 0 4px var(--bg)}\n.choice .muted {display:block;margin-top:3px}\n.controls {display:grid;grid-template-columns:1.1fr 1fr;gap:10px;margin:0 0 16px 44px}\n#manual-value {min-width:0;width:100%;box-sizing:border-box;border:1px solid var(--focus);border-radius:10px;background:var(--bg);color:var(--fg);padding:8px 12px;font:18px Inter,system-ui,sans-serif}\n#manual-value:focus-visible {outline:none;box-shadow:0 0 0 1px var(--focus)}\n#manual-value:disabled {border-color:var(--muted)}\n#from-shot {display:flex;align-items:center;justify-content:center;gap:8px;font-size:16px}\n#from-shot svg {color:var(--focus)}\n#from-shot:disabled svg {color:inherit}\nbutton:disabled,input:disabled {opacity:.5;cursor:default}\n#action-message:empty,#graph-warning:empty,#message:empty {display:none}\n#action-message,#message,#graph-warning {margin:8px 0 0}\n#graph-warning {color:var(--warning);font-size:15px}\n#identity-panel,#recovery-panel {border:1px solid var(--line);border-radius:12px;padding:12px;margin-top:12px}\n#recovery-confirm {width:auto;margin-right:8px}\n#identity-panel button {width:100%;margin-top:8px}\ndetails {margin-top:8px}\nsummary {cursor:pointer;min-height:44px;display:flex;align-items:center;font-size:16px}\nsummary::before {content:\"›\";font-size:22px;margin-right:8px}\ndetails[open]>summary::before {transform:rotate(90deg)}\nfooter {margin-top:12px}\nnav {display:flex;gap:12px;margin-top:12px;position:sticky;bottom:0;background:var(--bg);padding-top:8px}\nbutton {flex:1;min-height:48px;padding:10px;border:0;border-radius:12px;background:var(--button);color:var(--fg);font:600 17px Inter,system-ui,sans-serif;cursor:pointer}\nbutton:focus-visible,input:focus-visible {outline:3px solid var(--focus);outline-offset:2px}\n#refresh {float:right;background:none;min-height:44px;display:flex;align-items:center;gap:8px;font-size:16px;font-weight:500;padding:0}\n#apply-mode {background:var(--primary);color:white}\n@media (max-width:400px) {\n  .card {padding:14px}\n  h1 {font-size:21px;padding-right:42px}\n  .controls {margin-left:0;gap:6px;grid-template-columns:minmax(0,1fr) auto}\n  #refresh,summary {font-size:14px}\n  #refresh svg {display:none}\n}\n@media (forced-colors:active) {\n  .choice input {appearance:auto}\n}\n";
var FLOW_EDITOR = {"template":"<template id=\"graph-template\"><style>/* SPDX-License-Identifier: GPL-3.0-or-later */\n:host {\n  color-scheme:dark;\n  --bg:#181d22; --panel:#1f242a; --plot:#181d22; --ink:#f7f8fa; --muted:#bbc4ce;\n  --edge:#3c454f; --hover:#303941; --active:#2c3e5b; --accent:#74e5bd;\n  --blue:#1378fc; --scale:#ffb36b; --original:#98a3b2; --grid:#353d44; --warn:#ffc27a;\n  --range:#92beff; --shade:rgba(151,187,255,.17);\n  --font:Inter,system-ui,sans-serif;\n  --mono:ui-monospace,monospace;\n  font:15px/1.35 var(--font);\n  font-variant-numeric:tabular-nums;\n  background:var(--bg);color:var(--ink);height:100vh;height:100dvh;display:flex;flex-direction:column\n}\n:host(.light) {\n  color-scheme:light;\n  --bg:#fff; --panel:#f6f8fa; --plot:#fff; --ink:#15191f; --muted:#53606b;\n  --edge:#d8dfe6; --hover:#e9eef4; --active:#dfecff; --accent:#007c5a;\n  --blue:#0964d9; --scale:#bb5700; --original:#77828e; --grid:#e3e7ed; --warn:#975006;\n  --range:#295aab; --shade:rgba(70,128,220,.13);\n}\n* {box-sizing:border-box}\n[hidden] {display:none!important}\nh1,h2,h3,p {margin:0}\nsvg {width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;flex:none}\nbutton {border:1px solid var(--edge);background:var(--panel);color:inherit;border-radius:10px;font:inherit;font-weight:600;min-height:44px;padding:0 15px;display:inline-flex;align-items:center;justify-content:center;gap:8px;cursor:pointer;touch-action:manipulation}\nbutton:hover:enabled {background:var(--hover)}\nbutton:disabled {opacity:.46;cursor:default}\n:focus-visible {outline:2px solid var(--range);outline-offset:-2px}\nheader,.summary,.controlHead,footer,.adjust,.legend,.legend span {display:flex;align-items:center}\n\nheader {flex:none;display:grid;grid-template-columns:1fr auto 1fr;gap:12px;padding:4px 22px;border-bottom:1px solid var(--edge);background:var(--panel)}\nh1,h2 {font-size:24px;line-height:1.2;letter-spacing:-.025em;font-weight:700}\n#back {justify-self:start;color:var(--range);font-size:17px;border:none;padding:0;white-space:nowrap}\n#machine {padding-right:42px;text-align:right;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}\n.workspace {display:grid;grid-template-columns:clamp(224px,24.5vw,335px) minmax(0,1fr);flex:1;min-height:0}\naside {background:var(--panel);min-height:0;display:flex;flex-direction:column;border-right:1px solid var(--edge)}\n#picker {justify-content:flex-start;background:none;font-size:19px;padding:0 22px;min-height:62px;border:0;cursor:default;pointer-events:none}\n#picker svg {color:var(--muted)}\n.chevron {display:none;margin-left:auto}\n#shots {overflow-y:auto;overscroll-behavior:contain;padding:0 10px 16px;scrollbar-width:thin}\n#filter {position:sticky;top:0;width:100%;font-size:15px;justify-content:flex-start;padding:0 12px;box-shadow:0 4px var(--panel)}\n#filter[aria-pressed=true] {border-color:var(--range);background:var(--active)}\n#historyTitle,#filterText {overflow:hidden;white-space:nowrap;text-overflow:ellipsis}\n#listStatus,#more {margin:12px;font-size:15px}\n#listStatus:empty {display:none}\n.day {font-size:15px;color:var(--muted);font-weight:600;text-transform:uppercase;letter-spacing:.08em;padding:12px 12px 7px}\n.row span:last-child {grid-column:1/-1}\n.row {width:100%;display:grid;grid-template-columns:1fr auto;gap:5px 8px;padding:10px 12px;border:1px solid transparent;text-align:left;background:none}\n.row strong,.row span,.summary h2,.summary p {overflow:hidden;white-space:nowrap;text-overflow:ellipsis}\n.row strong {font-weight:650;font-size:19px}\n.row time,.row span,.row small {font-size:15px;font-weight:450;color:var(--muted)}\n.row small {text-align:right}\n\n.row b {text-align:right;font-size:15px;font-weight:600}\n.row[aria-current=true],.row[aria-current=true]:hover {background:var(--active);box-shadow:inset 4px 0 var(--blue)}\nmain {--pad:clamp(14px,2vw,32px);min-width:0;overflow:auto;display:flex;flex-direction:column;padding:0 var(--pad) 16px;gap:12px}\n.summary {padding-top:16px;gap:clamp(14px,2.5vw,36px);flex:none}\n.summary>div:first-child {margin-right:auto;min-width:0}\n.summary p,.stat,footer p,dialog p {font-size:15px;color:var(--muted)}\n.summary p {margin-top:5px}\n.stat {text-align:right;font-size:15px}\n.stat b {display:block;font:600 19px var(--font);color:var(--ink);margin-top:4px}\n#recordedControl {display:block;flex:none;padding:0;border:none;background:transparent;font-weight:400;opacity:1}\n#recordedControl span {display:flex;align-items:center;gap:6px;margin-top:4px}\n#recordedControl b {margin:0}\n#recordedControl:enabled {padding:3px 8px;margin:-3px -8px;box-shadow:inset 0 0 0 1px var(--edge)}\n#recordedControl:enabled:hover {background:var(--hover)}\n#recordedWarning {color:var(--warn)}\n.plot {display:flex;flex-direction:column;flex:1 0 auto;background:var(--plot);border:1px solid var(--edge);border-radius:16px;padding:0 14px 10px}\n.legend {padding:16px 8px 8px;gap:24px;font-size:15px;font-weight:550;flex-wrap:wrap}\n.legend span {gap:6px}\n.legend small {font-size:13px;color:var(--muted);font-weight:400}\n.legend i {width:20px;border-top:3px solid var(--accent)}\n.legend span:nth-child(2) i {border-color:var(--scale)}\n.legend span:last-child i {border-top:2px dashed var(--original)}\n#chart {position:relative;flex:1 0 155px;--left:34px;--right:19px;--top:22px;--bottom:26px}\n.flowNote {margin:4px 8px 2px;color:var(--muted);font-size:13px;line-height:1.4}\ncanvas {position:absolute;inset:0;width:100%;height:100%;touch-action:pan-y;cursor:crosshair}\n#empty {position:absolute;inset:15%;display:grid;place-items:center;text-align:center;color:var(--muted);pointer-events:none}\n#tooltip {position:absolute;top:8px;white-space:pre;pointer-events:none;background:var(--panel);border:1px solid var(--edge);border-radius:10px;box-shadow:0 5px 25px #0002;padding:10px 12px;font:13px/1.6 var(--mono)}\n#selection {position:absolute;inset:var(--top) var(--right) var(--bottom) var(--left);pointer-events:none}\n#band {position:absolute;inset:0 calc(100% - var(--to)) 0 var(--from);border-inline:2px solid var(--range);background:var(--shade)}\n.handle {position:absolute;top:0;transform:translate(-50%,-50%);width:44px;padding:0;border:0;background:none;pointer-events:auto;touch-action:none;cursor:ew-resize}\n.handle:hover:enabled {background:none}\n.handle:before {content:\"\";width:22px;height:24px;border-radius:6px;background:var(--range)}\n.handle:after {content:\"\";position:absolute;width:4px;height:10px;border-inline:2px solid var(--plot)}\n.handle:hover:enabled:before,.handle:active:before {box-shadow:0 0 0 4px var(--shade)}\n#startHandle {left:var(--from)}\n#endHandle {left:var(--to)}\n#selection.narrow #endHandle {top:46px}\n.rangeRow,#times,#nudge {display:flex;align-items:center;gap:10px;color:var(--muted);font-size:15px}\n.rangeRow {flex-wrap:wrap}\n#times button,#preview,#selectRange {color:var(--range);border-color:var(--range);background:none}\n#times button {min-width:78px;font:600 15px var(--font);padding-inline:10px}\n#times button[aria-expanded=true],#times button:hover,#preview:enabled:hover,#selectRange:hover {background:var(--shade)}\n#autoRange {margin-left:auto;border:0;background:none;padding:0 6px}\n#autoRange svg {width:17px}\n#nudge {justify-content:center;flex-wrap:wrap;margin-top:4px}\n#nudge button {padding-inline:10px}\n#suggestion {border-bottom:1px solid var(--edge);padding-bottom:8px;margin-bottom:5px}\n#suggested {font:700 24px var(--font);letter-spacing:-.04em;color:var(--range)}\n#suggestedDelta {font:15px var(--font);color:var(--muted)}\n#preview {margin-left:auto;min-width:106px}\n#rangeMessage:not(:empty) {margin:4px 0;color:var(--muted);font-size:15px}\n#rangeMessage.caution:not(:empty) {color:var(--warn)}\n.controls {flex:none}\n.controlHead {gap:14px}\nh3 {font-size:17px;font-weight:600;letter-spacing:-.02em}\n#multiplier {font:700 24px var(--font);letter-spacing:-.04em;color:var(--accent)}\n#delta {font:15px var(--font);color:var(--muted)}\n#reset {margin-left:auto;border:0;background:none;color:var(--muted);font-size:15px}\n#reset svg {width:16px}\n.adjust {gap:16px;margin:6px 0 17px}\n.adjust button {font:24px var(--mono);width:48px;height:48px}\n.track {flex:1;min-width:0;position:relative}\n#suggestedMark {position:absolute;top:0;width:0;height:0;transform:translateX(-50%);pointer-events:none;border-inline:5px solid transparent;border-top:6px solid var(--range)}\n#slider {appearance:none;-webkit-appearance:none;background:transparent;width:100%;margin:0;display:block;height:36px;cursor:pointer;accent-color:var(--accent)}\n#slider::-webkit-slider-runnable-track {background:linear-gradient(to right,var(--accent) var(--pct),var(--edge) var(--pct));height:6px;border-radius:5px}\n#slider::-webkit-slider-thumb {appearance:none;-webkit-appearance:none;width:24px;height:24px;margin-top:-9px;border-radius:50%;background:var(--accent);border:3px solid var(--bg);box-shadow:0 0 0 1px var(--accent)}\n#slider::-moz-range-track {height:6px;border-radius:5px;background:var(--edge)}\n#slider::-moz-range-progress {height:6px;border-radius:5px;background:var(--accent)}\n#slider::-moz-range-thumb {width:18px;height:18px;border-radius:50%;background:var(--accent);border:3px solid var(--bg);box-shadow:0 0 0 1px var(--accent)}\n.ticks {display:flex;justify-content:space-between;font:13px var(--font);color:var(--muted)}\nfooter {border-top:1px solid var(--edge);padding-top:16px;gap:16px;justify-content:space-between}\nfooter p {overflow-wrap:anywhere}\n#status.warn {color:var(--warn)}\nfooter .primary {min-width:195px;font-size:19px}\n.primary {flex:none;min-height:48px;background:var(--blue);color:white;font-size:17px;border:none;gap:15px;padding:0 22px}\n.primary:hover:enabled {background:var(--blue);filter:brightness(1.08)}\n.primary:focus-visible {outline-color:var(--ink)}\ndialog {width:min(440px,92vw);padding:24px;background:var(--panel);color:var(--ink);border:1px solid var(--edge);border-radius:18px}\ndialog::backdrop {background:#080b0bbf}\ndialog p {margin:14px 0;overflow-wrap:anywhere}\n.actions {display:flex;flex-wrap:wrap;justify-content:flex-end;align-items:center;gap:12px;margin-top:24px}\n\n#originalError:empty {display:none}\n.stepper {display:flex;gap:12px;margin:6px 0}\n.stepper button {font:24px var(--mono);width:48px;height:48px}\n#original {flex:1;min-width:0;width:100%;font:600 24px var(--font);text-align:center;color:var(--ink);background:var(--bg);border:1px solid var(--edge);border-radius:10px}\n#original[aria-invalid=true] {border-color:var(--warn)}\n#originalHint {color:var(--muted)}\n#originalError {display:block;color:var(--warn)}\n#useDefault {margin-right:auto;color:var(--range);border:0;padding:0 4px}\n@media(max-height:720px) and (min-width:761px) {\n  header {padding-block:5px}\n  main {gap:6px;padding-bottom:8px}\n  .summary {padding-top:8px}\n  #chart {flex-basis:126px}\n  #suggestion {padding-bottom:4px;margin-bottom:2px}\n  .plot {padding-bottom:5px}\n  .flowNote {margin-top:4px}\n  .legend {padding-block:10px 0}\n  .adjust {margin:0 0 6px}\n  footer {padding-top:10px}\n}\n@media(max-width:760px) {\n  header {padding:4px 10px;gap:6px}\n  #back {font-size:15px}\n  #machine {font-size:13px}\n  #suggestedDelta,#delta {font-size:13px}\n  h1 {font-size:18px}\n  .workspace {display:flex;flex-direction:column}\n  aside {position:relative;z-index:2;border:0;border-bottom:1px solid var(--edge);flex:none}\n  #picker {min-height:46px;pointer-events:auto;cursor:pointer;padding:0 16px;font-size:15px}\n  .chevron {display:block}\n  #shots {display:none;position:absolute;top:100%;width:100%;background:var(--panel);max-height:58vh;box-shadow:0 15px 20px #0004}\n  #picker[aria-expanded=true]+#shots {display:block}\n  main {flex:1;gap:6px;padding:0 12px 8px}\n  .summary {padding-top:8px}\n  .summary p,.stat {font-size:13px}\n  .stat b {font-size:15px}\n  .legend {font-size:13px;gap:9px;padding:12px 4px 2px}\n  .legend i {width:13px}\n  .legend small {font-size:10px}\n  .plot {padding:0 6px 6px}\n  .flowNote {margin:6px 5px 3px}\n  .controlHead {gap:8px}\n  #suggested,#multiplier {font-size:21px}\n  #preview {min-width:82px;padding-inline:8px;font-size:15px}\n  #times,.rangeRow,#nudge {gap:6px;font-size:13px}\n  #times button {min-width:62px;padding:0 5px;font-size:13px}\n  #autoRange {gap:4px;padding-inline:2px}\n  #chart {flex-basis:145px}\n  #reset {padding:0 6px}\n  .adjust {gap:10px;margin:0 0 10px}\n  h3 {font-size:15px}\n  footer {padding-top:12px;flex-wrap:wrap;gap:10px}\n  footer p {font-size:13px}\n  footer .primary {flex:1 0 auto}\n}\n@media(max-width:520px) {\n  dialog {padding:18px}\n  #machine,#back span,#reset svg {display:none}\n  header {grid-template-columns:44px 1fr 44px;text-align:center}\n  #back {width:44px}\n  .controlHead {flex-wrap:wrap}\n  .actions {gap:8px}\n  .actions button {padding-inline:12px;font-size:15px}\n  #recordedControl:enabled {padding:3px 5px;margin:-3px 0}\n  #recordedControl span {gap:3px}\n  #recordedWarning {width:17px;height:17px}\n  .legend span {gap:3px}\n  .summary {gap:10px}\n  .summary h2 {font-size:18px}\n  .legend small {font-size:11px}\n  #suggestion {margin-bottom:0;padding-bottom:3px}\n  #back {justify-content:flex-start}\n  footer .primary {min-width:0}\n}\n@media(max-width:360px) {\n  #autoRange svg {display:none}\n  #times,.rangeRow {gap:4px;font-size:13px}\n  #nudge button {padding-inline:6px}\n  .controlHead {gap:5px;flex-wrap:wrap}\n  h1 {font-size:16px}\n  header {gap:4px;padding-inline:6px}\n}\n</style><header>\n  <button id=\"back\" aria-label=\"Back to Flow calibration\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M20 12H4m7-7-7 7 7 7\"/></svg><span>Flow calibration</span></button>\n  <h1>Calculate from shot</h1>\n  <span id=\"machine\"></span>\n</header>\n<div class=\"workspace\">\n  <aside id=\"history\">\n    <button id=\"picker\" aria-expanded=\"false\" aria-controls=\"shots\">\n      <svg viewBox=\"0 0 24 24\"><path d=\"M3 4v6h6M3.3 10a9 9 0 1 1 1.4 7M12 7v5l3 2\"/></svg>\n      <span id=\"historyTitle\">Shot history</span>\n      <svg class=\"chevron\" viewBox=\"0 0 24 24\"><path d=\"m6 9 6 6 6-6\"/></svg>\n    </button>\n    <div id=\"shots\">\n      <button id=\"filter\" aria-pressed=\"true\" disabled>\n        <svg viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M3 5h18l-7 8v5l-4 2v-7z\"/></svg>\n        <span id=\"filterText\">This profile only</span>\n      </button>\n      <div id=\"list\"></div>\n      <p id=\"listStatus\" role=\"status\"></p>\n      <button id=\"retry\" hidden>Retry</button>\n      <button id=\"more\" hidden>Load older shots</button>\n    </div>\n  </aside>\n  <main>\n    <section class=\"summary\">\n      <div>\n        <h2 id=\"title\">Loading shot…</h2>\n        <p id=\"meta\"></p>\n      </div>\n      <button id=\"recordedControl\" class=\"stat\" disabled>\n        Recorded\n        <span>\n          <svg id=\"recordedWarning\" hidden aria-hidden=\"true\" viewBox=\"0 0 24 24\"><path d=\"M10.3 4a2 2 0 0 1 3.4 0l8 14a2 2 0 0 1-1.7 3H4a2 2 0 0 1-1.7-3zM12 9v4m0 4h.01\"/></svg>\n          <b id=\"recorded\">—</b>\n        </span>\n      </button>\n      <div class=\"stat\">Current<b id=\"current\">—</b></div>\n    </section>\n    <section class=\"plot\">\n      <div class=\"legend\">\n        <span><i></i>Machine flow <small>ml/s</small></span>\n        <span><i></i>Weight flow <small>g/s</small></span>\n        <span><i></i>Original</span>\n      </div>\n      <div id=\"chart\">\n        <canvas id=\"canvas\" tabindex=\"0\" aria-label=\"Flow over time. Use left and right arrows to inspect readings.\"></canvas>\n        <div id=\"selection\" hidden>\n          <div id=\"band\"></div>\n          <button class=\"handle\" id=\"startHandle\" aria-label=\"Adjust range start\"></button>\n          <button class=\"handle\" id=\"endHandle\" aria-label=\"Adjust range end\"></button>\n        </div>\n        <output id=\"tooltip\" hidden></output>\n        <p id=\"empty\">Loading measurements…</p>\n      </div>\n      <div id=\"rangeTools\" hidden>\n        <div class=\"rangeRow\">\n          <div id=\"times\">\n            <button id=\"startTime\" aria-controls=\"nudge\"></button>\n            <span>–</span>\n            <button id=\"endTime\" aria-controls=\"nudge\"></button>\n            <span id=\"length\"></span>\n          </div>\n          <button id=\"selectRange\" hidden>Select range</button>\n          <button id=\"autoRange\">\n            <svg viewBox=\"0 0 24 24\"><path d=\"M3 4v6h6M3.3 10a9 9 0 1 1 1.4 7\"/></svg>Auto range\n          </button>\n        </div>\n        <div id=\"nudge\" hidden>\n          <button id=\"earlier\">−0.5 s</button>\n          <b id=\"boundary\"></b>\n          <button id=\"later\">+0.5 s</button>\n          <button id=\"done\">Done</button>\n        </div>\n      </div>\n      <p class=\"flowNote\">Machine flow (ml/s) and scale flow (g/s) may differ due to water density, dissolved coffee and water retained in the puck. Aim for a close match during steady flow.</p>\n    </section>\n    <section class=\"controls\">\n      <div id=\"suggestion\" hidden>\n        <div class=\"controlHead\">\n          <h3>Suggested</h3>\n          <output id=\"suggested\" aria-live=\"polite\">—</output>\n          <span id=\"suggestedDelta\"></span>\n          <button id=\"preview\" disabled>Preview</button>\n        </div>\n        <p id=\"rangeMessage\" role=\"status\"></p>\n      </div>\n      <div class=\"controlHead\">\n        <h3>Flow multiplier</h3>\n        <output id=\"multiplier\" for=\"slider\">—</output>\n        <span id=\"delta\"></span>\n        <button id=\"reset\">\n          <svg viewBox=\"0 0 24 24\"><path d=\"M3 4v6h6M3.3 10a9 9 0 1 1 1.4 7\"/></svg>Reset\n        </button>\n      </div>\n      <div class=\"adjust\">\n        <button id=\"minus\" aria-label=\"Decrease by 0.001\">−</button>\n        <div class=\"track\">\n          <input id=\"slider\" type=\"range\" min=\"350\" max=\"2000\" step=\"1\" value=\"1000\" aria-label=\"Flow multiplier\">\n          <i id=\"suggestedMark\" hidden aria-hidden=\"true\"></i>\n          <div class=\"ticks\" aria-hidden=\"true\"><span>0.350</span><span>2.000</span></div>\n        </div>\n        <button id=\"plus\" aria-label=\"Increase by 0.001\">+</button>\n      </div>\n      <footer>\n        <p id=\"status\" role=\"status\"></p>\n        <button class=\"primary\" id=\"use\" disabled>Use value</button>\n      </footer>\n    </section>\n  </main>\n</div>\n<dialog id=\"originalDialog\" aria-labelledby=\"originalTitle\" aria-describedby=\"originalNote\">\n  <h2 id=\"originalTitle\">Original multiplier unknown</h2>\n  <p id=\"originalNote\">Older imports may omit the multiplier used for the shot. The default is 1.000. If you know the original value, enter it here.</p>\n  <form id=\"originalForm\">\n    <label for=\"original\">Original multiplier</label>\n    <div class=\"stepper\">\n      <button id=\"decreaseOriginal\" type=\"button\" aria-label=\"Decrease original by 0.001\">−</button>\n      <input id=\"original\" inputmode=\"decimal\" autocomplete=\"off\" aria-describedby=\"originalHint originalError\">\n      <button id=\"increaseOriginal\" type=\"button\" aria-label=\"Increase original by 0.001\">+</button>\n    </div>\n    <small id=\"originalHint\">0.350–2.000 · Saved for this shot in this browser.</small>\n    <small id=\"originalError\" role=\"status\"></small>\n    <div class=\"actions\">\n      <button type=\"button\" id=\"useDefault\">Use default</button>\n      <button type=\"button\" id=\"cancelOriginal\">Cancel</button>\n      <button type=\"submit\" class=\"primary\" id=\"saveOriginal\">Save</button>\n    </div>\n  </form>\n</dialog>\n</template>","script":"function openEditor(root, view, done) {\n// SPDX-License-Identifier: GPL-3.0-or-later\nfunction seconds(value) {\n  if (typeof value === 'string') {\n    if (!value.trim()) return NaN;\n    if (!Number.isFinite(Number(value))) return Date.parse(value) / 1000;\n    value = Number(value);\n  }\n  if (!Number.isFinite(value)) return NaN;\n  return Math.abs(value) > 1e11 ? value / 1000 : value;\n}\n\nfunction series(measurements, source, field) {\n  const values = new Map();\n  for (const sample of measurements) {\n    const point = sample?.[source];\n    const t = seconds(point?.timestamp);\n    // Several DE1 frames can contain the very same scale reading.\n    if (Number.isFinite(t) && Number.isFinite(point?.[field]) && !values.has(t)) {\n      values.set(t, point[field]);\n    }\n  }\n  return [...values].sort((a, b) => a[0] - b[0]);\n}\n\nfunction validMultiplier(value) {\n  return Number.isFinite(value) && value >= 0.35 && value <= 2 &&\n    Math.abs(value - Math.round(value * 1000) / 1000) < 1e-9;\n}\n\n// Normalize historical values only. Keep the editor's numeric checks strict.\nfunction recordedMultiplier(machine) {\n  const raw = machine?.flowCalibration;\n  const value = typeof raw === 'string' && /^\\d*\\.?\\d+$/.test(raw.trim()) ? Number(raw) : raw;\n  return validMultiplier(value) ? value : null;\n}\n\nfunction readShot(record, requestedId) {\n  if (!record || String(record.id) !== requestedId) throw Error('The requested shot was not returned.');\n  const workflow = record.workflow || {};\n  const machine = workflow.machine;\n  const recorded = recordedMultiplier(machine);\n  const base = recorded ?? 1;\n  const baseSource = recorded === null ? 'default' : 'recorded';\n  const rows = Array.isArray(record.measurements) ? record.measurements : [];\n  const flow = series(rows, 'machine', 'flow');\n  const scale = series(rows, 'scale', 'weightFlow');\n  if (flow.length < 2 || !flow.some(p => p[1] > 0)) throw Error('This shot has no usable machine flow.');\n  if (scale.length < 2 || !scale.some(p => p[1] > 0)) throw Error('This shot has no usable weight flow. Choose a shot recorded with a scale.');\n  const start = flow[0][0];\n  const duration = flow[flow.length - 1][0] - start;\n  if (!Number.isFinite(duration) || duration < 0.001) throw Error('This shot has an invalid time range.');\n  // Keep the two original clocks aligned. Clip stale scale readings from outside the shot.\n  const relative = points => points.map(([t, v]) => [t - start, v]);\n  const weights = relative(scale).filter(([t]) => t >= 0 && t <= duration);\n  if (weights.length < 2 || !weights.some(p => p[1] > 0)) throw Error('Scale and machine data do not overlap.');\n  return { record, machine, hash: workflow.profileHash, base, baseSource, start, duration, flow: relative(flow), scale: weights };\n}\n\nfunction preview(flow, base, value) {\n  return flow.map(([t, v]) => [t, v * value / base]);\n}\n\nfunction hasIdentity(model, serial) {\n  if (typeof model !== 'string' || !model.trim()) return false;\n  const id = typeof serial === 'string' || Number.isFinite(serial) ? String(serial).trim() : '';\n  return id !== '' && id !== '0';\n}\n\nfunction validHash(hash) {\n  return typeof hash === 'string' && /^profile:[0-9a-f]{20}$/.test(hash);\n}\n\n// The historical shot supplies the graph. Only AutoCal identifies the write target.\nfunction identityWarning(shot, view) {\n  const { machine, hash } = shot;\n  const unknownMachine = machine?.provenanceStatus !== 'captured' || !hasIdentity(machine.model, machine.serialNumber);\n  if (unknownMachine && !validHash(hash)) return 'The original machine and profile version are unverified.';\n  const warnings = [];\n  if (unknownMachine) {\n    warnings.push('The original machine is unverified.');\n  } else if (!view?.target) {\n    warnings.push('The current machine is unverified.');\n  } else if (machine.model !== view.target.model || String(machine.serialNumber) !== String(view.target.serial)) {\n    warnings.push('This shot is from a different machine.');\n  }\n  if (!validHash(hash)) warnings.push('The original profile version is unverified.');\n  return warnings.join(' ');\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\n// Times are relative to the first plotted machine sample. Keep the two sensor\n// clocks separate and tolerate sub-microsecond rounding of Unix timestamps.\nconst timeEpsilon = 1e-6;\nconst minimumRange = 2.5;\nconst rangeStep = 0.5;\n\nfunction median(values) {\n  const sorted = [...values].sort((a, b) => a - b);\n  const mid = Math.floor(sorted.length / 2);\n  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;\n}\n\nfunction signals(shot) {\n  const frames = [], readings = new Map();\n  let frame;\n  for (const row of shot.record.measurements) {\n    const m = row?.machine;\n    const s = row?.scale;\n    const time = seconds(s?.timestamp);\n    if (Number.isFinite(time) && Number.isFinite(s.weightFlow) && !readings.has(time)) {\n      readings.set(time, s);\n    }\n    if (!m) continue;\n    const espresso = (m.state?.state ?? m.state) === 'espresso';\n    if (!espresso) {\n      frame = null;\n      continue;\n    }\n    const t = seconds(m.timestamp) - shot.start;\n    // Keep the first machine sample within timestamp rounding tolerance.\n    // The independent scale reading has already been collected above.\n    const previous = frames.at(-1)?.end ?? -Infinity;\n    if (Math.abs(t - previous) <= timeEpsilon) continue;\n    if (!Number.isFinite(t) || t < previous || !Number.isInteger(m.profileFrame) ||\n        !Number.isFinite(m.pressure) || !Number.isFinite(m.flow)) return null;\n    if (!frame || frame.id !== m.profileFrame) {\n      frame = { id: m.profileFrame, start: t, points: [] };\n      frames.push(frame);\n    }\n    frame.points.push({ t, flow: m.flow, aux: m.pressure });\n    frame.end = t;\n  }\n  const scale = [];\n  for (const [time, s] of readings) {\n    const t = time - shot.start;\n    if (t >= 0 && t <= shot.duration && Number.isFinite(s.weight)) {\n      scale.push({ t, flow: s.weightFlow, aux: s.weight });\n    }\n  }\n  scale.sort((a, b) => a.t - b.t);\n  return frames.length && scale.length >= 3 ? { frames, scale } : null;\n}\n\n// Integrate flow by trapezoids, interpolating the exact interval boundaries.\n// The auxiliary channel is pressure for the DE1 and weight for the scale.\nfunction integrate(points, start, end) {\n  if (start < points[0].t - timeEpsilon || end > points.at(-1).t + timeEpsilon) return null;\n  let lo = 0, hi = points.length - 1;\n  while (lo + 1 < hi) {\n    const mid = (lo + hi) >> 1;\n    if (points[mid].t <= start + timeEpsilon) lo = mid;\n    else hi = mid;\n  }\n  let total = 0, min = Infinity, max = -Infinity, first, last;\n  let repeatStart = lo, frozen = false;\n  for (let i = lo + 1; i < points.length; i++) {\n    const a = points[i - 1], b = points[i];\n    const dt = b.t - a.t;\n    if (dt > 0.5 + timeEpsilon) return null;\n    const from = Math.max(start, a.t), to = Math.min(end, b.t);\n    const left = (from - a.t) / dt, right = (to - a.t) / dt;\n    total += (a.flow + (b.flow - a.flow) * (left + right) / 2) * (to - from);\n    const p = a.aux + (b.aux - a.aux) * left;\n    last = a.aux + (b.aux - a.aux) * right;\n    first ??= p;\n    min = Math.min(min, p, last);\n    max = Math.max(max, p, last);\n    if (b.flow !== a.flow || b.aux !== a.aux) repeatStart = i;\n    if (b.flow >= 0.3 && i - repeatStart >= 2 &&\n        to - Math.max(start, points[repeatStart].t) >= 0.5 - timeEpsilon) frozen = true;\n    if (b.t >= end - timeEpsilon) break;\n  }\n  return { total, span: max - min, gain: last - first, first, frozen };\n}\n\nfunction block(frame, scale, t) {\n  const machine = integrate(frame.points, t, t + 1);\n  const cup = integrate(scale, t, t + 1);\n  if (!machine || !cup) return { error: 'Missing readings in this range.' };\n  if (machine.span > 0.5 + timeEpsilon) return { error: 'Pressure changes too quickly.' };\n  if (cup.first < 5) return { error: 'Start after 5 g in the cup.' };\n  if (cup.gain <= 0) return { error: 'Cup weight is not increasing.' };\n  if (machine.total < 0.3 || cup.total < 0.3) return { error: 'Flow is too low.' };\n  return { t, ratio: cup.total / machine.total, flow: machine.total };\n}\n\n// Sliding min/max over contiguous one-second windows, with later ties winning.\nfunction longest(frame, scale) {\n  let best = null, start = frame.start, previous = -Infinity;\n  const lows = [], highs = [];\n  // Each valid window needs a sample within half a second of its start.\n  // Iterate the observations so a large gap never creates an unbounded loop.\n  for (const point of frame.points) {\n    const t = frame.start + Math.ceil((point.t - frame.start - timeEpsilon) / rangeStep) * rangeStep;\n    if (t <= previous || t + 1 > frame.end + timeEpsilon) continue;\n    const item = block(frame, scale, t);\n    if (item.error) continue;\n    if (t - previous > rangeStep + timeEpsilon) {\n      lows.length = highs.length = 0;\n      start = t;\n    }\n    previous = t;\n    while (lows.length && lows.at(-1).ratio >= item.ratio) lows.pop();\n    while (highs.length && highs.at(-1).ratio <= item.ratio) highs.pop();\n    lows.push(item);\n    highs.push(item);\n    while (highs[0].ratio > lows[0].ratio * 1.07) {\n      start = Math.min(lows[0].t, highs[0].t) + rangeStep;\n      if (lows[0].t < start) lows.shift();\n      if (highs[0].t < start) highs.shift();\n    }\n    const length = t + 1 - start;\n    if (length >= minimumRange - timeEpsilon && (!best || length >= best.end - best.start - timeEpsilon)) {\n      best = { start, end: t + 1 };\n    }\n  }\n  return best;\n}\n\nfunction evaluateRange(frames, scale, range, base) {\n  const { start, end } = range;\n  const frame = frames.find(f => f.start <= start + timeEpsilon && f.end >= end - timeEpsilon);\n  if (!frame) return { error: 'Keep both ends in one extraction stage.' };\n  if (end - start < minimumRange - timeEpsilon) return { error: 'Select at least 2.5 s.' };\n  const steps = (end - start) / rangeStep;\n  if (Math.abs(steps - Math.round(steps)) > timeEpsilon) return { error: 'Use half-second steps.' };\n  const ratios = [], paired = [], shifted = [];\n  let low = Infinity, high = 0;\n  for (let t = start; t + 1 <= end + timeEpsilon; t += rangeStep) {\n    const item = block(frame, scale, t);\n    if (item.error) return item;\n    ratios.push(item.ratio);\n    low = Math.min(low, item.ratio);\n    high = Math.max(high, item.ratio);\n    if (high > low * 1.07) return { error: 'Flow ratio varies by more than 7%.' };\n    if (t + 1.5 <= frame.end + timeEpsilon) {\n      const delayed = integrate(scale, t + 0.5, t + 1.5);\n      if (delayed) {\n        paired.push(item.ratio);\n        shifted.push(delayed.total / item.flow);\n      }\n    }\n  }\n  const ratio = median(ratios);\n  const cup = integrate(scale, start, end);\n  if (!cup || cup.gain <= 0) return { error: 'Cannot verify the weight gain.' };\n  const massGap = Math.abs(cup.total / cup.gain - 1);\n  const lag = paired.length >= 3 ? Math.abs(median(shifted) / median(paired) - 1) : null;\n  const estimate = base * ratio;\n  const details = { ratio, lag, massGap, earlier: frame !== frames.at(-1) };\n  let error;\n  if (!Number.isFinite(massGap)) error = 'Cannot verify scale readings.';\n  else if (cup.frozen) error = 'Weight and scale flow readings appear frozen.';\n  else if (massGap > 0.1) error = 'Scale flow and weight gain differ by more than 10%.';\n  else if (!Number.isFinite(lag)) error = 'Not enough data to check scale lag.';\n  else if (lag > 0.05) error = 'A 0.5 s scale shift changes the estimate by more than 5%.';\n  else if (!(estimate >= 0.35 && estimate <= 2)) error = 'Estimate outside the 0.350–2.000 range.';\n  if (error) return { ...details, error };\n  return { ...details, value: Math.round(estimate * 1000) / 1000 };\n}\n\nfunction analyzeShot(shot) {\n  const data = signals(shot);\n  if (!data) return { error: 'Range analysis needs extraction stages, pressure and cup weight.' };\n  const { frames, scale } = data;\n  // Prefer the last recorded stage even when an earlier match is longer.\n  let auto = longest(frames.at(-1), scale);\n  if (!auto) {\n    for (const frame of frames.slice(0, -1)) {\n      const found = longest(frame, scale);\n      if (found && (!auto || found.end - found.start >= auto.end - auto.start - timeEpsilon)) auto = found;\n    }\n  }\n  const evaluate = range => evaluateRange(frames, scale, range, shot.base);\n  // With no match, let the user start editing the last sufficiently long\n  // stage. Never present this initial manual selection as an automatic fit.\n  const stage = frames.filter(f => f.end - f.start >= minimumRange).at(-1);\n  const end = stage ? stage.start + Math.floor((stage.end - stage.start) * 2) / 2 :\n    Math.floor(shot.duration * 2) / 2;\n  const manual = { start: Math.max(stage?.start ?? 0, end - 5), end };\n  return { auto, manual, evaluate };\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\nfunction chart(canvas, tooltip) {\n  const ctx = canvas.getContext('2d');\n  let shot, value, cursor, area, frame;\n  const color = key => getComputedStyle(canvas).getPropertyValue('--' + key).trim();\n  const schedule = () => {\n    if (!frame) frame = requestAnimationFrame(draw);\n  };\n\n  function draw() {\n    frame = null;\n    const w = canvas.clientWidth, h = canvas.clientHeight;\n    const ratio = window.devicePixelRatio || 1;\n    canvas.width = Math.round(w * ratio);\n    canvas.height = Math.round(h * ratio);\n    tooltip.hidden = true;\n    if (!shot || w < 90 || h < 60) return;\n    ctx.scale(ratio, ratio);\n    const { flow, scale, duration, base } = shot;\n    const adjusted = preview(flow, base, value);\n    const style = getComputedStyle(canvas);\n    const inset = key => parseFloat(style.getPropertyValue('--' + key));\n    const left = inset('left'), right = w - inset('right'), top = inset('top'), bottom = h - inset('bottom');\n    area = { left, right };\n    let peak = 1, low = 0;\n    for (const data of [flow, scale, adjusted]) {\n      for (const [, v] of data) {\n        peak = Math.max(peak, v);\n        low = Math.min(low, v);\n      }\n    }\n    const step = (size, count) => {\n      const rough = size / count;\n      const magnitude = 10 ** Math.floor(Math.log10(rough));\n      return [1, 2, 2.5, 5, 10].find(n => n * magnitude >= rough) * magnitude;\n    };\n    const dy = step(peak - low, Math.max(3, Math.floor((bottom - top) / 26)));\n    const dx = step(duration, Math.max(3, Math.floor((right - left) / 64)));\n    const min = Math.floor(low / dy) * dy, max = Math.ceil(peak / dy) * dy;\n    const x = t => left + t / duration * (right - left);\n    const y = v => bottom - (v - min) / (max - min) * (bottom - top);\n    ctx.font = '13px Inter, system-ui, sans-serif';\n    ctx.fillStyle = color('muted');\n    ctx.strokeStyle = color('grid');\n    ctx.lineWidth = 1;\n    ctx.beginPath();\n    ctx.textAlign = 'right';\n    for (let v = min; v <= max + dy / 10; v += dy) {\n      ctx.fillText(String(+v.toFixed(2)), left - 8, y(v) + 4);\n      ctx.moveTo(left, y(v)); ctx.lineTo(right, y(v));\n    }\n    ctx.textAlign = 'center';\n    for (let t = 0; t <= duration; t += dx) {\n      ctx.fillText(+t.toFixed(2) + 's', x(t), bottom + 20);\n      ctx.moveTo(x(t), top); ctx.lineTo(x(t), bottom);\n    }\n    ctx.stroke();\n\n    function line(data, key, dashed = false) {\n      ctx.strokeStyle = color(key);\n      ctx.lineWidth = dashed ? 1.8 : 2.6;\n      ctx.lineJoin = 'round';\n      ctx.setLineDash(dashed ? [5, 5] : []);\n      ctx.beginPath();\n      let previous = -Infinity;\n      for (const [t, v] of data) {\n        if (t - previous > 1) ctx.moveTo(x(t), y(v));\n        else ctx.lineTo(x(t), y(v));\n        previous = t;\n      }\n      ctx.stroke();\n    }\n    if (value !== base) line(flow, 'original', true);\n    line(adjusted, 'accent');\n    line(scale, 'scale');\n    if (cursor == null) return;\n    ctx.strokeStyle = color('muted');\n    ctx.lineWidth = 1;\n    ctx.beginPath();\n    ctx.moveTo(x(cursor), top); ctx.lineTo(x(cursor), bottom); ctx.stroke();\n    function reading(data, key) {\n      const nearest = data.reduce((a, b) => Math.abs(a[0] - cursor) < Math.abs(b[0] - cursor) ? a : b);\n      if (Math.abs(nearest[0] - cursor) > 0.5) return '—';\n      ctx.fillStyle = color(key);\n      ctx.beginPath();\n      ctx.arc(x(nearest[0]), y(nearest[1]), 4, 0, Math.PI * 2);\n      ctx.fill();\n      return nearest[1].toFixed(2);\n    }\n    tooltip.textContent = [\n      cursor.toFixed(1) + ' s',\n      'Machine   ' + reading(adjusted, 'accent'),\n      'Weight    ' + reading(scale, 'scale'),\n      'Original  ' + reading(flow, 'original')\n    ].join('\\n');\n    tooltip.hidden = false;\n    const width = tooltip.offsetWidth;\n    const pos = x(cursor) + width + 15 < w ? x(cursor) + 12 : x(cursor) - width - 12;\n    tooltip.style.left = Math.max(0, pos) + 'px';\n  }\n\n  function inspect(t) {\n    cursor = t == null ? null : Math.max(0, Math.min(shot.duration, t));\n    schedule();\n  }\n  function move(event) {\n    if (!shot || !area) return;\n    const px = event.clientX - canvas.getBoundingClientRect().left;\n    inspect(shot.duration * (px - area.left) / (area.right - area.left));\n  }\n  canvas.onpointermove = canvas.onpointerdown = move;\n  canvas.onpointerleave = e => { if (e.pointerType === 'mouse') inspect(null); };\n  canvas.onblur = () => inspect(null);\n  canvas.onkeydown = e => {\n    if (!shot) return;\n    if (e.key === 'Escape') inspect(null);\n    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {\n      e.preventDefault();\n      inspect((cursor ?? 0) + (e.key === 'ArrowRight' ? 0.1 : -0.1));\n    }\n  };\n  new ResizeObserver(schedule).observe(canvas);\n  return (data, multiplier) => {\n    if (shot !== data) cursor = null;\n    shot = data;\n    value = multiplier;\n    schedule();\n  };\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\nfunction percentage(value, current) {\n  const change = (value / current - 1) * 100;\n  return change ? (change > 0 ? '+' : '') + change.toFixed(1) + '%' : '';\n}\n\nfunction rangeControls($, previewValue, format) {\n  const overlay = $('selection');\n  const edges = ['start', 'end'];\n  let shot, model, range, result, editing, drag, locked, current, selected;\n  function spaceHandles() {\n    if (range) overlay.classList.toggle('narrow', (range.end - range.start) * overlay.clientWidth / shot.duration < 44);\n  }\n  new ResizeObserver(spaceHandles).observe(overlay);\n\n  function chooseRange(next) {\n    range = next;\n    result = range ? model.evaluate(range) : { error: model.error || 'No stable interval found.' };\n    display();\n  }\n  function display() {\n    const canEdit = !!model.evaluate && shot.duration >= 2.5;\n    $('rangeTools').hidden = !canEdit;\n    overlay.hidden = $('times').hidden = !range;\n    $('selectRange').hidden = !!range;\n    $('autoRange').hidden = !model.auto;\n    $('nudge').hidden = !editing;\n    if (range) {\n      const percent = t => t / shot.duration * 100 + '%';\n      overlay.style.setProperty('--from', percent(range.start));\n      overlay.style.setProperty('--to', percent(range.end));\n      spaceHandles();\n      const length = range.end - range.start;\n      $('length').textContent = '· ' + length.toFixed(1) + ' s';\n      for (const edge of edges) {\n        const time = range[edge].toFixed(1) + ' s';\n        const label = 'Adjust range ' + edge + ', ' + time;\n        const button = $(edge + 'Time');\n        button.textContent = time;\n        button.setAttribute('aria-label', label);\n        button.setAttribute('aria-expanded', String(editing === edge));\n        $(edge + 'Handle').setAttribute('aria-label', label);\n      }\n      if (editing) {\n        $('boundary').textContent = editing === 'start' ? 'Start' : 'End';\n        $('earlier').disabled = moveTo(editing, -0.5) === range[editing];\n        $('later').disabled = moveTo(editing, 0.5) === range[editing];\n      }\n    }\n    const suggested = result.value;\n    $('suggested').textContent = format(suggested);\n    $('suggestedDelta').textContent = suggested ? percentage(suggested, current) : '';\n    $('suggestedMark').hidden = !suggested || suggested === selected;\n    if (suggested) {\n      const position = (suggested - 0.35) / 1.65;\n      $('suggestedMark').style.left = 'calc(12px + (100% - 24px) * ' + position + ')';\n    }\n    $('preview').disabled = locked || !suggested || suggested === selected;\n    $('preview').textContent = suggested && suggested === selected ? 'Selected' : 'Preview';\n    $('rangeMessage').textContent = result.error || (result.earlier ? 'Using an earlier extraction stage.' : '');\n    $('rangeMessage').classList.toggle('caution', !!result.error);\n  }\n\n  // Snap relative to the stage's grid, not the whole second on the time axis.\n  function moveTo(edge, delta) {\n    const min = edge === 'start' ? 0 : range.start + 2.5;\n    const max = edge === 'start' ? range.end - 2.5 : shot.duration;\n    const t = range[edge];\n    const steps = Math.max(Math.ceil((min - t) * 2 - 1e-6),\n      Math.min(Math.floor((max - t) * 2 + 1e-6), Math.round(delta * 2)));\n    return t + steps / 2;\n  }\n  function moveEdge(edge, delta) {\n    if (locked || !range || !edge) return;\n    const next = moveTo(edge, delta);\n    if (next !== range[edge]) chooseRange({ ...range, [edge]: next });\n  }\n  function edit(edge) {\n    if (!range || locked) return;\n    editing = editing === edge ? null : edge;\n    display();\n  }\n  for (const edge of edges) {\n    const handle = $(edge + 'Handle');\n    $(edge + 'Time').onclick = () => edit(edge);\n    handle.onpointerdown = e => {\n      if (locked || !range || !e.isPrimary || e.button !== 0) return;\n      handle.setPointerCapture(e.pointerId);\n      drag = { id: e.pointerId, x: e.clientX, time: range[edge], moved: false };\n      $('tooltip').hidden = true;\n    };\n    handle.onpointermove = e => {\n      if (!drag || drag.id !== e.pointerId || locked) return;\n      const dx = e.clientX - drag.x;\n      if (!drag.moved && Math.abs(dx) < 3) return;\n      drag.moved = true;\n      const time = drag.time + dx * shot.duration / overlay.clientWidth;\n      moveEdge(edge, time - range[edge]);\n    };\n    handle.onpointerup = e => {\n      if (drag?.id !== e.pointerId) return;\n      if (!drag.moved) edit(edge);\n      drag = null;\n    };\n    handle.onlostpointercapture = e => { if (drag?.id === e.pointerId) drag = null; };\n    handle.onclick = e => { if (e.detail === 0) edit(edge); };\n    handle.onkeydown = e => {\n      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;\n      e.preventDefault();\n      moveEdge(edge, e.key === 'ArrowLeft' ? -0.5 : 0.5);\n    };\n  }\n  $('earlier').onclick = () => moveEdge(editing, -0.5);\n  $('later').onclick = () => moveEdge(editing, 0.5);\n  $('done').onclick = () => {\n    $(editing + 'Time').focus();\n    edit(null);\n  };\n  $('autoRange').onclick = () => {\n    editing = null;\n    chooseRange(model.auto);\n  };\n  $('selectRange').onclick = () => {\n    editing = 'start';\n    chooseRange(model.manual);\n  };\n  // Only this explicit action transfers the estimate to the manual controls.\n  $('preview').onclick = () => {\n    if (!locked && result?.value) previewValue(Math.round(result.value * 1000));\n  };\n  function render(data, value, baseline, disabled) {\n    current = baseline;\n    selected = value;\n    locked = disabled;\n    overlay.inert = $('rangeTools').inert = disabled;\n    $('suggestion').hidden = !data;\n    if (disabled || data !== shot) drag = null;\n    if (!data) {\n      shot = model = range = result = null;\n      overlay.hidden = $('rangeTools').hidden = $('suggestedMark').hidden = true;\n      $('preview').disabled = true;\n      return;\n    }\n    if (data !== shot) {\n      shot = data;\n      editing = null;\n      model = analyzeShot(shot);\n      chooseRange(model.auto);\n    } else display();\n  }\n  function rebase(previewed) {\n    // Keep the user's time window. Recalculate an active preview at the new base.\n    const previewing = previewed && result.value === selected;\n    chooseRange(range);\n    return previewing ? result.value : undefined;\n  }\n  return { render, rebase };\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\n// Store only user overrides. Never replace calibration captured by Decaid.\nfunction recordedControls($, changed) {\n  const button = $('recordedControl');\n  const dialog = $('originalDialog');\n  const input = $('original');\n  const fallback = new Map();\n  let shot;\n  const key = () => 'graphical-flow-calibrator:original:shot:' + shot.record.id;\n  function load(data) {\n    shot = data;\n    if (shot.baseSource === 'recorded') return;\n    let value = fallback.get(key());\n    if (value === undefined) {\n      try { value = Number(localStorage.getItem(key())); } catch { /* Storage may be disabled in an overlay. */ }\n    }\n    if (validMultiplier(value)) {\n      shot.base = value;\n      shot.baseSource = 'manual';\n    }\n  }\n  function save(value) {\n    if (!dialog.open) return;\n    const id = key();\n    let persisted = true;\n    try {\n      if (value === null) localStorage.removeItem(id);\n      else localStorage.setItem(id, value.toFixed(3));\n      fallback.delete(id);\n    } catch {\n      fallback.set(id, value);\n      persisted = false;\n    }\n    shot.base = value ?? 1;\n    shot.baseSource = value === null ? 'default' : 'manual';\n    dialog.close();\n    changed(persisted);\n  }\n  function validate() {\n    const text = input.value.trim().replace(',', '.');\n    const n = Number(text);\n    const valid = /^(?:\\d+(?:\\.\\d{0,3})?|\\.\\d{1,3})$/.test(text) && validMultiplier(n);\n    input.setAttribute('aria-invalid', String(!valid));\n    $('originalError').textContent = valid ? '' : 'Enter 0.350–2.000 with up to 3 decimal places.';\n    $('saveOriginal').disabled = !valid;\n    $('decreaseOriginal').disabled = !valid || n <= 0.35;\n    $('increaseOriginal').disabled = !valid || n >= 2;\n    return valid ? n : null;\n  }\n  function step(delta) {\n    const value = validate();\n    if (value === null) return;\n    input.value = (value + delta).toFixed(3);\n    validate();\n  }\n  button.onclick = () => {\n    input.value = shot.base.toFixed(3);\n    validate();\n    dialog.showModal();\n    input.focus(); input.select();\n  };\n  input.oninput = validate;\n  $('decreaseOriginal').onclick = () => step(-0.001);\n  $('increaseOriginal').onclick = () => step(0.001);\n  $('useDefault').onclick = () => save(null);\n  $('cancelOriginal').onclick = () => dialog.close();\n  $('originalForm').onsubmit = event => {\n    event.preventDefault();\n    const value = validate();\n    if (value !== null) save(value);\n  };\n  return load;\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\n// Across ports, trust the serving Streamline origin, including all paths on it.\nfunction isLiveSkin(current, referrer, status) {\n  const port = status?.port;\n  if (status?.serving !== true || !Number.isInteger(port) || port < 1 || port > 65535) return false;\n  try {\n    const skin = new URL(current);\n    skin.port = String(port);\n    const parent = new URL(referrer);\n    return !parent.username && !parent.password && parent.origin === skin.origin;\n  } catch { return false; }\n}\n\n// The editor only reads Decaid. AutoCal owns the draft and all writes.\nfunction historyClient(signal) {\n  async function get(path) {\n    signal.throwIfAborted();\n    const controller = new AbortController();\n    const abort = () => controller.abort();\n    const timeout = setTimeout(abort, 15000);\n    signal.addEventListener('abort', abort, { once: true });\n    try {\n      const response = await fetch('/api/v1' + path, {\n        signal: controller.signal, cache: 'no-store', redirect: 'error'\n      });\n      if (!response.ok) throw Error('Could not read shot history.');\n      return await response.json();\n    } finally {\n      clearTimeout(timeout);\n      signal.removeEventListener('abort', abort);\n    }\n  }\n  return {\n    async allowed() {\n      if (window.parent === window) return true;\n      try {\n        if (window.parent.location.origin === location.origin) return true;\n      } catch { /* Cross-origin frame. Check the serving skin port below. */ }\n      const status = await get('/webui/server/status').catch(() => null);\n      return isLiveSkin(location.href, document.referrer, status);\n    },\n    async list(offset, profileTitle) {\n      const query = new URLSearchParams({ limit: 30, offset, order: 'desc' });\n      if (profileTitle) query.set('profileTitle', profileTitle);\n      const page = await get('/shots?' + query);\n      if (!Array.isArray(page.items)) throw Error('Invalid history');\n      return page;\n    },\n    async shot(id) {\n      if (!id || id === '.' || id === '..') throw Error('Invalid shot ID.');\n      return readShot(await get('/shots/' + encodeURIComponent(id)), id);\n    }\n  };\n}\n\n// SPDX-License-Identifier: GPL-3.0-or-later\n\n\n\n\n\n\nfunction startEditor(root, view, done) {\n  if (!view?.profile?.title || !view.target) return done();\n  const $ = id => root.getElementById(id);\n  const controller = new AbortController();\n  const api = historyClient(controller.signal);\n  const plot = chart($('canvas'), $('tooltip'));\n  const range = rangeControls($, n => adjust(n, true), format);\n  const loadOriginal = recordedControls($, originalChanged);\n  const mobile = matchMedia('(max-width:760px)');\n  const slider = $('slider');\n  const records = new Map();\n  let shot = null, selected = '', generation = 0, previewed = false;\n  let offset = 0, listing = 0, lastDay = '', message = '';\n  let filterName = view.profile.title;\n  const value = () => Number(slider.value) / 1000;\n  const defaultValue = () => validMultiplier(view.value) ? view.value : shot?.base;\n  function format(n) { return validMultiplier(n) ? '×' + n.toFixed(3) : '—'; }\n  const usableName = name => typeof name === 'string' && name.trim() ? name : '';\n  const profileName = r => usableName(r?.workflow?.profile?.title);\n  const title = r => profileName(r) || r.workflow?.name || 'Untitled shot';\n  function stamp(r) {\n    const date = new Date(seconds(r.timestamp) * 1000);\n    if (!Number.isFinite(date.getTime())) return ['Unknown date', '—'];\n    return [\n      date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }),\n      date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })\n    ];\n  }\n  function amounts(r) {\n    const dose = r.annotations?.actualDoseWeight ?? r.workflow?.context?.targetDoseWeight;\n    const yieldGrams = r.annotations?.actualYield;\n    return [dose, yieldGrams].filter(n => Number.isFinite(n) && n > 0).map(n => +n.toFixed(1) + ' g').join(' → ');\n  }\n  function textNode(tag, text) {\n    const el = document.createElement(tag);\n    el.textContent = text;\n    return el;\n  }\n  function append(r) {\n    if (r?.id == null) return;\n    const id = String(r.id);\n    if (records.has(id)) return;\n    const [day, time] = stamp(r);\n    if (day !== lastDay) {\n      const label = textNode('p', day);\n      label.className = 'day';\n      $('list').append(label);\n      lastDay = day;\n    }\n    const row = document.createElement('button');\n    row.className = 'row';\n    row.setAttribute('aria-current', String(id === selected));\n    const base = recordedMultiplier(r.workflow?.machine);\n    const weight = amounts(r) || r.workflow?.context?.coffeeName || 'Espresso';\n    if (filterName) {\n      row.append(textNode('strong', time), textNode('b', base === null ? '' : format(base)), textNode('span', weight));\n    } else {\n      row.append(textNode('strong', title(r)), textNode('time', time), textNode('span', weight),\n        textNode('small', base === null ? '' : format(base)));\n    }\n    row.onclick = () => select(id);\n    records.set(id, row);\n    $('list').append(row);\n  }\n  function showFilter() {\n    $('filter').setAttribute('aria-pressed', String(!!filterName));\n    $('filter').title = filterName ? 'Show all profiles' : 'Show shots for ' + view.profile.title;\n    $('filterText').textContent = 'This profile only';\n  }\n  async function historyPage(first = false) {\n    const ticket = ++listing;\n    if (first) {\n      offset = 0;\n      lastDay = '';\n      records.clear();\n      $('list').replaceChildren();\n      $('shots').scrollTop = 0;\n    }\n    $('more').hidden = true;\n    $('retry').hidden = true;\n    $('listStatus').textContent = 'Loading history…';\n    try {\n      const page = await api.list(offset, filterName);\n      if (ticket !== listing || controller.signal.aborted) return;\n      for (const record of page.items) {\n        if (!filterName || profileName(record) === filterName) append(record);\n      }\n      offset += page.items.length;\n      const more = page.items.length > 0 && offset < page.total;\n      $('more').hidden = !more;\n      $('listStatus').textContent = records.size ? '' : more ? 'No matches on this page.' :\n        filterName ? 'No shots with this profile name.' : 'No shots in history.';\n      if (!selected && records.size) select(records.keys().next().value);\n      if (!records.size && !selected) empty(filterName || 'No saved shots', more ?\n        'Load older shots to continue.' : filterName ?\n        'No shots with this profile name. Clear the history filter to see all shots.' :\n        'Record a shot with a scale, then reopen the graph.');\n    } catch {\n      if (ticket !== listing || controller.signal.aborted) return;\n      $('listStatus').textContent = 'History unavailable.';\n      $('retry').hidden = false;\n      if (!selected) empty('History unavailable', 'Check the Decaid connection and retry.');\n    }\n  }\n\n  function warning() {\n    if (!shot) return '';\n    const original = shot.baseSource === 'default' ? 'Original unknown. Using ×1.000 for the recorded shot.' :\n      shot.baseSource === 'manual' ? 'Original entered manually: ' + format(shot.base) + '.' : '';\n    return [original, identityWarning(shot, view)].filter(Boolean).join(' ');\n  }\n\n  function render() {\n    const v = value();\n    $('current').textContent = format(view?.value);\n    $('recorded').textContent = format(shot?.base);\n    const editable = shot && shot.baseSource !== 'recorded';\n    $('recordedWarning').toggleAttribute('hidden', !editable);\n    $('recordedControl').disabled = !editable;\n    $('recordedControl').title = editable ? 'Edit original multiplier' : '';\n    $('recordedControl').setAttribute('aria-label', 'Recorded ' + format(shot?.base) + (editable ?\n      (shot.baseSource === 'manual' ? ', entered manually' : ', default') + '. Edit original multiplier' : ''));\n    $('multiplier').textContent = shot ? format(v) : '—';\n    $('delta').textContent = shot ? percentage(v, defaultValue()) : '';\n    slider.style.setProperty('--pct', ((v - 0.35) / 1.65 * 100) + '%');\n    slider.setAttribute('aria-valuetext', v.toFixed(3));\n    slider.disabled = !shot;\n    range.render(shot, v, defaultValue(), slider.disabled);\n    $('reset').disabled = slider.disabled || v === defaultValue();\n    $('minus').disabled = slider.disabled || v <= 0.35;\n    $('plus').disabled = slider.disabled || v >= 2;\n    $('use').disabled = !shot || !validMultiplier(v);\n    $('use').textContent = shot ? 'Use ' + format(v) : 'Use value';\n    const notice = [message, warning()].filter(Boolean).join(' ');\n    $('status').className = notice ? 'warn' : '';\n    $('status').textContent = notice || 'Returns the value to Manual without applying it.';\n    plot(shot, v);\n  }\n\n  function originalChanged(persisted) {\n    const preview = range.rebase(previewed);\n    slider.value = Math.round(1000 * (preview ?? defaultValue()));\n    previewed = preview !== undefined;\n    message = persisted ? '' : 'Browser storage unavailable. This change lasts only while the editor is open.';\n    render();\n  }\n\n  function empty(heading, detail) {\n    $('title').textContent = heading;\n    $('meta').textContent = '';\n    $('empty').hidden = false;\n    $('empty').textContent = detail;\n    render();\n  }\n  async function select(id) {\n    const ticket = ++generation;\n    records.get(selected)?.setAttribute('aria-current', 'false');\n    selected = id;\n    records.get(id)?.setAttribute('aria-current', 'true');\n    $('picker').setAttribute('aria-expanded', 'false');\n    shot = null;\n    message = '';\n    empty('Loading shot…', 'Loading measurements…');\n    try {\n      const loaded = await api.shot(id);\n      if (ticket !== generation || controller.signal.aborted) return;\n      if (filterName && profileName(loaded.record) !== filterName) throw Error('This shot does not match the selected profile.');\n      shot = loaded;\n      loadOriginal(shot);\n      previewed = false;\n      slider.value = Math.round(1000 * defaultValue());\n      $('empty').hidden = true;\n      $('title').textContent = title(shot.record);\n      $('meta').textContent = [...stamp(shot.record), shot.duration.toFixed(1) + ' s', amounts(shot.record)].filter(Boolean).join(' · ');\n      render();\n    } catch (error) {\n      if (ticket !== generation || controller.signal.aborted) return;\n      shot = null;\n      empty('Shot unavailable', error.message);\n    }\n  }\n\n  function adjust(n, isPreview = false) {\n    if (!shot) return;\n    previewed = isPreview;\n    slider.value = n;\n    message = '';\n    render();\n  }\n\n  $('picker').onclick = () => {\n    if (mobile.matches) $('picker').setAttribute('aria-expanded', String($('picker').getAttribute('aria-expanded') !== 'true'));\n  };\n  $('picker').tabIndex = mobile.matches ? 0 : -1;\n  mobile.addEventListener('change', () => {\n    $('picker').tabIndex = mobile.matches ? 0 : -1;\n  }, { signal: controller.signal });\n  $('filter').onclick = () => {\n    filterName = filterName ? '' : view.profile.title;\n    showFilter();\n    ++generation;\n    selected = message = '';\n    shot = null;\n    empty('Loading shots…', 'Loading history…');\n    historyPage(true);\n  };\n  async function load() {\n    $('filter').disabled = true;\n    $('retry').hidden = true;\n    empty(filterName, 'Loading history…');\n    const allowed = await api.allowed();\n    if (controller.signal.aborted) return;\n    if (!allowed) {\n      empty('Cannot verify Streamline', 'Open the editor from the active skin or retry from Shot history.');\n      $('retry').hidden = false;\n      return;\n    }\n    $('filter').disabled = false;\n    $('retry').onclick = () => historyPage(offset === 0);\n    historyPage(true);\n  }\n  $('retry').onclick = load;\n  $('more').onclick = () => historyPage();\n  slider.oninput = () => adjust(slider.value);\n  $('minus').onclick = () => adjust(+slider.value - 1);\n  $('plus').onclick = () => adjust(+slider.value + 1);\n  $('reset').onclick = () => adjust(Math.round(defaultValue() * 1000));\n\n  function finish(result) {\n    if (controller.signal.aborted) return;\n    controller.abort();\n    done(result);\n  }\n  $('machine').textContent = view.target.model + ' · ' + view.target.serial;\n  $('back').onclick = () => finish();\n  $('use').onclick = () => {\n    if (shot && validMultiplier(value())) finish({ value: value(), warning: warning() });\n  };\n  root.addEventListener('keydown', event => {\n    if (event.key === 'Escape' && !$('originalDialog').open) finish();\n  });\n  showFilter();\n  load();\n  $('back').focus();\n}\n\nstartEditor(root, view, done);\n}"};
function createFlowCalibrationUI(host, read, state, models, report) {
  'use strict';
  var cache = { value: null, readAt: null, error: null, machine: null }, revision = 0, closed = false, inflight = null, pushed = null;
  var open = { type: 'open', view: 'calibration', presentation: 'overlay', fit: true, closeOnShot: true };
  function number(n) { return typeof n === 'number' && isFinite(n) && n > 0; }
  function fixed(n) { return typeof n === 'number' && isFinite(n) ? '×' + n.toFixed(3) : '—'; }
  // Identity is read from the selected machine's info only. The controller binds to the same source, so a valid
  // supported model with a real serial is all this panel needs; nothing here selects or confirms a machine.
  function identity(info) {
    if (!info || typeof info.model !== 'string' || typeof info.serialNumber !== 'string' ||
        !info.model.trim() || !info.serialNumber.trim()) throw new Error('invalid_machine_identity');
    if (info.serialNumber === '0') throw new Error('invalid_machine_identity');
    if (models.indexOf(info.model) < 0) throw new Error('unsupported_machine');
    return { model: info.model, serial: info.serialNumber };
  }
  function pauseMessage(reason) {
    var messages = {
      wrong_machine: 'Reconnect the DE1 that holds the paused change before continuing.',
      external_change_detected: 'The value was changed outside this plugin. Check it before continuing.',
      calibration_value_review_required: 'The current value differs from the saved calibration. Review it below to resume.',
      unsupported_live_multiplier: 'The machine value is outside the supported range.',
      unresolved_write_intent: 'The last change remains paused. Tap Check again to review recovery; do not resend it.',
      write_outcome_unresolved: 'The last change remains paused. Tap Check again to review recovery; do not resend it.',
      write_verification_failed: 'The last change could not be checked on the machine. Do not retry yet; tap Check again to review recovery.',
      profile_identity_unavailable: 'This Decaid version does not report a usable profile content hash for this profile, so calibration is paused. Update Decaid, then tap Check again. No calibration change was sent.',
      profile_name_unavailable: 'This profile has no usable name for name-based matching, so calibration is paused. Select another profile, then tap Check again. No calibration change was sent.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'The machine could not be read. Check its connection, then tap Check again to resume.';
    if (String(reason).indexOf('storage_') === 0 || reason === 'invalid_saved_state') return 'The saved settings could not be safely loaded, saved or confirmed, so calibration stays paused. Restart Decaid so the plugin re-reads them; no calibration change was sent.';
    return 'Calibration needs attention. Check the support code below before continuing.';
  }
  // A replacement instance that is still waiting for the machine says so as an automatic wait. It never asks the
  // operator to change a setting, reopen the panel or retry: the update already preserved everything it needs.
  function startupMessage(reason) {
    var messages = {
      enable_only_while_idle: 'Calibration starts automatically as soon as the machine is idle. The update kept your settings.',
      startup_context_changed: 'The machine or profile changed while this update was starting. Calibration keeps checking automatically; nothing was sent.',
      machine_connection_uncertain: 'The DE1 connection is still settling. Calibration starts automatically once the machine is ready.',
      no_current_machine: 'No current DE1 can be read yet. Calibration starts automatically once a supported DE1 is connected and idle.',
      machine_inventory_invalid: 'The connected machines could not be read safely yet. Calibration keeps checking automatically.',
      machine_inventory_unavailable: 'The connected machines could not be read yet. Calibration keeps checking automatically.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'The machine could not be read yet. Calibration keeps checking automatically; no action is needed.';
    return 'Calibration is waiting for a safe startup. It continues automatically when the machine is ready.';
  }
  function resultMessage(reason) {
    var messages = {
      read_retry: 'Checking the machine again after a temporary read failure.',
      reads_resumed: 'Connection restored. No calibration change was sent.',
      recovered_manual: 'The checked value was kept in Manual. No new calibration change was sent.',
      recovered_auto: 'The checked value was kept in Automatic as the new starting value. No new calibration change was sent.',
      profile_identity_resolved: 'Your choice for this profile version was saved. No calibration change was sent.',
      auto_started_from_current: 'Automatic starts from the current machine value. No new calibration change was sent.',
      armed_for_new_shots: 'Ready for your next shot.', applied_verified: 'The new value was checked on the machine.',
      no_write_needed: 'The value is close enough; no change was needed.', new_target: 'A new value was estimated from the last shot.',
      no_fit: 'Not enough usable shot data to suggest a new value.', manual_shot_ignored: 'Manual mode kept your chosen value.',
      profile_mode_saved: 'Your choice was saved for this profile.', deferred_busy: 'Waiting until the machine is idle.',
      old_or_duplicate_shot: 'An already processed shot was ignored.', wrong_shot_machine: 'The shot did not identify the selected machine.',
      auto_adopted_current: 'This profile version now uses Automatic from the current value. No calibration change was sent.',
      shot_skipped_while_paused: 'A shot arrived while calibration was paused; it was not evaluated or learned.'
    };
    return typeof messages[reason] === 'string' ? messages[reason] : reason ? 'See the support code for more information.' : 'No recent update.';
  }
  function warningMessage(reason) {
    var messages = {
      lag_diagnostics_unavailable: 'Not enough data to compare flow timing.', timing_sensitive: 'Flow timing may affect the estimate.',
      high_residual: 'The flow measurements do not match closely.', pressure_transitions_dominate: 'Pressure changes may affect the estimate.'
    };
    return typeof messages[reason] === 'string' ? messages[reason] : 'Additional check: ' + String(reason).replace(/_/g, ' ');
  }
  function recoveryMessage(r) {
    if (!r) return '';
    if (r.available) return (r.profileChanged ? 'The paused change was for a different profile; only the profile shown here is kept. ' : '') +
      (r.action === 'accept_current' ? 'The machine now reads ' + fixed(r.value) + '. '
      : 'Paused request ' + fixed(r.command) + '; the machine now reads ' + fixed(r.value) + '. ') +
      (r.mode === 'manual' ? 'This keeps the profile in Manual and saves the current value as its manual value.'
        : 'This keeps the profile in Automatic and uses the current value as its new starting value.') +
      (r.action === 'accept_current' ? ' Confirm this machine and value to resume; no calibration command is sent.'
        : ' Confirm only after checking that the previous change has finished; no calibration command is sent.');
    var messages = { machine_busy: 'Wait until the machine is idle, then tap Check again.', recovery_busy: 'Wait for the current operation to finish, then tap Check again.',
      machine_sleeping: 'Wake the DE1, then tap Check again. The calibration pause stays in place.',
      wrong_machine: 'Reconnect the DE1 that holds the paused change before reviewing recovery.',
      prepared_profile_mismatch: 'A recovery for ' + (r.preparedProfileTitle || 'another profile') + ' is already prepared. Select ' +
        (r.preparedProfileTitle || 'that profile') + ' to finish it; nothing was changed here.' };
    return typeof messages[r.reason] === 'string' ? messages[r.reason] : 'Recovery is not available. Check the machine connection and support code; do not reset saved state.';
  }
  function noticeMessage(reason) {
    var messages = {
      machine_sleeping: 'The DE1 is sleeping. Calibration will be checked when it wakes.',
      machine_changed: 'A different DE1 was detected. Calibration follows the connected machine; check the value before changing it.',
      invalid_machine_identity: 'No current DE1 could be verified. Check its connection, then tap Check again.',
      no_current_machine: 'No current DE1 could be verified. Check its connection, then tap Check again.',
      ambiguous_current_machine: 'More than one DE1 is connected. Leave one connected, then tap Check again.',
      machine_connection_uncertain: 'The DE1 connection is still changing. Wait a moment, then tap Check again.',
      machine_inventory_invalid: 'The connected machines could not be read safely. Tap Check again.',
      machine_inventory_unavailable: 'The connected machines could not be read. Check the connection, then tap Check again.',
      unsupported_machine: 'This machine is not supported. Connect a supported traditional DE1, then tap Check again.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'Cannot read the connected DE1. Check its connection, then tap Check again.';
    return 'Cannot read the selected DE1. Check its connection, then tap Check again.';
  }
  function model() {
    var s = state(), decisions = s.decisions || [];
    var fitted = decisions.find(function (d) { return d.reason === 'new_target' && d.fit && d.fit.fitted; });
    var applied = decisions.find(function (d) { return d.reason === 'applied_verified'; });
    var profile = s.profile || null, manual = profile && profile.mode === 'manual';
    // A host that predates the additive profile hash is matched by the exact profile name. The weaker identity is
    // labelled here, in the panel's own words, and never presented as the exact content version.
    var compatibility = profile && profile.compatibility === 'name' ? 'name' : null;
    var identity = s.identity || null;
    var skipped = s.shotsSkippedWhilePaused || { active: !!s.held, count: 0, lastShotId: null, lastAt: null };
    var startup = s.startup || null;
    var remembered = profile && typeof profile.rememberedManual === 'number' ? profile.rememberedManual : null;
    var modeNotice = !!(s.held || s.stopped || !s.enabled || startup || !s.ready || s.unresolvedIntent || s.pending || (manual && profile.awaitingApply));
    var mode = s.held ? 'Calibration paused' : s.stopped ? 'Calibration stopped' : !s.enabled ? 'Calibration is off'
      : startup ? 'Waiting for a safe startup — resumes automatically'
      : !s.ready ? 'Connecting to your machine…' : s.unresolvedIntent ? 'Checking the last change…'
      : s.pending ? (manual ? 'Manual ×' + profile.manualValue.toFixed(3) + ' saved — not applied yet' : 'Waiting for the machine to be idle')
      : manual && profile.awaitingApply ? 'Manual ×' + profile.manualValue.toFixed(3) + ' saved — not applied yet'
      : manual ? 'Manual — keep ×' + profile.manualValue.toFixed(3) : 'Automatic — adjusts after usable shots';
    var known = s.target || null;
    // Only the panel's own bracketed reading, correlated with a connected inventory machine, is current. The
    // controller's last bound target is never presented as the detected machine; at most it is labelled as last seen.
    var detected = cache.machine || null;
    var lastDetected = !detected && known ? known : null;
    // This panel's own reading belongs to the machine it read. While that is not the machine the controller has
    // bound, the value is withheld instead of being presented as the bound machine's calibration.
    var switched = !!(cache.machine && known && (cache.machine.serial !== known.serial || cache.machine.model !== known.model));
    var unavailable = switched ? 'machine_changed' : cache.error;
    var value = unavailable ? null : cache.value;
    var machine = detected && s.machines ? s.machines['s:' + detected.serial] : null;
    var outside = number(value) && machine && number(machine.expected) ? Math.abs(value - machine.expected) > 0.0015 : false;
    var warnings = fitted && Array.isArray(fitted.fit.warnings) ? fitted.fit.warnings : [];
    var unknown = lastDetected
      ? 'Last detected DE1: ' + (lastDetected.model ? lastDetected.model + ' · ' : '') + lastDetected.serial +
        ' is not verified now. Check its connection, then tap Check again.'
      : 'No current DE1 detected. Connect a supported DE1, then tap Check again.';
    var help = !s.enabled ? 'Turn on Enable flow calibration in the plugin settings to edit values.'
      : startup ? 'Calibration starts automatically once the machine is idle. No setting change is needed.'
      : s.held ? (identity && identity.available === false ? 'Update Decaid, then tap Check again.' : 'Check the pause message before changing calibration.')
      : !s.ready || s.stopped ? (detected ? 'Wait until the detected DE1 is connected and calibration is ready.' : unknown)
      : unavailable || !number(value) ? (detected ? 'Check the machine connection, then tap Check again.'
        : !cache.readAt && !cache.error ? 'Checking the machine…' : unknown)
      : !s.canSetMode ? 'Wait for the current change to finish.'
      : 'Auto starts from the value your machine shows now, then uses new shots.' +
        (compatibility ? ' Name-based compatibility mode matches this profile by its exact name.' : '') +
        (!manual && remembered !== null ? ' Saved Manual ×' + remembered.toFixed(3) + ' is kept for when you choose it.' : '');
    // Guidance precedence: a genuine safety pause owns its own recovery copy; an automatic startup wait explains itself
    // even while this panel's own read keeps failing (an ordinary disconnection, connecting state or read failure is
    // exactly what the wait is for) -- the value stays unavailable either way. Only then does a plain read failure speak
    // for itself.
    var notice = s.held ? pauseMessage(s.held) + (skipped.count
        ? ' Shots are not being evaluated while calibration is paused; ' + skipped.count + ' shot' + (skipped.count === 1 ? ' has' : 's have') + ' been skipped.'
        : ' Shots are not being evaluated while calibration is paused.')
      : startup ? startupMessage(startup.reason) +
        (unavailable ? ' The machine is not readable right now.' : '') + (skipped.count
        ? ' Shots are not evaluated until then; ' + skipped.count + ' shot' + (skipped.count === 1 ? ' has' : 's have') + ' been skipped. Nothing was sent to the machine.'
        : ' Nothing was sent to the machine.')
      : unavailable ? noticeMessage(unavailable)
      : outside ? 'The value on your machine was changed outside this plugin.' : '';
    if (compatibility && !notice) {
      notice = 'Name-based compatibility mode: this Decaid version does not report a profile content hash, so the plugin ' +
        'matches profiles by their exact name on this machine. Editing a profile without renaming it keeps its Manual ' +
        'value, two profiles with the same name share that value, and a renamed profile starts Automatic while the old ' +
        'name keeps its own value. Update Decaid to match the exact profile content instead.';
    }
    return { value: value, readAt: cache.readAt, error: unavailable, mode: mode, modeNotice: modeNotice, controlsHelp: help, notice: notice,
      target: detected ? { model: detected.model, serial: detected.serial } : null,
      lastDetected: lastDetected ? { model: lastDetected.model, serial: lastDetected.serial } : null,
      targetText: detected ? 'Detected DE1: ' + (detected.model ? detected.model + ' · ' : '') + detected.serial : 'No current DE1 detected',
      recovery: s.recovery || null, recoveryText: recoveryMessage(s.recovery), verificationFailure: s.verificationFailure || null,
      identity: identity, profileHash: profile ? profile.hash || null : null, compatibility: compatibility,
      owner: profile ? profile.owner || null : null, legacy: profile ? profile.legacy || null : null,
      shotsSkipped: skipped,
      profile: profile, context: s.context || null, canRetryRead: s.canRetryRead === true,
      canSetMode: s.canSetMode === true && !unavailable && number(value),
      automatic: !!s.enabled && !!s.ready && !s.stopped && !s.held && !manual,
      outsideUpdater: outside,
      lastTarget: fitted ? fitted.fit.multiplier : null, coverage: fitted ? fitted.fit.coverageSeconds : null,
      shotId: fitted ? fitted.shotId : null, warnings: warnings, warningText: warnings.map(warningMessage),
      lastApplied: applied ? applied.applied : null, appliedAt: applied ? applied.at : null,
      latestResult: decisions.length ? decisions[0].reason : null,
      resultText: resultMessage(decisions.length ? decisions[0].reason : null),
      supportCode: s.held || (startup ? startup.reason : null) || unavailable || (decisions.length ? decisions[0].reason : null) };
  }
  function changed(reason) {
    if (closed) return;
    // Any failed read invalidates this panel's own claim, including an inventory GET the controller could not complete:
    // an unread machine is not a current DE1, so the cached identity and value are dropped instead of being re-presented.
    if (reason === 'wrong_machine' || reason === 'unsupported_live_multiplier' || String(reason).indexOf('read_failed:') === 0 ||
        ['machine_changed', 'no_current_machine', 'ambiguous_current_machine', 'machine_connection_uncertain',
          'machine_inventory_invalid', 'machine_inventory_unavailable', 'invalid_machine_identity', 'unsupported_machine'].indexOf(reason) >= 0) {
      cache = { value: null, readAt: cache.readAt, error: reason, machine: null }; revision++;
    }
    try {
      var m = model();
      var signature = JSON.stringify([m.value, m.error, m.mode, m.lastTarget, m.lastApplied, m.profile, m.canSetMode, m.shotsSkipped, m.targetText]);
      if (signature === pushed) return;
      pushed = signature; host.emit('changed', { what: 'skin' });
    } catch (error) { /* A missing display/push capability must never stop calibration. */ }
  }
  function observe(info, value, readAt) {
    if (closed || !number(value)) return;
    var seen;
    try { seen = identity(info); } catch (error) { return; }
    // A fresh reading always replaces the cache, but an observed switch first drops the old reading so an older
    // in-flight completion can never publish another machine's value.
    if (cache.machine && cache.machine.serial !== seen.serial) { cache = { value: null, readAt: cache.readAt, error: null, machine: null }; revision++; }
    cache = { value: value, readAt: readAt || new Date().toISOString(), error: null, machine: seen };
    revision++; changed();
  }
  // The host's selected machine info is cached/effective, so it proves nothing about a connected machine by itself.
  // The inventory is the only current evidence; it is read-only correlation and never selects or names a machine.
  async function inventory() {
    var list = await read('/devices');
    if (!Array.isArray(list)) throw new Error('machine_inventory_unavailable');
    var entries = list.filter(function (entry) { return entry && entry.type === 'machine'; });
    entries.forEach(function (entry) {
      if (typeof entry.id !== 'string' || !entry.id || typeof entry.available !== 'boolean' ||
          ['discovered', 'connecting', 'connected', 'disconnecting', 'disconnected'].indexOf(entry.state) < 0) throw new Error('machine_inventory_invalid');
    });
    var changing = entries.filter(function (entry) { return entry.state === 'connecting' || entry.state === 'disconnecting'; });
    if (changing.length) throw new Error('machine_connection_uncertain');
    var usable = entries.filter(function (entry) { return entry.state === 'connected' && entry.available === true; });
    if (!usable.length) throw new Error('no_current_machine');
    if (usable.length > 1) throw new Error('ambiguous_current_machine');
    // The inventory id names a transport, never the machine, so it is only the correlation token for one bracket.
    return usable[0].id;
  }
  // Read-only correlation: the panel tells the controller what its own observation saw. It never binds anything
  // here, and a controller that cannot observe ignores it.
  async function tell(observation) {
    if (!report) return;
    try { await report(observation); } catch (error) { /* the panel never fails or blocks on a controller answer */ }
  }
  function refresh() {
    if (closed) return Promise.resolve(model());
    if (inflight) return inflight;
    var token = revision;
    inflight = (async function () {
      // Same source and bracket as the controller, plus the inventory evidence a cached identity lacks: this is the
      // read-only display, and it never selects, confirms or writes a machine.
      var before = identity(await read('/machine/info'));
      var device = await inventory();
      var machineState = await read('/machine/state');
      if (machineState.state && machineState.state.state === 'sleeping') throw new Error('machine_sleeping');
      var calibration = await read('/machine/calibration');
      var readAt = new Date().toISOString();
      var after = identity(await read('/machine/info'));
      if (before.model !== after.model || before.serial !== after.serial) throw new Error('machine_changed');
      // A current-machine claim is only as good as this panel's own bracket: the same single connected machine must still
      // be the only usable one, or the reading is discarded before it is displayed or reported as current.
      if (await inventory() !== device) throw new Error('machine_changed');
      if (!number(calibration.flowMultiplier)) throw new Error('invalid_reading');
      if (!closed && token === revision) observe({ model: after.model, serialNumber: after.serial }, calibration.flowMultiplier, readAt);
      await tell({ machine: { model: after.model, serial: after.serial } });
    })().catch(async function (error) {
      // A cached identity is not evidence: an unreadable or replaced machine is reported, never shown as current.
      var reason = String(error.message || error);
      if (reason !== 'machine_sleeping') await tell({ error: reason });
      if (!closed && token === revision) {
        cache = { value: null, readAt: cache.readAt, error: reason, machine: null };
        revision++; changed();
      }
    }).then(function () { return model(); }).finally(function () { inflight = null; });
    return inflight;
  }
  function skin() {
    var m = model();
    return { version: 1, surfaces: [{ id: 'flow-calibration', kind: 'tile-line', tile: 'temperature',
      text: number(m.value) ? (m.profile && m.profile.mode === 'manual' ? 'M×' : '×') + m.value.toFixed(3) : 'Cal —', size: 'medium',
      title: ('Flow calibration. Last checked: ' + (m.readAt ? String(m.readAt).replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : 'not checked yet') + '. Tap for details.').slice(0, 80),
      active: m.automatic && number(m.value), action: open }], live: { endpoint: 'changed' }, settingsOpen: open };
  }
  function json(request, status, data) {
    return { requestId: request.requestId, status: status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) };
  }
  function frameAncestors(request) {
    var headers = request.headers || {}, source = '';
    Object.keys(headers).forEach(function (key) {
      if (key.toLowerCase() === 'origin' || (!source && key.toLowerCase() === 'referer')) {
        source = Array.isArray(headers[key]) ? headers[key][0] : headers[key];
      }
    });
    var match = String(source).match(/^(https?:\/\/[A-Za-z0-9.\-\[\]:]+)(?:\/|$)/);
    return match ? "frame-ancestors 'self' " + match[1] : "frame-ancestors 'self'";
  }
  function scriptJson(data) { return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'); }
  function page(request) {
    var dark = request.query && request.query.theme === 'dark';
    var returnTo = request.query && request.query.returnTo;
    if (typeof returnTo !== 'string' || !/^https?:\/\//i.test(returnTo)) returnTo = '';
    return { requestId: request.requestId, status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': frameAncestors(request) },
      body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Flow calibration</title>' +
        '<style>' + FLOW_PANEL_CSS + '</style></head><body>' +
        '<section class="card' + (dark ? ' dark' : '') + '" id="card" aria-labelledby="heading"><h1 id="heading">Flow calibration</h1><p class="muted">Flow multiplier on your machine</p><p class="muted" id="profile-title"></p>' +
        '<div class="value" id="value">—</div><p class="muted" id="target-machine">No current DE1 detected</p><p class="muted" id="read-time">Checking your machine…</p><p id="mode" role="status" aria-live="polite"></p>' +
        '<form id="override-form" aria-label="Calibration mode">' +
        '<label class="choice"><input type="radio" name="mode" id="use-auto" value="auto"><span><strong>Auto</strong><span class="muted">Adjust after each usable shot.</span></span></label>' +
        '<label class="choice"><input type="radio" name="mode" id="use-manual" value="manual"><span><strong>Manual</strong><span class="muted">Enter 0.350–2.000 or calculate from a shot.</span></span></label>' +
        '<div class="controls"><input id="manual-value" type="text" inputmode="decimal" autocomplete="off" maxlength="8" aria-label="Manual value, 0.350 to 2.000">' +
        '<button type="button" id="from-shot"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m3 18 7-9 5 5 6-9"/><circle cx="3" cy="18" r="1.5"/><circle cx="10" cy="9" r="1.5"/><circle cx="15" cy="14" r="1.5"/><circle cx="21" cy="5" r="1.5"/></svg>From shot</button></div></form>' +
        '<p id="graph-warning" role="status"></p>' +
        '<p class="muted" id="control-help">Auto starts from the value your machine shows now, then uses new shots.</p><p class="muted" id="action-message" role="status" aria-live="polite"></p>' +
        '<section id="identity-panel" hidden aria-labelledby="identity-heading"><h2 id="identity-heading">Optional: an old title-keyed value</h2><p id="identity-summary"></p><p id="identity-values"></p><button type="button" id="identity-manual">Keep the saved value in Manual</button><button type="button" id="identity-auto">Use Automatic for this profile version</button><p class="muted">This only saves your choice for this exact profile content on this machine. No calibration command is sent.</p></section>' +
        '<section id="recovery-panel" hidden aria-labelledby="recovery-heading"><h2 id="recovery-heading">Review the paused change</h2><p id="recovery-summary"></p><p id="recovery-values"></p><label><input id="recovery-confirm" type="checkbox"> <span id="recovery-confirm-text">I checked this machine and value, and the previous change has finished.</span></label><button type="button" id="recover" disabled>Keep current value</button></section>' +
        '<button type="button" id="refresh"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 14.8 2M19 16a8 8 0 0 1-14.8-2"/></svg>Check again</button>' +
        '<details id="fit-details"><summary>More details</summary><dl><div><dt>Profile identity</dt><dd id="identity">—</dd></div><div><dt>Manual owner</dt><dd id="owner">—</dd></div><div><dt>Verification checks</dt><dd id="verification">—</dd></div><div><dt>Last suggested value</dt><dd id="target">—</dd></div><div><dt>Last value set</dt><dd id="applied">—</dd></div><div><dt>Shot data used</dt><dd id="coverage">—</dd></div><div><dt>Shot</dt><dd id="shot">—</dd></div><div><dt>Data notes</dt><dd id="warnings">—</dd></div><div><dt>Last update</dt><dd id="result">—</dd></div><div><dt>Support code</dt><dd id="support-code">—</dd></div></dl>' +
        '<footer class="muted">This changes the machine’s flow estimate, not the profile’s flow target. The plugin uses the DE1 that is connected when it reads the machine; there is no serial number to enter. Trial version: wait for a change to finish before starting another shot. A change already sent to the machine cannot be cancelled. Check again can retry connection reads or offer to keep the current value in the profile’s Auto or Manual mode without sending a calibration command. An unresolved write still needs confirmation that the previous change finished. A saved Manual value follows the exact profile content on this DE1: renaming keeps it, editing the recipe runs the new content version as Automatic until you choose otherwise, and profiles with the same name but different content never share it. If Decaid does not report a profile content hash at all, the exact profile name is used instead: editing without renaming keeps the value, the same name shares it, and a rename starts the new name in Automatic while the old name keeps its own value.</footer></details>' +
        '<p class="muted" id="message"></p>' +
        '<nav><button type="button" id="close">Cancel</button><button type="submit" form="override-form" id="apply-mode">Apply</button></nav></section>' +
        FLOW_EDITOR.template + '<script>(' + pageClient.toString() + ')(' + scriptJson(model()) + ',' +
        scriptJson(returnTo) + ',' + FLOW_EDITOR.script + ',' + dark + ');</script></body></html>' };
  }
  function pageClient(initial, returnTo, openEditor, dark) {
    var card = document.getElementById('card'), editor = null, refreshAfterEdit = false;
    var automatic = document.getElementById('use-auto'), manual = document.getElementById('use-manual');
    var input = document.getElementById('manual-value'), fromShot = document.getElementById('from-shot');
    var stopped = false, busy = false, controller = null, interval = null, changing = false, dirty = false, edit = null, latest = null, mustRefresh = false, recoveryConsent = null;
    function text(id, value) { var el = document.getElementById(id); if (el.textContent !== value) el.textContent = value; }
    // The copy of the identity a draft was typed against. The controller can decline this panel's own observation
    // during its cooldown and keep the original context, so the draft is bound to the machine, not just to the context.
    function detectedKey(m) { return m && m.target ? m.target.model + '\u0000' + m.target.serial : null; }
    function multiplier(n) { return typeof n === 'number' && isFinite(n) && n > 0 ? '×' + n.toFixed(3) : '—'; }
    function post(message) { if (window.parent !== window) window.parent.postMessage(message, '*'); }
    function size() {
      if (stopped) return;
      if (editor) return post({ type: 'streamline:size', width: 1100, height: 760 });
      var box = card.getBoundingClientRect();
      post({ type: 'streamline:size', width: Math.ceil(box.width), height: Math.ceil(card.scrollHeight || box.height) });
    }
    function buttons() {
      var allowed = latest && latest.canSetMode && !changing && !mustRefresh;
      document.getElementById('refresh').disabled = changing || busy;
      automatic.disabled = manual.disabled = !allowed;
      input.disabled = !allowed || !manual.checked;
      fromShot.disabled = input.disabled || busy || !latest.target || !latest.profile || !latest.profile.title;
      document.getElementById('apply-mode').disabled = !allowed || busy || !!editor;
      document.getElementById('graph-warning').hidden = !manual.checked;
      var identity = latest && latest.identity;
      document.getElementById('identity-manual').disabled = !identity || !identity.available || typeof identity.value !== 'number' || changing || busy || mustRefresh;
      document.getElementById('identity-auto').disabled = !identity || !identity.available || changing || busy || mustRefresh;
      document.getElementById('recover').disabled = changing || busy || mustRefresh || !recoveryConsent || !latest || !latest.recovery || !latest.recovery.available;
    }
    function paint(m) {
      var previous = latest && latest.recovery, next = m.recovery;
      // Consent belongs to one exact reviewed request: context, profile, mode, value, paused command and pending intent.
      if (!previous || !next || previous.context !== next.context || previous.profileKey !== next.profileKey || previous.value !== next.value ||
          previous.mode !== next.mode || previous.command !== next.command || previous.intent !== next.intent || previous.action !== next.action || !next.available) {
        recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
      }
      latest = m;
      var identity = m.identity || null;
      document.getElementById('identity-panel').hidden = !identity || !identity.available;
      if (identity && identity.available) {
        text('identity-summary', (identity.serial || 'This DE1') + ' · profile ' + (identity.profileHash || identity.hash || 'unknown') +
          (identity.title ? ' · ' + identity.title : '') + ' — an old title-keyed value is stored but is not linked to this profile version.');
        text('identity-values', 'The old title-keyed Manual value ' + multiplier(identity.value) + ' under ' + identity.source +
          ' is inactive on this DE1. This exact profile content is Automatic; you can optionally keep that value in Manual for it. Nothing is applied or sent by this choice.');
        text('identity-manual', 'Keep ' + multiplier(identity.value) + ' in Manual for this version');
        text('identity-auto', 'Keep this profile version Automatic');
      }
      text('identity', m.profileHash ? m.profileHash + ' · ' + (m.identity ? 'needs a choice' : 'exact content version')
        : m.compatibility === 'name' ? 'Name-based compatibility mode · exact profile name' : 'Host profile hash unavailable');
      text('owner', m.owner ? (m.owner.title || '—') + ' · ' + (m.owner.hash || (m.compatibility === 'name' ? 'exact profile name' : '—')) + ' · ' + (m.owner.machine || '—') +
        (m.owner.remembered ? ' · remembered' : '') + (m.owner.unresolved ? ' · inactive until chosen' : '')
        : m.legacy && (m.legacy.active !== null || m.legacy.remembered !== null)
          ? 'Legacy title value ' + multiplier(m.legacy.active !== null ? m.legacy.active : m.legacy.remembered) +
            ' under ' + m.legacy.source + ' is inactive; choose Manual to save it for this profile version'
          : 'No saved Manual value for this profile content version');
      document.getElementById('recovery-panel').hidden = !next;
      document.getElementById('recovery-confirm').disabled = !next || !next.available || changing;
      text('recovery-summary', next ? (next.model || '') + (next.serial ? ' · ' + next.serial : '') +
        (next.profileTitle ? ' · ' + next.profileTitle : '') + ' — ' + (m.recoveryText || 'Review the paused change before continuing.') : '');
      var accept = next && next.action === 'accept_current';
      text('recovery-heading', accept ? 'Review current calibration' : 'Review the paused change');
      text('recovery-confirm-text', accept ? 'I checked this machine and current value.'
        : 'I checked this machine and value, and the previous change has finished.');
      text('recovery-values', next && typeof next.mode === 'string'
        ? 'Mode: ' + (next.mode === 'manual' ? 'Manual' : 'Automatic') +
          (accept ? '' : ' · paused request ' + multiplier(next.command)) + ' · current machine value ' + multiplier(next.value) +
          (next.profileChanged ? ' · paused change was for another profile' : '') : '');
      text('recover', next && typeof next.value === 'number' && typeof next.mode === 'string'
        ? accept ? 'Use ' + multiplier(next.value) + ' and resume'
          : 'Keep ' + multiplier(next.value) + ' in ' + (next.mode === 'manual' ? 'Manual' : 'Automatic') : 'Keep current value');
      text('verification', m.verificationFailure && Array.isArray(m.verificationFailure.reasons) ? m.verificationFailure.reasons.join(', ') : '—');
      text('profile-title', m.profile ? 'Profile: ' + m.profile.title : 'No profile available yet');
      if (dirty && edit && (!m.profile || edit.profileKey !== m.profile.key || edit.context !== m.context ||
          detectedKey(m) === null || edit.machine !== detectedKey(m) ||
          (edit.graphValue !== undefined && edit.graphValue !== m.value))) {
        mustRefresh = true; text('action-message', 'This page is out of date. Tap Check again before saving.');
      }
      if (!dirty) {
        manual.checked = !!(m.profile && m.profile.mode === 'manual');
        automatic.checked = !manual.checked;
        input.value = typeof (m.profile && m.profile.manualValue) === 'number' ? m.profile.manualValue.toFixed(3)
          : typeof (m.profile && m.profile.rememberedManual) === 'number' ? m.profile.rememberedManual.toFixed(3)
          : typeof m.value === 'number' ? m.value.toFixed(3) : '';
      }
      text('control-help', m.controlsHelp || 'Auto starts from the value your machine shows now, then uses new shots.');
      text('target-machine', m.targetText || 'No current DE1 detected');
      buttons();
      text('value', multiplier(m.value));
      text('read-time', m.error ? 'Cannot read the machine' : m.readAt ? 'Checked at ' + new Date(m.readAt).toLocaleTimeString() : 'No value read yet');
      document.getElementById('mode').hidden = !m.modeNotice;
      document.getElementById('control-help').hidden = m.canSetMode && !m.compatibility;
      text('mode', m.mode); text('target', multiplier(m.lastTarget)); text('applied', multiplier(m.lastApplied));
      text('coverage', typeof m.coverage === 'number' ? m.coverage.toFixed(1) + ' seconds' : '—');
      text('shot', m.shotId ? String(m.shotId).slice(0, 8) : '—');
      text('warnings', (m.warningText || []).length ? m.warningText.join(' ') : 'No extra notes.');
      text('result', m.resultText || 'No recent update.');
      text('support-code', m.supportCode || '—');
      text('message', m.notice || '');
      size();
    }
    async function refresh(cached) {
      if (stopped || busy || changing || document.hidden) return;
      busy = true; buttons(); controller = new AbortController();
      var active = controller;
      var timeout = setTimeout(function () { active.abort(); }, 8000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/view'); url.search = cached === true ? '?cached=true' : '';
        var response = await fetch(url.href, { method: 'GET', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('unavailable');
        var next = await response.json(); if (!stopped) paint(next);
      } catch (error) {
        if (!stopped) {
          // A failed refresh invalidates the model this page was acting on: the machine it last showed may no longer be
          // connected, so at most it is labelled as last seen, and every control waits for Check again.
          var stale = latest && latest.lastDetected ? latest.lastDetected : latest && latest.target ? latest.target : null;
          latest = null; recoveryConsent = null; mustRefresh = true;
          document.getElementById('recovery-confirm').checked = false; document.getElementById('recovery-confirm').disabled = true;
          document.getElementById('recovery-panel').hidden = true;
          buttons();
          text('target-machine', stale ? 'Last detected DE1: ' + (stale.model ? stale.model + ' · ' : '') + stale.serial + ' is not verified now'
            : 'No current DE1 detected');
          text('value', '—'); text('read-time', 'Cannot read the machine'); text('message', 'Check the machine connection, then tap Check again.'); text('action-message', 'Tap Check again before changing a value.'); size();
        }
      } finally {
        clearTimeout(timeout); busy = false; controller = null;
        if (refreshAfterEdit) {
          refreshAfterEdit = false;
          await refresh();
        }
        if (!stopped) buttons();
      }
    }
    async function checkAgain() {
      if (stopped || changing || busy) return;
      clearDraft(); recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
      mustRefresh = false; text('action-message', '');
      if (latest && latest.canRetryRead) {
        var bound = { action: 'retry_read', context: latest.context, profileKey: latest.profile ? latest.profile.key : null };
        changing = true; buttons(); text('action-message', 'Reconnecting to the machine…');
        var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
        try {
          var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/recover'); url.search = '';
          var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
            body: JSON.stringify(bound) });
          var result = await response.json();
          if (!stopped) text('action-message', response.ok && result.saved === true && result.calibrationCommandSent === false
            ? 'Connection restored. No calibration change was sent.' : 'Review the connection or current value below before continuing.');
        } catch (error) {
          if (!stopped) { mustRefresh = true; text('action-message', 'Connection retry was not confirmed. Tap Check again to refresh.'); }
        } finally { clearTimeout(timeout); changing = false; if (!stopped) buttons(); }
      }
      await refresh();
    }
    async function resolveIdentity(action) {
      if (stopped || changing || busy || mustRefresh || !latest || !latest.identity || !latest.identity.available) return;
      var identity = latest.identity, value = identity.value;
      if (typeof identity.source !== 'string' || typeof value !== 'number') return;
      changing = true; buttons(); text('action-message', 'Saving your choice…'); size();
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/mode'); url.search = '';
        var body = { binding: true, mode: action === 'bind_manual' ? 'manual' : 'auto', source: identity.source,
          context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash };
        if (action === 'bind_manual') body.value = value;
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify(body) });
        var result = await response.json();
        if (!response.ok || result.saved !== true || result.resolved !== true || result.calibrationCommandSent !== false) throw new Error('identity_not_confirmed');
        if (!stopped) {
          clearDraft(); changing = false;
          text('action-message', result.mode === 'manual'
            ? 'Kept ' + multiplier(result.value) + ' in Manual for ' + result.profile + '. No calibration change was sent.'
            : 'Automatic selected for ' + result.profile + '. No calibration change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; text('action-message', 'Your choice was not confirmed. If calibration is paused, restart Decaid so the plugin re-reads the saved state; no calibration command was sent.'); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    async function changeMode(mode) {
      if (stopped || editor || changing || busy || mustRefresh || !latest || !latest.canSetMode) return;
      var value;
      if (mode === 'manual') {
        var raw = input.value.trim();
        value = Number(raw.replace(',', '.'));
        if (!/^(?:\d+(?:[.,]\d{1,3})?|[.,]\d{1,3})$/.test(raw) || !isFinite(value) || value < 0.35 || value > 2) {
          text('action-message', 'Enter a value from 0.350 to 2.000, with no more than three decimal places.'); size(); return;
        }
      }
      var bound = edit || { profileKey: latest.profile.key, context: latest.context };
      changing = true; buttons(); text('action-message', 'Saving your choice…'); size();
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      var failureText = 'The change could not be confirmed. Tap Check again and review any pause message before retrying.';
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/mode'); url.search = '';
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify({ mode: mode, value: value, profileKey: bound.profileKey, context: bound.context }) });
        if (response.status === 409) failureText = 'This page is out of date or the machine is busy. Tap Check again.';
        var result = await response.json();
        if (!response.ok || result.saved !== true || typeof result.profile !== 'string') throw new Error('change_not_confirmed');
        if (!stopped) {
          clearDraft(); changing = false;
          document.getElementById('manual-value').blur(); document.getElementById('card').scrollTop = 0;
          text('action-message', result.waiting ? 'Saved for ' + result.profile + '. Not applied to the machine yet.'
            : mode === 'manual' ? 'Manual ×' + value.toFixed(3) + ' saved for ' + result.profile + '.'
            : 'Automatic selected for ' + result.profile + '. ' +
              (typeof result.value === 'number' ? 'It starts from ' + multiplier(result.value) : 'It starts from the current machine value') +
              '; no change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; text('action-message', failureText); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    async function recoverCurrent() {
      if (stopped || changing || busy || mustRefresh || !recoveryConsent || !latest || !latest.recovery || !latest.recovery.available) return;
      var bound = recoveryConsent; changing = true; buttons(); text('action-message', 'Saving the checked value…');
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/recover'); url.search = '';
        var body = { context: bound.context, profileKey: bound.profileKey, value: bound.value, action: bound.action || 'reload_current' };
        if (body.action === 'accept_current') body.confirmCurrent = true; else body.confirmSettled = true;
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify(body) });
        var result = await response.json();
        if (!response.ok || result.saved !== true || result.calibrationCommandSent !== false) throw new Error('recovery_not_confirmed');
        if (!stopped) {
          clearDraft(); recoveryConsent = null; changing = false;
          document.getElementById('recovery-confirm').checked = false;
          text('action-message', 'Kept ' + multiplier(result.value) + ' in ' + (result.mode === 'manual' ? 'Manual' : 'Automatic') +
            ' for ' + result.profile + '. No new calibration change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
          text('action-message', 'Recovery was not confirmed. Tap Check again; do not repeat it blindly.'); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    function cleanup() { if (stopped) return; stopped = true; clearInterval(interval); if (controller) controller.abort(); window.removeEventListener('resize', size); document.removeEventListener('visibilitychange', visible); document.getElementById('fit-details').removeEventListener('toggle', size); }
    function visible() { if (!document.hidden) refresh(); }
    function clearDraft() {
      dirty = false;
      edit = null;
      text('graph-warning', '');
    }
    function markDraft() {
      if (!dirty && latest && latest.profile) edit = { profileKey: latest.profile.key, context: latest.context, machine: detectedKey(latest) };
      dirty = true;
      if (!mustRefresh) text('action-message', '');
      buttons();
      size();
    }
    automatic.addEventListener('change', markDraft);
    manual.addEventListener('change', markDraft);
    input.addEventListener('input', function () {
      text('graph-warning', '');
      markDraft();
      if (edit) delete edit.graphValue;
    });
    document.getElementById('override-form').addEventListener('submit', function (event) {
      event.preventDefault();
      return changeMode(manual.checked ? 'manual' : 'auto');
    });
    fromShot.addEventListener('click', function () {
      if (stopped || editor || fromShot.disabled || !manual.checked) return;
      var reviewed = latest;
      markDraft();
      editor = document.createElement('div');
      if (!dark) editor.className = 'light';
      var root = editor.attachShadow({ mode: 'open' });
      root.append(document.getElementById('graph-template').content.cloneNode(true));
      card.hidden = true;
      document.body.append(editor);
      size();
      openEditor(root, reviewed, async function (result) {
        editor.remove();
        editor = null;
        card.hidden = false;
        if (stopped) return;
        if (result && !mustRefresh && latest && latest.canSetMode && reviewed.value === latest.value) {
          edit.graphValue = reviewed.value;
          input.value = result.value.toFixed(3);
          text('graph-warning', result.warning);
        } else if (result) {
          mustRefresh = true;
          text('action-message', 'Calibration changed or is unavailable. Tap Check again and review the shot.');
        }
        buttons();
        size();
        // A cached poll may still be in flight. Always read the current target before Apply.
        if (busy) refreshAfterEdit = true;
        else await refresh();
        if (!stopped && !editor) fromShot.focus();
      });
    });
    document.getElementById('recovery-confirm').addEventListener('change', function () {
      var r = latest && latest.recovery;
      recoveryConsent = document.getElementById('recovery-confirm').checked && r && r.available ? { context: r.context, profileKey: r.profileKey, value: r.value, action: r.action } : null;
      buttons();
    });
    document.getElementById('recover').addEventListener('click', recoverCurrent);
    document.getElementById('identity-manual').addEventListener('click', function () { return resolveIdentity('bind_manual'); });
    document.getElementById('identity-auto').addEventListener('click', function () { return resolveIdentity('bind_auto'); });
    document.getElementById('refresh').addEventListener('click', checkAgain);
    document.getElementById('close').addEventListener('click', function () {
      cleanup();
      if (window.parent !== window) post({ type: 'streamline:close' });
      else if (returnTo) window.location.assign(returnTo);
      else window.history.back();
    });
    document.getElementById('fit-details').addEventListener('toggle', size);
    window.addEventListener('resize', size); window.addEventListener('pagehide', cleanup, { once: true });
    document.addEventListener('visibilitychange', visible);
    post({ type: 'streamline:ready' }); paint(initial); refresh(); interval = setInterval(function () { return refresh(true); }, 5000);
  }
  return {
    observe: observe, changed: changed, model: model,
    stop: function () { closed = true; revision++; },
    handle: function (request) {
      if (['skin', 'ui', 'view'].indexOf(request.endpoint) < 0) return null;
      if (request.method && request.method !== 'GET') return json(request, 405, { error: 'read_only' });
      if (request.endpoint === 'skin') return json(request, 200, skin());
      if (request.endpoint === 'ui') return page(request);
      if (request.query && request.query.cached === 'true') return json(request, 200, model());
      return refresh().then(function (m) { return json(request, 200, m); });
    }
  };
}

function createPlugin(host) {
  'use strict';
  var ID = FLOW_CAL_METADATA.id, VERSION = FLOW_CAL_METADATA.version, STORAGE_KEY = 'calibration-v2';
  var canonicalize = createMeasurementHelpers().canonicalize;
  var models = ['DE1', 'DE1Plus', 'DE1Pro', 'DE1XL', 'DE1Cafe', 'DE1XXL', 'DE1XXXL'];
  // The target is the automatically discovered connected DE1; there is no typed serial setting to read, block or
  // authorize it. The active profile identity is keyed by the host content hash for Manual ownership.
  var enabled = false, target = null, stopped = true, ready = false, hydrated = false, held = null;
  var startup = null, startupTimer = null, startupTrailing = null, startupBusy = false, startupDirty = false, startupWaiter = null;
  var generation = 0, activeKey = null, activeTitle = null, activeHash = null, pending = null, waiting = null, retryQueued = false, lastRetry = 0, controlBusy = false;
  var identityState = null, hashCapable = false;
  var chain = Promise.resolve(), decisions = [], db = empty(), readStops = [];
  var skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: [] };
  var workflowCheck = null, workflowRevision = 0, recovering = false, recovery = null;
  var consentEpoch = 0, observed = null, consentedMode = null;
  var lastSnapshot = 0, observing = false, observeCooldown = 2000;
  var sleeping = false;
  // Minimum spacing between event-driven startup rechecks: a machine can emit many events per second while a
  // replacement waits, and each recheck is a complete observation.
  var STARTUP_EVENT_INTERVAL = 500;
  var session = Date.now().toString(36) + '-' + Math.random().toString(36), revision = 0;
  var ui = createFlowCalibrationUI(host, get, status, models, uiObserved);

  // Fresh versioned storage leaves the legacy 1.x state untouched; no migration is attempted.
  function empty() { return { version: 2, machines: {}, pending: null }; }
  function context() { return session + ':' + generation + ':' + revision; }
  function intentId(p) {
    return !p ? 'none' : [p.serial, p.model === undefined ? '' : p.model, p.key,
      p.shotId === null || p.shotId === undefined ? '' : String(p.shotId), p.expected, p.command, p.kind].join('|') +
      (validHash(p.hash) ? '|' + p.hash : '');
  }
  // A reviewed value may only be confirmed while nothing meaningful changed, even if a value comes back later.
  // Storage revisions are excluded so the plugin's own staged write cannot invalidate its pending confirmation.
  function reviewContext() { return session + ':' + generation + '#' + consentEpoch; }
  // Identity reviews are storage-only: the exact profile/hash and generation bind them, so a failed write or an
  // observation inside the same hold does not force the operator to re-read the panel before retrying.
  function identityContext() { return session + ':' + generation; }
  function observeReview(s) {
    var next = [s.serial, s.model, s.value, s.state, s.key, s.hash, held === null ? '' : held, intentId(db.pending)].join('|');
    if (next === observed) return;
    observed = next; consentEpoch++;
  }
  function canSetMode() { return alive(generation) && !!activeTitle && !!activeTitle.trim() && !waiting && !db.pending && !controlBusy && !workflowCheck; }
  // Legacy 2.0.x data is keyed by the exact title. Those entries stay readable and are never rewritten; new Manual
  // ownership is keyed by the host-computed content hash instead.
  function manualKey(title) { return 't:' + title; }
  var PROFILE_HASH = /^profile:[0-9a-f]{20}$/;
  function validHash(value) { return typeof value === 'string' && PROFILE_HASH.test(value); }
  function entry(map, hash) { var e = map && hash ? map[hash] : null; return e && typeof e.value === 'number' ? e.value : undefined; }
  function bind(m, hash) { return entry(m && m.bindings, hash); }
  function remembered(m, hash) { return entry(m && m.remembered, hash); }
  // A host that predates the additive `workflow.profileHash` genuinely omits the field. Its identity is the old exact
  // title namespace, kept exactly as 2.0.x stored it: the active override is the latest saved choice and the manual map
  // keeps the remembered (or older) value. Those maps are never mixed with the hash-owned ones, nothing is translated
  // between them, and a profile is only ever matched by its exact name -- no folding, trimming or other normalization.
  function activeName(m, title) {
    var value = m && m.overrides && typeof title === 'string' ? m.overrides[manualKey(title)] : undefined;
    return grid(value) ? value : undefined;
  }
  function keptName(m, title) {
    var value = m && m.manual && typeof title === 'string' ? m.manual[manualKey(title)] : undefined;
    return grid(value) ? value : undefined;
  }
  // The active and remembered Manual value of exactly the profile a snapshot identifies, in whichever namespace owns it.
  // `activeManual` is the value authorized to be applied; `ownedManual` is what the profile reports as its Manual
  // choice, which includes a storage-only (staged) hash value that only an explicit Manual selection may apply.
  function activeManual(m, s) { return validHash(s.hash) ? activeBinding(m, s.hash) : activeName(m, s.title); }
  function ownedManual(m, s) { return validHash(s.hash) ? bind(m, s.hash) : activeName(m, s.title); }
  function rememberedManual(m, s) { return validHash(s.hash) ? remembered(m, s.hash) : keptName(m, s.title); }
  // Manual ownership is written into the namespace its identity lives in. The hash maps are never fed a name and the
  // name maps are never fed a hash, so a host upgrade or downgrade can neither promote nor lose either choice.
  function storeManual(m, s, value, at) {
    if (validHash(s.hash)) {
      m.bindings[s.hash] = { value: value, title: s.title, at: at };
      m.remembered[s.hash] = { value: value, title: s.title, at: at };
    } else {
      // The old title namespace is written the way 2.0.x wrote it: the active override plus the remembered copy.
      m.overrides[manualKey(s.title)] = value;
      m.manual[manualKey(s.title)] = value;
    }
  }
  // The optional rebinding offer only exists for a hash-owned identity: on a host without the field the exact name is
  // the identity itself, so its record is never also reported as an older unresolved source.
  function legacySourceFor(m, s) { return validHash(s.hash) ? legacySource(m, s.title) : null; }
  // The host's additive content hash is the identity authority whenever it is reported. Only a field that is genuinely
  // absent selects the old name-based identity, and only on a host that has not already reported a valid hash in this
  // live session: a value that is present but unusable (null, empty, another type, a malformed string) is never an
  // absence, and a field that disappears after one valid read keeps the existing pause instead of silently downgrading
  // that host. This is one in-memory observation, not a capability registry: nothing about it is stored or sniffed.
  function workflowIdentity(workflow) {
    var hash = workflow && typeof workflow === 'object' ? workflow.profileHash : undefined;
    if (hash === undefined) {
      if (hashCapable) throw new Error('profile_identity_unavailable');
      return null;
    }
    if (!validHash(hash)) throw new Error('profile_identity_unavailable');
    hashCapable = true;
    return hash;
  }
  // A name-based identity needs a usable exact name, because that name is the whole identity in that namespace.
  function exactName(title) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('profile_name_unavailable');
  }
  // A storage-only identity choice records the value and mode without authorization to send it. Only a separate explicit
  // Manual selection clears the staged marker, so a restart or a profile event can never apply (or silently drop) it.
  function activeBinding(m, hash) {
    var e = m && m.bindings && hash ? m.bindings[hash] : null;
    return e && typeof e.value === 'number' && e.staged !== true ? e.value : undefined;
  }
  // An active legacy title entry has no proven content version. It stays stored, inactive, and is never applied by
  // title; remembering it only as a value lets the operator optionally rebind that one named source to the exact
  // content version shown now. The overrides map is the latest saved choice, so it is the value offered first.
  function legacySource(m, title) {
    var key = manualKey(title);
    if (m && m.overrides && grid(m.overrides[key])) return { key: key, value: m.overrides[key] };
    if (m && m.manual && grid(m.manual[key])) return { key: key, value: m.manual[key] };
    return null;
  }
  // Operator policy: the mode is a straight per-machine lookup by the identity the host reports. A version with an
  // active Manual choice keeps it; every other version, including a new or edited content hash, is Automatic by default
  // and needs no confirmation. Only a hash-owned identity with unresolved title data offers the optional rebinding, and
  // a host that omits the field entirely is already resolved by the exact name. Unresolved legacy title data is an
  // optional, storage-only rebinding offer, never a machine-wide blocker.
  function identityIssue(s) {
    // A name-based identity is already resolved by the exact name, so there is nothing to rebind and nothing to pause.
    if (!validHash(s.hash)) return null;
    var m = db.machines['s:' + s.serial];
    if (!m || bind(m, s.hash) !== undefined) return null;
    var legacy = legacySource(m, s.title);
    if (!legacy || (m.legacyResolved && m.legacyResolved[legacy.key])) return null;
    return { reason: 'legacy_manual_rebinding_available', available: true, optional: true, hash: s.hash,
      title: s.title, key: s.key, serial: s.serial, source: legacy.key, value: legacy.value };
  }
  // The discovered target is the only machine identity the plugin reports; it is never read from settings or history.
  function targetSerial() { return target ? target.serial : null; }
  function holdIdentity(issue) { if (hold(issue.reason)) identityState = issue; }
  function identityHeld() { return held === 'profile_identity_unavailable' || held === 'profile_name_unavailable'; }
  function identityView() {
    if (identityHeld()) {
      var unavailable = identityState && identityState.reason === held ? identityState
        : { reason: held, available: false, hash: null, title: activeTitle, key: activeKey,
          serial: targetSerial(), source: null, value: null };
      return Object.assign({}, unavailable, { context: identityContext(), profileKey: activeKey, profileHash: null });
    }
    var issue = identityIssue({ serial: targetSerial(), hash: activeHash, key: activeKey, title: activeTitle });
    if (!issue) return null;
    return Object.assign({}, issue, { context: identityContext(), profileKey: activeKey, profileHash: activeHash });
  }
  // A content version the machine has not started yet begins Automatic from the value it reads now: discovering an
  // identity never sends a command and never recalls another content version's target or baseline. New shots can then
  // teach it. The same starting point is written by an explicit Automatic choice for that version.
  function autoStart(m, s, source) {
    // A content version is a hash-namespace concept; a name-based identity keeps its own {title,version,steps} record.
    if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', source: source || null, at: new Date().toISOString() };
    m.expected = s.value;
    m.programs[s.key] = { target: s.value, applied: s.value };
  }
  function machineRecord(s) {
    return { baseline: s.value, expected: s.value, highWater: -1, consumed: [], programs: {}, overrides: {}, manual: {},
      bindings: {}, remembered: {}, legacyResolved: {}, identityResolved: {} };
  }
  function range(n) { return typeof n === 'number' && isFinite(n) && n >= 0.35 && n <= 2; }
  function grid(n) { return range(n) && Math.abs(n - Math.round(n * 1000) / 1000) < 1e-9; }
  function safe(s) { return ['idle', 'heating', 'preheating'].indexOf(s && s.state) >= 0; }
  function key(profile) {
    if (!profile || typeof profile.title !== 'string' || !Array.isArray(profile.steps) || !profile.steps.length) throw new Error('invalid_program');
    return 'p:' + canonicalize({ title: profile.title, version: profile.version, steps: profile.steps });
  }
  function order(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) throw new Error('invalid_shot_timestamp');
    var n = Date.parse(/[zZ]$|[+-]\d{2}:\d{2}$/.test(value) ? value : value + 'Z');
    if (!isFinite(n)) throw new Error('invalid_shot_timestamp');
    return n;
  }
  function alive(token) { return enabled && ready && !stopped && !held && generation === token; }
  function note(reason, extra) {
    var result = Object.assign({ reason: reason, at: new Date().toISOString() }, extra || {});
    decisions.unshift(result); decisions = decisions.slice(0, 20);
    host.log('[auto-flow-cal] ' + JSON.stringify(result));
    ui.changed(reason);
  }
  // Storage uncertainty outranks every diagnostic reason. Neither a matching acknowledgement nor a later read proves
  // what the host actually stored, so a weaker observation (a missing hash, an exhausted read, a bad machine) may not
  // replace it: that would re-open a retry which saves this process's stale memory over the possibly persisted record
  // and resume learning nobody authorized. A stronger storage failure still replaces it, and the ordinary pauses keep
  // their own explicit recovery. Only a new instance that re-reads durable storage ends this one.
  function outranks(reason) {
    if (!held || !storageUncertain(held)) return true;
    return storageUncertain(reason);
  }
  function hold(reason) {
    if (!outranks(reason)) return false;
    // The display starts a new pause episode, but unready skips still need an acknowledged exclusion to reach readiness.
    if (!held) skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: skippedShots.ids };
    // A real pause owns this instance from here on: an availability wait must not keep a recheck pending behind it.
    if (startup) { clearTimeout(startupTimer); startupTimer = null; clearTimeout(startupTrailing); startupTrailing = null; startupDirty = false; startupWaiter = null; startup = null; }
    held = reason; pending = null; note(reason); return true;
  }
  // A replacement instance that cannot finish its own startup yet -- the machine is busy, still connecting or one read
  // failed -- is unavailable, not unconsented. Parking those reasons in the recovery pause is what made an update that
  // landed during espresso wait for an operator forever. Only genuine availability reasons qualify: a retained intent,
  // an outside calibration change, storage uncertainty and a malformed identity or saved state are never retried here.
  function startupAvailability(reason) {
    var r = String(reason || '');
    return r === 'enable_only_while_idle' || r === 'startup_context_changed' ||
      ['machine_connection_uncertain', 'no_current_machine', 'machine_inventory_unavailable',
        'machine_inventory_invalid', 'machine_changed'].indexOf(r) >= 0 || r.indexOf('read_failed:') === 0;
  }
  function clearStartup() {
    clearTimeout(startupTimer); startupTimer = null;
    clearTimeout(startupTrailing); startupTrailing = null;
    var resumed = startup;
    if (!resumed) return;
    startup = null;
    // A workflow event admitted while this pass was still running is NOT dropped here: the waiter attached to it sees the
    // instance ready and makes one current workflow observation, so a transition that arrived too late for the reading
    // readiness was declared on is never stranded. A safety pause or an unload clears it instead (hold/stop).
    note('startup_resumed', { startupReason: resumed.reason, attempts: resumed.attempts, automaticResume: true,
      calibrationCommandSent: false });
  }
  // The instance stays unarmed and unready with every safety pause untouched; only this availability wait is replaced.
  function waitStartup(reason) {
    if (!enabled || stopped || held) return;
    ready = false; pending = null;
    // Skips reported while this instance was unready are kept across the first failure and every retry: they are the
    // explicit evidence that those shots must not be learned later, and the acknowledged startup write persists them.
    var attempts = (startup ? startup.attempts : 0) + 1, changed = !startup || startup.reason !== String(reason);
    startup = { reason: String(reason), attempts: attempts, ticks: startup ? startup.ticks : 0,
      eventAt: startup ? startup.eventAt : 0, at: new Date().toISOString() };
    if (changed) note('startup_waiting', { startupReason: startup.reason, attempt: attempts, automaticResume: true,
      calibrationCommandSent: false });
    scheduleStartup();
  }
  // One bounded, throttled recheck at a time: the serialized chain already orders it with every write. The timer chain
  // covers the first minute of a delayed update; after that the host's own machine and workflow events request the same
  // single check, so a machine left off or busy for hours cannot produce an endless poll.
  function scheduleStartup() {
    clearTimeout(startupTimer); startupTimer = null;
    if (!enabled || stopped || held || ready || !startup || startup.ticks >= 6) return;
    var delay = Math.min(30000, 1000 * Math.pow(2, startup.ticks));
    startup.ticks++;
    startupTimer = setTimeout(function () { startupTimer = null; startupCheck(); }, delay);
  }
  function startupCheck(trigger) {
    if (!enabled || stopped || held || ready || !hydrated) return null;
    if (startupBusy || controlBusy || waiting || recovering || workflowCheck || !startup) {
      // An event that arrives while startup-relevant work is in flight cannot be observed by that work: remember it and
      // attach exactly one continuation to the promise that is ACTUALLY blocking this check -- the standalone workflow
      // read when that is the blocker, otherwise the serialized chain. A burst adds no second continuation and nothing
      // polls the blocker with a timer. `!startup` is the initial arming window, before any deferred-startup state
      // exists: the arming pass on that chain is the only thing that can make this instance ready, so a host workflow
      // event there is admitted by the same single continuation instead of starting its own read or a second pass.
      rememberStartupEvent(trigger);
      return null;
    }
    var now = Date.now();
    // Serializing alone is not throttling: a burst of machine events (substates, temperatures) would otherwise run one
    // complete observation per event. Only one event-driven recheck is allowed per throttle window; the events inside
    // it are covered by the recheck the wait already scheduled, and a genuine transition after a quiet period (the
    // first event of a new window) still runs at once.
    if (trigger === 'event' && startup.eventAt && now - startup.eventAt < STARTUP_EVENT_INTERVAL) {
      // A throttled event is not dropped: one bounded trailing observation is kept for the end of the window, on its
      // own timer and independent of the periodic retry budget, so the final idle transition still completes a startup
      // whose periodic attempts are exhausted. It is coalesced (a burst keeps exactly one) and never slides: later
      // events cannot postpone it.
      scheduleTrailing();
      return null;
    }
    if (trigger === 'event' || trigger === 'trailing') startup.eventAt = now;
    startupDirty = false;
    startupBusy = true;
    return serialized(arm).then(function () { startupBusy = false; }, function () { startupBusy = false; });
  }
  // One coalesced continuation on the work that actually blocks the startup recheck. It consumes the remembered event
  // only when that work has settled, attaches at most once per blocking promise, and then runs the ordinary throttled
  // startup check itself (serialized, single-flight) instead of polling with a timer.
  function rememberStartupEvent(trigger) {
    if (trigger !== 'event' && trigger !== 'trailing') return;
    startupDirty = true;
    var blocker = workflowCheck || chain;
    if (startupWaiter && startupWaiter.on === blocker) return;
    var waiter = { on: blocker };
    startupWaiter = waiter;
    function settled() {
      if (startupWaiter === waiter) startupWaiter = null;
      if (!startupDirty) return;
      startupDirty = false;
      if (!enabled || stopped || held) return;
      // The pass that was in flight made this instance ready: one current workflow observation applies whatever arrived
      // too late for the reading that readiness was declared on, so a final transition is never stranded by suppression.
      if (ready) return workflowUpdated();
      if (!startup) return;
      // Something else is still in flight: remember the event again and wait on that work instead of polling for it.
      if (startupBusy || controlBusy || waiting || recovering || workflowCheck) { rememberStartupEvent('event'); return; }
      startupCheck('event');
    }
    Promise.resolve(blocker).then(settled, settled);
  }
  function scheduleTrailing() {
    if (startupTrailing || !enabled || stopped || held || ready || !startup) return;
    var wait = Math.max(1, STARTUP_EVENT_INTERVAL - (Date.now() - (startup.eventAt || 0)));
    startupTrailing = setTimeout(function () {
      startupTrailing = null;
      if (!enabled || stopped || held || ready || !startup) return;
      startupCheck('trailing');
    }, wait);
  }
  // Startup availability is lifecycle, not machinery: while this instance is not ready and no safety pause owns it --
  // the initial arming pass included, before any deferred-startup state exists -- a transient availability failure is a
  // deferral, whichever path raised it. Once the instance is ready, the same failure keeps its existing explicit
  // recovery, and every non-availability failure (retained intent, outside change, storage uncertainty, malformed
  // identity or state) is a hold in both states.
  function startupDeferral(reason) { return !held && !ready && startupAvailability(reason); }
  function serialized(work) {
    chain = chain.then(work).catch(function (error) {
      if (error.cancelledRead) return;
      var reason = String(error.message || error);
      if (startupDeferral(reason)) { waitStartup(reason); return; }
      hold(reason);
    });
    return chain;
  }
  function cancelledRead() { var error = new Error('read_cancelled'); error.cancelledRead = true; return error; }
  function retryDelay(ms) {
    return new Promise(function (resolve, reject) {
      function finish(error) {
        clearTimeout(timer); readStops = readStops.filter(function (stop) { return stop !== cancel; });
        if (error) reject(error); else resolve();
      }
      function cancel() { finish(cancelledRead()); }
      var timer = setTimeout(function () { finish(stopped ? cancelledRead() : null); }, ms);
      readStops.push(cancel);
    });
  }
  function get(path) {
    return new Promise(function (resolve, reject) {
      var done = false;
      function finish(error, value) {
        if (done) return;
        done = true; clearTimeout(timer);
        readStops = readStops.filter(function (stop) { return stop !== cancel; });
        if (error) reject(error); else resolve(value);
      }
      function failed() { finish(new Error('read_failed:' + path.split('?')[0])); }
      function cancel() { finish(cancelledRead()); }
      var timer = setTimeout(failed, 5000);
      readStops.push(cancel);
      if (stopped) { cancel(); return; }
      Promise.resolve().then(function () { if (!done) return fetch('http://localhost:8080/api/v1' + path, { method: 'GET' }); })
        .then(function (response) {
          if (done) return;
          if (response.ok === false || response.status >= 400) throw new Error('unavailable');
          return response.json();
        }).then(function (value) { finish(null, value); }, failed);
    });
  }
  function save(value) {
    if (stopped) return Promise.reject(new Error('unloaded'));
    var data = value || db;
    data.writeToken = session + ':' + (++revision);
    // storage() returns void. Only the host's matching storageWrite event proves acknowledgement.
    return new Promise(function (resolve, reject) {
      var token = data.writeToken;
      var timer = setTimeout(function () {
        if (waiting && waiting.token === token) { waiting = null; reject(new Error('storage_ack_timeout')); }
      }, 10000);
      waiting = { token: token, resolve: resolve, reject: reject, timer: timer };
      try { host.storage({ type: 'write', key: STORAGE_KEY, namespace: ID, data: JSON.parse(JSON.stringify(data)) }); }
      catch (error) { clearTimeout(timer); waiting = null; reject(new Error('storage_write_failed')); }
    });
  }
  function validIntent(value) {
    return value && typeof value === 'object' && typeof value.serial === 'string' && value.serial !== '' && value.serial !== '0' &&
      typeof value.key === 'string' && value.key.indexOf('p:') === 0 && grid(value.expected) && grid(value.command) &&
      ['learning', 'manual', 'baseline', 'recall'].indexOf(value.kind) >= 0 &&
      (value.hash === undefined || validHash(value.hash)) &&
      (value.model === undefined || models.indexOf(value.model) >= 0) &&
      // The controller records a shot name or no shot at all, so any other shape is unreadable, not provenance.
      (value.shotId === undefined || value.shotId === null || typeof value.shotId === 'string');
  }
  // Intent identity is compared field by field. The persisted marker joins its fields with a separator that a
  // profile key or shot id may itself contain, so two different intents can share one marker string.
  // A shot id is a name or the absence of one: an omitted field and null both mean "no shot", while an empty
  // name is still a recorded name and no value is ever coerced into matching another.
  function sameIntent(a, b) {
    function shot(value) { return value === null || value === undefined ? null : value; }
    return !!a && !!b && a.serial === b.serial && (a.model === undefined ? '' : a.model) === (b.model === undefined ? '' : b.model) &&
      a.key === b.key && (a.hash === undefined ? '' : a.hash) === (b.hash === undefined ? '' : b.hash) &&
      shot(a.shotId) === shot(b.shotId) && a.expected === b.expected && a.command === b.command && a.kind === b.kind;
  }
  // A prepared audit is written with the serial of the machine it was prepared on, exactly like its profile. An
  // envelope whose serial is missing, unreadable or names another DE1 is therefore not this attempt: it is never
  // history, and its provenance is never rewritten with the machine that is connected now. Recognized history carries
  // no such binding of its own, so this never decides whether a saved record is history.
  function auditSerial(audit) {
    return audit && typeof audit.serial === 'string' && audit.serial !== '' && audit.serial !== '0' ? audit.serial : null;
  }
  // A retried reload reuses the original intent and the profile state that the failed preparation recorded.
  // That reuse is only safe while the record still reads back as this same attempt, including the original
  // intent itself: a grid-valid but different command, expected value, kind, key or shot id must never replace it.
  function auditProblem(audit, intent) {
    function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
    function stamp(value) { return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && isFinite(Date.parse(value)); }
    var original = audit.previousIntent, replaced = audit.previous;
    if (!validIntent(original) || !sameIntent(original, intent)) return 'previousIntent';
    if (!object(replaced) || !grid(replaced.expected) || !grid(replaced.baseline)) return 'previous';
    if (replaced.program !== null && (!object(replaced.program) || !range(replaced.program.target) ||
        (replaced.program.applied !== null && !grid(replaced.program.applied)))) return 'previous.program';
    if (replaced.override !== null && !grid(replaced.override)) return 'previous.override';
    if (!Number.isInteger(audit.attempts) || audit.attempts < 1) return 'attempts';
    if (!stamp(audit.firstAt)) return 'firstAt';
    return null;
  }
  function validate(value) {
    if (!value || [1, 2].indexOf(value.version) < 0 || !value.machines || typeof value.machines !== 'object' || Array.isArray(value.machines) ||
        !Object.prototype.hasOwnProperty.call(value, 'pending')) throw new Error('invalid_saved_state');
    Object.keys(value.machines).forEach(function (serial) {
      var m = value.machines[serial];
      if (!m || !grid(m.baseline) || !grid(m.expected) || typeof m.highWater !== 'number' || !isFinite(m.highWater) ||
          !Array.isArray(m.consumed) || m.consumed.some(function (id) { return typeof id !== 'string'; }) ||
          !m.programs || typeof m.programs !== 'object' || Array.isArray(m.programs)) throw new Error('invalid_saved_state');
      Object.keys(m.programs).forEach(function (p) {
        var r = m.programs[p];
        if (!r || !range(r.target) || (r.applied !== null && !grid(r.applied))) throw new Error('invalid_saved_state');
      });
      if (m.recoveryCutoff !== undefined && (typeof m.recoveryCutoff !== 'number' || !isFinite(m.recoveryCutoff))) throw new Error('invalid_saved_state');
      if (value.version === 1 && m.overrides === undefined) m.overrides = {};
      if (!m.overrides || typeof m.overrides !== 'object' || Array.isArray(m.overrides) ||
          Object.keys(m.overrides).some(function (p) { return p.indexOf('t:') !== 0 || !p.slice(2).trim() || !grid(m.overrides[p]); })) throw new Error('invalid_saved_state');
      if (m.manual === undefined) m.manual = {};
      if (!m.manual || typeof m.manual !== 'object' || Array.isArray(m.manual) ||
          Object.keys(m.manual).some(function (p) { return p.indexOf('t:') !== 0 || !p.slice(2).trim() || !grid(m.manual[p]); })) throw new Error('invalid_saved_state');
      // 2.0.2 kept a Manual choice only as an active override and preserved this optional map untouched across such a
      // round trip, so the map can be present without that entry, or with an older value. Both maps are validated, then
      // left exactly as stored: the accepted migration is non-destructive, so the raw remembered bytes are never
      // overwritten from the active override (the latest choice is still what the UI offers for a rebinding).
      // Content-hash ownership is additive to the same record. A malformed map fails closed exactly like the legacy ones.
      ['bindings', 'remembered'].forEach(function (name) {
        m[name] = m[name] === undefined ? {} : m[name];
        if (!m[name] || typeof m[name] !== 'object' || Array.isArray(m[name]) ||
            Object.keys(m[name]).some(function (p) { var e = m[name][p];
              return !validHash(p) || !e || typeof e !== 'object' || Array.isArray(e) || !grid(e.value) ||
                (e.staged !== undefined && typeof e.staged !== 'boolean') ||
                typeof e.title !== 'string' || !e.title.trim(); })) throw new Error('invalid_saved_state');
      });
      // An active binding is the latest saved choice, so it is what the profile remembers; a preserved map written by
      // an older start may be missing the entry or carry an older value. It is never used for the automatic mode.
      Object.keys(m.bindings).forEach(function (p) { m.remembered[p] = m.bindings[p]; });
      m.legacyResolved = m.legacyResolved === undefined ? {} : m.legacyResolved;
      if (!m.legacyResolved || typeof m.legacyResolved !== 'object' || Array.isArray(m.legacyResolved) ||
          Object.keys(m.legacyResolved).some(function (p) { var e = m.legacyResolved[p];
            return p.indexOf('t:') !== 0 || !p.slice(2).trim() || !e || typeof e !== 'object' || Array.isArray(e) ||
              !validHash(e.hash) || ['manual', 'auto'].indexOf(e.mode) < 0 || (e.value !== undefined && !grid(e.value)); })) throw new Error('invalid_saved_state');
      m.identityResolved = m.identityResolved === undefined ? {} : m.identityResolved;
      if (!m.identityResolved || typeof m.identityResolved !== 'object' || Array.isArray(m.identityResolved) ||
          Object.keys(m.identityResolved).some(function (p) { var e = m.identityResolved[p];
            return !validHash(p) || !e || typeof e !== 'object' || Array.isArray(e) || ['manual', 'auto'].indexOf(e.mode) < 0; })) throw new Error('invalid_saved_state');
    });
    if (value.pending !== null && (!validIntent(value.pending) || !value.machines['s:' + value.pending.serial])) throw new Error('invalid_saved_state');
    value.version = 2;
    return value;
  }
  async function readWithRetry(read) {
    for (var attempt = 0; ; attempt++) {
      try { return await read(); }
      catch (error) {
        if (attempt >= 2 || stopped || String(error.message).indexOf('read_failed:') !== 0) throw error;
        note('read_retry', { attempt: attempt + 1, reason: error.message });
        // Restart the whole observation: never combine old identity/profile reads with a later endpoint retry.
        await retryDelay(500 * (attempt + 1));
      }
    }
  }
  // The current host exposes the selected machine's identity (info) and a device inventory (devices). Neither proves a
  // live transport and info is cached/effective, so a snapshot uses both and stays explicitly best effort: the
  // inventory id brackets the observation and the identity is read inside that bracket.
  function identity(info) {
    // A missing or non-string identity reads exactly like an unreadable machine, so it keeps the bounded retry and the
    // connection guidance instead of inventing an identity from history, settings or the inventory name.
    if (!info || typeof info.model !== 'string' || typeof info.serialNumber !== 'string' ||
        !info.model.trim() || !info.serialNumber.trim()) throw new Error('read_failed:/machine/info');
    if (info.serialNumber === '0') throw new Error('invalid_machine_identity');
    if (models.indexOf(info.model) < 0) throw new Error('unsupported_machine');
    return { model: info.model, serial: info.serialNumber };
  }
  function same(a, b) { return !!a && !!b && a.model === b.model && a.serial === b.serial; }
  // One unambiguous connected machine is the only usable current target. An inventory entry names a transport, never
  // the machine, so it is only a correlation token; an unclear inventory fails closed rather than guessing.
  async function inventory() {
    var list = await get('/devices');
    if (!Array.isArray(list)) throw new Error('machine_inventory_unavailable');
    var machines = list.filter(function (entry) { return entry && entry.type === 'machine'; });
    machines.forEach(function (entry) {
      if (typeof entry.id !== 'string' || !entry.id || typeof entry.available !== 'boolean' ||
          ['discovered', 'connecting', 'connected', 'disconnecting', 'disconnected'].indexOf(entry.state) < 0) throw new Error('machine_inventory_invalid');
    });
    if (machines.some(function (entry) { return entry.state === 'connecting' || entry.state === 'disconnecting'; })) throw new Error('machine_connection_uncertain');
    var connected = machines.filter(function (entry) { return entry.state === 'connected' && entry.available === true; });
    if (!connected.length) throw new Error('no_current_machine');
    if (connected.length > 1) throw new Error('ambiguous_current_machine');
    return connected[0].id;
  }
  // A consistent observation of another DE1 is adopted automatically: the operator asked for discovery and switching
  // without a machine-confirmation prompt. The generation moves before anything else can, so work prepared for the
  // previous machine is dead; a pause is never cleared here, because the existing Check again path owns the
  // acknowledged resume including every skipped shot, and a retained intent is left exactly as it is.
  function observeTarget(seen) {
    var next = { model: seen.model, serial: seen.serial };
    if (same(target, next)) return;
    var switched = target !== null;
    target = next;
    if (!switched) return;
    generation++; pending = null; recovery = null; ready = false;
    note('target_changed', { model: next.model, serial: next.serial });
    if (!held && enabled && !stopped) serialized(arm);
  }
  // Routine telemetry checks only identity/inventory, under the existing cooldown and single-flight gate.
  // A changed target queues normal arming; waking checks calibration on the same serialized chain.
  function canObserve() {
    return enabled && hydrated && !stopped && ready && !held && !pending &&
      !controlBusy && !recovering && !waiting && !workflowCheck && !observing;
  }
  // A routine observation that cannot read a current machine is a lost connection, not a stale target: the context
  // moves (so drafts and deferred work die), readiness is cleared and the last bound machine is never reported as
  // current. Nothing resumes implicitly: the existing Check again path owns the hold, exactly as it owns a failed
  // startup read, and a retained unresolved intent is never cleared, moved or resent here.
  function lost(reason) {
    target = null; generation++; pending = null; recovery = null; ready = false;
    hold(reason);
  }
  function observeNow(wake) {
    if (!wake && (!canObserve() || Date.now() - lastSnapshot < observeCooldown)) return null;
    observing = true;
    return serialized(async function () {
      await settleWorkflow();
      if (wake && !alive(generation)) return;
      var s = await (wake ? snapshot(true) : readWithRetry(readTarget)).catch(function (error) {
        if (error.cancelledRead || stopped) return;
        var reason = String(error.message || error);
        // A host that stops reporting a usable profile identity is an unsupported host, not a lost machine: the target
        // stays bound and only the identity guidance is reported. A name-based identity is unaffected, because the
        // exact name is still read normally. Every other failure is the lost-connection path.
        if (reason === 'profile_identity_unavailable' || reason === 'profile_name_unavailable') {
          holdIdentity({ reason: reason, available: false, hash: null, title: activeTitle, key: activeKey,
            serial: targetSerial(), source: null, value: null });
          return;
        }
        lost(reason);
      });
      if (!wake || !s || !alive(generation)) return;
      if (pending) return apply({ pending: pending, snapshot: s });
      return activate(generation, s);
    }).then(function () {
      // A switch queues its arming pass on the same chain. The caller is answered only once that pass has finished,
      // so a panel that asked for the observation never renders a half-bound controller.
      var tail = chain;
      return tail.then(function () { observing = false; }, function () { observing = false; });
    }, function () { observing = false; });
  }
  // Read-only correlation from the panel: it may say which machine its own bracketed read saw, or that its read
  // failed, but it never binds, authorizes or values anything itself. Only a disagreement with the bound target
  // justifies a fresh observation, so a panel poll that agrees stays free.
  function uiObserved(observation) {
    if (!canObserve()) return null;
    if (observation && observation.machine && same(target, observation.machine)) return null;
    return observeNow();
  }
  async function readTarget() {
    lastSnapshot = Date.now();
    var device = await inventory();
    var seen = identity(await get('/machine/info'));
    var closing = identity(await get('/machine/info'));
    if (await inventory() !== device || !same(seen, closing)) throw new Error('machine_changed');
    observeTarget(seen);
  }
  function snapshot(awakeOnly) { return readWithRetry(function () { return readSnapshot(awakeOnly); }); }
  async function readSnapshot(awakeOnly) {
    lastSnapshot = Date.now();
    var device = await inventory();
    var info = await get('/machine/info');
    var seen = identity(info);
    var workflow = await get('/workflow');
    // The host-computed content hash is the only content identity authority; it is never derived here. A host that
    // genuinely omits the field is identified by the exact profile name instead. The profile itself is validated the
    // same way in both modes, so an unreadable profile is never mistaken for an identity limitation.
    var hash = workflowIdentity(workflow);
    var programKey = key(workflow && workflow.profile);
    if (hash === null) exactName(workflow.profile.title);
    var machineState = await get('/machine/state');
    // Background work waits for wake. Dispatch/read-back safety checks still take complete fresh snapshots.
    if (awakeOnly && machineState.state && machineState.state.state === 'sleeping') { sleeping = true; return null; }
    var calibration = await get('/machine/calibration');
    var closing = identity(await get('/machine/info'));
    // An identity or inventory id that moved inside one observation is discarded: neither machine is trusted from a
    // read that cannot say which one answered.
    if (await inventory() !== device) throw new Error('machine_changed');
    if (!same(seen, closing)) throw new Error('machine_changed');
    if (!grid(calibration.flowMultiplier)) throw new Error('unsupported_live_multiplier');
    var observed = { serial: seen.serial, model: seen.model, device: device, key: programKey, title: workflow.profile.title,
      hash: hash,
      state: machineState.state && machineState.state.state,
      safe: safe(machineState.state), value: Math.round(calibration.flowMultiplier * 1000) / 1000 };
    observeTarget(observed);
    ui.observe(info, calibration.flowMultiplier);
    observeReview(observed);
    return observed;
  }
  function record(s) { return db.machines['s:' + s.serial]; }
  function syncProfile(s) {
    // A content edit is a profile change even when the automatic key {title, version, steps} is unchanged (temperature
    // or profile-target edits): no in-memory write authorization may survive it. Durable intents are never resent.
    if (s.key === activeKey && s.hash === activeHash) return false;
    generation++; activeKey = s.key; activeTitle = s.title; activeHash = s.hash; pending = null; recovery = null;
    ui.changed('profile_changed'); return true;
  }
  async function settleWorkflow() {
    while (workflowCheck) { var current = workflowCheck; await current; if (workflowCheck === current) break; }
  }
  // One workflow read at a time only while this instance is not ready. An event that arrives with a startup wait pending
  // is the same event-driven recheck as a machine event and is admitted by the serialized startup gate above (throttled,
  // coalesced, one trailing observation). An already running instance keeps its own workflow sync untouched.
  function workflowUpdated() {
    // Events invalidate cached knowledge; only the current REST workflow selects the profile.
    var rev = ++workflowRevision, authorize = ready && !held && !recovering;
    var check = (async function () {
      var w = await readWithRetry(function () { return get('/workflow'); });
      if (stopped || rev !== workflowRevision) return null;
      var hash = workflowIdentity(w);
      var programKey = key(w && w.profile);
      if (hash === null) exactName(w.profile.title);
      var next = { key: programKey, title: w.profile.title, hash: hash };
      return { changed: syncProfile(next), token: generation };
    })().catch(function (error) {
      if (!stopped && rev === workflowRevision) {
        var reason = String(error.message || error);
        if (reason === 'profile_identity_unavailable' || reason === 'profile_name_unavailable') holdIdentity({ reason: reason, available: false, hash: null,
          title: activeTitle, key: activeKey, serial: targetSerial(), source: null, value: null });
        else if (startupDeferral(reason)) waitStartup(reason);
        else hold(reason);
      }
      return null;
    });
    workflowCheck = check;
    check.then(function () { if (workflowCheck === check) { workflowCheck = null; ui.changed(); } });
    return check.then(function (result) {
      if (!result || !authorize || !alive(result.token)) {
        // A workflow event is the second host event that may resume a deferred startup, on the same single check.
        if (!held && startup && !stopped) return startupCheck('event');
        return;
      }
      if (result.changed) return serialized(function () { return activate(result.token); });
      if (pending && !retryQueued && Date.now() - lastRetry >= 500) {
        retryQueued = true; lastRetry = Date.now();
        // An explicit wrapper: serialized work is handed its predecessor's fulfillment value, which is never a reading.
        return serialized(function () { return apply(); }).finally(function () { retryQueued = false; });
      }
    });
  }
  async function arm() {
    if (!enabled || stopped || held) return;
    var token = generation, s = await snapshot(true);
    if (!s) throw new Error('enable_only_while_idle');
    // A retained write intent owns the pause. It is reported rather than cleared, moved or resent, and the read above
    // is what keeps the detected target visible while it is held.
    if (db.pending !== null) throw new Error('unresolved_write_intent');
    if (stopped || !enabled || held) return;
    // The first valid observation may follow the initial workflow event; later changes still invalidate setup.
    if (token !== generation && (activeKey !== s.key || activeHash !== s.hash)) throw new Error('startup_context_changed');
    token = generation;
    if (!s.safe) throw new Error('enable_only_while_idle');
    activeKey = s.key; activeTitle = s.title; activeHash = s.hash;
    var m = record(s);
    if (!m) m = db.machines['s:' + s.serial] = machineRecord(s);
    if (m.expected !== s.value && activeManual(m, s) !== undefined) throw new Error('external_change_detected');
    if (m.expected !== s.value) m.baseline = s.value;
    m.expected = s.value;
    // Record which mode this exact content version is used in on this machine. An unseen version is adopted as
    // Automatic (operator default) without a command; a Manual choice for it is restored by the activation below.
    if (validHash(s.hash) && !m.identityResolved[s.hash]) {
      // Being first seen across a restart is still a first sight. A version without a Manual choice always persists
      // its own live starting point -- whether or not an automatic record already exists under its {title, version,
      // steps} key -- so neither another content version's record nor the machine baseline can ever be recalled for
      // it. Known versions keep their records unchanged.
      if (bind(m, s.hash) !== undefined) m.identityResolved[s.hash] = { mode: 'manual', at: new Date().toISOString() };
      else autoStart(m, s, null);
    }
    await fenceHistory(m);
    // A shot recorded before this instance was ready cannot teach, even when its event or its history entry arrives
    // late: the host stamps shots with the same clock the plugin reads, so this instance's start is a durable lower
    // bound (the existing monotonic history cutoff) and readiness closes the remaining window below.
    m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
    // Shots the host reported while this instance was still unready are excluded by the acknowledgement that makes it
    // ready, so a delayed delivery of one of them cannot later teach from it.
    mergeSkipped(db);
    await save();
    // Readiness is declared only on a reading taken AFTER the last write this instance made. A skip that arrives inside
    // an acknowledgement is excluded by another write, and the machine may move on while that write is unacknowledged,
    // so the context is re-read after it. The loop is bounded: a host that keeps reporting new skips cannot keep this
    // instance writing or arm it on a stale reading -- it fails closed into the deferred startup instead.
    var final = null;
    for (var attempt = 0; ; attempt++) {
      final = await snapshot();
      if (stopped || token !== generation || final.key !== s.key || final.hash !== s.hash || final.value !== s.value || !final.safe) {
        throw new Error('startup_context_changed');
      }
      var extra = mergeSkipped(db);
      if (!extra) break;
      if (attempt >= 2) throw new Error('startup_context_changed');
      await save();
    }
    // The readiness instant itself. It is kept in memory rather than written again: a later instance's arm fence is
    // after it, so a restart cannot reopen the window it closes.
    m.recoveryCutoff = Math.max(m.recoveryCutoff, Date.now());
    skippedShots.ids = []; // The current machine's last acknowledged snapshot carries every reported skip.
    ready = true;
    clearStartup();
    note('armed_for_new_shots', { serial: s.serial, model: s.model, current: s.value, profileHash: s.hash, queuedWriteProtection: 'best_effort_only' });
    // Only an active Manual choice for this exact identity is ever applied here; a staged or legacy value never is.
    if (activeManual(m, s) !== undefined) await activate(token);
  }
  async function fenceHistory(m) {
    var history = await readWithRetry(function () { return get('/shots?limit=1&offset=0&order=desc'); });
    var items = Array.isArray(history) ? history : history.items;
    if (!Array.isArray(items)) throw new Error('history_unavailable');
    if (items.length) m.highWater = Math.max(m.highWater, order(items[0].timestamp));
  }
  async function check(s, token, p) {
    if (!alive(token) || s.key !== p.key || s.serial !== p.serial || (p.hash !== undefined && s.hash !== p.hash)) {
      // Only the authorization this check was handed may be dropped: losing it must not erase a newer one.
      if (pending === p) pending = null;
      note('stale_context'); return false;
    }
    var m = record(s);
    if (m.expected !== s.value) {
      // An outside edit is only adopted when nothing is owned for this identity. A Manual choice -- hash-owned or
      // name-owned -- keeps its saved baseline and expectation so the operator's value is never replaced by a value
      // changed outside this plugin. `ownedManual` is the namespace-aware form of the hash binding test this branch
      // has always used (it still counts a storage-only staged choice, exactly like `bind`).
      if (ownedManual(m, s) === undefined) { m.baseline = s.value; m.expected = s.value; }
      hold('external_change_detected'); await save(); return false;
    }
    return true;
  }
  // The only reason a reading is left alone: a learning target closer than 0.010 to the value, or an exact target
  // that already matches. Every other decision writes that target.
  function noWrite(p, s) {
    return p.kind === 'learning' ? Math.abs(Math.round(p.target * 1000) - Math.round(s.value * 1000)) < 10 : p.target === s.value;
  }
  // `initial` is a fresh reading from an immediate activation or wake check, paired with its authorization.
  // It is never a cached reading; other retries, shots and learning pass nothing and read fresh.
  async function apply(initial) {
    var p = pending;
    if (!p || !alive(p.token)) return;
    if (initial && initial.pending !== p) initial = null;
    var s = initial ? initial.snapshot : await snapshot(true);
    if (!s) { note('deferred_busy', { shotId: p.shotId }); return; }
    if (!await check(s, p.token, p)) return;
    // The check awaited: only the authorization captured here may exit early, stage an intent or be consumed.
    if (!alive(p.token) || pending !== p) return;
    if (!s.safe) { note('deferred_busy', { shotId: p.shotId }); return; }
    if (noWrite(p, s)) {
      pending = null; note('no_write_needed', { target: p.target, current: s.value, kind: p.kind }); return;
    }
    var command = Math.round(p.target * 1000) / 1000;
    if (!grid(command)) throw new Error('invalid_command');
    // The durable intent may omit the hash, but this authorization is bound to the identity it was planned under:
    // `null` is an explicit name identity, so a hash that appears in a fresh reading invalidates it here, at a deferred
    // dispatch and on the post-dispatch verification alike.
    db.pending = { serial: p.serial, model: s.model, key: p.key, hash: validHash(p.hash) ? p.hash : undefined, shotId: p.shotId, expected: s.value, command: command, kind: p.kind };
    await save();
    // Best effort only: no host-side execution-time compare-and-set exists yet.
    await settleWorkflow();
    var final = await snapshot();
    if (!await check(final, p.token, p) || !final.safe) {
      db.pending = null; await save();
      if (!final.safe && alive(p.token)) note('deferred_busy', { shotId: p.shotId });
      return;
    }
    if (!alive(p.token)) { db.pending = null; await save(); return; }
    pending = null; // Consume this authorization before dispatch; state events cannot resend it.
    var response = await fetch('http://localhost:8080/api/v1/machine/calibration', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flowMultiplier: command })
    });
    if (response.ok === false || response.status >= 400) throw new Error('write_outcome_unresolved');
    await settleWorkflow();
    var verified = await snapshot(), reasons = [];
    if (!alive(p.token)) reasons.push('controller_context_changed');
    if (verified.key !== p.key) reasons.push('profile_changed');
    if (p.hash !== undefined && verified.hash !== p.hash) reasons.push('content_changed');
    if (verified.serial !== p.serial) reasons.push('machine_changed');
    if (verified.value !== command) reasons.push('value_mismatch');
    if (!verified.safe) reasons.push('machine_busy');
    if (reasons.length) {
      db.pending.verification = { reasons: reasons, expected: { profileKey: p.key, profileHash: p.hash || null, value: command, serial: p.serial },
        observed: { profileKey: verified.key, profileHash: verified.hash, profileTitle: verified.title, value: verified.value, serial: verified.serial, state: verified.state } };
      await save();
      throw new Error('write_verification_failed');
    }
    var m = record(verified);
    m.expected = command;
    if (p.kind === 'learning' || p.kind === 'recall') {
      var program = m.programs[p.key] || { target: p.target, applied: null };
      program.applied = command; m.programs[p.key] = program;
    }
    var durableIntent = db.pending;
    db.pending = null;
    try { await save(); } catch (error) { db.pending = durableIntent; throw error; }
    note('applied_verified', { shotId: p.shotId, kind: p.kind, target: p.target, previous: s.value, applied: command });
  }
  // A shot reported as skipped while calibration is paused cannot teach Auto after an acknowledged recovery, whatever
  // timestamp it carries: the ids of the whole pause travel with the snapshot that ends the pause, so the exclusion is
  // part of the very write whose acknowledgement lets the controller resume. A write the host never acknowledges (a
  // crash or unload in flight) is outside that guarantee, which is why the pause is kept unless it is acknowledged.
  function mergeSkipped(record, dryRun) {
    var m = record && target && record.machines['s:' + target.serial];
    if (!m) return 0;
    var added = 0;
    skippedShots.ids.forEach(function (id) {
      if (m.consumed.indexOf(id) < 0) { if (!dryRun) m.consumed.push(id); added++; }
    });
    return added;
  }
  async function inspect(id, token) {
    if (!alive(token)) return;
    var full = await readWithRetry(function () { return get('/shots?ids=' + encodeURIComponent(id) + '&order=desc'); });
    if (!Array.isArray(full) || full.length !== 1 || String(full[0].id) !== id) throw new Error('shot_unavailable');
    var shot = full[0], machine = shot.workflow && shot.workflow.machine, bound = target;
    if (!machine || machine.provenanceStatus !== 'captured' || !bound ||
        String(machine.serialNumber) !== bound.serial || machine.model !== bound.model) {
      note('wrong_shot_machine', { shotId: id }); return;
    }
    if (!grid(machine.flowCalibration)) { note('unsupported_historical_multiplier', { shotId: id }); return; }
    var programKey = key(shot.workflow.profile), stamp = order(shot.timestamp);
    var shotHash = shot.workflow.profileHash;
    var m = db.machines['s:' + bound.serial];
    if (m.consumed.indexOf(id) >= 0 || stamp <= m.highWater || (typeof m.recoveryCutoff === 'number' && stamp <= m.recoveryCutoff)) {
      note('old_or_duplicate_shot', { shotId: id }); return;
    }
    // shortcut: trial IDs grow monotonically; retain replay protection when compacting for long-term use.
    m.highWater = stamp; m.consumed.push(id);
    // Historical shots may predate the host hash. They are never attributed to Manual by title. Three different things
    // are set aside here: a known content version with an active Manual binding (that hash is the authority for this
    // shot, but only while this operation is hash-capable -- a stored hash binding is inactive on a host that omits the
    // field, so a hash carried by the historical shot can neither define that capability nor own Manual there), an
    // unidentifiable shot while the active profile is Manual (an exclusion that protects that current choice from
    // evidence nobody can attribute), and -- on a host whose live workflow never reports a hash -- the old exact-title
    // rule, where a shot for a profile that is Manual by name is excluded exactly as it was before the field existed.
    // A hash embedded in that historical shot is history, never proof that the current workflow reports one, so it
    // cannot cancel the name exclusion; the hash-capable-host exclusions stay exactly as they were.
    var knownManualHash = validHash(activeHash) && validHash(shotHash) && bind(m, shotHash) !== undefined;
    var unidentifiableForCurrentManual = !validHash(shotHash) && programKey === activeKey && validHash(activeHash) && bind(m, activeHash) !== undefined;
    var unidentifiableForCurrentName = !validHash(activeHash) && activeName(m, shot.workflow.profile.title) !== undefined;
    if (knownManualHash || unidentifiableForCurrentManual || unidentifiableForCurrentName) {
      await save(); note('manual_shot_ignored', { shotId: id, profileKey: programKey,
        profileHash: knownManualHash ? shotHash : null,
        basis: knownManualHash ? 'known_manual_hash' : unidentifiableForCurrentManual ? 'unidentifiable_current_manual_exclusion' : 'unidentifiable_current_name_exclusion' }); return;
    }
    var fit = experimentalFitFlow(shot);
    if (!alive(token)) return;
    if (fit.fitted) m.programs[programKey] = { target: fit.multiplier,
      applied: m.programs[programKey] ? m.programs[programKey].applied : null };
    await save();
    note(fit.fitted ? 'new_target' : 'no_fit', { shotId: id, shotTimestamp: shot.timestamp,
      historicalMultiplier: machine.flowCalibration, fit: fit });
    if (!fit.fitted || !alive(token) || activeKey !== programKey) return;
    pending = { token: token, serial: bound.serial, key: programKey, hash: validHash(activeHash) ? (validHash(shotHash) ? shotHash : activeHash) : null,
      target: fit.multiplier, shotId: id, kind: 'learning' };
    await apply();
  }
  async function activate(token, initial) {
    if (!alive(token)) return;
    var original = activeKey, owned = pending;
    var s = initial || await snapshot(true);
    if (!s) return;
    if (!await check(s, token, { key: activeKey, serial: s.serial, hash: activeHash })) return;
    // The check awaited: a controller or profile change since that reading must not install an authorization, and
    // neither may a continuation whose authorization slot has since been taken by a newer one.
    if (!alive(token) || activeKey !== original || s.key !== activeKey || pending !== owned) return;
    // A storage-only (staged) binding deliberately has no authorization to apply: even the first start after a restart
    // keeps the machine value until a separate explicit Manual selection. A profile event never upgrades it either.
    var m = record(s), saved = m.programs[s.key], manual = activeManual(m, s);
    if (validHash(s.hash) && bind(m, s.hash) !== undefined && manual === undefined) return;
    // Automatic uses the automatic key it already knows. A content version this machine has not started yet is adopted
    // from the value it reads now: discovering a new hash never recalls another version's target or baseline, and it
    // never sends a command. Only genuinely new shots can then teach it.
    // A known content version can still have no record under its own {title, version, steps} key: a metadata-only rename
    // keeps the host hash but not that key. Automatic has nothing to recall there either, so the live value is adopted
    // for that key -- the machine baseline and another key's record are never sent, and the other records stay as they are.
    var identity = validHash(s.hash) ? m.identityResolved && m.identityResolved[s.hash] : undefined;
    // Adoption is storage-only and covers only an identity the machine has no Automatic record for. A content version
    // is known through its resolution marker even when a metadata rename left no record under its current key; a
    // name-compatible identity is its own group (the exact name is the identity), so a known group keeps its guarded
    // recall and only a genuinely missing one is adopted from the live value. Neither the machine baseline nor another
    // identity's record is ever sent for it.
    var unseen = validHash(s.hash) ? (!identity || !saved) : !saved;
    if (manual === undefined && unseen) return adoptAuto(token, s);
    var planned = { token: token, serial: s.serial, key: s.key, hash: s.hash,
      target: manual !== undefined ? manual : saved && saved.applied !== null ? saved.applied : m.baseline,
      shotId: null, kind: manual !== undefined ? 'manual' : saved && saved.applied !== null ? 'recall' : 'baseline' };
    pending = planned;
    // This reading is handed on only when it already plans a safe write. A busy or already-satisfied reading is
    // read again and checked again before deciding, so a machine that moved on is still observed.
    await apply(s.safe && !noWrite(planned, s) ? { pending: planned, snapshot: s } : undefined);
  }
  // The current machine multiplier becomes the Automatic starting point of a newly discovered content version. It is
  // a storage-only adoption: no calibration command is sent and another content version's value is never applied.
  async function adoptAuto(token, s) {
    var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
    if (!m) return;
    if (!alive(token) || activeKey !== s.key || activeHash !== s.hash) return;
    autoStart(m, s, null);
    await save(prepared);
    db = prepared;
    note('auto_adopted_current', { profile: s.title, profileKey: s.key, profileHash: s.hash, value: s.value,
      calibrationCommandSent: false });
  }
  function json(request, code, body) {
    return { requestId: request.requestId, status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
  }
  function modeRequest(request) {
    if (request.method !== 'POST') return json(request, 405, { error: 'post_required' });
    var body;
    try { body = typeof request.body === 'string' ? JSON.parse(request.body) : request.body; } catch (error) { return json(request, 400, { error: 'invalid_request' }); }
    if (!body || ['auto', 'manual'].indexOf(body.mode) < 0 || (body.mode === 'manual' && !grid(body.value))) return json(request, 400, { error: 'invalid_mode_or_multiplier' });
    if (body.binding === true) return bindingRequest(request, body);
    if (!canSetMode()) return json(request, 409, { error: 'controls_unavailable' });
    if (body.context !== context() || body.profileKey !== activeKey) return json(request, 409, { error: 'stale_context' });
    controlBusy = true;
    var result = { saved: false }, code = 200;
    return serialized(async function () {
      var token = generation, s = await snapshot();
      if (!alive(token) || body.context !== context() || body.profileKey !== activeKey || s.key !== activeKey || s.hash !== activeHash) {
        code = 409; result = { error: 'stale_context' }; return;
      }
      if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
      var m = record(s), manual = body.mode === 'manual' ? Math.round(body.value * 1000) / 1000 : undefined;
      if (manual !== undefined) {
        // A Manual choice may still not overwrite a value the machine changed outside this plugin.
        if (!await check(s, token, { key: activeKey, serial: s.serial, hash: s.hash })) return;
        if (ownedManual(m, s) === manual) {
          // Choosing the same saved value again is still an explicit application: the guarded activation decides
          // whether the machine already matches (no write) or must receive the stored value once. Only the hash
          // namespace has a storage-only (staged) choice, and it becomes applicable only here, never by a restart or a
          // profile event.
          if (validHash(s.hash) && activeBinding(m, s.hash) === undefined) { m.bindings[s.hash].staged = false; await save(); }
          await activate(token);
          code = pending ? 202 : 200; result = { saved: true, profile: s.title, mode: body.mode, waiting: code === 202 }; return;
        }
      } else {
        // Starting Automatic is the operator's fresh choice to use the live reading, so queued workflow checks are
        // settled first and the starting value is read again; nothing is recalled and nothing is sent.
        await settleWorkflow();
        s = await snapshot();
        if (!alive(token) || body.context !== context() || s.key !== activeKey || s.hash !== activeHash ||
            s.serial !== (target ? target.serial : '')) {
          code = 409; result = { error: 'stale_context' }; return;
        }
        if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
        m = record(s);
      }
      // Only shots newer than this explicit mode change may teach Auto again.
      var previousWater = m.highWater;
      await fenceHistory(m);
      if (!alive(token) || body.context !== context() || s.key !== activeKey || s.hash !== activeHash) {
        m.highWater = previousWater; code = 409; result = { error: 'stale_context' }; return;
      }
      generation++; token = generation; pending = null;
      var at = new Date().toISOString(), legacy = legacySourceFor(m, s);
      if (manual === undefined) {
        // Rebase only this profile's automatic record and the expected machine value to the live multiplier. An older
        // automatic value, the machine baseline and the remembered Manual value are never used as the starting point;
        // the remembered Manual value is kept for an explicit later choice.
        if (validHash(s.hash)) delete m.bindings[s.hash];
        // The old title namespace keeps its own rule: Automatic clears the active override only.
        else delete m.overrides[manualKey(s.title)];
        if (legacy) m.legacyResolved[legacy.key] = { hash: s.hash, mode: 'auto', at: at };
        autoStart(m, s, legacy ? legacy.key : null);
        // Reuse the existing monotonic exclusion fence: a shot recorded before this explicit start must not teach it,
        // even when the history was empty and the latest history entry is older than that delayed shot.
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
      } else {
        storeManual(m, s, manual, at);
        if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', source: legacy ? legacy.key : null, at: at };
        if (legacy) m.legacyResolved[legacy.key] = { hash: s.hash, mode: 'manual', value: manual, at: at };
      }
      await save();
      if (manual === undefined) {
        // The stored acknowledgement proves the write, not the reading it was based on: a value, profile, machine or
        // control change that lands in the acknowledgement window is never reported as a successful start. The
        // acknowledged record is left exactly as written (there is no atomic rollback); a reload rebases a machine
        // that moved on, and an explicit retry reads the live value again.
        var after = null, unconfirmed = null;
        if (alive(token)) {
          try { after = await snapshot(); } catch (error) { if (!error.cancelledRead) throw error; }
        }
        // The controller can be unloaded, or the workflow can move on and back, while that read is in flight: the
        // reading alone never proves the live value it returns is still this operator's explicit Automatic choice.
        if (!after || !alive(token) || after.key !== activeKey || after.key !== s.key || after.hash !== s.hash) unconfirmed = 'stale_context';
        else if (!after.safe) unconfirmed = 'machine_busy';
        else if (after.value !== s.value) unconfirmed = 'stale_context';
        if (unconfirmed) {
          code = 409; result = { error: unconfirmed };
          note('auto_start_not_confirmed', { profile: s.title, profileKey: s.key, value: s.value,
            observed: after ? after.value : null, state: after ? after.state : null, error: unconfirmed, calibrationCommandSent: false });
          return;
        }
        note('auto_started_from_current', { profile: s.title, profileKey: s.key, value: s.value, calibrationCommandSent: false });
        result = { saved: true, profile: s.title, mode: 'auto', value: s.value, calibrationCommandSent: false };
        return;
      }
      note('profile_mode_saved', { profile: s.title, profileKey: s.key, mode: body.mode, multiplier: manual });
      if (alive(token) && activeKey === s.key) await activate(token);
      code = pending || activeKey !== s.key ? 202 : 200;
      result = { saved: true, profile: s.title, mode: body.mode, waiting: code === 202 };
    }).then(function () {
      if (!held && code === 200 && !result.saved) { code = 409; result = { error: 'stale_context' }; }
      return json(request, held ? 503 : code, held ? { error: held, uncertain: true } : result);
    })
      .finally(function () { controlBusy = false; ui.changed(); });
  }
  // A machine that could not be identified, or whose inventory is unclear, is retried by the explicit Check again
  // request exactly like an exhausted connection read.
  function retryable(reason) {
    return String(reason).indexOf('read_failed:') === 0 ||
      ['machine_inventory_unavailable', 'machine_inventory_invalid', 'machine_connection_uncertain', 'no_current_machine',
        'ambiguous_current_machine', 'invalid_machine_identity', 'unsupported_machine', 'machine_changed'].indexOf(reason) >= 0;
  }
  function canRetryRead() {
    return enabled && !stopped && hydrated && (retryable(held) ||
      ['enable_only_while_idle', 'startup_context_changed', 'profile_identity_unavailable', 'profile_name_unavailable'].indexOf(held) >= 0) &&
      db.pending === null && !waiting && !controlBusy && !recovering && !workflowCheck;
  }
  function canReviewCurrent() {
    return enabled && !stopped && hydrated && db.pending === null &&
      ['external_change_detected', 'calibration_value_review_required'].indexOf(held) >= 0;
  }
  function resumeRequest(request, body) {
    var accept = body.action === 'accept_current', reviewed = recovery;
    if (accept && (body.confirmCurrent !== true || !grid(body.value))) return json(request, 400, { error: 'explicit_current_value_confirmation_required' });
    // A retained or unrecognizable reload attempt owns the pause until it is finished explicitly: a resume that has no
    // intent of its own must never replace its audit.
    if (retainedAudit()) return json(request, 409, { error: 'invalid_recovery_audit', field: 'audit' });
    if ((accept ? !canReviewCurrent() : !canRetryRead()) || controlBusy || waiting || recovering || workflowCheck) {
      return json(request, 409, { error: 'recovery_unavailable' });
    }
    if (accept ? !reviewed || !reviewed.available || reviewed.action !== 'accept_current' || body.context !== reviewContext() ||
        body.context !== reviewed.context || body.profileKey !== reviewed.profileKey || body.value !== reviewed.value
      : body.context !== context() || body.profileKey !== activeKey) return json(request, 409, { error: 'stale_context' });
    var token = generation, paused = held, selected = activeKey, code = 409, result = { error: 'recovery_context_changed' };
    controlBusy = true;
    return serialized(async function () {
      try {
        await settleWorkflow();
        var s = await snapshot();
        function matches(seen) {
          var m = record(seen), mode = m && ownedManual(m, seen) !== undefined ? 'manual' : 'auto';
          return enabled && !stopped && hydrated && generation === token && held === paused && db.pending === null &&
            seen.safe && seen.serial === (target ? target.serial : '') && seen.key === s.key && seen.hash === s.hash && seen.value === s.value &&
            (selected === null || activeKey === selected && seen.key === selected) &&
            (!accept || body.context === reviewContext() && seen.value === reviewed.value && mode === reviewed.mode);
        }
        if (!matches(s)) return;
        var current = record(s), manual = current && ownedManual(current, s);
        if (!accept && current && (current.expected !== s.value || manual !== undefined && manual !== s.value)) {
          syncProfile(s); hold('calibration_value_review_required');
          result = { error: 'calibration_value_review_required' }; return;
        }
        var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
        if (!m) m = prepared.machines['s:' + s.serial] = machineRecord(s);
        await fenceHistory(m);
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
        if (!matches(await snapshot())) return;
        if (accept) {
          prepared.lastRecovery = { authority: 'operator_accepted_current', serial: s.serial, profileKey: s.key, profileHash: validHash(s.hash) ? s.hash : undefined,
            mode: reviewed.mode, value: s.value, previousExpected: m.expected, calibrationCommandSent: false, at: new Date().toISOString() };
          m.expected = s.value;
          var at = new Date().toISOString(), acceptedLegacy = legacySourceFor(m, s);
          if (reviewed.mode === 'manual') {
            storeManual(m, s, s.value, at);
            if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
          } else {
            if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', at: at };
            m.programs[s.key] = { target: s.value, applied: s.value };
          }
          if (acceptedLegacy) m.legacyResolved[acceptedLegacy.key] = { hash: s.hash, mode: reviewed.mode, at: at };
        }
        // The snapshot that ends this pause carries every shot reported as skipped, and each added write is followed
        // by another observation, so a change during that acknowledgement is never resumed over. A write that cannot
        // be acknowledged restores the paused state instead of resuming into one that could learn from a skipped shot.
        mergeSkipped(prepared);
        var written = false; // an acknowledged snapshot that ends the pause already exists
        try {
          await save(prepared); written = true;
          for (;;) {
            if (mergeSkipped(prepared) > 0) { await save(prepared); continue; }
            var after = await snapshot();
            if (!matches(after)) {
              if (!stopped && generation === token && after.key === s.key && after.value !== s.value) hold('calibration_value_review_required');
              db = prepared; // the acknowledged record is left exactly as written, as before
              return;
            }
            if (mergeSkipped(prepared, true) === 0) break;
          }
        } catch (error) {
          // An exclusion write that cannot be acknowledged restores the paused state; the pause-ending write itself is
          // left as the host acknowledged it, and it already carries the same exclusions.
          if (written) { try { await save(db); } catch (restore) { /* the failing storage refuses the revert too */ } }
          throw error;
        }
        db = prepared;
        pending = null; recovery = null; activeKey = s.key; activeTitle = s.title; activeHash = s.hash; ready = true; generation++;
        // A retry after a host upgrade still fails closed when the hash is not reported: that alone is unresolvable.
        var issue = identityIssue({ serial: s.serial, hash: s.hash, key: s.key, title: s.title });
        if (issue && !issue.available) { holdIdentity(issue); }
        else { skippedShots.ids = []; held = null; }
        note(accept ? 'recovered_' + reviewed.mode : 'reads_resumed', { profile: s.title, value: s.value,
          profileHash: s.hash, identity: issue ? issue.reason : null, calibrationCommandSent: false });
        code = 200; result = { saved: true, profile: s.title, mode: accept ? reviewed.mode : manual === undefined ? 'auto' : 'manual',
          value: s.value, calibrationCommandSent: false };
        if (issue && !issue.available) result.identity = issue.reason;
      } catch (error) {
        if (!error.cancelledRead) { code = 503; result = { error: String(error.message || error), uncertain: true }; }
        throw error;
      }
    }).then(function () { return json(request, code, result); })
      .finally(function () { controlBusy = false; ui.changed(); });
  }
  // `lastRecovery` is one of: absent, positively recognized history, or a retained attempt. Only absent and recognized
  // history may be ignored: a non-null record that does not read back as a shape this plugin writes is an attempt whose
  // discriminator was damaged, so it fails closed instead of looking absent. Recognition is a closed list of the shapes
  // this plugin actually writes -- no status other than the ones handled here, and none of the reload-only markers
  // (`intent`, `previous`, `attempts`, `firstAt`, `command`, `cutoff`) that only a prepared attempt carries -- never a
  // guess from one surviving field, because legitimate legacy Manual history carries `previousIntent` too.
  function retainedAudit() {
    var audit = db.lastRecovery;
    if (audit === null || audit === undefined || audit.status === 'completed') return null;
    if (audit.status === 'prepared' || audit.authority === 'operator_confirmed_reload_current') return audit;
    // A value that is not even a record cannot be read back as a shape: it is an unknown attempt, and the persisted
    // value is left exactly as it is (the sentinel is never written).
    if (typeof audit !== 'object' || Array.isArray(audit)) return { unknown: true };
    if (audit.status === undefined && !('intent' in audit) && !('previous' in audit) && !('attempts' in audit) &&
        !('firstAt' in audit) && !('command' in audit) && !('cutoff' in audit)) {
      if (audit.authority === 'operator_confirmed_manual' && typeof audit.serial === 'string' &&
          typeof audit.profileKey === 'string' && grid(audit.value)) return null;
      if (audit.authority === 'operator_accepted_current' && typeof audit.serial === 'string' &&
          typeof audit.profileKey === 'string' && grid(audit.value) && grid(audit.previousExpected) &&
          (audit.mode === 'auto' || audit.mode === 'manual')) return null;
    }
    return audit;
  }
  async function reviewRecovery(request) {
    recovery = null;
    if (enabled && !stopped && hydrated && held && (db.pending || canReviewCurrent())) {
      try {
        await settleWorkflow();
        var s = await snapshot(true);
        if (!s) throw new Error('machine_sleeping');
        syncProfile(s);
        var intent = db.pending, m = record(s), manual = m ? ownedManual(m, s) : undefined;
        var mode = manual === undefined ? 'auto' : 'manual';
        // A differing read-back is no longer a blocking reason: the explicit reload request accepts it.
        // Neither is a profile that changed during verification: the review moves to the profile that is active
        // now so the operator can explicitly keep the value there. The paused intent is never cleared by that
        // match, and the legacy action-omitted recovery still only matches its own profile.
        var reason = intent && !validIntent(intent) || !m ? 'invalid_saved_state'
          : recovering || controlBusy || waiting ? 'recovery_busy'
          : intent && (intent.serial !== s.serial || (intent.model && intent.model !== s.model)) ? 'wrong_machine'
          : !s.safe ? 'machine_busy' : null;
        // A prepared reload cannot be finished under another profile: the review says so and names the profile the
        // operator has to select, instead of offering a request that must fail closed.
        var bound = retainedAudit();
        if (!reason && bound && (bound.profileKey !== s.key || bound.profileTitle !== s.title ||
            (bound.profileHash !== undefined && bound.profileHash !== s.hash))) reason = 'prepared_profile_mismatch';
        // The machine is bound the same way: a prepared attempt always names the DE1 it was prepared on, so a record
        // that names another one, or none at all, is that attempt with a damaged binding and is not reviewed here.
        if (!reason && bound && auditSerial(bound) !== s.serial) reason = 'invalid_recovery_audit';
        // A review is mode-bound: a profile mode change ends the earlier confirmation, even when nothing
        // else in the observed machine state moved and even if the change came from a partial recovery.
        if (consentedMode !== null && consentedMode !== mode) consentEpoch++;
        consentedMode = mode;
        recovery = { available: !reason, reason: reason, action: intent ? 'reload_current' : 'accept_current', context: reviewContext(), profileKey: s.key, profileTitle: s.title,
          profileHash: s.hash, serial: s.serial, model: s.model, value: s.value, command: intent ? intent.command : null, intent: intent ? intentId(intent) : null,
          mode: mode, profileChanged: !!intent && (intent.key !== s.key || intent.hash !== undefined && intent.hash !== s.hash), intentProfileKey: intent ? intent.key : null,
          requiresSettledConfirmation: !!intent,
          preparedProfileKey: bound ? bound.profileKey : null, preparedProfileTitle: bound ? bound.profileTitle : null };
      } catch (error) {
        var code = String(error.message || error); consentEpoch++; ui.changed(code);
        recovery = { available: false, reason: code };
      }
    }
    return json(request, 200, ui.model());
  }
  function recoverRequest(request) {
    if (request.method !== 'POST') return json(request, 405, { error: 'post_required' });
    var body;
    try { body = typeof request.body === 'string' ? JSON.parse(request.body) : request.body; } catch (error) { return json(request, 400, { error: 'invalid_request' }); }
    if (body && ['retry_read', 'accept_current'].indexOf(body.action) >= 0) return resumeRequest(request, body);
    if (!body || body.confirmSettled !== true || !grid(body.value)) return json(request, 400, { error: 'explicit_recovery_confirmation_required' });
    // Only an explicit discriminator may accept a read-back that differs from the paused command.
    var reload = body.action === 'reload_current';
    if (body.action !== undefined && !reload) return json(request, 400, { error: 'unsupported_recovery_action' });
    if (!enabled || stopped || !hydrated || !held || !validIntent(db.pending) || !recovery || !recovery.available ||
        controlBusy || recovering || waiting || workflowCheck) return json(request, 409, { error: 'recovery_unavailable' });
    if (body.context !== reviewContext() || body.context !== recovery.context || body.profileKey !== recovery.profileKey || body.value !== recovery.value) return json(request, 409, { error: 'stale_context' });
    var reviewed = recovery;
    controlBusy = true; recovering = true;
    var code = 200, result = { saved: false };
    return serialized(async function () {
      var originalIntent = db.pending, token = generation, intent = intentId(originalIntent);
      function matches(s) {
        // The old matching-only authority requires the read-back to equal the paused command on the profile AND the exact
        // content version that owns the intent: a profile-level target edit keeps the automatic key, so the key alone is
        // not that identity. An intent that never recorded a hash (a genuinely legacy one) keeps its own authority. The
        // explicit reload accepts the reviewed profile that is active now, whatever it is: the paused intent is only
        // audited there, never replayed or attributed to it.
        return !stopped && enabled && generation === token && body.context === reviewContext() && s.safe && s.serial === originalIntent.serial &&
          (!originalIntent.model || s.model === originalIntent.model) && s.key === body.profileKey && s.key === reviewed.profileKey &&
          (reload || s.key === originalIntent.key) && (reload || !validHash(originalIntent.hash) || s.hash === originalIntent.hash) &&
          s.value === body.value && (reload || s.value === originalIntent.command);
      }
      await settleWorkflow();
      var s = await snapshot();
      if (!matches(s)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      var current = record(s), manualNow = current ? ownedManual(current, s) : undefined;
      var mode = manualNow === undefined ? 'auto' : 'manual';
      if (reload && mode !== reviewed.mode) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      if (!reload) mode = 'manual';
      // A retained reload attempt is recognized the same way in the review and here, and it is validated in full for
      // every request: the profile it was prepared for, a readable reload authority and status, the same intent and its
      // provenance. A damaged discriminator never hides the attempt, and identity never decides whether validation
      // applies. Only a genuinely completed reload is history.
      var prior = retainedAudit(), attemptProblem = !prior ? null
        : prior.profileKey !== s.key || prior.profileTitle !== s.title ? 'profile'
        // A prepared attempt is bound to the exact content version it audited, not only the automatic key: a
        // temperature or profile-target edit keeps {title,version,steps} while changing the host hash. Audits written
        // before this field existed have no hash and keep the PR9 compatibility they were prepared under.
        : prior.profileHash !== undefined && prior.profileHash !== s.hash ? 'profileHash'
        // The machine binding is validated here too, never only from the review: a record whose envelope no longer
        // names this DE1 is a damaged attempt, so it is rejected instead of being rewritten with this machine.
        : auditSerial(prior) !== s.serial ? 'serial'
        : prior.authority !== 'operator_confirmed_reload_current' ? 'authority'
        : prior.status !== 'prepared' ? 'status'
        : !reload ? 'action'
        : prior.intent !== intent ? 'intent'
        : auditProblem(prior, originalIntent);
      if (attemptProblem) {
        code = 409;
        result = attemptProblem === 'action' ? { error: 'prepared_recovery_requires_reload' }
          : { error: 'invalid_recovery_audit', field: attemptProblem };
        return;
      }
      var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
      // Audit the selected profile state this reload replaces, not only the old intent.
      var previous = !reload ? null : prior ? prior.previous : { expected: m.expected, baseline: m.baseline,
        program: m.programs[s.key] === undefined ? null : JSON.parse(JSON.stringify(m.programs[s.key])),
        override: ownedManual(m, s) === undefined ? null : ownedManual(m, s) };
      await fenceHistory(m);
      // Keep an earlier cutoff: a rewound host clock must not widen the pre-recovery shot exclusion.
      var cutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now()), at = new Date().toISOString();
      var final = await snapshot();
      if (!matches(final)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      // The operator accepts ONLY the freshly read value; the old command is never treated as verified.
      m.expected = s.value;
      var recoveredLegacy = legacySourceFor(m, s);
      if (reload) {
        // Delayed pre-recovery shots must not teach Auto, even when history is otherwise empty.
        m.recoveryCutoff = cutoff;
        if (mode === 'manual') {
          storeManual(m, s, s.value, at);
          if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
        } else {
          if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', at: at };
          m.programs[s.key] = { target: s.value, applied: s.value };
        }
      } else {
        storeManual(m, s, s.value, at);
        if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
      }
      if (recoveredLegacy) m.legacyResolved[recoveredLegacy.key] = mode === 'manual'
        ? { hash: s.hash, mode: mode, value: s.value, at: at } : { hash: s.hash, mode: mode, at: at };
      prepared.lastRecovery = reload ? { previousIntent: prior ? prior.previousIntent : JSON.parse(JSON.stringify(originalIntent)),
        authority: 'operator_confirmed_reload_current', status: 'prepared', intent: intent, attempts: prior ? prior.attempts + 1 : 1,
        firstAt: prior ? prior.firstAt : at,
        mode: mode, serial: s.serial, profileKey: s.key, profileTitle: s.title, profileHash: validHash(s.hash) ? s.hash : undefined, value: s.value, command: originalIntent.command,
        previous: previous, cutoff: cutoff, confirmedSettled: true, calibrationCommandSent: false, at: at }
        : { previousIntent: JSON.parse(JSON.stringify(originalIntent)), authority: 'operator_confirmed_manual',
          serial: s.serial, profileKey: s.key, value: s.value, confirmedSettled: true, at: at };
      // Keep the old intent durable until preparation and another context check acknowledge safely.
      await save(prepared); db = prepared;
      final = await snapshot();
      if (!matches(final)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      // The snapshot that ends the pause carries every shot reported as skipped so far, and every added write is
      // followed by another observation: a workflow, value, state, enable or context change that lands while an
      // exclusion write is being acknowledged is never resumed over. The loop leaves with the pause still durable and
      // the last exclusion acknowledged, and the resume below happens in that same synchronous step (a mode change
      // cannot happen while the pause owns the serialized chain). If a write cannot be acknowledged, the retained
      // intent is restored instead of resuming into a state that could learn from a skipped shot.
      var completed = null, ending = false, acknowledged = false; // the pause-ending snapshot is a write that may already have landed
      try {
        for (;;) {
          if (mergeSkipped(prepared) > 0) { ending = false; await save(prepared); continue; }
          completed = JSON.parse(JSON.stringify(prepared)); completed.pending = null;
          // A finished reload is not a pending attempt: a later pause can never inherit its snapshot.
          if (completed.lastRecovery) completed.lastRecovery.status = 'completed';
          mergeSkipped(completed);
          ending = true; acknowledged = false;
          await save(completed);
          acknowledged = true; // the pause-ending write is durable; only the read below can still fail
          var after = await snapshot();
          acknowledged = false;
          if (!matches(after)) {
            await save(prepared); db = prepared;
            code = 409; result = { error: 'recovery_context_changed' }; return;
          }
          if (mergeSkipped(completed, true) === 0) break;
        }
      } catch (error) {
        // A failed exclusion write restores the retained intent; a failed pause-ending write is left exactly as the
        // host acknowledged it, because it already carries the same exclusions. Once that write is acknowledged, the
        // read that follows is a separate failure: the prepared record and its retained intent are restored, so an
        // unreadable machine never leaves a completed reload as the durable state.
        if (!ending || acknowledged) { try { db = prepared; await save(prepared); } catch (restore) { /* the failing storage refuses the revert too */ } }
        throw error;
      }
      db = completed;
      pending = null; recovery = null; activeKey = s.key; activeTitle = s.title; activeHash = s.hash;
      skippedShots.ids = [];
      ready = true; held = null; generation++;
      note(reload ? 'recovered_' + mode : 'recovered_manual', { profile: s.title, value: s.value, mode: mode,
        command: originalIntent.command, calibrationCommandSent: false });
      result = { saved: true, profile: s.title, mode: mode, value: s.value, command: originalIntent.command, calibrationCommandSent: false };
    }).then(function () { return json(request, code === 200 && held ? 503 : code, code === 200 && held ? { error: held, uncertain: true } : result); })
      .finally(function () { controlBusy = false; recovering = false; ui.changed(); });
  }
  // The saved record itself is not trustworthy after a failed or unconfirmed storage write or an unreadable state, so a
  // storage-only choice is never rewritten from that memory. An unrelated pause (for example an outside value change)
  // still leaves the optional panel usable, and a storage-only choice never clears that pause.
  function storageUncertain(reason) {
    return String(reason || '').indexOf('storage_') === 0 || reason === 'invalid_saved_state';
  }
  // The only identity action left is the optional, explicit rebinding of one legacy title-keyed source to the exact
  // content version shown now. It is storage-only: it never sends a calibration command, never applies that value by
  // title, and never rewrites or deletes the legacy entries themselves. Routed through the already-declared `mode`
  // endpoint so the installable manifest is unchanged.
  function bindingRequest(request, body) {
    if (!body || ['manual', 'auto'].indexOf(body.mode) < 0) return json(request, 400, { error: 'unsupported_identity_action' });
    var issue = identityView();
    if (!issue || !issue.available || typeof issue.source !== 'string') return json(request, 409, { error: 'identity_unavailable' });
    if (!enabled || stopped || !hydrated || storageUncertain(held) || db.pending !== null || controlBusy || waiting || recovering || workflowCheck) {
      return json(request, 409, { error: 'identity_unavailable' });
    }
    if (body.context !== identityContext() || body.profileKey !== activeKey || body.profileHash !== activeHash ||
        body.source !== issue.source) return json(request, 409, { error: 'stale_context' });
    if (body.mode === 'manual' && !grid(body.value)) return json(request, 400, { error: 'invalid_mode_or_multiplier' });
    // A source rebinding keeps only that source's own value: another entry's value is never guessed or transferred.
    if (body.mode === 'manual' && Math.round(body.value * 1000) / 1000 !== issue.value) {
      return json(request, 409, { error: 'source_value_mismatch' });
    }
    var code = 409, result = { error: 'stale_context' }, token = generation;
    controlBusy = true;
    return serialized(async function () {
      // Admission only sees the pause and the durable intent of the moment it ran. The serialized chain can hand this
      // request a predecessor that has since paused the plugin with an unknown storage outcome, or retained a command
      // intent, and neither is visible here: this process's memory may no longer describe the stored record, and a
      // retained command already owns the machine. Both are rechecked before any work, before every write and on the
      // confirmation read, so a storage-only choice is never saved over an unknown store or a retained command.
      function available() {
        return enabled && !stopped && hydrated && generation === token && db.pending === null && !storageUncertain(held);
      }
      function unavailable() { code = 409; result = { error: 'identity_unavailable' }; }
      // The review, its generation, the exact content version and the machine identity must all still be the ones the
      // operator saw. The legacy source must still be unresolved unless this exact resolution already landed.
      function reviewed(seen) {
        return available() && !!seen && seen.serial === targetSerial() &&
          seen.hash === body.profileHash && seen.key === body.profileKey;
      }
      if (!available()) { unavailable(); return; }
      function unresolved(seen) {
        var fresh = identityIssue(seen);
        return !!fresh && fresh.available && fresh.reason === issue.reason && fresh.source === issue.source &&
          fresh.value === issue.value && fresh.hash === issue.hash;
      }
      var s = await snapshot(), mode = body.mode;
      var value = mode === 'manual' ? Math.round(body.value * 1000) / 1000 : null;
      var m = record(s);
      var storedEntry = m && m.identityResolved ? m.identityResolved[s.hash] : undefined;
      var storedBinding = m && m.bindings ? m.bindings[s.hash] : undefined;
      var storedLegacy = m && m.legacyResolved ? m.legacyResolved[issue.source] : undefined;
      // A resolution whose acknowledgement landed before its confirmation read failed is reported once, without a
      // second write, but only for exactly this reviewed source, mode and value.
      var already = !!storedEntry && storedEntry.mode === mode && storedEntry.source === issue.source &&
        !!storedLegacy && storedLegacy.hash === s.hash && storedLegacy.mode === mode &&
        (mode !== 'manual' || (!!storedBinding && storedBinding.value === value && storedBinding.staged === true));
      if (!reviewed(s) || (!already && !unresolved(s))) return;
      var prepared = JSON.parse(JSON.stringify(db));
      if (!already) {
        // Named for what it is: the module-level `target` is the discovered machine, not this saved record.
        var machine = prepared.machines['s:' + s.serial];
        if (!machine) return;
        // Automatic starts from the machine reading now; a shot recorded before that point must not teach it.
        if (mode === 'auto') {
          await fenceHistory(machine);
          var settled = await snapshot();
          if (!reviewed(settled) || settled.value !== s.value) return;
        }
        var at = new Date().toISOString();
        machine.identityResolved[s.hash] = { mode: mode, source: issue.source, at: at };
        machine.legacyResolved[issue.source] = mode === 'manual'
          ? { hash: s.hash, mode: mode, value: value, at: at } : { hash: s.hash, mode: mode, at: at };
        if (mode === 'manual') {
          // Staged: kept for this exact content version on this machine, but not authorized to send until the operator
          // separately selects Manual. A restart or a profile event must not apply it, and it is never silently Auto.
          machine.bindings[s.hash] = { value: value, title: s.title, at: at, staged: true };
          machine.remembered[s.hash] = { value: value, title: s.title, at: at };
        } else {
          // Automatic never keeps a Manual authorization for this version; the remembered Manual value stays.
          delete machine.bindings[s.hash];
          autoStart(machine, s, issue.source);
          // An explicit start fences the shots recorded before it; discovering a hash automatically does not.
          machine.recoveryCutoff = Math.max(typeof machine.recoveryCutoff === 'number' ? machine.recoveryCutoff : -Infinity, Date.now());
        }
      }
      // This is a pause-ending acknowledged write: it carries every shot reported as skipped during the pause, and a
      // skip that arrives inside an acknowledgement or the confirming read is written before success is reported. A
      // write that cannot be acknowledged reports no success and clears nothing; the acknowledged snapshot keeps the
      // exclusions it already carries.
      try {
        if (!already) {
          if (!available()) { unavailable(); return; }
          await save(prepared); db = prepared;
        }
        for (;;) {
          if (mergeSkipped(prepared) > 0) {
            if (!available()) { unavailable(); return; }
            await save(prepared); db = prepared; continue;
          }
          var after = await snapshot();
          if (!reviewed(after) || after.value !== s.value) {
            code = 409; result = { error: 'stale_context' };
            note('profile_identity_not_confirmed', { profile: s.title, profileHash: s.hash, mode: mode,
              observedHash: after ? after.hash : null, observedValue: after ? after.value : null, calibrationCommandSent: false });
            // The content version changed inside the acknowledgement window without a workflow event: the active
            // profile must be the one the host reports now, so the panel names the exact hash and context it reviews.
            // A workflow event that moved on already advanced the generation, and this request then touches nothing.
            if (after && generation === token && (after.key !== activeKey || after.hash !== activeHash)) syncProfile(after);
            return;
          }
          if (mergeSkipped(prepared, true) === 0) break;
        }
      } catch (error) {
        // Every failure here leaves the durable outcome unknown: host.storage returns void, so neither a synchronous
        // refusal (the host may have enqueued or stored the choice before it threw) nor a lost acknowledgement nor a
        // confirming read that fails afterwards proves the choice was not persisted. The shared pause path therefore
        // keeps calibration closed over the operator's unknown choice: no shot is learned from or applied, no later
        // write uses the possibly stale saved record, a late acknowledgement resumes nothing, Check again offers no
        // resume, and only a restart re-reads whatever the host actually stored.
        if (error.cancelledRead) return;
        code = 503; result = { error: String(error.message || error), uncertain: true };
        throw error;
      }
      generation++;
      note('profile_identity_resolved', { profile: s.title, profileHash: s.hash, mode: mode, value: value, calibrationCommandSent: false });
      code = 200; result = { saved: true, resolved: true, profile: s.title, profileHash: s.hash, mode: mode, value: value, calibrationCommandSent: false };
    }).catch(function (error) {
      if (!error.cancelledRead) { code = 503; result = { error: String(error.message || error), uncertain: true }; }
    }).then(function () { return json(request, code, result); })
      .finally(function () { controlBusy = false; ui.changed(); });
  }
  function status() {
      // The detected DE1 is reported as an identity, never as a write authority; Manual ownership is per machine and
      // per identity namespace: the exact host content hash, or the exact profile name on a host that omits it.
      var m = target ? db.machines['s:' + target.serial] : null;
      var present = { hash: activeHash, title: activeTitle };
      var manual = m && activeTitle ? ownedManual(m, present) : undefined;
      var memory = m && activeTitle ? rememberedManual(m, present) : undefined;
      var identity = identityView();
      var owner = null;
      if (manual !== undefined) owner = { hash: activeHash, title: activeTitle, value: manual, machine: target.serial, remembered: false,
        awaitingApply: validHash(activeHash) && activeBinding(m, activeHash) === undefined };
      else if (memory !== undefined) owner = { hash: activeHash, title: activeTitle, value: memory, machine: target.serial, remembered: true };
      else if (identity && typeof identity.value === 'number') owner = { hash: identity.source || identity.hash, title: identity.title,
        value: identity.value, machine: target.serial, remembered: false, unresolved: true };
      var legacy = null;
      if (m && activeTitle && validHash(activeHash)) {
        var source = manualKey(activeTitle), active = m.overrides && grid(m.overrides[source]) ? m.overrides[source] : undefined;
        var kept = m.manual && grid(m.manual[source]) ? m.manual[source] : undefined;
        if (active !== undefined || kept !== undefined) legacy = { source: source, active: active === undefined ? null : active,
          remembered: kept === undefined ? null : kept, resolved: !!(m.legacyResolved && m.legacyResolved[source]) };
      }
      var unavailable = !!identity && identity.available === false;
    return { plugin: { id: ID, version: VERSION }, enabled: enabled, ready: ready, stopped: stopped,
      canSetMode: canSetMode(), canRetryRead: canRetryRead(), context: context(),
      profile: activeKey ? { key: activeKey, hash: unavailable ? null : activeHash, title: activeTitle,
        mode: unavailable ? 'unresolved' : manual === undefined ? 'auto' : 'manual',
        compatibility: !unavailable && !validHash(activeHash) ? 'name' : null,
        manualValue: manual === undefined ? null : manual, rememberedManual: memory === undefined ? null : memory,
        awaitingApply: manual !== undefined && validHash(activeHash) && activeBinding(m, activeHash) === undefined,
        owner: owner, legacy: legacy } : null,
      identity: identity,
      calibrationWritesAllowed: enabled && ready && !stopped && !held,
      target: target ? { model: target.model, serial: target.serial } : null,
      fitMethod: 'fixed_zero_lag_v2', gain: 1, perShotCap: null, bounds: [0.35, 2], deadband: 0.01,
      queuedWriteProtection: 'best_effort_only', persistentManualOverride: true,
      held: held, startup: startup ? { reason: startup.reason, attempts: startup.attempts, automatic: true,
        at: startup.at } : null, pending: pending, unresolvedIntent: db.pending, recovery: recovery,
      verificationFailure: db.pending && db.pending.verification || null, machines: db.machines, decisions: decisions,
      shotsSkippedWhilePaused: { active: !!(held || startup), count: skippedShots.count,
        lastShotId: skippedShots.lastShotId, lastAt: skippedShots.lastAt } };
  }
  function stop() {
    ui.stop();
    stopped = true; ready = false; generation++; pending = null;
    clearTimeout(startupTimer); startupTimer = null; clearTimeout(startupTrailing); startupTrailing = null;
    startup = null; startupBusy = false; startupDirty = false; startupWaiter = null;
    readStops.slice().forEach(function (cancel) { cancel(); });
    if (waiting) { clearTimeout(waiting.timer); var reject = waiting.reject; waiting = null; reject(new Error('unloaded')); }
  }
  return {
    id: ID, version: VERSION,
    onLoad: function (settings) {
      stopped = false; enabled = !!settings && settings.Enabled === true;
      // No settings value selects, blocks or authorizes a machine: the connected DE1 is discovered read-only.
      try { host.storage({ type: 'read', key: STORAGE_KEY, namespace: ID }); }
      catch (error) { hold('storage_read_failed'); }
    },
    onUnload: stop,
    onEvent: function (event) {
      if (!event || stopped) return;
      var state = event.name === 'stateUpdate' && event.payload && event.payload.state && event.payload.state.state;
      var woke = state === 'idle' && sleeping;
      if (state === 'sleeping') sleeping = true;
      else if (state === 'idle') sleeping = false;
      if (event.name === 'storageWrite') {
        if (waiting && event.payload && event.payload.writeToken === waiting.token) {
          clearTimeout(waiting.timer); var resolve = waiting.resolve; waiting = null; resolve();
        }
        return;
      }
      if (event.name === 'storageRead' && event.payload && event.payload.key === STORAGE_KEY && !hydrated) {
        hydrated = true;
        // The initial arming pass is startup work like any other: a host workflow event that arrives inside it is admitted
        // by the same coalesced startup gate (below) instead of starting its own workflow read.
        startupBusy = true;
        return serialized(async function () {
          db = event.payload.value == null ? empty() : validate(event.payload.value);
          await arm();
        }).then(function () { startupBusy = false; });
      }
      if (event.name === 'shutdown') { stop(); return; }
      // A workflow event before this instance is ready is the same event-driven recheck as a machine event: the startup
      // pass reads the workflow itself, so routing it through the throttled startup check keeps a burst from running one
      // standalone workflow read per event or overlapping the serialized startup -- in the initial arming window too,
      // before any deferred-startup state exists. An instance that is already running keeps its own workflow sync.
      if (event.name === 'workflowUpdated' && enabled && hydrated && !stopped) {
        if (!ready) return startupCheck('event');
        return workflowUpdated();
      }
      if (!enabled || !ready || held || startup) {
        // A paused plugin never evaluates, learns from or applies a shot, and says so instead of silently dropping
        // the event. The shot is reported as skipped and its exclusion travels with the snapshot that ends the pause,
        // so after an acknowledged recovery a replay -- in this process or after a restart -- cannot teach Auto from a
        // reported skip. A shot that arrives before this instance is ready is reported for the same reason: the
        // acknowledged startup write carries its id.
        if (enabled && event.name === 'shotStored' && event.payload && event.payload.id != null) {
          var skipped = String(event.payload.id);
          if (skippedShots.ids.indexOf(skipped) < 0) skippedShots.ids.push(skipped);
          skippedShots.count++; skippedShots.lastShotId = skipped; skippedShots.lastAt = new Date().toISOString();
          note('shot_skipped_while_paused', { shotId: skipped, held: held || (startup ? startup.reason : 'startup_incomplete') });
        }
        // A routine state event is the automatic way a deferred startup resumes. It never touches a recovery pause:
        // an explicit unresolved command, outside change or storage uncertainty still needs its own settled review.
        if (!held && startup && event.name === 'stateUpdate') return startupCheck('event');
        return;
      }
      if (event.name === 'shotStored' && event.payload && event.payload.id != null) {
        var id = String(event.payload.id), epoch = generation;
        return serialized(function () { return inspect(id, epoch); });
      }
      if (woke) return observeNow(true);
      if (event.name === 'stateUpdate' && (!state || safe({ state: state })) && !sleeping && pending && !retryQueued && Date.now() - lastRetry >= 500) {
        retryQueued = true; lastRetry = Date.now();
        // An explicit wrapper: serialized work is handed its predecessor's fulfillment value, which is never a reading.
        return serialized(function () { return apply(); }).finally(function () { retryQueued = false; });
      }
      if (event.name === 'stateUpdate') return observeNow();
    },
    __httpRequestHandler: function (request) {
      if (request.endpoint === 'mode') return modeRequest(request);
      if (request.endpoint === 'recover') return recoverRequest(request);
      if (request.endpoint === 'view' && (!request.method || request.method === 'GET') &&
          !(request.query && request.query.cached === 'true') && held && (db.pending || canReviewCurrent())) return reviewRecovery(request);
      var display = ui.handle(request);
      if (display) return display;
      return { requestId: request.requestId, status: request.endpoint === 'status' ? 200 : 404,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(request.endpoint === 'status' ? status() : { error: 'not_found' }) };
    }
  };
}
