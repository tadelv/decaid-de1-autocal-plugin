const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { buildPlugin } = require('../tools/build-plugin');

const bundle = buildPlugin();

function harness() {
  const calls = [], pushes = [], reports = [];
  const state = { enabled: true, ready: true, stopped: false, held: null, pending: null, unresolvedIntent: null,
    target: { model: 'DE1Pro', serial: 'target' }, canSetMode: true, context: 'epoch-1', identity: null, profile: { key: 'filter3', hash: 'profile:0123456789abcdef0123', title: 'Filter 3', mode: 'auto', manualValue: null, rememberedManual: null, owner: null, legacy: null }, machines: { 's:target': { expected: .881 } }, decisions: [
      { reason: 'new_target', shotId: 'last-shot', historicalMultiplier: .956,
        fit: { fitted: true, multiplier: .881344, coverageSeconds: 4.5, warnings: [] } },
      { reason: 'applied_verified', previous: .956, applied: .881, at: '2026-11-26T12:00:00Z' },
    ] };
  const h = { current: .881, info: { model: 'DE1Pro', serialNumber: 'target' }, device: { state: 'connected', available: true }, devices: null,
    state, calls, pushes, reports, machineState: 'idle', fail: false, hook: null, onReport: null };
  const factory = vm.runInNewContext(bundle.plugin + '\ncreateFlowCalibrationUI');
  h.ui = factory({ emit(name, data) { pushes.push({ name, data: JSON.parse(JSON.stringify(data)) }); } }, async route => {
    calls.push(route); if (h.hook) await h.hook(route);
    if (h.fail) throw new Error('offline');
    if (route === '/machine/info') return structuredClone(h.info);
    if (route === '/machine/state') return { state: { state: h.machineState } };
    if (route === '/devices') return structuredClone(h.devices || [{ name: 'DE1 machine', id: 'usb-' + h.info.serialNumber, type: 'machine',
      state: h.device.state, available: h.device.available }]);
    return { flowMultiplier: h.current };
  }, () => state, ['DE1Pro', 'DE1Plus'], async observation => {
    reports.push(JSON.parse(JSON.stringify(observation)));
    if (h.onReport) await h.onReport(observation);
  });
  h.skin = () => JSON.parse(h.ui.handle({ endpoint: 'skin' }).body);
  h.model = async () => JSON.parse((await h.ui.handle({ endpoint: 'view' })).body);
  h.page = query => h.ui.handle({ endpoint: 'ui', query: query || {}, headers: {} });
  return h;
}

test('Brew line shows last-read machine value, never fitted target; skin/page do no I/O', () => {
  const h = harness();
  assert.equal(h.skin().surfaces[0].text, 'Cal —');
  assert.match(h.skin().surfaces[0].title, /Last checked: not checked yet/);
  h.ui.observe(h.info, 1.13);
  const surface = h.skin().surfaces[0];
  assert.equal(surface.kind, 'tile-line'); assert.equal(surface.tile, 'temperature');
  assert.equal(surface.text, '×1.130'); assert.equal(surface.size, 'medium');
  assert.equal(surface.action.type, 'open'); assert.equal(surface.action.closeOnShot, true);
  assert.equal(h.skin().live.endpoint, 'changed');
  h.page(); assert.equal(h.calls.length, 0);
  assert.ok(h.pushes.every(p => p.name === 'changed' && p.data.what === 'skin'));
});

test('fresh card reading brackets info/devices/calibration/info with a closing inventory, preserves controller state and exposes target separately', async () => {
  const h = harness(), before = JSON.stringify(h.state);
  h.current = .95; const m = await h.model();
  assert.deepEqual(h.calls, ['/machine/info', '/devices', '/machine/state', '/machine/calibration', '/machine/info', '/devices'],
    'the panel closes its own inventory bracket before claiming a current machine');
  assert.equal(m.value, .95); assert.equal(m.lastTarget, .881344);
  assert.equal(m.outsideUpdater, true);
  assert.equal(JSON.stringify(h.state), before);
  assert.match(h.skin().surfaces[0].text, /0\.950/);
});

test('an open panel does not poll calibration while the machine sleeps', async () => {
  const h = harness();
  await h.model();
  h.machineState = 'sleeping';
  const mark = h.calls.length, reports = h.reports.length;
  for (let i = 0; i < 3; i++) {
    const m = await h.model();
    assert.equal(m.value, null, 'the previous value is not presented as a fresh reading');
    assert.match(m.notice, /sleeping/);
  }
  assert.ok(!h.calls.slice(mark).includes('/machine/calibration'));
  assert.equal(h.reports.length, reports, 'sleep is not a lost-connection report');
  h.machineState = 'idle';
  assert.equal((await h.model()).value, h.current);
});

test('failed reads and wrong/replaced machines cannot masquerade as current verified values', async () => {
  for (const change of [h => { h.fail = true; }, h => { h.info.serialNumber = 'other'; }, h => { h.info.model = 'Bengle'; }]) {
    const h = harness(); h.ui.observe(h.info, .881); change(h);
    const m = await h.model(); assert.equal(m.value, null); assert.ok(m.error);
    assert.equal(h.skin().surfaces[0].text, 'Cal —');
  }
  const h = harness(); let reads = 0;
  h.hook = route => { if (route === '/machine/info' && ++reads === 2) h.info.serialNumber = 'other'; };
  assert.equal((await h.model()).value, null);
});

test('manual value outside automatic bounds is displayed without clamping or changing automation', async () => {
  const h = harness(); h.current = .13;
  const m = await h.model(); assert.equal(m.value, .13); assert.equal(h.state.machines['s:target'].expected, .881);
});

test('late card read cannot overwrite a newer writer observation; unload ignores late completion', async () => {
  const h = harness(); let release;
  h.hook = async route => { if (route === '/machine/calibration') await new Promise(resolve => { release = resolve; }); };
  const request = h.model(); while (!release) await Promise.resolve();
  h.ui.observe(h.info, 1.2); release();
  assert.equal((await request).value, 1.2);
  const second = h.model(); release = null; while (!release) await Promise.resolve();
  const count = h.pushes.length; h.ui.stop(); release(); await second;
  assert.equal(h.pushes.length, count);
});

test('a startup wait reads as an automatic wait, never as a recovery or a Check again prompt', async () => {
  const h = harness();
  h.ui.observe(h.info, .881);
  h.state.ready = false;
  h.state.canSetMode = false; h.state.canRetryRead = false;
  h.state.startup = { reason: 'enable_only_while_idle', attempts: 2, automatic: true };
  h.state.shotsSkippedWhilePaused = { active: true, count: 1, lastShotId: 'during', lastAt: '2026-11-26T12:00:02Z' };
  const m = await h.model();
  assert.match(m.mode, /automatically/i);
  assert.match(m.notice, /starts automatically/i);
  assert.match(m.notice, /1 shot has been skipped/);
  assert.doesNotMatch(m.notice, /paused|Check again/i, 'an update wait is not a pause and asks for nothing');
  assert.match(m.controlsHelp, /No setting change is needed/);
  assert.equal(m.supportCode, 'enable_only_while_idle');
  assert.equal(m.recovery, null, 'no recovery review is offered for ordinary startup availability');
  assert.equal(m.canRetryRead, false);
  assert.equal(m.canSetMode, false);
  assert.equal(m.automatic, false);
  // The same panel still reports a genuine recovery pause, which does ask for a decision.
  h.state.startup = null; h.state.ready = true; h.state.held = 'unresolved_write_intent';
  h.state.shotsSkippedWhilePaused = { active: true, count: 0, lastShotId: null, lastAt: null };
  const paused = await h.model();
  assert.equal(paused.mode, 'Calibration paused');
  assert.match(paused.notice, /paused/i);
});

