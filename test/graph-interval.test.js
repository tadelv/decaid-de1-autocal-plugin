// SPDX-License-Identifier: GPL-3.0-or-later
const test = require('node:test');
const assert = require('node:assert/strict');
let readShot, analyzeShot;
test.before(async () => {
  ({ readShot } = await import('../src/graph/calibration.mjs'));
  ({ analyzeShot } = await import('../src/graph/interval.mjs'));
});

function example(edit = () => {}, base = 0.85) {
  const start = Date.parse('2026-03-15T10:00:00Z');
  const measurements = Array.from({ length: 121 }, (_, i) => {
    const timestamp = start + i * 100;
    const machine = { timestamp, flow: 2.5, pressure: 6, profileFrame: 0, state: { state: 'espresso' } };
    const scale = { timestamp, weight: i / 5, weightFlow: 2 };
    edit(machine, scale, i);
    return { machine, scale };
  });
  return analyzeShot(readShot({ id: 'a', workflow: { machine: { flowCalibration: base } }, measurements }, 'a'));
}

test('the recommendation uses Recorded and the median of window ratios', () => {
  const model = example((m, s, i) => { if (i > 90) m.flow = 2.6; });
  assert.deepEqual(model.auto, { start: 2.5, end: 12 });
  const result = model.evaluate(model.auto);
  assert.equal(result.value, 0.68);
  assert.ok(Math.abs(result.ratio - 0.8) < 1e-10);
  assert.ok(result.massGap < 1e-8 && result.lag < 1e-8);
  assert.match(model.evaluate({ start: 2, end: 5 }).error, /5 g/);
  assert.match(model.evaluate({ start: 6, end: 8 }).error, /2.5 s/);
});

test('a decimal string uses the recorded multiplier without accepting invalid history values', async () => {
  const { recordedMultiplier } = await import('../src/graph/calibration.mjs');
  assert.equal(recordedMultiplier({ flowCalibration: '0.850' }), 0.85);
  const model = example(undefined, '0.850');
  assert.equal(model.evaluate(model.auto).value, 0.68);
  for (const flowCalibration of [true, [1], '', '0x1', '0.850g', '0.349', '0.8505', '2.001']) {
    assert.equal(recordedMultiplier({ flowCalibration }), null);
  }
});

test('each sensor clock is interpolated independently and stale scale frames are deduplicated', () => {
  const model = example((m, s, i) => {
    const offset = (i % 2) * 100 + 50;
    s.timestamp -= offset;
    s.weight -= offset / 500;
    if (i % 2) s.weightFlow = 9;
  });
  assert.deepEqual(model.auto, { start: 2.5, end: 11.5 });
  assert.equal(model.evaluate(model.auto).value, 0.68);
});

test('repeated machine timestamps keep the first flow and independent scale readings', () => {
  const model = example((m, s, i) => {
    // The scale updates twice as often. Dropping whole rows would bias the ratio.
    s.weightFlow = i % 2 ? 2.2 : 1.8;
    if (i % 2) {
      m.timestamp -= 100;
      m.flow = 9;
    }
  });
  assert.deepEqual(model.auto, { start: 2.5, end: 12 });
  assert.equal(model.evaluate(model.auto).value, 0.68);
});

test('sub-microsecond machine clock jitter counts as a duplicate in either direction', () => {
  for (const jitter of [-0.5e-6, 0.5e-6]) {
    const model = example((m, s, i) => {
      m.timestamp = s.timestamp = i / 10;
      if (i === 50) {
        m.timestamp = 4.9 + jitter;
        m.flow = 9;
      }
    });
    assert.deepEqual(model.auto, { start: 2.5, end: 12 });
    assert.equal(model.evaluate(model.auto).value, 0.68);
  }
});

test('prefer final stage even if shorter, allow earlier fallback and never span a transition', () => {
  const last = example((m, s, i) => { m.profileFrame = i < 90 ? 5 : 0; });
  assert.deepEqual(last.auto, { start: 9, end: 12 });
  assert.equal(last.evaluate(last.auto).earlier, false);
  assert.match(last.evaluate({ start: 7, end: 10 }).error, /stage/);
  const early = example((m, s, i) => { m.profileFrame = i < 100 ? 1 : 2; });
  assert.deepEqual(early.auto, { start: 2.5, end: 9.5 });
  assert.ok(early.evaluate(early.auto).earlier);
  const split = example((m, s, i) => { if (i === 95) m.state = 'idle'; });
  assert.equal(split.auto.end, 9);
  assert.equal(split.evaluate(split.auto).earlier, true);
});

test('reject excessive pressure, missing signals, nonmonotone machine time and gaps', () => {
  const pressure = example((m, s, i) => { m.pressure = i / 10; });
  assert.equal(pressure.auto, null);
  assert.match(pressure.evaluate(pressure.manual).error, /Pressure/);
  assert.ok(example(m => { delete m.profileFrame; }).error);
  assert.ok(example((m, s) => { delete s.weight; }).error);
  assert.ok(example((m, s, i) => { if (i === 50) m.timestamp -= 300; }).error);
  const gap = example((m, s, i) => { if (i > 50 && i < 59) s.timestamp = null; });
  assert.deepEqual(gap.auto, { start: 6, end: 12 });
  assert.match(gap.evaluate({ start: 4, end: 9 }).error, /Missing/);
});

test('a changing ratio splits stable runs, preferring the later of equal lengths', () => {
  const model = example((m, s, i) => {
    s.weight += 5;
    if (i > 60) m.flow = 3;
  });
  assert.deepEqual(model.auto, { start: 6, end: 12 });
  assert.match(model.evaluate({ start: 1, end: 10 }).error, /7%/);
});

test('unstable mass, frozen readings and out-of-range estimates cannot be previewed', () => {
  const mass = example((m, s) => { s.weightFlow *= 1.15; });
  const frozen = example((m, s, i) => { if (i >= 50 && i <= 56) s.weight = 10; });
  const outside = example(m => { m.flow = 1; }, 1.2);
  for (const [model,reason] of [[mass,/10%/],[frozen,/frozen/],[outside,/outside/]]) {
    const result = model.evaluate(model.auto);
    assert.match(result.error, reason);
    assert.equal(result.value, undefined);
  }
});

test('scale shift is diagnostic only and needs three pairs in the same stage', () => {
  const model = example((m, s, i) => {
    m.flow = s.weightFlow = Math.exp(i * 0.02);
    s.weight = 5 + 5 * (s.weightFlow - 1);
  });
  assert.match(model.evaluate(model.auto).error, /scale shift/);
  const gap = example((m, s, i) => { if (i > 65) s.weight = null; });
  const range = gap.evaluate({ start: 4, end: 6.5 });
  assert.equal(range.value, 0.68);
  assert.equal(range.lag, 0);
});
