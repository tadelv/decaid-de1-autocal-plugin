const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { buildPlugin } = require('../tools/build-plugin');

// Compiled controller plus the actual generated page client, sharing one simulated host.
const payload = buildPlugin();
const serial = 'trial-de1';
// Test-only stand-in for the host's existing content hash: metadata does not change it, recipe content does.
function contentOf(p) { const { title, author, notes, ...rest } = p; return rest; }
const profileHashOf = p => 'profile:' + crypto.createHash('sha256').update(JSON.stringify(contentOf(p))).digest('hex').slice(0, 20);
function withHostHash(workflow) { const copy = structuredClone(workflow); if (copy.profileHash === undefined) copy.profileHash = profileHashOf(copy.profile); return copy; }
function retargetShot(s, p) { s.workflow.profile = structuredClone(p); s.workflow.profileHash = profileHashOf(p); return s; }
const bindingOf = (m, p) => m && m.bindings && m.bindings[profileHashOf(p)] ? m.bindings[profileHashOf(p)].value : undefined;
const rememberedOf = (m, p) => m && m.remembered && m.remembered[profileHashOf(p)] ? m.remembered[profileHashOf(p)].value : undefined;
const filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };

function runtime(saved) {
  let plugin, stored = saved;
  const posts = [], writes = [];
  const h = { current: 1, state: 'idle', infoUnavailable: false, workflow: { profile: structuredClone(filter) }, machine: { model: 'DE1Pro', serialNumber: serial },
    history: [{ timestamp: '2026-11-26T12:00:00.000000' }], posts, writes, hook: null, stored: () => structuredClone(stored) };
  plugin = vm.runInNewContext(payload.plugin + '\ncreatePlugin', {
    setTimeout, clearTimeout,
    fetch: async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (h.hook) await h.hook(path, init);
      if (path === '/api/v1/machine/info' && h.infoUnavailable) return { ok: false, status: 503, json: async () => ({}) };
      let body;
      if (path === '/api/v1/machine/info') body = h.machine;
      else if (path === '/api/v1/devices') body = [{ name: 'DE1 machine', id: 'usb-' + h.machine.serialNumber, type: 'machine', state: 'connected', available: true }];
      else if (path === '/api/v1/workflow') body = withHostHash(h.workflow);
      else if (path === '/api/v1/machine/state') body = { state: { state: h.state } };
      else if (path === '/api/v1/machine/calibration') {
        if (init.method === 'POST') { posts.push(JSON.parse(init.body)); h.current = JSON.parse(init.body).flowMultiplier; }
        body = { flowMultiplier: h.current };
      } else if (path === '/api/v1/shots') body = { items: h.history };
      else throw new Error('unexpected route ' + url);
      return { ok: true, status: 200, json: async () => structuredClone(body) };
    },
  })({ log() {}, storage(command) {
    if (command.type !== 'write') return;
    stored = structuredClone(command.data); writes.push(stored);
    queueMicrotask(() => plugin.onEvent({ name: 'storageWrite', payload: structuredClone(stored) }));
  } });
  h.plugin = plugin;
  h.status = () => JSON.parse(plugin.__httpRequestHandler({ endpoint: 'status' }).body);
  h.handle = async request => await plugin.__httpRequestHandler(request);
  h.event = async name => await plugin.onEvent({ name, payload: {} });
  h.mode = async (mode, value) => {
    const s = h.status();
    return await h.handle({ endpoint: 'mode', method: 'POST', body: { mode, value, profileKey: s.profile && s.profile.key, context: s.context } });
  };
  h.start = async () => {
    plugin.onLoad({ Enabled: true });
    await plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: stored } });
  };
  return h;
}