test('UI states distinguish off, pending and held; HTTP write methods have no effects', async () => {
  const h = harness();
  for (const endpoint of ['skin', 'ui', 'view']) {
    const response = await h.ui.handle({ endpoint, method: 'POST', body: { flowMultiplier: 2 } });
    assert.equal(response.status, 405);
  }
  assert.equal(h.calls.length, 0);
  h.state.enabled = false; assert.match((await h.model()).mode, /off/i);
  h.state.enabled = true; h.state.pending = {}; assert.match((await h.model()).mode, /waiting/i);
  h.state.held = 'external_change_detected'; assert.match((await h.model()).mode, /paused/i);
});

test('the bundled graph template includes the editor layout and both themes', () => {
  const html = harness().page().body;
  const style = html.match(/<template id="graph-template">\s*<style>([\s\S]*?)<\/style>/);
  assert.ok(style, 'expected inline editor styles in the installed UI');
  assert.match(style[1], /:host\s*\{[^}]*color-scheme:\s*dark/);
  assert.match(style[1], /:host\(\.light\)\s*\{[^}]*color-scheme:\s*light/);
  assert.match(style[1], /\.workspace\s*\{/);
});

test('overlay is themed, escaped, responsive and offers explicit mode controls, with strict framing origin extraction', () => {
  const h = harness(); h.state.decisions[0].shotId = '</script><img onerror=evil()>';
  const response = h.ui.handle({ endpoint: 'ui', query: { theme: 'dark', returnTo: 'javascript:evil()' }, headers: { Referer: 'http://skin.home:8044/dashboard' } });
  assert.match(response.headers['Content-Security-Policy'], /frame-ancestors 'self' http:\/\/skin\.home:8044/);
  assert.equal((response.body.match(/<script>/g) || []).length, 1);
  assert.ok(!response.body.includes('</script><img'));
  assert.ok(!response.body.includes('javascript:evil()'));
  assert.match(response.body, /streamline:ready/); assert.match(response.body, /streamline:size/); assert.match(response.body, /streamline:close/);
  assert.match(response.body, /type="radio" name="mode" id="use-manual"/);
  assert.match(response.body, /From shot/);
  assert.match(response.body, /id="apply-mode">Apply/); assert.match(response.body, /max-width/);
  const panel = response.body.match(/<section id="recovery-panel"[\s\S]*?<\/section>/)[0];
  assert.match(panel, /type="checkbox"/);
  assert.ok(!/type="text"/.test(panel), 'recovery has no free-form target entry');
  assert.ok(response.body.includes("method: 'POST'"));
  assert.match(response.body, /0\.350–2\.000/);
});

function selectMode(elements, mode) {
  elements['use-manual'].checked = mode === 'manual';
  elements['use-auto'].checked = mode === 'auto';
  elements['use-' + mode].listeners.change();
}

function browser(h = harness(), editor) {
  let html = h.page().body;
  // Graph tests inject just the editor boundary. Keep the actual page client and mode requests.
  if (editor) {
    const { buildEditor } = require('../tools/build-editor');
    html = html.replace(buildEditor().script, 'testEditor');
  }
  const elements = {};
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    elements[match[1]] = { textContent: '', listeners: {}, blur() {}, addEventListener(type, fn) { this.listeners[type] = fn; }, removeEventListener(type) { delete this.listeners[type]; },
      getBoundingClientRect() { return { width: 440, height: 570 }; } };
    Object.defineProperty(elements[match[1]], 'innerHTML', { set() { throw new Error('Never inject remote HTML'); } });
  }
  const messages = [], events = {}, documentEvents = {}, timers = [];
  const b = { reads: 0, viewQueries: [], offline: false, cleared: false, failCommand: false, commands: [], recoveries: [], identities: [],
    model: { value: .75, mode: 'Auto', readAt: '2026-11-26T12:00:00Z',
      lastTarget: .76, lastApplied: .75, coverage: 4.5, shotId: '<img onerror=bad()>', warnings: ['timing_sensitive'],
      warningText: ['Flow timing may affect the estimate.'], resultText: 'The new value was checked on the machine.', supportCode: 'applied_verified',
      target: { model: 'DE1Pro', serial: 'target' }, targetText: 'Detected DE1: DE1Pro · target',
      profileHash: 'profile:0123456789abcdef0123', identity: null, owner: null,
      profile: { key: 'filter3', hash: 'profile:0123456789abcdef0123', title: 'Filter 3', mode: 'auto', manualValue: null, rememberedManual: null }, context: 'epoch-1', canSetMode: true } };
  const document = { hidden: false, getElementById: id => elements[id],
    addEventListener(type, fn) { documentEvents[type] = fn; }, removeEventListener(type) { delete documentEvents[type]; } };
  if (editor) {
    document.body = { append() {} };
    document.createElement = () => ({ attachShadow: () => ({ append(node) { b.shadowContent = node; } }), remove() {} });
    elements['graph-template'].content = { cloneNode(deep) { return deep ? 'graph content' : null; } };
    elements['from-shot'].focus = () => {};
  }
  const window = { parent: { postMessage: m => messages.push(m) }, location: { href: 'http://tablet:8080/api/v1/plugins/test/ui?embed=1' },
    addEventListener(type, fn) { events[type] = fn; }, removeEventListener(type) { delete events[type]; }, history: { back() {} } };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document, window, URL, AbortController, testEditor: editor,
    setTimeout: () => 1, clearTimeout() {}, setInterval(fn) { timers.push(fn); return 2; }, clearInterval() { b.cleared = true; },
    fetch: async (url, init) => {
      b.reads++;
      const route = new URL(url).pathname;
      if (route.endsWith('/recover')) {
        const command = JSON.parse(init.body); assert.equal(init.method, 'POST'); assert.equal(init.headers['Content-Type'], 'application/json');
        b.recoveries.push(command);
        if (b.failRecovery) throw new Error('lost recovery response');
        const mode = (b.model.recovery && b.model.recovery.mode) || 'auto', paused = b.model.recovery && b.model.recovery.command;
        b.model.profile.mode = mode; b.model.profile.manualValue = mode === 'manual' ? command.value : null;
        b.model.value = command.value; b.model.canSetMode = true; b.model.recovery = null; b.model.context = 'recovered';
        return { ok: true, json: async () => ({ saved: true, profile: b.model.profile.title, mode, value: command.value, command: paused, calibrationCommandSent: false }) };
      }
      if (route.endsWith('/mode')) {
        assert.equal(init.method, 'POST'); assert.equal(init.headers['Content-Type'], 'application/json');
        const command = JSON.parse(init.body);
        if (command.binding === true) {
          b.identities.push(command);
          b.model.identity = null; b.model.profile.mode = command.mode;
          b.model.profile.manualValue = command.mode === 'manual' ? command.value : null;
          return { ok: true, json: async () => ({ saved: true, resolved: true, profile: b.model.profile.title,
            profileHash: command.profileHash, mode: command.mode, value: command.value === undefined ? null : command.value,
            calibrationCommandSent: false }) };
        }
        b.commands.push(command);
        if (b.failCommand) throw new Error('Request not confirmed. Refresh before retrying.');
        if (b.commandStatus) return { ok: false, status: b.commandStatus, json: async () => ({ error: 'raw_backend_error_identifier' }) };
        b.model.profile = { ...b.model.profile, mode: command.mode, manualValue: command.mode === 'manual' ? command.value : null };
        if (command.mode === 'manual') b.model.profile.rememberedManual = command.value;
        b.model.value = command.mode === 'manual' ? command.value : .75;
        b.model.context = 'epoch-' + (b.commands.length + 1);
        return { ok: true, json: async () => ({ saved: true, profile: b.model.profile.title, mode: command.mode,
          value: b.model.value }) };
      }
      assert.equal(route, '/api/v1/plugins/test/view'); assert.equal(init.method, 'GET');
      b.viewQueries.push(new URL(url).search);
      if (b.offline) throw new Error('offline');
      return { ok: true, json: async () => structuredClone(b.model) };
    },
  });
  return Object.assign(b, { elements, messages, events, documentEvents, timers });
}

