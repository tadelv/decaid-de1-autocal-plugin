// SPDX-License-Identifier: GPL-3.0-or-later
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildEditor } = require('../tools/build-editor');

const { template, script } = buildEditor();

function element() {
  return {
    children: [], append(...nodes) { this.children.push(...nodes); }, replaceChildren() { this.children = []; },
    style: { setProperty() {} }, classList: { toggle() {} },
    focus() {}, select() {}, setAttribute() {}, toggleAttribute() {}, setPointerCapture() {},
    showModal() { this.open = true; }, close() { this.open = false; }
  };
}

// Run the actual bundled handlers with a small DOM and no browser storage.
async function open() {
  const elements = {};
  for (const [, id] of template.matchAll(/id="([^"]+)"/g)) elements[id] = element();
  const e = elements;
  const profile = { title: 'Test' };
  const shots = [
    { id: 'a', workflow: { profile } },
    { id: 'b', workflow: { profile, machine: { flowCalibration: '0.850' } } }
  ];
  // Ten seconds at 100 px/s. The extraction stage begins off the whole-second grid.
  e.selection.clientWidth = 1000;
  const measurements = Array.from({ length: 101 }, (_, i) => ({
    machine: { timestamp: i / 10, flow: 2.5, pressure: 6, profileFrame: 0, state: i < 2 ? 'idle' : 'espresso' },
    scale: { timestamp: i / 10, weight: 5 + i / 5, weightFlow: 2 }
  }));
  const window = {};
  window.parent = window;
  const results = [];
  let draw;
  Object.assign(e.canvas, {
    clientWidth: 1020, clientHeight: 300, getBoundingClientRect: () => ({ left: 20 }),
    getContext: () => ({
      scale() {}, beginPath() {}, fillText() {}, moveTo() {}, lineTo() {}, stroke() {}, setLineDash() {}, arc() {}, fill() {}
    })
  });
  const start = vm.runInNewContext('(' + script + ')', {
    window, document: { createElement: element }, AbortController, URLSearchParams, setTimeout, clearTimeout,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    ResizeObserver: class { observe() {} },
    requestAnimationFrame(fn) { draw = fn; return 1; },
    getComputedStyle: () => ({ getPropertyValue: () => '10px' }),
    async fetch(path) {
      const shot = shots.find(s => path === '/api/v1/shots/' + s.id);
      return { ok: true, json: async () => shot ? { ...shot, measurements } : { items: shots, total: shots.length } };
    }
  });
  start({ getElementById: id => e[id], addEventListener() {} },
    { profile, target: { model: 'DE1Plus', serial: '123' }, value: 0.9 }, result => results.push(result));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e.title.textContent, profile.title);
  return { e, results, draw: () => draw(), rows: e.list.children.filter(node => node.className === 'row') };
}

function drag(handle, pixels) {
  handle.onpointerdown({ isPrimary: true, button: 0, pointerId: 1, clientX: 0 });
  handle.onpointermove({ pointerId: 1, clientX: pixels });
  handle.onpointerup({ pointerId: 1 });
}

function setOriginal(e, value) {
  e.recordedControl.onclick();
  e.original.value = value;
  e.originalForm.onsubmit({ preventDefault() {} });
}

test('dragging snaps to half seconds relative to the stage and clamps both edges', async () => {
  const { e } = await open();
  assert.equal(e.startTime.textContent, '0.2 s');
  drag(e.startHandle, 24);
  assert.equal(e.startTime.textContent, '0.2 s');
  drag(e.startHandle, 26);
  assert.equal(e.startTime.textContent, '0.7 s');
  drag(e.endHandle, -2000);
  assert.equal(e.endTime.textContent, '3.2 s');
  drag(e.startHandle, 2000);
  assert.equal(e.startTime.textContent, '0.7 s');
  drag(e.startHandle, -2000);
  drag(e.endHandle, 2000);
  assert.equal(e.startTime.textContent, '0.2 s');
  assert.equal(e.endTime.textContent, '9.7 s');
});

test('changing Recorded recalculates an active preview and keeps the selected interval', async () => {
  const { e, results } = await open();
  drag(e.startHandle, 50);
  e.preview.onclick();
  assert.equal(e.multiplier.textContent, '×0.800');
  setOriginal(e, '0.850');
  assert.equal(e.startTime.textContent, '0.7 s');
  assert.equal(e.endTime.textContent, '9.7 s');
  assert.equal(e.suggested.textContent, '×0.680');
  assert.equal(e.multiplier.textContent, '×0.680');
  assert.deepEqual(results, []);
  e.use.onclick();
  assert.equal(results[0].value, 0.68);
});

test('without storage, overrides stay with the selected shot until restored to default', async () => {
  const { e, rows, results } = await open();
  setOriginal(e, '1.150');
  assert.match(e.status.textContent, /storage unavailable/);
  assert.equal(e.multiplier.textContent, '×0.900');
  assert.equal(rows[1].children[1].textContent, '×0.850');
  await rows[1].onclick();
  assert.equal(e.recorded.textContent, '×0.850');
  assert.equal(e.recordedControl.disabled, true);
  await rows[0].onclick();
  assert.equal(e.recorded.textContent, '×1.150');
  e.recordedControl.onclick();
  e.useDefault.onclick();
  await rows[0].onclick();
  assert.equal(e.recorded.textContent, '×1.000');
  assert.match(e.status.textContent, /Original unknown/);
  e.back.onclick();
  assert.deepEqual(results, [undefined]);
});

test('chart inspection accounts for the canvas offset and reports preview and original flow', async () => {
  const { e, draw } = await open();
  e.preview.onclick();
  draw();
  e.canvas.onpointermove({ clientX: 20 + 10 + 500 });
  draw();
  assert.match(e.tooltip.textContent, /^5\.0 s\s+Machine\s+2\.00\s+Weight\s+2\.00\s+Original\s+2\.50$/);
});