// Oleg's report: the paused command was 2.000, the read-back is now 1.000, the other profile is Manual 1.000.
async function seed(mode) {
  const seed = runtime(null);
  seed.current = 2; await seed.start();
  const filterKey = seed.status().profile.key;
  seed.workflow = { profile: structuredClone(dflow) }; await seed.event('workflowUpdated');
  assert.equal((await seed.mode('manual', 1)).status, 200);
  if (mode === 'manual') {
    seed.workflow = { profile: structuredClone(filter) }; await seed.event('workflowUpdated');
    assert.equal((await seed.mode('manual', 2)).status, 200);
  }
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[filterKey] = mode === 'manual' ? { target: 1.35, applied: 1.13 } : { target: 2, applied: 2 };
  saved.pending = { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' };
  return { saved, filterKey };
}

async function held(mode) {
  const { saved } = await seed(mode), h = runtime(saved);
  h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  assert.ok(h.status().held, 'a saved intent must hold the controller');
  assert.equal(h.posts.length, 0);
  return h;
}

function open(h) {
  const html = h.plugin.__httpRequestHandler({ endpoint: 'ui', method: 'GET', query: {}, headers: {} }).body;
  const elements = {};
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    const element = { textContent: '', listeners: {}, blur() {}, addEventListener(type, fn) { this.listeners[type] = fn; },
      removeEventListener(type) { delete this.listeners[type]; }, getBoundingClientRect() { return { width: 440, height: 570 }; } };
    Object.defineProperty(element, 'innerHTML', { set() { throw new Error('Never inject remote HTML'); } });
    elements[match[1]] = element;
  }
  const page = { commands: [], recoveries: [], requests: [] };
  const document = { hidden: false, getElementById: id => elements[id], addEventListener() {}, removeEventListener() {} };
  const window = { parent: { postMessage() {} }, location: { href: 'http://tablet:8080/api/v1/plugins/test/ui?embed=1' },
    addEventListener() {}, removeEventListener() {}, history: { back() {} } };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document, window, URL, AbortController,
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 2, clearInterval() {},
    fetch: async (url, init = {}) => {
      const endpoint = new URL(url).pathname.split('/').pop(), body = init.body ? JSON.parse(init.body) : undefined;
      page.requests.push(endpoint);
      if (init.method === 'POST') page[endpoint === 'recover' ? 'recoveries' : 'commands'].push(body);
      const answer = await h.plugin.__httpRequestHandler({ endpoint, method: init.method || 'GET', body, query: {}, headers: {} });
      return { ok: answer.status < 400, status: answer.status, json: async () => JSON.parse(answer.body) };
    },
  });
  return Object.assign(page, { elements });
}