test('panel timers request only the cached view; opening and Check again still request fresh reads', async () => {
  const b = browser();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(b.viewQueries, ['']);
  await b.timers[0]();
  assert.deepEqual(b.viewQueries, ['', '?cached=true']);
  await b.elements.refresh.listeners.click();
  assert.equal(b.viewQueries.at(-1), '');
});

test('browser card signals ready/size, renders fresh values safely, clears failed reads and cleans up polling', async () => {
  const b = browser(), { elements, messages, events, documentEvents, timers } = b;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(messages[0].type, 'streamline:ready'); assert.ok(messages.some(m => m.type === 'streamline:size'));
  assert.equal(elements.value.textContent, '×0.750'); assert.equal(elements.warnings.textContent, 'Flow timing may affect the estimate.');
  b.offline = true; await elements.refresh.listeners.click();
  assert.equal(elements.value.textContent, '—'); assert.equal(elements['read-time'].textContent, 'Cannot read the machine');
  b.offline = false; await timers[0]();
  assert.equal(elements.value.textContent, '×0.750'); assert.equal(elements['apply-mode'].disabled, true);
  assert.match(elements['action-message'].textContent, /Check again/);
  await elements.refresh.listeners.click(); assert.equal(elements['apply-mode'].disabled, false);
  elements.close.listeners.click(); assert.equal(b.cleared, true); assert.equal(messages.at(-1).type, 'streamline:close');
  assert.equal(events.resize, undefined); assert.equal(documentEvents.visibilitychange, undefined);
  const previous = b.reads; await timers[0](); assert.equal(b.reads, previous);
});

test('manual state exposes the saved setting separately from the machine value and marks the Brew caption', async () => {
  const h = harness(); h.state.profile.mode = 'manual'; h.state.profile.manualValue = 2;
  const model = await h.model();
  assert.equal(model.value, .881); assert.equal(model.profile.manualValue, 2);
  assert.equal(model.mode, 'Manual — keep ×2.000'); assert.equal(model.automatic, false);
  assert.equal(h.skin().surfaces[0].text, 'M×0.881');
  h.state.pending = {}; assert.equal((await h.model()).mode, 'Manual ×2.000 saved — not applied yet');
});

test('a remembered Manual value stays visible and offered while Automatic shows the live reading', async () => {
  const h = harness(); h.state.profile.rememberedManual = 2;
  const model = await h.model();
  assert.equal(model.value, .881); assert.equal(model.profile.mode, 'auto');
  assert.equal(model.profile.manualValue, null); assert.equal(model.profile.rememberedManual, 2);
  assert.match(model.controlsHelp, /Auto starts from the value your machine shows now/);
  assert.match(model.controlsHelp, /Saved Manual ×2\.000 is kept/);
  assert.equal(model.automatic, true);
  const html = h.page().body;
  assert.match(html, /Auto starts from the value your machine shows now, then uses new shots\./);
  assert.ok(!/Auto restores the saved automatic/.test(html));
  h.state.profile.mode = 'manual'; h.state.profile.manualValue = 2;
  assert.ok(!/Saved Manual/.test((await h.model()).controlsHelp), 'an active Manual choice needs no reminder');
});

test('browser submits explicit manual/Auto commands, validates decimals and keeps draft bound to its original context', async () => {
  const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
  assert.equal(e['use-auto'].disabled, false, 'an explicit Automatic restart stays available');
  for (const bad of ['2.001', '.349', '1.0001', 'invalid']) {
    selectMode(e, 'manual'); e['manual-value'].value = bad; e['manual-value'].listeners.input();
    await e['override-form'].listeners.submit({ preventDefault() {} });
  }
  assert.equal(b.commands.length, 0); assert.match(e['action-message'].textContent, /three decimal/);
  selectMode(e, 'manual'); e['manual-value'].value = '2,000'; e['manual-value'].listeners.input();
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.deepEqual(b.commands[0], { mode: 'manual', value: 2, profileKey: 'filter3', context: 'epoch-1' });
  assert.equal(e.value.textContent, '×2.000'); assert.equal(e['use-auto'].disabled, false);
  selectMode(e, 'auto');
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.deepEqual(b.commands[1], { mode: 'auto', profileKey: 'filter3', context: 'epoch-2' });
  assert.equal(e.value.textContent, '×0.750');
  assert.equal(e['action-message'].textContent, 'Automatic selected for Filter 3. It starts from ×0.750; no change was sent.');

  selectMode(e, 'manual'); e['manual-value'].value = '1.900'; e['manual-value'].listeners.input();
  b.model.profile = { key: 'other', title: 'Other profile', mode: 'auto', manualValue: null }; b.model.context = 'new-context';
  await b.timers[0]();
  assert.match(e['action-message'].textContent, /out of date/); assert.equal(e['apply-mode'].disabled, true);
  await e['override-form'].listeners.submit({ preventDefault() {} }); assert.equal(b.commands.length, 2);
  await e.refresh.listeners.click(); assert.equal(e['apply-mode'].disabled, false);
  assert.equal(e['manual-value'].value, '0.750');
});

test('From shot requires a profile title and machine even when opened directly', async () => {
  const { startEditor } = await import('../src/graph/editor.mjs');
  for (const missing of [{ profile: null }, { profile: { title: '' } }, { target: null }]) {
    const b = browser(harness(), () => assert.fail('opened an unavailable editor'));
    Object.assign(b.model, missing);
    await new Promise(resolve => setImmediate(resolve));
    selectMode(b.elements, 'manual');
    assert.equal(b.elements['from-shot'].disabled, true);
    b.elements['from-shot'].listeners.click();

    const results = [];
    startEditor(null, b.model, result => results.push(result));
    assert.deepEqual(results, [undefined]);
  }
});

test('the editor only changes the Manual draft, and Back preserves unsaved input', async () => {
  let finish;
  const b = browser(harness(), (_, view, done) => {
    assert.equal(view.value, .75);
    finish = done;
  });
  const e = b.elements;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e['use-auto'].checked, true);
  assert.equal(e['manual-value'].disabled, true);
  assert.equal(e['from-shot'].disabled, true);
  selectMode(e, 'manual');
  assert.equal(e['from-shot'].disabled, false);
  assert.equal(e['manual-value'].disabled, false);
  e['manual-value'].value = '0,802';
  e['manual-value'].listeners.input();
  e['from-shot'].listeners.click();
  assert.equal(e.card.hidden, true);
  assert.equal(b.shadowContent, 'graph content');
  assert.equal(b.messages.at(-1).width, 1100);
  await e['override-form'].listeners.submit({ preventDefault() {} });
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e.card.hidden, false);
  assert.equal(e['manual-value'].value, '0,802');
  assert.equal(e['use-manual'].checked, true);
  e['from-shot'].listeners.click();
  finish({ value: .8, warning: 'The original machine is unverified.' });
  await new Promise(resolve => setImmediate(resolve));
  await b.timers[0]();
  assert.equal(e['manual-value'].value, '0.800');
  assert.equal(e.value.textContent, '×0.750');
  assert.match(e['graph-warning'].textContent, /unverified/);
  assert.deepEqual(b.commands, []);
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.deepEqual(b.commands, [{ mode: 'manual', value: .8, profileKey: 'filter3', context: 'epoch-1' }]);
  assert.equal(e['graph-warning'].textContent, '');
});

