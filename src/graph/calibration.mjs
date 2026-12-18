// SPDX-License-Identifier: GPL-3.0-or-later
export function seconds(value) {
  if (typeof value === 'string') {
    if (!value.trim()) return NaN;
    if (!Number.isFinite(Number(value))) return Date.parse(value) / 1000;
    value = Number(value);
  }
  if (!Number.isFinite(value)) return NaN;
  return Math.abs(value) > 1e11 ? value / 1000 : value;
}

function series(measurements, source, field) {
  const values = new Map();
  for (const sample of measurements) {
    const point = sample?.[source];
    const t = seconds(point?.timestamp);
    // Several DE1 frames can contain the very same scale reading.
    if (Number.isFinite(t) && Number.isFinite(point?.[field]) && !values.has(t)) {
      values.set(t, point[field]);
    }
  }
  return [...values].sort((a, b) => a[0] - b[0]);
}

export function validMultiplier(value) {
  return Number.isFinite(value) && value >= 0.35 && value <= 2 &&
    Math.abs(value - Math.round(value * 1000) / 1000) < 1e-9;
}

// Normalize historical values only. Keep the editor's numeric checks strict.
export function recordedMultiplier(machine) {
  const raw = machine?.flowCalibration;
  const value = typeof raw === 'string' && /^\d*\.?\d+$/.test(raw.trim()) ? Number(raw) : raw;
  return validMultiplier(value) ? value : null;
}

export function readShot(record, requestedId) {
  if (!record || String(record.id) !== requestedId) throw Error('The requested shot was not returned.');
  const workflow = record.workflow || {};
  const machine = workflow.machine;
  const recorded = recordedMultiplier(machine);
  const base = recorded ?? 1;
  const baseSource = recorded === null ? 'default' : 'recorded';
  const rows = Array.isArray(record.measurements) ? record.measurements : [];
  const flow = series(rows, 'machine', 'flow');
  const scale = series(rows, 'scale', 'weightFlow');
  if (flow.length < 2 || !flow.some(p => p[1] > 0)) throw Error('This shot has no usable machine flow.');
  if (scale.length < 2 || !scale.some(p => p[1] > 0)) throw Error('This shot has no usable weight flow. Choose a shot recorded with a scale.');
  const start = flow[0][0];
  const duration = flow[flow.length - 1][0] - start;
  if (!Number.isFinite(duration) || duration < 0.001) throw Error('This shot has an invalid time range.');
  // Keep the two original clocks aligned. Clip stale scale readings from outside the shot.
  const relative = points => points.map(([t, v]) => [t - start, v]);
  const weights = relative(scale).filter(([t]) => t >= 0 && t <= duration);
  if (weights.length < 2 || !weights.some(p => p[1] > 0)) throw Error('Scale and machine data do not overlap.');
  return { record, machine, hash: workflow.profileHash, base, baseSource, start, duration, flow: relative(flow), scale: weights };
}

export function preview(flow, base, value) {
  return flow.map(([t, v]) => [t, v * value / base]);
}

function hasIdentity(model, serial) {
  if (typeof model !== 'string' || !model.trim()) return false;
  const id = typeof serial === 'string' || Number.isFinite(serial) ? String(serial).trim() : '';
  return id !== '' && id !== '0';
}

function validHash(hash) {
  return typeof hash === 'string' && /^profile:[0-9a-f]{20}$/.test(hash);
}

// The historical shot supplies the graph. Only AutoCal identifies the write target.
export function identityWarning(shot, view) {
  const { machine, hash } = shot;
  const unknownMachine = machine?.provenanceStatus !== 'captured' || !hasIdentity(machine.model, machine.serialNumber);
  if (unknownMachine && !validHash(hash)) return 'The original machine and profile version are unverified.';
  const warnings = [];
  if (unknownMachine) {
    warnings.push('The original machine is unverified.');
  } else if (!view?.target) {
    warnings.push('The current machine is unverified.');
  } else if (machine.model !== view.target.model || String(machine.serialNumber) !== String(view.target.serial)) {
    warnings.push('This shot is from a different machine.');
  }
  if (!validHash(hash)) warnings.push('The original profile version is unverified.');
  return warnings.join(' ');
}