test('the generated page shows an automatic startup wait and never routes it through Check again', { timeout: 8000 }, async () => {
  const h = runtime(null); h.infoUnavailable = true;
  try {
    await h.start();
    assert.equal(h.status().held, null, 'an unreadable machine during startup is availability, not a pause');
    assert.equal(h.status().startup.reason, 'read_failed:/machine/info');
    // The panel is opened while the machine is STILL unreadable: this is the case the operator actually sees, and its
    // notice must explain the automatic wait rather than send them to Check again.
    const page = open(h); await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.elements.value.textContent, '—', 'the value stays unavailable while the machine cannot be read');
    assert.match(page.elements.mode.textContent, /automatically/i);
    assert.match(page.elements.message.textContent, /automatically/i);
    assert.match(page.elements.message.textContent, /not readable right now/i, 'the unreadable machine is still disclosed');
    assert.doesNotMatch(page.elements.message.textContent, /Check again/, 'no operator retry is demanded for a startup wait');
    assert.equal(page.elements['recovery-panel'].hidden, true, 'a startup wait is not a recovery review');
    assert.equal(h.status().ready, false, 'page polling must not secretly rearm calibration');
    assert.equal(page.recoveries.length, 0);
    // Check again on the page sends no recovery request while only availability is missing.
    await page.elements.refresh.listeners.click();
    assert.equal(page.recoveries.length, 0);
    h.infoUnavailable = false;
    // The host's own machine event finishes the same startup: no page request, no operator action.
    await h.event('stateUpdate');
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.status().ready, true);
    assert.equal(h.status().held, null);
    await page.elements.refresh.listeners.click();
    assert.match(page.elements.mode.textContent, /Automatic/);
    assert.equal(page.recoveries.length, 0);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

for (const mode of ['manual', 'auto']) test(`the generated page accepts an outside ${mode} edit without a pending write or a reset`, async () => {
  const seed = runtime(null); let h;
  try {
    seed.current = 2; await seed.start(); await seed.mode('manual', 2);
    if (mode === 'auto') await seed.mode('auto');
    const saved = seed.stored(); seed.plugin.onUnload();
    h = runtime(saved); h.current = mode === 'manual' ? 1 : 2; await h.start();
    if (mode === 'auto') { h.current = 1; await h.mode('manual', 2); }
    assert.equal(h.status().held, 'external_change_detected');
    assert.equal(h.status().unresolvedIntent, null);
    const page = open(h); await new Promise(resolve => setImmediate(resolve));
    const e = page.elements;
    assert.equal(e['recovery-panel'].hidden, false);
    assert.match(e['recovery-values'].textContent, mode === 'manual' ? /Mode: Manual · current machine value ×1\.000/
      : /Mode: Automatic · current machine value ×1\.000/);
    assert.doesNotMatch(e['recovery-values'].textContent, /paused request/);
    assert.match(e.recover.textContent, /Use ×1\.000 and resume/);
    assert.match(e['recovery-confirm-text'].textContent, /checked this machine and current value/);
    e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
    await e.recover.listeners.click();
    assert.equal(page.recoveries.length, 1); assert.equal(page.recoveries[0].action, 'accept_current');
    assert.equal(page.recoveries[0].confirmCurrent, true); assert.equal(page.recoveries[0].confirmSettled, undefined);
    assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, mode);
    assert.equal(h.status().profile.manualValue, mode === 'manual' ? 1 : null);
    assert.equal(h.status().profile.rememberedManual, mode === 'manual' ? 1 : 2);
    assert.equal(e['manual-value'].value, mode === 'manual' ? '1.000' : '2.000'); assert.equal(h.posts.length, 0);
  } finally { seed.plugin.onUnload(); h?.plugin.onUnload(); }
});

test('the generated page commits an Automatic reload through the compiled controller with zero commands', async () => {
  const h = await held('auto'), page = open(h);
  await new Promise(resolve => setImmediate(resolve));
  const e = page.elements;
  assert.equal(e['recovery-panel'].hidden, false);
  assert.match(e['recovery-summary'].textContent, /Filter3/);
  assert.match(e['recovery-values'].textContent, /Mode: Automatic · paused request ×2\.000 · current machine value ×1\.000/);
  assert.equal(e.recover.textContent, 'Keep ×1.000 in Automatic'); assert.equal(e.recover.disabled, true);
  await e.recover.listeners.click(); assert.equal(page.recoveries.length, 0);
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await e.recover.listeners.click();
  assert.equal(page.recoveries.length, 1); assert.equal(page.recoveries[0].action, 'reload_current');
  assert.equal(page.recoveries[0].confirmSettled, true); assert.equal(page.recoveries[0].value, 1);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'auto');
  assert.equal(h.posts.length, 0, 'recovery must never send a calibration command');
  assert.equal(h.stored().machines['s:' + serial].expected, 1);
  assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_reload_current');
  assert.match(e['action-message'].textContent, /Kept ×1\.000 in Automatic for Filter3\. No new calibration change was sent\./);
  assert.match(e.mode.textContent, /Automatic/); assert.equal(e['recovery-panel'].hidden, true);
  const restart = runtime(h.stored()); restart.current = 1; restart.workflow = { profile: structuredClone(filter) };
  await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.posts.length, 0);
});