test('a change during graphical editing blocks Apply until the operator checks again', async () => {
  for (const change of [{ value: .78 }, { context: 'other' }, { target: { model: 'DE1Pro', serial: 'new' } }]) {
    let finish;
    const b = browser(harness(), (_, view, done) => { finish = done; });
    const e = b.elements;
    await new Promise(resolve => setImmediate(resolve));
    selectMode(e, 'manual');
    e['from-shot'].listeners.click();
    Object.assign(b.model, change);
    finish({ value: .8, warning: '' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(e['apply-mode'].disabled, true);
    assert.match(e['action-message'].textContent, /Check again/);
    await e['override-form'].listeners.submit({ preventDefault() {} });
    assert.deepEqual(b.commands, []);
    await e.refresh.listeners.click();
    assert.equal(e['use-auto'].checked, true);
    assert.equal(e['apply-mode'].disabled, false);
  }
});

test('failed browser mode request is never automatically retried and requires an explicit refresh', async () => {
  const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
  b.failCommand = true; selectMode(e, 'manual'); e['manual-value'].value = '2'; e['manual-value'].listeners.input();
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.equal(b.commands.length, 1); assert.equal(e['apply-mode'].disabled, true);
  await b.timers[0](); assert.equal(b.commands.length, 1); assert.equal(e['apply-mode'].disabled, true);
  await e.refresh.listeners.click(); assert.equal(e['apply-mode'].disabled, false);
});

test('pause messages explain the action without showing internal codes as the main status', async () => {
  const h = harness();
  for (const [reason, message] of [
    ['external_change_detected', /changed outside this plugin/],
    ['wrong_machine', /Reconnect the DE1 that holds the paused change/],
    ['storage_ack_timeout', /saved settings/],
    ['write_verification_failed', /Do not retry yet/],
    ['read_failed:/machine/info', /Check its connection/],
    ['constructor', /support code/],
  ]) {
    h.state.held = reason;
    const m = await h.model(); assert.equal(m.mode, 'Calibration paused');
    assert.match(m.notice, message); assert.equal(m.supportCode, reason);
    assert.ok(!m.mode.includes(reason));
  }
  h.state.held = null; h.state.enabled = false;
  assert.match((await h.model()).controlsHelp, /Enable flow calibration/);
});

test('an unknown current machine is actionable without asking for a serial number', async () => {
  const unknown = harness(); unknown.info = {}; unknown.state.target = null;
  const first = await unknown.model();
  assert.equal(first.target, null);
  assert.match(first.targetText, /No current DE1 detected/);
  assert.match(first.notice, /No current DE1 could be verified/);
  assert.match(first.controlsHelp, /No current DE1 detected/);
  assert.equal(first.canSetMode, false);
  const unsupported = harness(); unsupported.info.model = 'Bengle'; unsupported.state.target = null;
  assert.match((await unsupported.model()).notice, /not supported/);
  const html = harness().page().body;
  assert.ok(!/serial number in the plugin settings/i.test(html), 'no stale serial-entry instruction');
});

test('shot diagnostics get plain-language explanations while raw identifiers remain available for support', async () => {
  const h = harness();
  h.state.decisions[0].fit.warnings = ['lag_diagnostics_unavailable', 'timing_sensitive', 'high_residual', 'pressure_transitions_dominate'];
  const m = await h.model();
  assert.equal(m.resultText, 'A new value was estimated from the last shot.');
  assert.deepEqual(m.warningText, ['Not enough data to compare flow timing.', 'Flow timing may affect the estimate.', 'The flow measurements do not match closely.', 'Pressure changes may affect the estimate.']);
  assert.deepEqual(m.warnings, h.state.decisions[0].fit.warnings);
  const html = h.page().body, settings = buildPlugin().manifest.settings;
  assert.equal(settings.Enabled.label, 'Enable flow calibration');
  assert.equal(settings.ExpectedSerial, undefined, 'the typed serial setting is removed');
  for (const text of ['Flow multiplier on your machine', 'Manual value', 'From shot', '>Apply<', 'Check again', 'More details', 'Support code']) assert.ok(html.includes(text));
  for (const jargon of ['Machine estimation multiplier', 'supervised writes', 'queued-write protection', 'Fit &amp; trial details']) assert.ok(!html.includes(jargon));
});

test('browser command failures tell the user what to do without exposing backend error text', async () => {
  for (const status of [409, 503]) {
    const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
    b.commandStatus = status; selectMode(e, 'manual'); e['manual-value'].value = '2'; e['manual-value'].listeners.input();
    await e['override-form'].listeners.submit({ preventDefault() {} });
    assert.match(e['action-message'].textContent, status === 409 ? /out of date or the machine is busy/ : /could not be confirmed/);
    assert.match(e['action-message'].textContent, /Check again/);
    assert.ok(!e['action-message'].textContent.includes('raw_backend_error_identifier'));
    assert.equal(e['apply-mode'].disabled, true); assert.equal(b.commands.length, 1);
  }
});

test('recovery requires explicit settled-change confirmation and sends only the reviewed mode-preserving reload', async () => {
  const b = browser(), e = b.elements;
  b.model.canSetMode = false; b.model.mode = 'Calibration paused'; b.model.value = 1;
  b.model.recovery = { available: true, action: 'reload_current', mode: 'auto', context: 'epoch-1', profileKey: 'filter3', profileTitle: 'Filter 3', value: 1, command: 2, serial: 'target', model: 'DE1Pro' };
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e['recovery-panel'].hidden, false); assert.equal(e.recover.disabled, true);
  assert.match(e['recovery-values'].textContent, /Mode: Automatic/);
  assert.match(e['recovery-values'].textContent, /paused request ×2\.000/);
  assert.match(e['recovery-values'].textContent, /current machine value ×1\.000/);
  assert.equal(e.recover.textContent, 'Keep ×1.000 in Automatic');
  await e.recover.listeners.click(); assert.equal(b.recoveries.length, 0);
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  assert.equal(e.recover.disabled, false); await e.recover.listeners.click();
  assert.deepEqual(b.recoveries, [{ context: 'epoch-1', profileKey: 'filter3', value: 1, confirmSettled: true, action: 'reload_current' }]);
  assert.equal(b.commands.length, 0); assert.equal(e['recovery-panel'].hidden, true);
  assert.match(e['action-message'].textContent, /No new calibration change/);
  assert.match(e['action-message'].textContent, /Kept ×1\.000 in Automatic for Filter 3/);
});

test('recovery copy keeps a Manual profile in Manual and shows the paused request against the read-back', async () => {
  const b = browser(), e = b.elements;
  b.model.canSetMode = false; b.model.value = 1; b.model.profile = { key: 'filter3', title: 'Filter 3', mode: 'manual', manualValue: 2 };
  b.model.recovery = { available: true, action: 'reload_current', mode: 'manual', context: 'epoch-1', profileKey: 'filter3', profileTitle: 'Filter 3', value: 1, command: 2 };
  await new Promise(resolve => setImmediate(resolve));
  assert.match(e['recovery-values'].textContent, /Mode: Manual/);
  assert.equal(e.recover.textContent, 'Keep ×1.000 in Manual');
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await e.recover.listeners.click();
  assert.deepEqual(b.recoveries, [{ context: 'epoch-1', profileKey: 'filter3', value: 1, confirmSettled: true, action: 'reload_current' }]);
  assert.equal(b.model.profile.mode, 'manual'); assert.equal(b.model.profile.manualValue, 1);
  assert.match(e['action-message'].textContent, /Kept ×1\.000 in Manual for Filter 3/);
});

test('changed recovery context clears consent; failed recovery is never retried by polling', async () => {
  const b = browser(), e = b.elements;
  b.model.canSetMode = false; b.model.recovery = { available: true, action: 'reload_current', mode: 'auto', context: 'epoch-1', profileKey: 'filter3', profileTitle: 'Filter 3', value: 2, command: 2 };
  await new Promise(resolve => setImmediate(resolve));e['recovery-confirm'].checked = true;e['recovery-confirm'].listeners.change();
  b.model.recovery = { ...b.model.recovery, context: 'changed', value: 1.9 };await b.timers[0]();
  assert.equal(e['recovery-confirm'].checked, false);assert.equal(e.recover.disabled, true);
  e['recovery-confirm'].checked = true;e['recovery-confirm'].listeners.change();
  b.model.recovery = { ...b.model.recovery, mode: 'manual' };await b.timers[0]();
  assert.equal(e['recovery-confirm'].checked, false, 'a mode change invalidates consent');assert.equal(e.recover.disabled, true);
  b.model.recovery = { ...b.model.recovery, mode: 'auto' };
  e['recovery-confirm'].checked = true;e['recovery-confirm'].listeners.change();b.failRecovery = true;
  await e.recover.listeners.click();assert.equal(b.recoveries.length, 1);assert.equal(e.recover.disabled, true);
  await b.timers[0]();assert.equal(b.recoveries.length, 1);assert.match(e['action-message'].textContent, /Check again/);
});

test('a changed paused command or intent ends recovery consent even when the value and mode look the same', async () => {
  const b = browser(), e = b.elements;
  b.model.canSetMode = false; b.model.value = 1;
  b.model.recovery = { available: true, action: 'reload_current', mode: 'auto', context: 'epoch-1', profileKey: 'filter3', profileTitle: 'Filter 3', value: 1, command: 2, intent: 'p:filter3|2|2' };
  await new Promise(resolve => setImmediate(resolve));
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  assert.equal(e.recover.disabled, false); assert.equal(b.recoveries.length, 0);
  b.model.recovery = { ...b.model.recovery, command: 2.5 }; await b.timers[0]();
  assert.equal(e['recovery-confirm'].checked, false, 'a changed paused command invalidates consent');
  assert.equal(e.recover.disabled, true);
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  b.model.recovery = { ...b.model.recovery, intent: 'p:filter3|2|3' }; await b.timers[0]();
  assert.equal(e['recovery-confirm'].checked, false, 'a changed pending identity invalidates consent');
  assert.equal(e.recover.disabled, true); assert.equal(b.recoveries.length, 0);
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await b.timers[0]();
  assert.equal(e.recover.disabled, false, 'an unchanged review keeps the consent');
});

test('surface survives the real Streamline parser', { skip: !process.env.STREAMLINE_SOURCE }, async () => {
  const parser = await import(pathToFileURL(path.join(process.env.STREAMLINE_SOURCE, 'src/modules/plugin-surfaces.js')));
  const h = harness(); h.ui.observe(h.info, .881);
  const raw = h.skin(), parsed = parser.parseSkinAnswer(raw), manifest = buildPlugin().manifest;
  assert.equal(parsed.surfaces.length, 1); assert.equal(parsed.surfaces[0].text, raw.surfaces[0].text);
  assert.equal(parsed.surfaces[0].action.presentation, 'overlay'); assert.equal(parsed.surfaces[0].action.fit, true);
  assert.equal(parsed.surfaces[0].action.closeOnShot, true);
  assert.equal(parsed.settingsOpen.presentation, 'overlay'); assert.equal(parser.liveEndpoint(manifest, parsed.live), 'changed');
});

test('cross-profile recovery copy names the differing profile and sends only the reviewed reload', async () => {
  const b = browser(), e = b.elements;
  b.model.canSetMode = false; b.model.mode = 'Calibration paused'; b.model.value = 2;
  b.model.profile = { key: 'dflow', title: 'D-Flow / Step-down', mode: 'auto', manualValue: null, rememberedManual: null };
  b.model.recovery = { available: true, action: 'reload_current', mode: 'auto', context: 'epoch-1', profileKey: 'dflow',
    profileTitle: 'D-Flow / Step-down', value: 2, command: 2, serial: 'target', model: 'DE1Pro', profileChanged: true, intentProfileKey: 'filter3' };
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(e['recovery-panel'].hidden, false);
  assert.match(e['recovery-values'].textContent, /Mode: Automatic/);
  assert.match(e['recovery-values'].textContent, /paused change was for another profile/,
    'ISSUE8_UI_CROSS_PROFILE_PROVENANCE');
  assert.equal(e.recover.disabled, true);
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await e.recover.listeners.click();
  assert.deepEqual(b.recoveries, [{ context: 'epoch-1', profileKey: 'dflow', value: 2, confirmSettled: true, action: 'reload_current' }],
    'ISSUE8_UI_CROSS_PROFILE_REVIEWED_ONLY');
  assert.equal(b.commands.length, 0, 'ISSUE8_UI_ZERO_COMMANDS');
  assert.match(e['action-message'].textContent, /Kept ×2\.000 in Automatic for D-Flow \/ Step-down/);
});

test('a prepared recovery for another profile is not offered and names the profile to select', async () => {
  const h = harness();
  h.state.held = 'unresolved_write_intent';
  h.state.recovery = { available: false, reason: 'prepared_profile_mismatch', action: 'reload_current', mode: 'auto',
    context: 'epoch-1', profileKey: 'third', profileTitle: 'Third profile', value: 1, command: 2,
    preparedProfileKey: 'dflow', preparedProfileTitle: 'D-Flow / Step-down' };
  const model = await h.model();
  assert.match(model.recoveryText, /A recovery for D-Flow \/ Step-down is already prepared\. Select D-Flow \/ Step-down to finish it/,
    'ISSUE8_UI_PREPARED_PROFILE_ACTION: the review names the profile to select');
  const b = browser(h), e = b.elements;
  b.model.canSetMode = false; b.model.mode = 'Calibration paused'; b.model.recovery = model.recovery; b.model.recoveryText = model.recoveryText;
  await new Promise(resolve => setImmediate(resolve));
  await b.timers[0]();
  assert.equal(e['recovery-panel'].hidden, false);
  assert.match(e['recovery-summary'].textContent, /Select D-Flow \/ Step-down to finish it/);
  assert.equal(e['recovery-confirm'].disabled, true);
  assert.equal(e.recover.disabled, true, 'ISSUE8_UI_PREPARED_PROFILE_ACTION: no request is offered');
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await e.recover.listeners.click();
  assert.equal(b.recoveries.length, 0); assert.equal(b.commands.length, 0);
});

test('a paused calibration explicitly says that shots are being skipped', async () => {
  const h = harness();
  h.state.held = 'write_verification_failed';
  h.state.shotsSkippedWhilePaused = { active: true, count: 2, lastShotId: 'shot-9', lastAt: '2026-12-03T12:00:00Z' };
  h.state.decisions.unshift({ reason: 'shot_skipped_while_paused', shotId: 'shot-9' });
  const m = await h.model();
  assert.equal(m.mode, 'Calibration paused');
  assert.match(m.notice, /Shots are not being evaluated while calibration is paused/, 'ISSUE8_UI_SHOT_SKIP_VISIBLE');
  assert.match(m.notice, /2 shots have been skipped/, 'ISSUE8_UI_SHOT_SKIP_COUNT');
  assert.deepEqual(m.shotsSkipped, h.state.shotsSkippedWhilePaused);
  assert.equal(m.resultText, 'A shot arrived while calibration was paused; it was not evaluated or learned.');
  assert.equal(m.supportCode, 'write_verification_failed', 'the pause stays the headline while the skipped shot is logged');
  const html = h.page().body;
  assert.match(html, /Shots are not being evaluated while calibration is paused/);
});

test('the panel shows the detected DE1 read-only and offers no discovery consent', async () => {
  const h = harness(); h.ui.observe(h.info, .881);
  const m = await h.model();
  assert.deepEqual(m.target, { model: 'DE1Pro', serial: 'target' });
  assert.match(m.targetText, /Detected DE1: DE1Pro · target/);
  const html = h.page().body;
  assert.match(html, /Detected DE1/);
  assert.match(html, /id="target-machine"/);
  assert.equal((html.match(/type="checkbox"/g) || []).length, 1,
    'only the uncertain-write recovery keeps a confirmation checkbox');
  assert.ok(!/Calibrate this DE1|Confirm this machine|Not now|Enable calibration changes/.test(html),
    'no machine-selection consent and no retired setting name');
});

test('an observed switch invalidates the cached reading until the controller follows the machine', async () => {
  const h = harness(); h.ui.observe(h.info, .881);
  assert.equal((await h.model()).value, .881);
  h.info = { model: 'DE1Pro', serialNumber: 'other' }; h.current = 1.4;
  const during = await h.model();
  assert.equal(during.value, null, 'the previous machine reading is never presented as the new machine value');
  assert.equal(during.error, 'machine_changed');
  assert.match(during.notice, /different DE1/);
  assert.equal(during.canSetMode, false);
  assert.deepEqual(during.target, { model: 'DE1Pro', serial: 'other' });
  h.state.target = { model: 'DE1Pro', serial: 'other' };
  const after = await h.model();
  assert.equal(after.value, 1.4); assert.equal(after.error, null);
});

test('a draft is discarded when the card observes a different DE1', async () => {
  const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
  assert.match(e['target-machine'].textContent, /Detected DE1: DE1Pro · target/);
  selectMode(e, 'manual'); e['manual-value'].value = '1.900'; e['manual-value'].listeners.input();
  b.model.target = { model: 'DE1Pro', serial: 'other' };
  b.model.targetText = 'Detected DE1: DE1Pro · other'; b.model.context = 'switched';
  await b.timers[0]();
  assert.match(e['action-message'].textContent, /out of date/);
  assert.equal(e['apply-mode'].disabled, true);
  assert.match(e['target-machine'].textContent, /Detected DE1: DE1Pro · other/);
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.equal(b.commands.length, 0);
});

// The host's machine/info is cached/effective, so the panel may not treat a cached identity and value as the
// current machine without the inventory evidence the controller also requires. Its read is read-only
// correlation: it tells the controller what it saw, never binding or authorizing anything itself.
test('a cached machine/info without a connected inventory entry is never shown as the current machine', async () => {
  const h = harness(), before = JSON.stringify(h.state); h.ui.observe(h.info, .881);
  h.device = { state: 'disconnected', available: false };
  const m = await h.model();
  assert.equal(m.value, null, 'a cached value is not a current reading without inventory evidence');
  assert.equal(m.error, 'no_current_machine');
  assert.equal(m.target, null);
  assert.equal(m.targetText, 'No current DE1 detected');
  assert.match(m.controlsHelp, /Last detected DE1: DE1Pro · target/, 'the last seen machine is labelled as such, never as current');
  assert.equal(m.canSetMode, false);
  assert.deepEqual(h.reports.at(-1), { error: 'no_current_machine' });
  assert.equal(h.skin().surfaces[0].text, 'Cal —');
  assert.equal(JSON.stringify(h.state), before, 'the panel never writes controller state');
});

test('an uncertain, ambiguous or unreadable inventory is not current either', async () => {
  const h = harness(); h.ui.observe(h.info, .881);
  h.device = { state: 'connecting', available: true };
  assert.equal((await h.model()).error, 'machine_connection_uncertain');
  assert.deepEqual(h.reports.at(-1), { error: 'machine_connection_uncertain' });
  h.hook = null;
  h.devices = [{ name: 'DE1 machine', id: 'usb-a', type: 'machine', state: 'connected', available: true },
    { name: 'DE1 machine', id: 'usb-b', type: 'machine', state: 'connected', available: true }];
  const ambiguous = await h.model();
  assert.equal(ambiguous.error, 'ambiguous_current_machine');
  assert.equal(ambiguous.target, null);
  assert.match(ambiguous.notice, /More than one DE1 is connected/);
  h.devices = null; h.device = { state: 'connected', available: true };
  assert.equal((await h.model()).error, null, 'a single connected machine is current again');
});

test('a replaced DE1 is reported to the controller instead of being shown as verified current', async () => {
  const h = harness(), before = JSON.stringify(h.state); h.ui.observe(h.info, .881);
  h.info = { model: 'DE1Pro', serialNumber: 'other' }; h.current = 1.4;
  const m = await h.model();
  assert.equal(m.value, null, 'the old machine value is withheld until the controller follows the switch');
  assert.equal(m.error, 'machine_changed');
  assert.deepEqual(h.reports.at(-1), { machine: { model: 'DE1Pro', serial: 'other' } });
  assert.equal(JSON.stringify(h.state), before, 'reporting an identity never binds it here');
  // The same serial reporting another supported model is a different target identity too.
  h.info = { model: 'DE1Plus', serialNumber: 'target' };
  const model = await h.model();
  assert.equal(model.value, null);
  assert.equal(model.error, 'machine_changed');
  assert.deepEqual(h.reports.at(-1), { machine: { model: 'DE1Plus', serial: 'target' } });
});

test('a panel report that matches the bound controller target is still only a read-only correlation', async () => {
  const h = harness(); h.ui.observe(h.info, .881);
  const m = await h.model();
  assert.deepEqual(h.reports.at(-1), { machine: { model: 'DE1Pro', serial: 'target' } });
  assert.equal(m.value, .881); assert.equal(m.error, null);
});

test('an A → B → A machine change still invalidates a draft bound to the original context', async () => {
  const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
  selectMode(e, 'manual'); e['manual-value'].value = '1.900'; e['manual-value'].listeners.input();
  b.model.target = { model: 'DE1Pro', serial: 'other' }; b.model.targetText = 'Detected DE1: DE1Pro · other'; b.model.context = 'ctx-b';
  await b.timers[0]();
  b.model.target = { model: 'DE1Pro', serial: 'target' }; b.model.targetText = 'Detected DE1: DE1Pro · target'; b.model.context = 'ctx-a2';
  await b.timers[0]();
  assert.match(e['action-message'].textContent, /out of date/);
  assert.equal(e['apply-mode'].disabled, true, 'the original machine is back, but the draft belongs to a dead context');
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.equal(b.commands.length, 0);
  await e.refresh.listeners.click();
  assert.equal(e['manual-value'].value, '0.750', 'Check again clears the dead draft instead of reviving it');
});

// The controller may reject the panel's own observation during its cooldown, so an A → B → A reading can come back
// with the original profile and context still current. The draft belongs to the machine it was typed against, so the
// observed identity is part of its binding: returning to A must not revive it, and only Check again discards it.
test('a panel-observed A → B → A switch with an unchanged context never revives a draft', async () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const switches = [
    ['a different serial', { target: { model: 'DE1Pro', serial: 'other' }, targetText: 'Detected DE1: DE1Pro · other' }],
    ['a different model on the same serial', { target: { model: 'DE1Plus', serial: 'target' }, targetText: 'Detected DE1: DE1Plus · target' }],
    ['no detected identity', { target: null, targetText: 'No current DE1 detected' }],
  ];
  for (const [label, seen] of switches) {
    const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
    const home = { target: b.model.target, targetText: b.model.targetText };
    selectMode(e, 'manual'); e['manual-value'].value = '1.900'; e['manual-value'].listeners.input();
    assert.equal(b.model.context, 'epoch-1', label + ': setup uses the bound controller context');
    // The controller declined this observation during its cooldown: context, profile and mode stay A's.
    Object.assign(b.model, seen, { value: null, error: 'machine_changed', canSetMode: false });
    await b.timers[0]();
    assert.equal(e['apply-mode'].disabled, true, label + ': controls wait while the panel reads another machine');
    Object.assign(b.model, home, { value: .75, error: null, canSetMode: true });
    await b.timers[0]();
    assert.equal(b.model.context, 'epoch-1', label + ': the controller never followed the switch');
    await e['override-form'].listeners.submit({ preventDefault() {} });
    selectMode(e, 'auto'); await e['override-form'].listeners.submit({ preventDefault() {} }); await settle();
    assert.deepEqual(b.commands, [], label + ': no save is sent from the stale draft');
    assert.equal(e['apply-mode'].disabled, true, label + ': the draft stays blocked after returning to A');
    assert.equal(e['use-auto'].disabled, true, label + ': Auto stays blocked after returning to A');
    assert.match(e['action-message'].textContent, /out of date/, label + ': the page says it is out of date');
    await e.refresh.listeners.click();
    assert.equal(e['manual-value'].value, '0.750', label + ': Check again discards the draft');
    assert.equal(e['apply-mode'].disabled, false, label + ': Check again restores the controls');
  }
});

