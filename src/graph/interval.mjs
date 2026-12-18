// SPDX-License-Identifier: GPL-3.0-or-later
import { seconds } from './calibration.mjs';

// Times are relative to the first plotted machine sample. Keep the two sensor
// clocks separate and tolerate sub-microsecond rounding of Unix timestamps.
const timeEpsilon = 1e-6;
const minimumRange = 2.5;
const rangeStep = 0.5;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function signals(shot) {
  const frames = [], readings = new Map();
  let frame;
  for (const row of shot.record.measurements) {
    const m = row?.machine;
    const s = row?.scale;
    const time = seconds(s?.timestamp);
    if (Number.isFinite(time) && Number.isFinite(s.weightFlow) && !readings.has(time)) {
      readings.set(time, s);
    }
    if (!m) continue;
    const espresso = (m.state?.state ?? m.state) === 'espresso';
    if (!espresso) {
      frame = null;
      continue;
    }
    const t = seconds(m.timestamp) - shot.start;
    // Keep the first machine sample within timestamp rounding tolerance.
    // The independent scale reading has already been collected above.
    const previous = frames.at(-1)?.end ?? -Infinity;
    if (Math.abs(t - previous) <= timeEpsilon) continue;
    if (!Number.isFinite(t) || t < previous || !Number.isInteger(m.profileFrame) ||
        !Number.isFinite(m.pressure) || !Number.isFinite(m.flow)) return null;
    if (!frame || frame.id !== m.profileFrame) {
      frame = { id: m.profileFrame, start: t, points: [] };
      frames.push(frame);
    }
    frame.points.push({ t, flow: m.flow, aux: m.pressure });
    frame.end = t;
  }
  const scale = [];
  for (const [time, s] of readings) {
    const t = time - shot.start;
    if (t >= 0 && t <= shot.duration && Number.isFinite(s.weight)) {
      scale.push({ t, flow: s.weightFlow, aux: s.weight });
    }
  }
  scale.sort((a, b) => a.t - b.t);
  return frames.length && scale.length >= 3 ? { frames, scale } : null;
}

// Integrate flow by trapezoids, interpolating the exact interval boundaries.
// The auxiliary channel is pressure for the DE1 and weight for the scale.
function integrate(points, start, end) {
  if (start < points[0].t - timeEpsilon || end > points.at(-1).t + timeEpsilon) return null;
  let lo = 0, hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t <= start + timeEpsilon) lo = mid;
    else hi = mid;
  }
  let total = 0, min = Infinity, max = -Infinity, first, last;
  let repeatStart = lo, frozen = false;
  for (let i = lo + 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const dt = b.t - a.t;
    if (dt > 0.5 + timeEpsilon) return null;
    const from = Math.max(start, a.t), to = Math.min(end, b.t);
    const left = (from - a.t) / dt, right = (to - a.t) / dt;
    total += (a.flow + (b.flow - a.flow) * (left + right) / 2) * (to - from);
    const p = a.aux + (b.aux - a.aux) * left;
    last = a.aux + (b.aux - a.aux) * right;
    first ??= p;
    min = Math.min(min, p, last);
    max = Math.max(max, p, last);
    if (b.flow !== a.flow || b.aux !== a.aux) repeatStart = i;
    if (b.flow >= 0.3 && i - repeatStart >= 2 &&
        to - Math.max(start, points[repeatStart].t) >= 0.5 - timeEpsilon) frozen = true;
    if (b.t >= end - timeEpsilon) break;
  }
  return { total, span: max - min, gain: last - first, first, frozen };
}

function block(frame, scale, t) {
  const machine = integrate(frame.points, t, t + 1);
  const cup = integrate(scale, t, t + 1);
  if (!machine || !cup) return { error: 'Missing readings in this range.' };
  if (machine.span > 0.5 + timeEpsilon) return { error: 'Pressure changes too quickly.' };
  if (cup.first < 5) return { error: 'Start after 5 g in the cup.' };
  if (cup.gain <= 0) return { error: 'Cup weight is not increasing.' };
  if (machine.total < 0.3 || cup.total < 0.3) return { error: 'Flow is too low.' };
  return { t, ratio: cup.total / machine.total, flow: machine.total };
}