test('the generated page keeps a Manual profile in Manual and adopts only the read-back', async () => {
  const h = await held('manual'), page = open(h);
  await new Promise(resolve => setImmediate(resolve));
  const e = page.elements;
  assert.match(e['recovery-values'].textContent, /Mode: Manual · paused request ×2\.000 · current machine value ×1\.000/);
  assert.equal(e.recover.textContent, 'Keep ×1.000 in Manual');
  e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
  await e.recover.listeners.click();
  assert.equal(page.recoveries[0].action, 'reload_current'); assert.equal(page.recoveries[0].value, 1);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 1); assert.equal(h.posts.length, 0);
  const m = h.stored().machines['s:' + serial];
  assert.equal(bindingOf(m, filter), 1); assert.equal(bindingOf(m, dflow), 1);
  assert.deepEqual(m.programs[h.status().profile.key], { target: 1.35, applied: 1.13 });
  assert.match(e['action-message'].textContent, /Kept ×1\.000 in Manual for Filter3/);
});

test('a stale page request without the reload discriminator cannot accept the differing read-back', async () => {
  const h = await held('auto');
  const review = JSON.parse((await h.handle({ endpoint: 'view', method: 'GET' })).body).recovery, before = h.stored();
  const response = await h.handle({ endpoint: 'recover', method: 'POST',
    body: { context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true } });
  assert.equal(response.status, 409);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0);
  assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
});

// Issue #8 through the compiled controller and the actual generated page: profile A's write is accepted, the
// operator switches to profile B while the plugin is verifying it, and the pause must stay reviewable instead of
// becoming a permanent dead end. Nothing here resumes automatically or resends A's command.
test('the generated page resolves a profile switch during verification with an explicit cross-profile reload', async () => {
  const h = runtime(null);
  try {
    h.current = 1; await h.start();
    const filterKey = h.status().profile.key;
    let switched = false, later = null;
    h.hook = (path, init) => {
      if (switched || !init || init.method !== 'POST') return;
      switched = true;
      h.workflow = { profile: structuredClone(dflow) };
      later = h.event('workflowUpdated'); // never awaited inside the fetch: the accepted POST still resolves
    };
    await h.mode('manual', 2);
    await later;
    assert.equal(h.posts.length, 1, 'ISSUE8_PAGE_ZERO_RECOVERY_POSTS: A\'s accepted command is sent once');
    assert.equal(h.current, 2);
    const held = h.status();
    assert.equal(held.held, 'write_verification_failed');
    assert.equal(held.profile.title, dflow.title, 'the active profile is B');
    assert.equal(held.unresolvedIntent.key, filterKey, 'A still owns the paused intent');
    const review = JSON.parse((await h.plugin.__httpRequestHandler({ endpoint: 'view', method: 'GET' })).body).recovery;
    assert.equal(review.available, true, 'ISSUE8_PAGE_CROSS_PROFILE_AVAILABLE: the paused plugin is not a dead end');
    assert.equal(review.profileChanged, true);
    assert.equal(review.profileKey, held.profile.key);
    assert.equal(review.command, 2); assert.equal(review.value, 2); assert.equal(review.mode, 'auto');
    const page = open(h); await new Promise(resolve => setImmediate(resolve));
    const e = page.elements;
    assert.equal(e['recovery-panel'].hidden, false, 'ISSUE8_PAGE_CROSS_PROFILE_AVAILABLE');
    assert.match(e['recovery-summary'].textContent, /D-Flow/);
    assert.match(e['recovery-values'].textContent, /Mode: Automatic/);
    assert.match(e['recovery-values'].textContent, /paused change was for another profile/,
      'ISSUE8_PAGE_CROSS_PROFILE_PROVENANCE: the page names the differing profile');
    assert.match(e.message.textContent, /Shots are not being evaluated while calibration is paused/,
      'ISSUE8_PAGE_SHOT_SKIP_VISIBLE: the pause says shots are being skipped');
    assert.equal(e.recover.textContent, 'Keep ×2.000 in Automatic');
    e['recovery-confirm'].checked = true; e['recovery-confirm'].listeners.change();
    await e.recover.listeners.click();
    assert.equal(page.recoveries.length, 1);
    assert.equal(page.recoveries[0].action, 'reload_current');
    assert.equal(page.recoveries[0].profileKey, review.profileKey);
    assert.equal(page.recoveries[0].confirmSettled, true);
    assert.equal(h.posts.length, 1, 'ISSUE8_PAGE_ZERO_RECOVERY_POSTS: recovery sends no calibration command');
    assert.equal(h.status().held, null); assert.equal(h.status().profile.title, dflow.title);
    assert.equal(h.status().profile.mode, 'auto');
    assert.match(e['action-message'].textContent, /Kept ×2\.000 in Automatic for D-Flow \/ Step-down\. No new calibration change was sent\./);
    assert.equal(e['recovery-panel'].hidden, true);
    const saved = h.stored().machines['s:' + serial];
    assert.deepEqual(saved.programs[review.profileKey], { target: 2, applied: 2 });
    assert.deepEqual(saved.programs[filterKey], { target: 1, applied: 1 },
      'ISSUE8_PAGE_CROSS_PROFILE_PROVENANCE: A keeps its own starting record, not B\'s checked value');
    assert.equal(h.stored().lastRecovery.previousIntent.key, filterKey);
  } finally { h.plugin.onUnload(); }
});