// The controller's routine observation fails on /devices too, and it clears its own target there. A panel that keeps
// its cached identity and value would then keep presenting the last machine as the detected one.
test('a controller inventory read failure invalidates a reading the panel had shown as current', () => {
  const h = harness(); h.ui.observe(h.info, .881);
  assert.equal(h.ui.model().targetText, 'Detected DE1: DE1Pro · target');
  assert.equal(h.ui.model().value, .881);
  h.ui.changed('read_failed:/devices');
  const m = h.ui.model();
  assert.equal(m.value, null, 'an unread inventory makes the cached value not current');
  assert.equal(m.error, 'read_failed:/devices');
  assert.equal(m.target, null);
  assert.equal(m.targetText, 'No current DE1 detected');
  assert.match(m.controlsHelp, /Last detected DE1: DE1Pro · target/, 'the last machine is labelled as last seen');
  assert.equal(m.canSetMode, false);
  assert.equal(h.skin().surfaces[0].text, 'Cal —');
  h.ui.observe(h.info, .881); h.ui.changed('new_target');
  assert.equal(h.ui.model().value, .881, 'a decision that is not a failed read keeps the current reading');
});

// The panel's own read must close its inventory bracket: a machine that disconnects, becomes ambiguous or is served by a
// replaced transport under the read is never presented or reported as the current one.
test('the panel rejects a machine that changed while its own inventory bracket was open', async () => {
  const cases = [
    ['a mid-read disconnection', 'no_current_machine', h => { h.device = { state: 'disconnected', available: false }; }],
    ['a mid-read ambiguity', 'ambiguous_current_machine', h => { h.devices = [
      { name: 'DE1 machine', id: 'usb-target', type: 'machine', state: 'connected', available: true },
      { name: 'DE1 machine', id: 'usb-other', type: 'machine', state: 'connected', available: true }]; }],
    ['a mid-read transport replacement', 'machine_changed', h => { h.devices = [
      { name: 'DE1 machine', id: 'usb-replaced', type: 'machine', state: 'connected', available: true }]; }],
  ];
  for (const [label, reason, change] of cases) {
    const h = harness(); h.ui.observe(h.info, .881);
    let reads = 0;
    h.hook = route => { if (route === '/devices' && ++reads === 2) change(h); };
    const m = await h.model();
    assert.equal(reads, 2, label + ': the panel closes its bracket');
    assert.equal(m.value, null, label + ': a reading whose inventory moved is not current');
    assert.equal(m.error, reason, label);
    assert.equal(m.target, null, label);
    assert.deepEqual(h.reports.at(-1), { error: reason }, label + ': the failure is reported, never a current machine');
    assert.equal(h.skin().surfaces[0].text, 'Cal —', label);
  }
});