// Sliding min/max over contiguous one-second windows, with later ties winning.
function longest(frame, scale) {
  let best = null, start = frame.start, previous = -Infinity;
  const lows = [], highs = [];
  // Each valid window needs a sample within half a second of its start.
  // Iterate the observations so a large gap never creates an unbounded loop.
  for (const point of frame.points) {
    const t = frame.start + Math.ceil((point.t - frame.start - timeEpsilon) / rangeStep) * rangeStep;
    if (t <= previous || t + 1 > frame.end + timeEpsilon) continue;
    const item = block(frame, scale, t);
    if (item.error) continue;
    if (t - previous > rangeStep + timeEpsilon) {
      lows.length = highs.length = 0;
      start = t;
    }
    previous = t;
    while (lows.length && lows.at(-1).ratio >= item.ratio) lows.pop();
    while (highs.length && highs.at(-1).ratio <= item.ratio) highs.pop();
    lows.push(item);
    highs.push(item);
    while (highs[0].ratio > lows[0].ratio * 1.07) {
      start = Math.min(lows[0].t, highs[0].t) + rangeStep;
      if (lows[0].t < start) lows.shift();
      if (highs[0].t < start) highs.shift();
    }
    const length = t + 1 - start;
    if (length >= minimumRange - timeEpsilon && (!best || length >= best.end - best.start - timeEpsilon)) {
      best = { start, end: t + 1 };
    }
  }
  return best;
}

function evaluateRange(frames, scale, range, base) {
  const { start, end } = range;
  const frame = frames.find(f => f.start <= start + timeEpsilon && f.end >= end - timeEpsilon);
  if (!frame) return { error: 'Keep both ends in one extraction stage.' };
  if (end - start < minimumRange - timeEpsilon) return { error: 'Select at least 2.5 s.' };
  const steps = (end - start) / rangeStep;
  if (Math.abs(steps - Math.round(steps)) > timeEpsilon) return { error: 'Use half-second steps.' };
  const ratios = [], paired = [], shifted = [];
  let low = Infinity, high = 0;
  for (let t = start; t + 1 <= end + timeEpsilon; t += rangeStep) {
    const item = block(frame, scale, t);
    if (item.error) return item;
    ratios.push(item.ratio);
    low = Math.min(low, item.ratio);
    high = Math.max(high, item.ratio);
    if (high > low * 1.07) return { error: 'Flow ratio varies by more than 7%.' };
    if (t + 1.5 <= frame.end + timeEpsilon) {
      const delayed = integrate(scale, t + 0.5, t + 1.5);
      if (delayed) {
        paired.push(item.ratio);
        shifted.push(delayed.total / item.flow);
      }
    }
  }
  const ratio = median(ratios);
  const cup = integrate(scale, start, end);
  if (!cup || cup.gain <= 0) return { error: 'Cannot verify the weight gain.' };
  const massGap = Math.abs(cup.total / cup.gain - 1);
  const lag = paired.length >= 3 ? Math.abs(median(shifted) / median(paired) - 1) : null;
  const estimate = base * ratio;
  const details = { ratio, lag, massGap, earlier: frame !== frames.at(-1) };
  let error;
  if (!Number.isFinite(massGap)) error = 'Cannot verify scale readings.';
  else if (cup.frozen) error = 'Weight and scale flow readings appear frozen.';
  else if (massGap > 0.1) error = 'Scale flow and weight gain differ by more than 10%.';
  else if (!Number.isFinite(lag)) error = 'Not enough data to check scale lag.';
  else if (lag > 0.05) error = 'A 0.5 s scale shift changes the estimate by more than 5%.';
  else if (!(estimate >= 0.35 && estimate <= 2)) error = 'Estimate outside the 0.350–2.000 range.';
  if (error) return { ...details, error };
  return { ...details, value: Math.round(estimate * 1000) / 1000 };
}

export function analyzeShot(shot) {
  const data = signals(shot);
  if (!data) return { error: 'Range analysis needs extraction stages, pressure and cup weight.' };
  const { frames, scale } = data;
  // Prefer the last recorded stage even when an earlier match is longer.
  let auto = longest(frames.at(-1), scale);
  if (!auto) {
    for (const frame of frames.slice(0, -1)) {
      const found = longest(frame, scale);
      if (found && (!auto || found.end - found.start >= auto.end - auto.start - timeEpsilon)) auto = found;
    }
  }
  const evaluate = range => evaluateRange(frames, scale, range, shot.base);
  // With no match, let the user start editing the last sufficiently long
  // stage. Never present this initial manual selection as an automatic fit.
  const stage = frames.filter(f => f.end - f.start >= minimumRange).at(-1);
  const end = stage ? stage.start + Math.floor((stage.end - stage.start) * 2) / 2 :
    Math.floor(shot.duration * 2) / 2;
  const manual = { start: Math.max(stage?.start ?? 0, end - 5), end };
  return { auto, manual, evaluate };
}