// Issue #8 P2 through the compiled controller and the actual generated page: a prepared recovery belongs to the
// profile it was prepared for, so the page must not offer a request that cannot be honoured and must name the
// profile the operator has to select instead. A legacy action-omitted request cannot overwrite it either.
test('the generated page offers no recovery while a prepared reload belongs to another profile', async () => {
  const { saved } = await seed('auto');
  saved.lastRecovery = { authority: 'operator_confirmed_reload_current', status: 'prepared', intent: 'paused-intent',
    previousIntent: structuredClone(saved.pending), previous: { expected: 2, baseline: 2, program: null, override: null },
    attempts: 1, firstAt: '2026-11-26T12:00:00.000Z', mode: 'auto', serial, profileKey: 'p:another-profile',
    profileTitle: 'D-Flow / Step-down', value: 1, command: 2, cutoff: Date.now(), confirmedSettled: true,
    calibrationCommandSent: false, at: '2026-11-26T12:00:00.000Z' };
  const h = runtime(saved);
  h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const page = open(h); await new Promise(resolve => setImmediate(resolve));
    const e = page.elements, review = h.status().recovery;
    assert.equal(review.available, false, 'ISSUE8_PAGE_PREPARED_PROFILE_BINDING: the third profile is not reviewable');
    assert.equal(review.reason, 'prepared_profile_mismatch');
    assert.equal(review.preparedProfileTitle, 'D-Flow / Step-down');
    assert.equal(e['recovery-panel'].hidden, false);
    assert.match(e['recovery-summary'].textContent, /is already prepared\. Select D-Flow \/ Step-down to finish it/,
      'ISSUE8_PAGE_PREPARED_PROFILE_ACTION: the page names the profile to select');
    assert.equal(e.recover.disabled, true); assert.equal(e['recovery-confirm'].disabled, true);
    const before = h.stored();
    const legacy = await h.handle({ endpoint: 'recover', method: 'POST',
      body: { context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true } });
    assert.equal(legacy.status, 409, 'ISSUE8_PAGE_PREPARED_PROFILE_BINDING: no legacy request may overwrite it');
    assert.equal(JSON.parse(legacy.body).saved, undefined);
    assert.deepEqual(h.stored(), before);
    assert.equal(h.stored().lastRecovery.status, 'prepared');
    assert.equal(h.stored().lastRecovery.profileKey, 'p:another-profile');
    assert.equal(h.posts.length, 0, 'ISSUE8_PAGE_ZERO_RECOVERY_POSTS');
  } finally { h.plugin.onUnload(); }
});