// A browser whose refresh fails cannot know the machine it last showed is still connected, so it must stop calling it
// the detected DE1 and must not save anything from the now-invalid model.
test('a failed browser refresh clears the current target claim and keeps a draft from being saved', async () => {
  const b = browser(), e = b.elements; await new Promise(resolve => setImmediate(resolve));
  assert.match(e['target-machine'].textContent, /Detected DE1: DE1Pro · target/);
  b.model.lastDetected = { model: 'DE1Pro', serial: 'target' };
  selectMode(e, 'manual'); e['manual-value'].value = '1.900'; e['manual-value'].listeners.input();
  b.offline = true; await e.refresh.listeners.click();
  assert.equal(e.value.textContent, '—');
  assert.match(e['target-machine'].textContent, /Last detected DE1: DE1Pro · target is not verified now/);
  assert.ok(!/Detected DE1:/.test(e['target-machine'].textContent), 'the last machine is never presented as detected');
  for (const id of ['manual-value', 'apply-mode', 'use-auto']) assert.equal(e[id].disabled, true, id + ' needs Check again');
  await e['override-form'].listeners.submit({ preventDefault() {} });
  assert.equal(b.commands.length, 0, 'a draft from the invalidated model is never saved');
  b.offline = false; await e.refresh.listeners.click();
  assert.match(e['target-machine'].textContent, /Detected DE1: DE1Pro · target/);
  assert.equal(e['apply-mode'].disabled, false);
  // A page that never had a current machine has nothing to label as last seen.
  const unknown = browser(); unknown.model.target = null; unknown.model.targetText = 'No current DE1 detected';
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(unknown.elements['target-machine'].textContent, 'No current DE1 detected');
  unknown.offline = true; await unknown.elements.refresh.listeners.click();
  assert.equal(unknown.elements['target-machine'].textContent, 'No current DE1 detected', 'without a last-seen machine the card is explicitly unknown');
});

test('the model exposes the exact profile hash, its owner and the identity state', async () => {
  const h = harness();
  h.state.profile.hash = 'profile:0123456789abcdef0123';
  h.state.profile.owner = { hash: 'profile:0123456789abcdef0123', title: 'Filter 3', value: 2, machine: 'target', remembered: false };
  const model = await h.model();
  assert.equal(model.profileHash, 'profile:0123456789abcdef0123');
  assert.deepEqual(model.owner, h.state.profile.owner);
  assert.equal(model.identity, null);
  const html = h.page().body;
  assert.match(html, /Profile identity/); assert.match(html, /Manual owner/);
  assert.match(html, /id="identity-panel"[^>]*hidden/);
});

test('an optional legacy rebinding is storage-only, names its source and sends no command', async () => {
  const h = harness();
  h.state.identity = { reason: 'legacy_manual_rebinding_available', available: true, optional: true,
    hash: 'profile:0123456789abcdef0123', profileHash: 'profile:0123456789abcdef0123', profileKey: 'filter3',
    context: 'review-1', title: 'Filter 3', source: 't:Filter 3', serial: 'target', value: 2 };
  const b = browser(h), e = b.elements;
  b.model.identity = h.state.identity;
  await new Promise(resolve => setImmediate(resolve));
  await b.timers[0]();
  assert.equal(e['identity-panel'].hidden, false);
  assert.match(e['identity-summary'].textContent, /profile:0123456789abcdef0123/);
  assert.match(e['identity-summary'].textContent, /target/);
  assert.match(e['identity-values'].textContent, /old title-keyed Manual value ×2\.000 under t:Filter 3/);
  assert.equal(e['identity-manual'].textContent, 'Keep ×2.000 in Manual for this version');
  assert.equal(e['identity-manual'].disabled, false);
  await e['identity-manual'].listeners.click();
  assert.deepEqual(b.identities, [{ binding: true, mode: 'manual', source: 't:Filter 3', context: 'review-1',
    profileKey: 'filter3', profileHash: 'profile:0123456789abcdef0123', value: 2 }]);
  assert.equal(b.commands.length, 0, 'a rebinding never sends a calibration command');
  assert.match(e['action-message'].textContent, /Kept ×2\.000 in Manual for Filter 3\. No calibration change was sent\./);
  assert.equal(e['identity-panel'].hidden, true);
});

test('an unreadable profile identity explains what to update and offers no identity action', async () => {
  const h = harness();
  h.state.held = 'profile_identity_unavailable'; h.state.canSetMode = false; h.state.profile.hash = null;
  h.state.identity = { reason: 'profile_identity_unavailable', available: false, hash: null, profileHash: null,
    profileKey: 'filter3', context: 'review-1', title: 'Filter 3', source: null, serial: 'target', value: null };
  const model = await h.model();
  assert.match(model.notice, /does not report a usable profile content hash/);
  assert.match(model.notice, /Update Decaid/);
  assert.match(model.controlsHelp, /Update Decaid/);
  assert.equal(model.profileHash, null);
  assert.equal(model.compatibility, null, 'an unreadable hash is not name-based compatibility mode');
  const html = h.page().body;
  assert.match(html, /id="identity-panel"[^>]*hidden/);
});

test('name-based compatibility mode is labelled and names its weaker identity', async () => {
  const h = harness();
  h.state.profile = { key: 'filter3', hash: null, title: 'Filter 3', mode: 'auto', compatibility: 'name',
    manualValue: null, rememberedManual: null };
  h.state.identity = null;
  const model = await h.model();
  assert.equal(model.compatibility, 'name');
  assert.equal(model.profileHash, null);
  assert.match(model.notice, /Name-based compatibility mode/);
  assert.match(model.notice, /exact name/);
  assert.match(model.notice, /two profiles with the same name share that value/);
  assert.match(model.notice, /a renamed profile starts Automatic while the old name keeps its own value/,
    'a rename is a new identity in this mode, never a kept value');
  assert.ok(!/Renaming a profile keeps its Manual value/.test(model.notice), 'the hash-mode rename rule is not shown here');
  assert.match(model.controlsHelp, /exact name/);
  assert.equal(model.canSetMode, true, 'compatibility mode still offers the normal controls');
  const b = browser(h), e = b.elements;
  b.model.profile = h.state.profile; b.model.compatibility = 'name';
  b.model.profileHash = null; b.model.notice = model.notice;
  await new Promise(resolve => setImmediate(resolve));
  await b.timers[0]();
  assert.match(e['identity'].textContent, /Name-based compatibility mode/);
  assert.equal(e['identity-panel'].hidden, true, 'no hash means no legacy rebinding panel');
});

test('a staged Manual choice is shown as saved but not applied', async () => {
  const h = harness();
  h.state.profile = { key: 'filter3', hash: 'profile:0123456789abcdef0123', title: 'Filter 3', mode: 'manual',
    manualValue: 2, rememberedManual: 2, awaitingApply: true };
  const model = await h.model();
  assert.equal(model.mode, 'Manual ×2.000 saved — not applied yet');
  assert.equal(model.profile.awaitingApply, true);
});

test('the optional legacy panel never offers an unbound choice and sends the named source only', async () => {
  const h = harness();
  h.state.identity = { reason: 'legacy_manual_rebinding_available', available: true, optional: true,
    hash: 'profile:0123456789abcdef0123', profileHash: 'profile:0123456789abcdef0123', profileKey: 'filter3',
    context: 'review-1', title: 'Filter 3', source: 't:Filter 3', serial: 'target', value: 2 };
  const b = browser(h), e = b.elements;
  b.model.identity = h.state.identity;
  await new Promise(resolve => setImmediate(resolve));
  await b.timers[0]();
  assert.equal(e['identity-panel'].hidden, false);
  await e['identity-auto'].listeners.click();
  assert.deepEqual(b.identities, [{ binding: true, mode: 'auto', source: 't:Filter 3', context: 'review-1',
    profileKey: 'filter3', profileHash: 'profile:0123456789abcdef0123' }]);
  assert.equal(b.commands.length, 0);
  assert.match(e['action-message'].textContent, /Automatic selected for Filter 3\. No calibration change was sent\./);
});

test('an unreadable machine during an automatic startup wait still gives automatic guidance, not Check again', async () => {
  // The panel's own bracket read keeps failing (the value stays unavailable), and the controller is waiting for a safe
  // startup. The notice must describe the automatic wait, not send the operator to Check again for an ordinary
  // disconnection/connecting/read failure. Only a genuine safety pause keeps its own recovery guidance.
  const h = harness();
  h.ui.observe(h.info, .881);
  h.state.ready = false;
  h.state.canSetMode = false; h.state.canRetryRead = false;
  h.state.startup = { reason: 'read_failed:/machine/info', attempts: 3, automatic: true };
  for (const failure of ['offline', 'invalid_reading', 'machine_changed']) {
    h.fail = true;
    if (failure !== 'offline') h.hook = () => { throw new Error(failure); };
    const m = await h.model();
    assert.equal(m.value, null, failure + ': the value stays unavailable');
    assert.equal(m.error !== null, true, failure + ': the read failure is still reported');
    assert.match(m.mode, /automatically/i);
    assert.match(m.notice, /automatically|by itself/i, failure + ': automatic startup guidance is shown');
    assert.doesNotMatch(m.notice, /tap Check again/i, failure + ': no operator retry is demanded for startup');
    assert.equal(m.canRetryRead, false, failure);
    h.hook = null;
  }
  // A genuine safety pause is unchanged: its own guidance wins over the automatic wait copy.
  h.fail = true;
  h.state.startup = null; h.state.held = 'external_change_detected';
  h.state.shotsSkippedWhilePaused = { active: true, count: 0, lastShotId: null, lastAt: null };
  const paused = await h.model();
  assert.equal(paused.mode, 'Calibration paused');
  assert.match(paused.notice, /changed outside this plugin/i, 'the safety-pause guidance is preserved');
  assert.doesNotMatch(paused.notice, /automatically/i);
});
