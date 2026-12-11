const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { buildPlugin } = require('../tools/build-plugin');
const { fitFlowZeroLag, fitFlow } = require('../tools/experimental-flow-fit');
const payload = buildPlugin();
const profile = { title: 'Trial', version: '1', steps: [{ name: 'pour' }] };
const serial = 'trial-de1';
// Test-only stand-in for Decaid's host-computed content hash: title/author/notes are metadata, everything else is the
// profile content the host actually hashes. The plugin never computes this value itself.
function contentOf(p) { const { title, author, notes, parentId, parent, recordId, id, metadataHash, compoundHash, ...rest } = p; return rest; }
const profileHashOf = p => 'profile:' + crypto.createHash('sha256').update(JSON.stringify(contentOf(p))).digest('hex').slice(0, 20);
function withHostHash(workflow) {
  const copy = structuredClone(workflow);
  if (copy.profileHash === undefined) copy.profileHash = profileHashOf(copy.profile);
  return copy;
}
// Manual ownership is stored per exact host content hash, never by title.
const otherProgram = { title: 'Other program', version: '2', steps: [{ name: 'other pour' }] };
const bindingOf = (m, p) => m && m.bindings && m.bindings[profileHashOf(p)] ? m.bindings[profileHashOf(p)].value : undefined;
const rememberedOf = (m, p) => m && m.remembered && m.remembered[profileHashOf(p)] ? m.remembered[profileHashOf(p)].value : undefined;
// A shot's embedded workflow carries the same host content hash as the live workflow it was recorded with.
function retargetShot(s, p) { s.workflow.profile = structuredClone(p); s.workflow.profileHash = profileHashOf(p); return s; }
function shot(id = 'new', multiplier = 1.45, second = 1, duration = 10) {
  return { id, timestamp: `2026-11-26T12:00:${String(second).padStart(2, '0')}.000001`,
    workflow: { profile: structuredClone(profile), profileHash: profileHashOf(profile),
      machine: { model: 'DE1Pro', serialNumber: serial, provenanceStatus: 'captured', flowCalibration: 1.13 } },
    measurements: Array.from({ length: duration * 4 + 1 }, (_, i) => {
      const t = i / 4;
      return { machine: { timestamp: t, state: { state: 'espresso' }, profileFrame: 0, pressure: 6, flow: 2 * 1.13 },
        scale: { timestamp: t, weight: 10 + 2 * multiplier * t, weightFlow: 2 * multiplier } };
    }) };
}
// Two test-only seams, inserted into a private copy of the generated source: a hook the plugin's own check() can be
// paused at, and a handle on the functions it already has. They let a test interleave two continuations, which the
// single serialized chain keeps apart in normal operation. Neither exists in src/plugin.js or in the built bundle.
function instrumented(source) {
  const patched = source
    .replace("function createPlugin(host) {\n  'use strict';", "function createPlugin(host) {\n  'use strict';\n  var __seam = host.__seam || {};")
    .replace('  async function check(s, token, p) {', '  async function check(s, token, p) {\n    if (__seam.check) await __seam.check(s, token, p);')
    .replace('    var s = initial || await snapshot(true);\n    if (!s) return;\n    if (!await check(s, token, { key: activeKey, serial: s.serial, hash: activeHash })) return;',
      '    var s = initial || await snapshot(true);\n    if (!s) return;\n    if (!await check(s, token, { key: activeKey, serial: s.serial, hash: activeHash })) return;\n    if (__seam.afterActivateCheck) await __seam.afterActivateCheck();')
    .replace('    id: ID, version: VERSION,', '    id: ID, version: VERSION,\n    __internals: function () { return { activate: activate, apply: apply, serialized: serialized, pending: function () { return pending; }, generation: function () { return generation; } }; },');
  assert.match(patched, /__seam\.check/); assert.match(patched, /afterActivateCheck/); assert.match(patched, /__internals/);
  return patched;
}

// Pauses the first check the plugin runs after pause(), until release(), so a test can act in that window. Both
// halves are bounded, and every test below releases in a finally, so a failing assertion can never leave a pending
// promise behind and hang the runner.
function seamedCheck() {
  const gate = { armed: false, release: () => {} };
  function bounded(name, arm) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('seam ' + name + ' was never reached')), 5000);
      arm(() => { clearTimeout(timer); resolve(); });
    });
  }
  gate.hook = async () => {
    if (!gate.armed) return;
    gate.armed = false; gate.signal();
    await bounded('release', done => { gate.release = done; });
  };
  gate.pause = () => {
    gate.armed = true;
    gate.entered = bounded('pause', done => { gate.signal = done; });
  };
  return gate;
}

// A controlled clock for the retry throttle: the plugin's only time source is Date.now().
function controlledClock(start = Date.parse('2026-11-26T12:00:00.000Z')) {
  const clock = { now: start, tick(ms) { clock.now += ms; return clock.now; } };
  class Clock extends Date {
    constructor(...args) { if (args.length) super(...args); else super(clock.now); }
    static now() { return clock.now; }
  }
  clock.Date = Clock;
  return clock;
}

function controlledTimers(clock) {
  const jobs = new Map(); let next = 0;
  return {
    setTimeout(fn, delay) { const id = ++next; jobs.set(id, { fn, at: clock.now + delay }); return id; },
    clearTimeout(id) { jobs.delete(id); },
    get size() { return jobs.size; },
    async next() {
      await new Promise(resolve => setImmediate(resolve));
      const job = [...jobs].sort((a, b) => a[1].at - b[1].at)[0];
      if (!job) return false;
      jobs.delete(job[0]); clock.tick(Math.max(0, job[1].at - clock.now)); job[1].fn();
      await new Promise(resolve => setImmediate(resolve)); return true;
    },
  };
}

// Every harness runs the plugin on an explicit clock so its readings, retry windows and the readiness fence are
// deterministic. The base is the fixture timeline (2026-11-26T12:00:00Z) and it does not advance on its own: a test that
// needs time to pass ticks its own clock, and a test that needs an exact instant passes one in.
const FIXTURE_EPOCH = Date.parse('2026-11-26T12:00:00.000Z');

function harness(options = {}) {
  const calls = [], writes = [], posts = [];
  let plugin, stored = options.saved, acknowledged = options.saved;
  const clock = options.clock || controlledClock(FIXTURE_EPOCH);
  const h = { current: 1.13, state: 'idle', workflow: { profile: structuredClone(profile) },
    machine: { model: 'DE1Pro', serialNumber: serial }, connection: 'connected', devices: null, shots: options.shots || [shot()],
    history: [{ timestamp: '2026-11-26T12:00:00.000000' }], clock, calls, writes, posts,
    failStorage: false, failStorageAt: null, persistThenThrow: false, storageAttempts: 0, holdAckAt: null, holdAckWhere: null, heldAck: null, failPost: false, wrongReadback: false, hook: null, ackHook: null, response: null,
    noProfileHash: false,
    status: () => JSON.parse(plugin.__httpRequestHandler({ endpoint: 'status' }).body),
    stored: () => structuredClone(stored),
    // The state the host actually acknowledged: what a restart-after-unload/hard-kill may find persisted.
    acked: () => structuredClone(acknowledged),
    async mode(mode, value, extra = {}) {
      const s = h.status();
      return await plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: { mode, value, profileKey: s.profile?.key, context: s.context, ...extra } });
    },
    async start(settings = { Enabled: true }) {
      plugin.onLoad(settings);
      if (options.failRead) return;
      await plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: stored } });
    },
    async event(name, payload) { await plugin.onEvent({ name, payload }); },
    async wake() {
      h.state = 'sleeping'; await h.event('stateUpdate', { state: { state: h.state } });
      h.state = 'idle'; await h.event('stateUpdate', { state: { state: h.state } });
    },
    async view() { return JSON.parse((await plugin.__httpRequestHandler({ endpoint: 'view', method: 'GET' })).body); },
    async recover(body) { return await plugin.__httpRequestHandler({ endpoint: 'recover', method: 'POST', body }); },
    async store(id = 'new') { await plugin.onEvent({ name: 'shotStored', payload: { id } }); },
    async select(next) { h.workflow = { profile: structuredClone(next) }; await h.event('workflowUpdated', h.workflow); },
    // A deliberately held storage acknowledgement: the controller keeps waiting for writes until the test releases
    // them, so an event can be delivered while the pause is still the authority instead of after the acknowledgement.
    releaseAck() { const ack = h.heldAck; h.heldAck = null; if (ack) ack(); },
    async waitAck() {
      for (let i = 0; i < 500 && !h.heldAck; i++) await new Promise(resolve => setImmediate(resolve));
      assert.ok(h.heldAck, 'the storage acknowledgement was never held');
    },
    // Bounded: lets queued controller work run without depending on any particular microtask ordering.
    async settle(ticks = 60) { for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve)); },
  };
  const host = { log() {}, __seam: options.seam || null, storage(command) {
    assert.equal(command.namespace, 'auto-flow-cal.reaplugin');
    assert.equal(command.key, 'calibration-v2');
    calls.push({ storage: command.type });
    if (command.type !== 'write') {
      if (options.failRead) throw new Error('read failed');
      return; // Real host returns void, not a Promise.
    }
    h.storageAttempts++;
    if (h.failStorage || h.storageAttempts === h.failStorageAt) throw new Error('disk failure');
    stored = structuredClone(command.data); writes.push(stored);
    // The host accepted and persisted the write, then refused to return. host.storage returns void, so this throw is
    // not any proof that nothing was stored: the seam exists to keep that ambiguity executable.
    if (h.persistThenThrow) throw new Error('disk failure after persist');
    if (options.ack !== false && options.ackAt !== h.storageAttempts) {
      const payload = structuredClone(stored), fire = () => {
        acknowledged = structuredClone(payload);
        plugin.onEvent({ name: 'storageWrite', payload: structuredClone(payload) });
        // Runs after the acknowledgement and before the request continues, so a real-world change can land in that window.
        if (h.ackHook) h.ackHook();
      };
      // A deliberately held acknowledgement: the controller keeps waiting until the test releases this write.
      const held = h.holdAckAt === h.storageAttempts || !!(h.holdAckWhere && h.holdAckWhere(payload));
      if (held) h.heldAck = () => queueMicrotask(fire);
      else queueMicrotask(fire);
    }
  } };
  // `source` runs another real bundle (for example the frozen 2.0.4 fixture) on the same host simulation.
  const bundle = options.source || payload.plugin;
  plugin = vm.runInNewContext((options.seam ? instrumented(bundle) : bundle) + '\ncreatePlugin', {
    Date: clock.Date,
    setTimeout: options.timers ? options.timers.setTimeout : (fn, delay) => setTimeout(fn, options.ack === false || options.ackAt ? 5 : delay),
    clearTimeout: options.timers ? options.timers.clearTimeout : clearTimeout,
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method });
      const u = new URL(url);
      if (h.hook) await h.hook(u, init, h);
      if (h.response) { const answer = await h.response(u, init, h); if (answer) return answer; }
      let body;
      if (u.pathname === '/api/v1/machine/info') body = h.machine;
      else if (u.pathname === '/api/v1/devices') body = h.devices || [{
        name: 'DE1 machine', id: 'usb-' + h.machine.serialNumber, type: 'machine',
        state: h.connection, available: h.connection !== 'disconnected' }];
      else if (u.pathname === '/api/v1/workflow') body = h.noProfileHash ? structuredClone(h.workflow) : withHostHash(h.workflow);
      else if (u.pathname === '/api/v1/machine/state') body = { state: { state: h.state } };
      else if (u.pathname === '/api/v1/machine/calibration') {
        if (init.method === 'POST') {
          posts.push(JSON.parse(init.body));
          assert.ok(h.stored().pending, 'durably acknowledged intent must precede POST');
          if (h.failPost) throw new Error('ambiguous network failure');
          if (!h.wrongReadback) h.current = JSON.parse(init.body).flowMultiplier;
        }
        body = { flowMultiplier: h.current };
      } else if (u.pathname === '/api/v1/shots') {
        body = u.searchParams.has('ids') ? h.shots.filter(s => s.id === u.searchParams.get('ids')) : { items: h.history };
      } else throw new Error('unexpected route ' + url);
      return { ok: true, status: 200, json: async () => structuredClone(body) };
    },
  })(host);
  h.plugin = plugin;
  return h;
}

test('a temporary machine/info startup failure retries and becomes ready without restarting or writing calibration', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  h.response = u => {
    if (u.pathname.endsWith('/machine/info') && !failed) {
      failed = true; return { ok: false, status: 503, json: async () => ({}) };
    }
  };
  try {
    const start = h.start();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 5 && timers.size; i++) await timers.next();
    await start;
    assert.equal(failed, true);
    assert.equal(h.status().held, null);
    assert.equal(h.status().ready, true);
    assert.equal(h.posts.length, 0);
    assert.equal(h.status().unresolvedIntent, null);
  } finally { h.plugin.onUnload(); }
});

test('temporarily empty machine/info is retried without blocking or writing calibration', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let missing = true;
  h.response = u => {
    if (u.pathname.endsWith('/machine/info') && missing) {
      missing = false; return { ok: true, status: 200, json: async () => ({}) };
    }
  };
  try {
    const start = h.start();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 5 && timers.size; i++) await timers.next();
    await start;
    assert.equal(missing, false);
    assert.equal(h.status().ready, true);
    assert.equal(h.status().held, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('unresponsive reads have a deadline and bounded attempts instead of blocking startup forever', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let attempts = 0, finished = false;
  h.response = u => {
    if (u.pathname.endsWith('/machine/info')) { attempts++; return new Promise(() => {}); }
  };
  try {
    const start = h.start().then(() => { finished = true; });
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && !finished; i++) await timers.next();
    assert.equal(finished, true, 'a never-resolving GET must not leave startup waiting forever');
    await start;
    assert.equal(attempts, 3, 'one startup pass is bounded');
    // An updated instance whose own startup reads ran out keeps waiting for availability instead of demanding an
    // operator retry; exactly one bounded recheck is pending.
    assert.equal(h.status().held, null);
    assert.equal(h.status().startup.reason, 'read_failed:/machine/info');
    assert.equal(h.status().canRetryRead, false);
    assert.equal(h.posts.length, 0);
    assert.equal(timers.size, 1);
  } finally { h.plugin.onUnload(); }
});

test('when startup reads run out the replacement resumes by itself, without an operator retry or calibration command', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  h.response = u => u.pathname.endsWith('/machine/info') ? { ok: false, status: 503, json: async () => ({}) } : null;
  try {
    const start = h.start();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await start;
    assert.equal(h.status().startup.reason, 'read_failed:/machine/info');
    h.response = null;
    const before = h.status();
    await h.view();
    assert.equal(h.status().startup.reason, before.startup.reason, 'polling remains observational');
    assert.equal(h.status().ready, false, 'a panel read never rearms a waiting controller');
    // Nothing was paused, so there is nothing to retry explicitly: the old Check again path is not the way on.
    const body = { action: 'retry_read', context: before.context, profileKey: before.profile?.key ?? null };
    assert.equal((await h.recover(body)).status, 409);
    assert.equal(timers.size, 1, 'the bounded recheck is the automatic way on');
    await timers.next();
    await h.settle();
    assert.equal(h.status().ready, true, 'the pending automatic recheck resumes the same startup');
    assert.equal(h.status().held, null); assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

for (const mode of ['manual', 'auto']) test(`an outside edit can be explicitly accepted in ${mode} without an unresolved write, data reset or profile workaround`, async () => {
  const clock = controlledClock(), seed = harness({ clock });
  let h;
  try {
    await seed.start(); await seed.mode('manual', 2);
    const other = { ...profile, title: 'D-Flow', version: '2', steps: [{ name: 'dflow pour', pressure: 6 }] };
    await seed.select(other); await seed.mode('manual', 1);
    await seed.select(profile);
    if (mode === 'auto') await seed.mode('auto');
    const saved = seed.stored(); seed.plugin.onUnload();
    h = harness({ saved, clock }); h.current = mode === 'manual' ? 1 : 2;
    await h.start();
    if (mode === 'auto') { h.current = 1; await h.mode('manual', 2); }
    assert.equal(h.status().held, 'external_change_detected');
    assert.equal(h.status().unresolvedIntent, null);
    const before = h.stored(), review = (await h.view()).recovery;
    assert.equal(review?.available, true, 'recovery is not limited to saved write intents');
    assert.equal(review.action, 'accept_current');
    const body = { action: 'accept_current', confirmCurrent: true, context: review.context, profileKey: review.profileKey, value: review.value };
    assert.equal((await h.recover({ ...body, confirmCurrent: false })).status, 400);
    assert.equal((await h.recover({ ...body, value: .9 })).status, 409);
    assert.deepEqual(h.stored(), before, 'an unconfirmed/stale request changes nothing');
    clock.tick(5000);
    const result = await h.recover(body);
    assert.equal(result.status, 200); assert.equal(JSON.parse(result.body).calibrationCommandSent, false);
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true); assert.equal(h.status().profile.mode, mode);
    assert.equal(h.status().profile.rememberedManual, mode === 'manual' ? 1 : 2);
    assert.equal(h.status().machines['s:' + serial].bindings[profileHashOf(other)].value, 1);
    assert.equal(h.posts.length, 0, 'accepting the machine value never writes to the machine');
    const restart = harness({ saved: h.stored(), clock }); restart.current = 1;
    try { await restart.start(); assert.equal(restart.status().held, null); assert.equal(restart.posts.length, 0); }
    finally { restart.plugin.onUnload(); }
    if (mode === 'auto') {
      h.shots = [shot('late-before-resume', 1.45, 1), shot('new', 1.45, 6)];
      await h.store('late-before-resume'); assert.equal(h.posts.length, 0, 'late old shots cannot replay learning');
      clock.tick(20000); await h.store(); assert.equal(h.posts.length, 1, 'new usable shots can learn after recovery');
    }
  } finally { seed.plugin.onUnload(); h?.plugin.onUnload(); }
});

test('a profile change during a pre-command read retry never strands a durable request without recovery', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  h.response = u => {
    if (!failed && h.stored()?.pending && u.pathname.endsWith('/machine/info')) {
      failed = true; return { ok: false, status: 503, json: async () => ({}) };
    }
  };
  try {
    await h.start();
    const change = h.mode('manual', 2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(failed, true);
    const switching = h.select({ ...profile, title: 'Changed during retry', version: '2', steps: [{ name: 'changed pour' }] });
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await change; await switching;
    assert.equal(h.posts.length, 0);
    const s = h.status();
    assert.ok(!s.unresolvedIntent || s.held, 'a retained intent must remain reviewable, not stuck in Checking forever');
  } finally { h.plugin.onUnload(); }
});

test('unload cancels a scheduled read before fetch starts and releases its deadline', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  let h;
  const controlled = { ...timers, setTimeout(fn, delay) {
    const id = timers.setTimeout(fn, delay);
    if (delay === 5000) queueMicrotask(() => h.plugin.onUnload());
    return id;
  } };
  h = harness({ clock, timers: controlled });
  try {
    await h.start();
    assert.equal(h.calls.filter(c => c.url).length, 0, 'a cancelled read must not start a late network request');
    assert.equal(timers.size, 0); assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('temporary history read failure during setup retries without resetting the ledger', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  h.response = u => {
    if (u.pathname.endsWith('/shots') && !failed) {
      failed = true; return { ok: false, status: 503, json: async () => ({}) };
    }
  };
  try {
    const start = h.start(); await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await start;
    assert.equal(failed, true); assert.equal(h.status().ready, true); assert.equal(h.status().held, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

for (const endpoint of ['workflow', 'machine/info']) test(`a temporary ${endpoint} read failure on a profile event retries instead of permanently pausing`, async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  try {
    await h.start();
    h.response = u => {
      if (u.pathname.endsWith('/' + endpoint) && !failed) { failed = true; return { ok: false, status: 503, json: async () => ({}) }; }
    };
    const selecting = h.select({ ...profile, title: 'Other after connection recovers' });
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await selecting;
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
    assert.equal(h.status().profile.title, 'Other after connection recovers');
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a temporary new-shot read failure retries the read and never duplicates calibration', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  try {
    await h.start();
    h.response = u => {
      if (u.pathname.endsWith('/shots') && u.searchParams.has('ids') && !failed) {
        failed = true; return { ok: false, status: 503, json: async () => ({}) };
      }
    };
    const learning = h.store(); await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await learning;
    assert.equal(h.status().held, null); assert.equal(h.posts.length, 1); assert.equal(h.current, 1.45);
    await h.store(); assert.equal(h.posts.length, 1);
  } finally { h.plugin.onUnload(); }
});

for (const phase of ['before-command', 'after-command']) test(`temporary read failure ${phase} does not resend or lose a valid Manual change`, async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  try {
    await h.start();
    h.response = u => {
      if (!failed && u.pathname.endsWith('/machine/info') && h.stored()?.pending &&
          (phase === 'before-command' ? h.posts.length === 0 : h.posts.length === 1)) {
        failed = true; return { ok: false, status: 503, json: async () => ({}) };
      }
    };
    const setting = h.mode('manual', 2); await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    const result = await setting;
    assert.equal(failed, true); assert.equal(result.status, 200);
    assert.equal(h.status().held, null); assert.equal(h.status().unresolvedIntent, null);
    assert.equal(h.posts.length, 1); assert.equal(h.current, 2);
  } finally { h.plugin.onUnload(); }
});

for (const change of ['value', 'profile', 'machine', 'model', 'busy', 'unload']) test(`outside-value consent is rejected after ${change} changes`, async () => {
  const seed = harness(); let h;
  try {
    await seed.start(); await seed.mode('manual', 2);
    h = harness({ saved: seed.stored() }); h.current = 1; await h.start();
    const review = (await h.view()).recovery, before = h.stored();
    const body = { action: 'accept_current', confirmCurrent: true, context: review.context, profileKey: review.profileKey, value: review.value };
    if (change === 'value') h.current = 1.1;
    if (change === 'profile') await h.select({ ...profile, title: 'Another profile' });
    if (change === 'machine') h.machine.serialNumber = 'another-de1';
    if (change === 'model') h.machine.model = 'Bengle';
    if (change === 'busy') h.state = 'espresso';
    if (change === 'unload') h.plugin.onUnload();
    const result = await h.recover(body);
    assert.ok(result.status >= 400); assert.equal(h.posts.length, 0);
    assert.deepEqual(h.stored(), before);
  } finally { seed.plugin.onUnload(); h?.plugin.onUnload(); }
});

test('new recovery actions cannot bypass a real unresolved calibration request', async () => {
  const { h } = await legacyVerificationHold();
  try {
    const view = await h.view(), before = h.stored(), s = h.status();
    assert.equal(view.recovery.action, 'reload_current');
    for (const action of ['retry_read', 'accept_current']) {
      const result = await h.recover({ action, confirmCurrent: true, context: view.recovery.context,
        profileKey: s.profile.key, value: view.recovery.value });
      assert.equal(result.status, 409); assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0);
    }
  } finally { h.plugin.onUnload(); }
});

for (const failure of ['write', 'ack']) test(`accept-current ${failure} failure claims no resume and preserves a readable saved state`, async () => {
  const seed = harness(); let h;
  try {
    await seed.start(); await seed.mode('manual', 2);
    h = harness({ saved: seed.stored(), ...(failure === 'ack' ? { ackAt: 1 } : {}) }); h.current = 1; await h.start();
    const review = (await h.view()).recovery;
    if (failure === 'write') h.failStorage = true;
    const result = await h.recover({ action: 'accept_current', confirmCurrent: true, context: review.context,
      profileKey: review.profileKey, value: review.value });
    assert.equal(result.status, 503); assert.equal(JSON.parse(result.body).saved, undefined);
    assert.notEqual(h.status().held, null); assert.equal(h.status().ready, false); assert.equal(h.posts.length, 0);
    if (failure === 'write') assert.equal(bindingOf(h.stored().machines['s:' + serial], profile), 2);
    else {
      const restarted = harness({ saved: h.stored() }); restarted.current = 1;
      try { await restarted.start(); assert.equal(restarted.status().held, null); assert.equal(restarted.posts.length, 0); }
      finally { restarted.plugin.onUnload(); }
    }
  } finally { seed.plugin.onUnload(); h?.plugin.onUnload(); }
});

test('a value change during accept-current acknowledgement requires a fresh review, not a false success or reset', async () => {
  const seed = harness(); let h;
  try {
    await seed.start(); await seed.mode('manual', 2);
    h = harness({ saved: seed.stored() }); h.current = 1; await h.start();
    const review = (await h.view()).recovery;
    const body = { action: 'accept_current', confirmCurrent: true, context: review.context, profileKey: review.profileKey, value: review.value };
    h.ackHook = () => { h.current = 1.1; h.ackHook = null; };
    assert.equal((await h.recover(body)).status, 409);
    assert.notEqual(h.status().held, null); assert.equal(h.posts.length, 0);
    const fresh = (await h.view()).recovery;
    assert.equal(fresh.available, true); assert.equal(fresh.value, 1.1);
    assert.equal((await h.recover(body)).status, 409);
    assert.equal((await h.recover({ ...body, context: fresh.context, value: fresh.value })).status, 200);
    assert.equal(h.status().held, null); assert.equal(h.posts.length, 0);
  } finally { seed.plugin.onUnload(); h?.plugin.onUnload(); }
});

test('exhausted post-command reads retain real write recovery and never permit a read-only bypass', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  try {
    await h.start();
    h.response = u => h.posts.length && u.pathname.endsWith('/machine/info') ? { ok: false, status: 503, json: async () => ({}) } : null;
    const setting = h.mode('manual', 2); await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    assert.equal((await setting).status, 503);
    assert.equal(h.posts.length, 1); assert.ok(h.status().unresolvedIntent); assert.equal(h.status().canRetryRead, false);
    h.response = null;
    const r = (await h.view()).recovery;
    assert.equal(r.action, 'reload_current'); assert.equal(r.requiresSettledConfirmation, true);
    for (const action of ['retry_read', 'accept_current']) assert.equal((await h.recover({ action, confirmCurrent: true,
      context: r.context, profileKey: r.profileKey, value: r.value })).status, 409);
    assert.equal((await h.recover({ ...recoveryBody(r), action: 'reload_current' })).status, 200);
    assert.equal(h.status().held, null); assert.equal(h.posts.length, 1);
  } finally { h.plugin.onUnload(); }
});

test('startup can recover a temporary read while the initial workflow event arrives', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  let failed = false;
  h.response = u => {
    if (!failed && u.pathname.endsWith('/machine/info')) { failed = true; return { ok: false, status: 503, json: async () => ({}) }; }
  };
  try {
    const start = h.start(); await new Promise(resolve => setImmediate(resolve));
    await h.event('workflowUpdated', h.workflow);
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await start;
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

for (const setup of ['busy', 'profile-changed']) test(`a replacement after ${setup} setup resumes its own startup without Check again or a calibration write`, async () => {
  const h = harness();
  try {
    if (setup === 'busy') h.state = 'espresso';
    else h.ackHook = () => { h.ackHook = null; h.select({ ...profile, title: 'Profile selected during setup' }); };
    await h.start();
    assert.equal(h.status().held, null, 'setup availability is not a recovery pause');
    assert.equal(h.status().startup.reason, setup === 'busy' ? 'enable_only_while_idle' : 'startup_context_changed');
    assert.equal(h.status().canRetryRead, false);
    const s = h.status();
    assert.equal((await h.recover({ action: 'retry_read', context: s.context, profileKey: s.profile?.key ?? null })).status, 409);
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true); assert.equal(h.status().held, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

// Request accounting for the controller's own work: the four snapshot endpoints are what an activation or an
// application evaluates. A caller's profile read, a history fence and shot inspection are not part of that count.
const snapshotPaths = ['/devices', '/machine/info', '/workflow', '/machine/state', '/machine/calibration', '/machine/info', '/devices'];
const identityPaths = ['/devices', '/machine/info', '/machine/info', '/devices'];
function reads(h, from) {
  return h.calls.slice(from).filter(c => c.url && c.method !== 'POST' && !new URL(c.url).pathname.endsWith('/shots'))
    .map(c => new URL(c.url).pathname.replace('/api/v1', ''));
}

// A workflow event's own profile read is the caller's: activation's reads start immediately after it.
async function markSwitch(h, next) {
  let mark = null;
  h.hook = u => { if (mark === null && u.pathname.endsWith('/workflow')) mark = h.calls.length; };
  await h.select(next);
  h.hook = null;
  return mark;
}

async function legacyVerificationHold(options = {}) {
  const filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const seed = harness(); seed.current = 2; seed.workflow = { profile: structuredClone(filter) }; await seed.start();
  const filterKey = seed.status().profile.key;
  await seed.select(dflow); await seed.mode('manual', 1);
  const saved = seed.stored();
  saved.pending = { serial, key: filterKey, shotId: null, expected: 1, command: 2, kind: 'baseline' };
  const h = harness({ ...options, saved }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
  return { h, filter, dflow };
}

function recoveryBody(review) {
  return { context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true };
}

// Reported state: the paused command was 2.000 but the machine now reads 1.000.
async function reloadHold(mode = 'auto', options = {}) {
  const filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const seed = harness(); seed.current = 2; seed.workflow = { profile: structuredClone(filter) }; await seed.start();
  const filterKey = seed.status().profile.key;
  await seed.select(dflow); await seed.mode('manual', 1);
  if (mode === 'manual') { await seed.select(filter); await seed.mode('manual', 2); }
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[filterKey] = mode === 'manual' ? { target: 1.35, applied: 1.13 } : { target: 2, applied: 2 };
  saved.pending = { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' };
  const h = harness({ ...options, saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  return { h, filter, dflow, filterKey };
}

// A retry reuses what the failed preparation recorded, so these cases all start from a real prepared reload.
async function preparedReload(mode = 'auto') {
  const { h, filter, filterKey } = await reloadHold(mode);
  h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
  assert.ok((await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' })).status >= 400);
  const saved = h.stored();
  assert.ok(saved.pending); assert.equal(saved.lastRecovery.status, 'prepared');
  return { saved, filter, filterKey };
}

const omittedShotId = Symbol('omitted shot id');

// The same reported pause, carrying the shot provenance that the persisted intent records.
async function reloadHoldShot(shotId) {
  const filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const seed = harness(); seed.current = 2; seed.workflow = { profile: structuredClone(filter) }; await seed.start();
  const filterKey = seed.status().profile.key;
  await seed.select(dflow); await seed.mode('manual', 1);
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[filterKey] = { target: 2, applied: 2 };
  saved.pending = { serial, model: 'DE1Pro', key: filterKey, expected: 2, command: 2, kind: 'learning' };
  if (shotId !== omittedShotId) saved.pending.shotId = shotId;
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  return { h, filter, filterKey };
}

async function preparedShot(shotId) {
  const { h, filter, filterKey } = await reloadHoldShot(shotId);
  h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
  assert.ok((await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' })).status >= 400);
  const saved = h.stored();
  assert.ok(saved.pending); assert.equal(saved.lastRecovery.status, 'prepared');
  return { saved, filter, filterKey };
}

test('late workflow events during a verified write cannot replace the authoritative active profile', async () => {
  const h = harness(), filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
  h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
  await h.select(profile); await h.mode('manual', 1); let late;
  h.hook = (u, init) => {
    if (!late && u.pathname.endsWith('/calibration') && init.method === 'POST' && JSON.parse(init.body).flowMultiplier === 2) {
      late = h.event('workflowUpdated', { profile });
    }
  };
  await h.select(filter); await late;
  assert.equal(h.current, 2); assert.equal(h.status().held, null);
  assert.equal(h.status().profile.title, 'Filter3'); assert.equal(h.status().unresolvedIntent, null);
  assert.equal(h.status().machines['s:' + serial].expected, 2);
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [1, 2]);
});

test('workflow events after unload do not start refreshes or resume work', async () => {
  const h = harness(); await h.start(); h.plugin.onUnload(); const before = h.calls.length;
  await h.event('workflowUpdated', { profile });
  assert.equal(h.calls.length, before); assert.equal(h.status().stopped, true); assert.equal(h.posts.length, 0);
});

test('a real profile change during dispatch still holds and exposes the failed verification checks', async () => {
  const h = harness(); await h.start(); let changed;
  h.hook = (u, init) => {
    if (!changed && init.method === 'POST') changed = h.select({ ...profile, title: 'Really changed' });
  };
  await h.store(); await changed;
  const s = h.status(); assert.equal(s.held, 'write_verification_failed'); assert.ok(s.unresolvedIntent);
  assert.equal(s.profile.title, 'Really changed');
  assert.ok(s.verificationFailure.reasons.includes('profile_changed'));
  assert.ok(s.verificationFailure.reasons.includes('controller_context_changed'));
  assert.equal(h.posts.length, 1);
});

test('Check again reviews the current profile and a legacy intent without changing durable state', async () => {
  const { h, dflow } = await legacyVerificationHold(); const before = h.stored(), writes = h.writes.length;
  const model = await h.view(); assert.equal(model.profile.title, 'Filter3');
  assert.equal(model.value, 2); assert.equal(model.canSetMode, false);
  assert.equal(model.recovery.available, true); assert.equal(model.recovery.value, 2);
  assert.equal(model.recovery.requiresSettledConfirmation, true);
  assert.deepEqual(h.stored(), before); assert.equal(h.writes.length, writes); assert.equal(h.posts.length, 0);
  await h.select(dflow); const other = await h.view(); assert.equal(other.profile.title, dflow.title);
  // A profile change during verification is now reviewable on the profile that is active, and only there.
  assert.equal(other.recovery.available, true); assert.equal(other.recovery.profileChanged, true);
  assert.equal(other.recovery.profileKey, other.profile.key); assert.equal(other.recovery.action, 'reload_current');
  assert.deepEqual(h.stored(), before);
});

test('explicit recovery keeps the checked current value in Manual, preserves other profiles and never resends', async () => {
  const { h, dflow } = await legacyVerificationHold(); const before = h.stored();
  const review = (await h.view()).recovery, response = await h.recover(recoveryBody(review));
  assert.equal(response.status, 200); assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
  assert.equal(h.status().unresolvedIntent, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.current, 2); assert.equal(h.posts.length, 0);
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.expected, 2); assert.equal(m.baseline, 2); assert.equal(bindingOf(m, dflow), 1);
  assert.deepEqual(m.programs, before.machines['s:' + serial].programs);
  assert.deepEqual(m.consumed, before.machines['s:' + serial].consumed);
  assert.equal(h.stored().lastRecovery.previousIntent.command, 2);
  assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_manual');
  assert.equal((await h.recover(recoveryBody(review))).status, 409);
  const restart = harness({ saved: h.stored() }); restart.current = 2; restart.workflow = h.workflow; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.posts.length, 0);
});

test('recovery rejects absent confirmation, stale requests, changed machines/profiles/values and busy state', async () => {
  for (const mutate of [
    (h, b) => { b.confirmSettled = false; }, (h, b) => { b.context = 'stale'; },
    h => { h.machine.serialNumber = 'different'; }, h => { h.machine.model = 'Bengle'; },
    h => { h.state = 'espresso'; }, h => { h.workflow = { profile }; }, h => { h.current = 1; },
  ]) {
    const { h } = await legacyVerificationHold(), before = h.stored(), body = recoveryBody((await h.view()).recovery);
    mutate(h, body); const response = await h.recover(body);
    assert.ok(response.status >= 400); assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
    assert.equal(h.posts.length, 0); assert.deepEqual(h.stored(), before);
  }
});

test('recovery storage failures retain the hold and intent; profile changes during preparation cannot resume', async () => {
  for (const offset of [1, 2]) {
    const { h } = await legacyVerificationHold(), body = recoveryBody((await h.view()).recovery);
    h.failStorageAt = h.storageAttempts + offset;
    assert.ok((await h.recover(body)).status >= 400); assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
    assert.ok(h.stored().pending); assert.equal(h.posts.length, 0);
  }
  const { h } = await legacyVerificationHold(), before = h.stored(), body = recoveryBody((await h.view()).recovery);
  h.hook = u => { if (u.pathname.endsWith('/shots')) h.workflow = { profile }; };
  assert.equal((await h.recover(body)).status, 409); assert.ok(h.status().unresolvedIntent);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0);
});

test('recovery cannot bypass a pending model binding, missing acknowledgement, or a late context change', async () => {
  const modelCase = await legacyVerificationHold();
  const saved = modelCase.h.stored(); saved.pending.model = 'DE1Pro';
  const changedModel = harness({ saved }); changedModel.current = 2; changedModel.machine.model = 'DE1Plus';
  changedModel.workflow = { profile: modelCase.filter }; await changedModel.start();
  assert.equal((await changedModel.view()).recovery.available, false); assert.equal(changedModel.posts.length, 0);

  const { h: noAck } = await legacyVerificationHold({ ack: false });
  const noAckBody = recoveryBody((await noAck.view()).recovery);
  assert.ok((await noAck.recover(noAckBody)).status >= 400);
  assert.equal(noAck.status().held, 'storage_ack_timeout'); assert.ok(noAck.stored().pending); assert.equal(noAck.posts.length, 0);

  const { h } = await legacyVerificationHold(); const body = recoveryBody((await h.view()).recovery);
  let reads = 0;
  h.hook = u => { if (u.pathname.endsWith('/workflow') && ++reads === 4) h.workflow = { profile }; };
  assert.equal((await h.recover(body)).status, 409); assert.ok(h.status().held); assert.ok(h.stored().pending);
  assert.equal(h.posts.length, 0);
});

test('verification diagnostics distinguish a value mismatch and a newly busy machine', async () => {
  const value = harness(); await value.start(); value.wrongReadback = true; await value.store();
  assert.deepEqual(value.status().verificationFailure.reasons, ['value_mismatch']);
  assert.equal(value.status().verificationFailure.observed.value, 1.13);
  const busy = harness(); await busy.start(); busy.hook = (u, init) => { if (init.method === 'POST') busy.state = 'espresso'; };
  await busy.store(); assert.deepEqual(busy.status().verificationFailure.reasons, ['machine_busy']);
  assert.equal(busy.status().verificationFailure.observed.state, 'espresso');
});

test('Check again reviews the differing readback without touching state and offers a mode-preserving reload', async () => {
  const { h, dflow } = await reloadHold('auto'), before = h.stored(), writes = h.writes.length, posts = h.posts.length;
  const model = await h.view();
  assert.equal(model.profile.mode, 'auto'); assert.equal(model.canSetMode, false);
  assert.equal(model.recovery.available, true); assert.equal(model.recovery.action, 'reload_current');
  assert.equal(model.recovery.mode, 'auto'); assert.equal(model.recovery.command, 2); assert.equal(model.recovery.value, 1);
  assert.equal(model.recovery.requiresSettledConfirmation, true);
  assert.match(model.recoveryText, /Automatic/);
  assert.match(model.recoveryText, /×2\.000/); assert.match(model.recoveryText, /×1\.000/);
  assert.deepEqual(h.stored(), before); assert.equal(h.writes.length, writes);
  assert.equal(h.posts.length, posts); assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
  assert.deepEqual(Object.keys(h.stored().machines['s:' + serial].bindings), [profileHashOf(dflow)]);
});

test('an Auto reload keeps Automatic, rebases only that profile and never sends a calibration command', async () => {
  const { h, dflow, filterKey, filter } = await reloadHold('auto'), posted = h.posts.length;
  const review = (await h.view()).recovery;
  const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.equal(response.status, 200); assert.equal(body.saved, true);
  assert.equal(body.mode, 'auto'); assert.equal(body.value, 1); assert.equal(body.calibrationCommandSent, false);
  assert.equal(h.status().held, null); assert.equal(h.status().ready, true); assert.equal(h.status().unresolvedIntent, null);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.manualValue, null);
  assert.equal(h.posts.length, posted); assert.equal(h.current, 1);
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.expected, 1); assert.equal(bindingOf(m, dflow), 1);
  assert.equal(bindingOf(m, filter), undefined, 'Auto must not become Manual');
  assert.deepEqual(m.programs[filterKey], { target: 1, applied: 1 }, 'the checked value is the new starting point');
  const audit = h.stored().lastRecovery;
  assert.equal(audit.authority, 'operator_confirmed_reload_current'); assert.equal(audit.mode, 'auto');
  assert.equal(audit.value, 1); assert.equal(audit.command, 2); assert.equal(audit.calibrationCommandSent, false);
  assert.deepEqual(audit.previous.program, { target: 2, applied: 2 }, 'the replaced profile record is retained');
  assert.equal(audit.previousIntent.command, 2);
  assert.ok(!h.status().decisions.some(d => d.reason === 'applied_verified'), 'the old command is not called verified');
  assert.equal((await h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 409);
});

test('a Manual reload keeps Manual, replaces its saved value and preserves the automatic record', async () => {
  const { h, dflow, filterKey, filter } = await reloadHold('manual'), before = h.stored().machines['s:' + serial], posted = h.posts.length;
  const model = await h.view();
  assert.equal(model.profile.mode, 'manual'); assert.equal(model.recovery.mode, 'manual');
  assert.match(model.recoveryText, /Manual/);
  const response = await h.recover({ ...recoveryBody(model.recovery), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.equal(response.status, 200); assert.equal(body.mode, 'manual'); assert.equal(body.value, 1);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 1); assert.equal(h.posts.length, posted);
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.expected, 1); assert.equal(bindingOf(m, filter), 1);
  assert.deepEqual(m.programs, before.programs, 'the automatic record survives for a later explicit Auto');
  assert.deepEqual(m.programs[filterKey], { target: 1.35, applied: 1.13 });
  assert.equal(bindingOf(m, dflow), 1); assert.equal(m.baseline, before.baseline);
  assert.deepEqual(m.consumed, before.consumed);
  assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_reload_current');
  assert.equal(h.stored().lastRecovery.previous.override, 2);
  assert.equal(h.stored().lastRecovery.previous.program.applied, 1.13);
  assert.deepEqual(h.status().decisions[0].reason, 'recovered_manual');
});

test('Auto stays Automatic across a reload with zero commands and later recalls the accepted value', async () => {
  const { h, filter, filterKey } = await reloadHold('auto');
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  const restart = harness({ saved: h.stored() }); restart.current = 1; restart.workflow = h.workflow; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().ready, true);
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.posts.length, 0);
  // A same-hash rename has no record under its own {title, version, steps} key, so Automatic adopts the live value
  // for it instead of recalling the machine baseline: the accepted 1.000 is kept and nothing is sent.
  await restart.select({ ...filter, title: 'Other profile' });
  assert.equal(restart.posts.length, 0); assert.equal(restart.current, 1);
  await restart.select(filter);
  // Returning recalls the accepted value, never the old command 2.000: that recall is already satisfied on the machine.
  assert.equal(restart.posts.length, 0);
  assert.ok(restart.status().decisions.some(d => d.reason === 'no_write_needed' && d.kind === 'recall' && d.target === 1));
  assert.equal(restart.stored().machines['s:' + serial].programs[filterKey].applied, 1);
});

test('a Manual reload needs no command on restart and keeps other profile choices intact', async () => {
  const { h, dflow, filter } = await reloadHold('manual');
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  const restart = harness({ saved: h.stored() }); restart.current = 1; restart.workflow = h.workflow; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.manualValue, 1); assert.equal(restart.posts.length, 0);
  assert.equal(bindingOf(restart.stored().machines['s:' + serial], dflow), 1);
  assert.equal(bindingOf(restart.stored().machines['s:' + serial], filter), 1);
});

test('after an Auto reload a delayed pre-recovery shot is ignored but a genuinely new shot still learns', async () => {
  const { h, filter, filterKey } = await reloadHold('auto');
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  // Controlled timestamps around the stored recovery cutoff, not the host clock.
  const cutoff = h.stored().machines['s:' + serial].recoveryCutoff;
  assert.equal(typeof cutoff, 'number'); assert.ok(isFinite(cutoff));
  const delayed = shot('delayed', 1.6);
  delayed.timestamp = new Date(cutoff - 1000).toISOString(); retargetShot(delayed, filter);
  h.shots.push(delayed);
  await h.store('delayed');
  assert.equal(h.posts.length, 0); assert.equal(h.current, 1);
  assert.ok(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot'));
  assert.deepEqual(h.stored().machines['s:' + serial].programs[filterKey], { target: 1, applied: 1 });
  const fresh = shot('fresh', 1.6);
  fresh.timestamp = new Date(cutoff + 60000).toISOString(); retargetShot(fresh, filter);
  h.shots.push(fresh); await h.store('fresh');
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [1.6]);
  assert.equal(h.status().profile.mode, 'auto');
  const learned = h.stored().machines['s:' + serial].programs[filterKey];
  assert.equal(learned.applied, 1.6); assert.ok(Math.abs(learned.target - 1.6) < 1e-9);
});

test('the reload authority is explicit: old matching-only requests, typed targets and stale reviews fail closed', async () => {
  const { h } = await reloadHold('auto'), before = h.stored(), posted = h.posts.length;
  const review = (await h.view()).recovery;
  // A stale 2.0.1 page sends no action: matching-only Manual semantics, so the mismatch fails clearly.
  assert.equal((await h.recover(recoveryBody(review))).status, 409);
  for (const body of [
    { ...recoveryBody(review), action: 'reload_current', confirmSettled: false },
    { ...recoveryBody(review), action: 'reset_ledger' },
    { ...recoveryBody(review), action: 'reload_current', value: 1.5 },
    { ...recoveryBody(review), action: 'reload_current', value: 1.0001 },
    { ...recoveryBody(review), action: 'reload_current', context: 'stale' },
    { ...recoveryBody(review), action: 'reload_current', profileKey: 'p:other' },
  ]) assert.ok((await h.recover(body)).status >= 400);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, posted);
  assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent); assert.equal(h.status().profile.mode, 'auto');
  h.machine.model = 'DE1Plus';
  const wrong = await h.view();
  assert.equal(wrong.recovery.available, false); assert.equal(wrong.recovery.reason, 'wrong_machine');
  assert.deepEqual(h.stored(), before);
});

test('reload-current persistence failures and missing acknowledgements keep the hold and claim no success', async () => {
  for (const offset of [1, 2]) {
    const { h } = await reloadHold('auto'), body = { ...recoveryBody((await h.view()).recovery), action: 'reload_current' };
    h.failStorageAt = h.storageAttempts + offset;
    const response = await h.recover(body);
    assert.ok(response.status >= 400); assert.notEqual(JSON.parse(response.body).saved, true);
    assert.ok(h.status().held); assert.ok(h.stored().pending); assert.equal(h.posts.length, 0);
    assert.equal(h.status().profile.mode, 'auto');
    const events = h.storageAttempts;
    await h.event('stateUpdate', {}); await h.event('workflowUpdated', h.workflow);
    assert.equal(h.storageAttempts, events, 'the failed write is never retried automatically');
    await h.store();
    assert.equal(h.posts.length, 0, 'no automatic retry');
    assert.equal(h.storageAttempts, events,
      'the paused shot is neither applied nor written separately: its exclusion rides the resume snapshot');
    const restart = harness({ saved: h.stored() }); restart.current = 1; restart.workflow = h.workflow; await restart.start();
    assert.ok(restart.status().held); assert.equal(restart.posts.length, 0);
  }
  const { h: noAck } = await reloadHold('auto', { ack: false }), review = (await noAck.view()).recovery;
  assert.ok((await noAck.recover({ ...recoveryBody(review), action: 'reload_current' })).status >= 400);
  assert.equal(noAck.status().held, 'storage_ack_timeout'); assert.equal(noAck.posts.length, 0);
  const restart = harness({ saved: noAck.stored() }); restart.current = 1; restart.workflow = noAck.workflow; await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent'); assert.equal(restart.posts.length, 0);
  // The durable result of the ambiguous write is either retained intent or a committed reload; both reload safely.
  const retry = await restart.view();
  assert.equal(retry.recovery.available, true); assert.equal(retry.recovery.mode, 'auto');
  const again = await restart.recover({ ...recoveryBody(retry.recovery), action: 'reload_current' });
  assert.equal(again.status, 200); assert.equal(restart.status().held, null);
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.posts.length, 0);
});

test('a second reload request cannot start while the first is still committing', async () => {
  const { h } = await reloadHold('auto'), review = (await h.view()).recovery;
  const body = { ...recoveryBody(review), action: 'reload_current' };
  const first = h.plugin.__httpRequestHandler({ endpoint: 'recover', method: 'POST', body });
  assert.equal((await h.recover(body)).status, 409);
  assert.equal((await first).status, 200);
  assert.equal(h.posts.length, 0); assert.equal(h.stored().machines['s:' + serial].expected, 1);
});

test('a legacy intent without a recorded model uses the same reload; a recorded model mismatch still blocks', async () => {
  const seeded = await reloadHold('auto'), saved = seeded.h.stored(); delete saved.pending.model;
  const h = harness({ saved }); h.current = 1; h.workflow = seeded.h.workflow; await h.start();
  assert.ok(h.status().held);
  const review = (await h.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.mode, 'auto'); assert.equal(review.command, 2); assert.equal(review.value, 1);
  const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
  assert.equal(response.status, 200); assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.posts.length, 0);
  const bound = seeded.h.stored(); bound.pending.model = 'DE1Plus';
  const wrong = harness({ saved: bound }); wrong.current = 1; wrong.workflow = seeded.h.workflow; await wrong.start();
  const blocked = await wrong.view();
  assert.equal(blocked.recovery.available, false); assert.equal(blocked.recovery.reason, 'wrong_machine');
  assert.equal(wrong.posts.length, 0);
});

test('a value change or busy machine during reload preparation aborts without writing', async () => {
  const { h } = await reloadHold('auto'), before = h.stored(), body = { ...recoveryBody((await h.view()).recovery), action: 'reload_current' };
  h.hook = u => { if (u.pathname.endsWith('/shots')) h.current = 1.2; };
  assert.equal((await h.recover(body)).status, 409);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0);
  assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
  const busy = await reloadHold('auto'), settled = busy.h.stored(), request = { ...recoveryBody((await busy.h.view()).recovery), action: 'reload_current' };
  busy.h.hook = u => { if (u.pathname.endsWith('/shots')) busy.h.state = 'espresso'; };
  assert.equal((await busy.h.recover(request)).status, 409);
  assert.deepEqual(busy.h.stored(), settled); assert.equal(busy.h.posts.length, 0);
  assert.ok(busy.h.status().held); assert.ok(busy.h.status().unresolvedIntent);
});

test('a lost completion acknowledgement may still have persisted a finished reload', async () => {
  const seeded = await reloadHold('auto'), saved = seeded.h.stored();
  const h = harness({ saved, ackAt: 2 }); h.current = 1; h.workflow = seeded.h.workflow; await h.start();
  const response = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  assert.ok(response.status >= 400); assert.equal(h.status().held, 'storage_ack_timeout'); assert.equal(h.posts.length, 0);
  const persisted = h.stored();
  assert.equal(persisted.pending, null, 'the completion write landed even though its acknowledgement was lost');
  assert.equal(persisted.lastRecovery.mode, 'auto'); assert.equal(persisted.lastRecovery.value, 1);
  const restart = harness({ saved: persisted }); restart.current = 1; restart.workflow = h.workflow; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().unresolvedIntent, null);
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.posts.length, 0);
});

for (const mode of ['auto', 'manual']) {
  test(`a ${mode} reload retried after a failed completion keeps the state it replaced in the audit`, async () => {
    const { h, filterKey, filter } = await reloadHold(mode), record = h.stored().machines['s:' + serial];
    const replaced = { expected: record.expected, baseline: record.baseline, program: record.programs[filterKey],
      override: bindingOf(record, filter) === undefined ? null : bindingOf(record, filter) };
    h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
    const first = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
    assert.ok(first.status >= 400); assert.notEqual(JSON.parse(first.body).saved, true);
    assert.ok(h.status().held); assert.equal(h.posts.length, 0);
    const prepared = h.stored();
    assert.ok(prepared.pending, 'the old intent stays durable until completion');
    assert.deepEqual(prepared.lastRecovery.previous, replaced);
    const restart = harness({ saved: prepared }); restart.current = 1; restart.workflow = h.workflow; await restart.start();
    assert.equal(restart.status().held, 'unresolved_write_intent'); assert.equal(restart.posts.length, 0);
    const review = (await restart.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, mode);
    const retry = await restart.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true); assert.equal(restart.posts.length, 0);
    const audit = restart.stored().lastRecovery, m = restart.stored().machines['s:' + serial];
    assert.deepEqual(audit.previous, replaced, 'the original replaced state survives the retry');
    assert.deepEqual(audit.previousIntent, prepared.lastRecovery.previousIntent);
    assert.equal(audit.previousIntent.command, 2); assert.equal(audit.previousIntent.key, filterKey);
    assert.equal(audit.attempts, 2); assert.equal(audit.status, 'completed'); assert.equal(audit.mode, mode);
    assert.ok(audit.cutoff >= prepared.lastRecovery.cutoff, 'the retry keeps a monotonic cutoff');
    assert.equal(m.expected, 1); assert.ok(m.recoveryCutoff >= prepared.machines['s:' + serial].recoveryCutoff);
    assert.equal(m.recoveryCutoff, audit.cutoff);
    if (mode === 'auto') assert.deepEqual(m.programs[filterKey], { target: 1, applied: 1 });
    else { assert.equal(bindingOf(m, filter), 1); assert.deepEqual(m.programs[filterKey], { target: 1.35, applied: 1.13 }); }
    const again = harness({ saved: restart.stored() }); again.current = 1; again.workflow = h.workflow; await again.start();
    assert.equal(again.status().held, null); assert.equal(again.status().profile.mode, mode); assert.equal(again.posts.length, 0);
  });

  test(`a ${mode} reload with a missing preparation acknowledgement retries from the durable state and ignores the late acknowledgement`, async () => {
    const { h, filterKey, filter } = await reloadHold(mode, { ackAt: 1 }), record = h.stored().machines['s:' + serial];
    const replaced = { expected: record.expected, baseline: record.baseline, program: record.programs[filterKey],
      override: bindingOf(record, filter) === undefined ? null : bindingOf(record, filter) };
    const first = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
    assert.ok(first.status >= 400); assert.notEqual(JSON.parse(first.body).saved, true);
    assert.equal(h.status().held, 'storage_ack_timeout'); assert.equal(h.posts.length, 0);
    const durable = h.stored();
    assert.ok(durable.pending, 'the acknowledged-late preparation keeps the old intent');
    assert.deepEqual(durable.lastRecovery.previous, replaced);
    const writes = h.writes.length, attempts = h.storageAttempts;
    await h.event('storageWrite', structuredClone(durable)); // the acknowledgement arrives after the timeout
    assert.equal(h.writes.length, writes); assert.equal(h.storageAttempts, attempts);
    assert.equal(h.status().held, 'storage_ack_timeout'); assert.equal(h.status().unresolvedIntent.command, 2);
    assert.equal(h.posts.length, 0);
    const retry = harness({ saved: durable }); retry.current = 1; retry.workflow = h.workflow; await retry.start();
    assert.equal(retry.status().held, 'unresolved_write_intent'); assert.equal(retry.posts.length, 0);
    const review = (await retry.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, mode);
    const response = await retry.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200); assert.equal(retry.posts.length, 0);
    const audit = retry.stored().lastRecovery, m = retry.stored().machines['s:' + serial];
    assert.deepEqual(audit.previous, replaced, 'the retry does not audit the already rebased values');
    assert.equal(audit.previousIntent.command, 2); assert.equal(audit.previousIntent.key, filterKey);
    assert.equal(audit.attempts, 2); assert.equal(audit.status, 'completed');
    assert.equal(m.expected, 1); assert.ok(m.recoveryCutoff >= durable.machines['s:' + serial].recoveryCutoff);
    assert.equal(m.recoveryCutoff, audit.cutoff);
    if (mode === 'auto') assert.deepEqual(m.programs[filterKey], { target: 1, applied: 1 });
    else { assert.equal(bindingOf(m, filter), 1); assert.deepEqual(m.programs[filterKey], { target: 1.35, applied: 1.13 }); }
  });
}

const unreadableAudit = [
  ['previousIntent is not an intent', audit => { audit.previousIntent = 'corrupt'; }],
  ['previousIntent is missing', audit => { delete audit.previousIntent; }],
  ['previousIntent is an array', audit => { audit.previousIntent = []; }],
  ['previousIntent names another profile', audit => { audit.previousIntent = { ...audit.previousIntent, key: 'p:other', command: 1.5 }; }],
  ['previousIntent holds an unsupported command', audit => { audit.previousIntent = { ...audit.previousIntent, command: 9 }; }],
  ['previousIntent lost the recorded model', audit => { delete audit.previousIntent.model; }],
  ['previous is an array', audit => { audit.previous = []; }],
  ['previous is missing', audit => { delete audit.previous; }],
  ['previous is null', audit => { audit.previous = null; }],
  ['previous expected is not a multiplier', audit => { audit.previous.expected = 'bad'; }],
  ['previous baseline is out of bounds', audit => { audit.previous.baseline = 3; }],
  ['previous program is an array', audit => { audit.previous.program = []; }],
  ['previous program target is out of bounds', audit => { audit.previous.program = { target: 9, applied: 2 }; }],
  ['previous program applied value is unreadable', audit => { audit.previous.program = { target: 2, applied: 'bad' }; }],
  ['previous override is not a multiplier', audit => { audit.previous.override = 'bad'; }],
  ['attempts is not a number', audit => { audit.attempts = 'bad'; }],
  ['attempts is zero', audit => { audit.attempts = 0; }],
  ['attempts is fractional', audit => { audit.attempts = 1.5; }],
  ['attempts is missing', audit => { delete audit.attempts; }],
  ['firstAt is not a timestamp', audit => { audit.firstAt = 'bad'; }],
  ['firstAt is not a string', audit => { audit.firstAt = 42; }],
];

for (const [label, corrupt] of unreadableAudit) {
  test(`a prepared reload with unreadable provenance (${label}) fails closed and keeps the retained intent`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const record = saved.machines['s:' + serial];
    corrupt(saved.lastRecovery);
    const corruptRecord = structuredClone(saved);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    assert.deepEqual(h.stored(), corruptRecord, 'reloading an unreadable audit does not rewrite it');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, 'auto');
    const writes = h.writes.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
    assert.ok(response.status >= 400, 'an unreadable audit is never a successful recovery');
    assert.notEqual(body.saved, true); assert.equal(body.error, 'invalid_recovery_audit');
    const after = h.stored();
    assert.equal(h.writes.length, writes, 'nothing is durably rewritten before the audit is proven readable');
    assert.deepEqual(after, corruptRecord, 'the retained intent, ledger and audit stay exactly as they were');
    assert.deepEqual(after.pending, saved.pending, 'no original intent audit is destroyed');
    assert.deepEqual(after.machines['s:' + serial], record, 'the ledger is not rebased');
    assert.equal(after.pending.command, 2); assert.equal(after.pending.key, review.profileKey);
    assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
    assert.equal(h.status().held, 'unresolved_write_intent'); assert.equal(h.status().unresolvedIntent.command, 2);
    assert.equal(h.status().profile.mode, 'auto');
  });
}

// Provenance is only readable while it is the SAME original intent: a grid-valid but different command,
// expected value, kind or shot id would otherwise replace the original intent audit the retry carries forward.
const driftedAudit = [
  ['previousIntent holds another expected value', audit => { audit.previousIntent.expected = 1.5; }],
  ['previousIntent holds another command', audit => { audit.previousIntent.command = 1.35; }],
  ['previousIntent holds another kind', audit => { audit.previousIntent.kind = 'manual'; }],
  ['previousIntent holds another shot id', audit => { audit.previousIntent.shotId = 'another-shot'; }],
  ['previousIntent invents a shot id the retained intent never had', audit => { audit.previousIntent.shotId = 7; }],
];

for (const [label, corrupt] of driftedAudit) {
  test(`a prepared reload whose audit keeps only the machine and profile (${label}) fails closed`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const record = saved.machines['s:' + serial], pristine = structuredClone(saved.lastRecovery.previousIntent);
    corrupt(saved.lastRecovery);
    const corruptRecord = structuredClone(saved);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    const review = (await h.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, 'auto');
    const writes = h.writes.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
    assert.ok(response.status >= 400, 'a different original intent is never a successful recovery');
    assert.notEqual(body.saved, true); assert.equal(body.error, 'invalid_recovery_audit');
    assert.equal(body.field, 'previousIntent');
    const after = h.stored();
    assert.equal(h.writes.length, writes, 'nothing is durably rewritten before the audit is proven readable');
    assert.deepEqual(after, corruptRecord, 'the retained intent, ledger and audit stay exactly as they were');
    assert.deepEqual(after.pending, saved.pending, 'the original intent is never replaced by the drifted one');
    assert.deepEqual(after.machines['s:' + serial], record, 'the ledger is not rebased');
    assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
    assert.equal(h.status().held, 'unresolved_write_intent'); assert.equal(h.status().profile.mode, 'auto');
    assert.notDeepEqual(after.lastRecovery.previousIntent, pristine, 'the unreadable provenance is never rebuilt from the retained intent');
  });
}

// The persisted marker joins its fields with '|', and a profile key or shot id may itself contain that separator.
// A record that only reproduces the joined string is not this same attempt: the fields themselves decide, so a
// shot id shifted into the key fails closed instead of consuming the retained intent.
test('a prepared reload whose audit only reproduces the joined marker from shifted fields fails closed', async () => {
  const { h, filter, filterKey } = await reloadHold('auto'), saved = h.stored();
  saved.pending.shotId = 'left|right';
  const first = harness({ saved }); first.current = 1; first.workflow = { profile: structuredClone(filter) }; await first.start();
  first.failStorageAt = first.storageAttempts + 2;
  assert.ok((await first.recover({ ...recoveryBody((await first.view()).recovery), action: 'reload_current' })).status >= 400);
  const prepared = first.stored();
  assert.ok(prepared.pending); assert.equal(prepared.lastRecovery.status, 'prepared');
  assert.equal(prepared.lastRecovery.previousIntent.key, filterKey);
  assert.equal(prepared.lastRecovery.previousIntent.shotId, 'left|right');
  // Moving the separator moves the same characters into another field: the joined marker is unchanged.
  prepared.lastRecovery.previousIntent.key = filterKey + '|left';
  prepared.lastRecovery.previousIntent.shotId = 'right';
  const marker = i => [i.serial, i.model, i.key, String(i.shotId), i.expected, i.command, i.kind].join('|');
  assert.equal(marker(prepared.lastRecovery.previousIntent), prepared.lastRecovery.intent);
  const corruptRecord = structuredClone(prepared);
  const restart = harness({ saved: prepared }); restart.current = 1; restart.workflow = { profile: structuredClone(filter) }; await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent');
  const review = (await restart.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.mode, 'auto'); assert.equal(review.command, 2);
  const writes = restart.writes.length;
  const response = await restart.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.equal(response.status, 409, 'a marker collision is never a successful recovery');
  assert.equal(body.error, 'invalid_recovery_audit'); assert.equal(body.field, 'previousIntent');
  assert.notEqual(body.saved, true);
  const after = restart.stored();
  assert.equal(restart.writes.length, writes, 'nothing is durably rewritten before the audit is proven readable');
  assert.deepEqual(after, corruptRecord, 'the retained intent, ledger and audit stay exactly as they were');
  assert.deepEqual(after.pending, corruptRecord.pending, 'the retained intent is not consumed');
  assert.deepEqual(after.lastRecovery, corruptRecord.lastRecovery, 'the shifted provenance is never carried forward');
  assert.deepEqual(after.machines['s:' + serial], corruptRecord.machines['s:' + serial], 'the ledger is not rebased');
  assert.equal(restart.posts.length, 0, 'recovery never sends a calibration command');
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.status().unresolvedIntent.command, 2);
});

// The separator is legal inside a profile key or shot id, so a pipe-containing intent is still one single
// intent: it must retry exactly like any other one.
test('a prepared reload whose original intent contains the marker separator still retries', async () => {
  const piped = { title: 'Filter|3', version: '1', steps: [{ name: 'pour|two', flow: 2 }] };
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const seed = harness(); seed.current = 2; seed.workflow = { profile: structuredClone(piped) }; await seed.start();
  const pipedKey = seed.status().profile.key;
  assert.ok(pipedKey.indexOf('|') > 0, 'the fixture key contains the marker separator');
  await seed.select(dflow); await seed.mode('manual', 1);
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[pipedKey] = { target: 2, applied: 2 };
  saved.pending = { serial, model: 'DE1Pro', key: pipedKey, shotId: 'left|right', expected: 2, command: 2, kind: 'learning' };
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(piped) }; await h.start();
  h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
  assert.ok((await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' })).status >= 400);
  const prepared = h.stored();
  assert.ok(prepared.pending); assert.equal(prepared.lastRecovery.status, 'prepared');
  assert.equal(prepared.lastRecovery.previousIntent.key, pipedKey);
  assert.equal(prepared.lastRecovery.previousIntent.shotId, 'left|right');
  const restart = harness({ saved: prepared }); restart.current = 1; restart.workflow = { profile: structuredClone(piped) }; await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent');
  const retry = await restart.recover({ ...recoveryBody((await restart.view()).recovery), action: 'reload_current' });
  assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true);
  const audit = restart.stored().lastRecovery, m = restart.stored().machines['s:' + serial];
  assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2); assert.equal(audit.mode, 'auto');
  assert.deepEqual(audit.previousIntent, prepared.lastRecovery.previousIntent);
  assert.equal(m.expected, 1); assert.deepEqual(m.programs[pipedKey], { target: 1, applied: 1 });
  assert.equal(restart.stored().pending, null); assert.equal(restart.posts.length, 0);
});

// A prepared reload that survives only in part is still the same attempt: the retry must never discard it and
// rebuild the replaced-profile audit out of the values the failed preparation already rebased.
const partialAudit = [
  ['status is missing', audit => { delete audit.status; }, 'status'],
  ['status is unreadable', audit => { audit.status = 42; }, 'status'],
  ['status is null', audit => { audit.status = null; }, 'status'],
  ['status is an unknown value', audit => { audit.status = 'applied'; }, 'status'],
  ['intent is missing', audit => { delete audit.intent; }, 'intent'],
  ['intent is unreadable', audit => { audit.intent = 42; }, 'intent'],
  ['intent is an array', audit => { audit.intent = []; }, 'intent'],
  ['intent names another attempt', audit => { audit.intent = audit.intent.replace(/\|learning$/, '|recall'); }, 'intent'],
];

for (const [label, corrupt, field] of partialAudit) {
  test(`a prepared reload whose audit keeps only part of the attempt (${label}) fails closed on that field`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const record = saved.machines['s:' + serial], previous = structuredClone(saved.lastRecovery.previous);
    corrupt(saved.lastRecovery);
    const corruptRecord = structuredClone(saved);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    assert.deepEqual(h.stored(), corruptRecord, 'reloading a partially unreadable audit does not rewrite it');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, 'auto');
    assert.equal(review.command, 2); assert.equal(review.value, 1);
    const writes = h.writes.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
    assert.equal(response.status, 409, 'the surviving part of the attempt is validated, not bypassed');
    assert.equal(body.error, 'invalid_recovery_audit'); assert.equal(body.field, field); assert.equal(body.saved, undefined);
    const after = h.stored();
    assert.equal(h.writes.length, writes, 'nothing is durably rewritten before the audit is proven readable');
    assert.deepEqual(after, corruptRecord, 'the retained intent, ledger and audit stay exactly as they were');
    assert.deepEqual(after.pending, saved.pending, 'the retained intent is not consumed');
    assert.deepEqual(after.machines['s:' + serial], record, 'the ledger is not rebased from the prepared values');
    assert.deepEqual(after.lastRecovery.previous, previous, 'the replaced profile audit is not rebuilt from the rebased values');
    assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
    assert.equal(h.status().held, 'unresolved_write_intent'); assert.equal(h.status().unresolvedIntent.command, 2);
    assert.equal(h.status().profile.mode, 'auto');
  });
}

test('a prepared reload that lost both its status and its intent is still recognized by its original intent', async () => {
  const { saved, filter } = await preparedReload('auto');
  delete saved.lastRecovery.status; delete saved.lastRecovery.intent;
  const corruptRecord = structuredClone(saved);
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  const review = (await h.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.command, 2);
  const writes = h.writes.length;
  const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.equal(response.status, 409); assert.equal(body.error, 'invalid_recovery_audit'); assert.equal(body.field, 'status');
  assert.equal(h.writes.length, writes); assert.deepEqual(h.stored(), corruptRecord);
  assert.equal(h.posts.length, 0);
});

test('a prepared legacy reload keeps retrying while both the intent and its audit omit the model', async () => {
  const seeded = await reloadHold('auto'), saved = seeded.h.stored();
  delete saved.pending.model;
  const h = harness({ saved }); h.current = 1; h.workflow = seeded.h.workflow; await h.start();
  h.failStorageAt = h.storageAttempts + 2;
  assert.ok((await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' })).status >= 400);
  const prepared = h.stored();
  assert.ok(prepared.pending); assert.equal(prepared.pending.model, undefined);
  assert.equal(prepared.lastRecovery.previousIntent.model, undefined, 'a legacy intent is audited without a model');
  const restart = harness({ saved: prepared }); restart.current = 1; restart.workflow = seeded.h.workflow; await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent');
  const retry = await restart.recover({ ...recoveryBody((await restart.view()).recovery), action: 'reload_current' });
  assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true);
  assert.equal(restart.posts.length, 0);
  const audit = restart.stored().lastRecovery, m = restart.stored().machines['s:' + serial];
  assert.equal(restart.stored().pending, null); assert.equal(audit.status, 'completed');
  assert.equal(audit.previousIntent.command, 2); assert.equal(audit.previousIntent.model, undefined);
  assert.equal(m.expected, 1); assert.equal(restart.status().profile.mode, 'auto');
});

test('a Manual prepared reload with unreadable provenance also fails closed and stays Manual', async () => {
  const { saved, filter } = await preparedReload('manual');
  saved.lastRecovery.previousIntent = 'corrupt'; saved.lastRecovery.previous = []; saved.lastRecovery.attempts = 'bad';
  const corruptRecord = structuredClone(saved);
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  const review = (await h.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.mode, 'manual');
  const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.ok(response.status >= 400); assert.equal(body.error, 'invalid_recovery_audit'); assert.notEqual(body.saved, true);
  assert.deepEqual(h.stored(), corruptRecord); assert.equal(h.posts.length, 0);
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().unresolvedIntent.command, 2);
});

// A paused intent records either a shot name or null for a change that had no shot. Those are the only shapes
// the controller ever persists, so anything else is unreadable saved state: it must stop hydration instead of
// being read back as a usable intent.
const malformedShotIds = [['an array', []], ['an object', {}], ['a number', 7], ['a boolean', true]];

for (const [label, shotId] of malformedShotIds) {
  test(`a paused intent with a malformed shot id (${label}) is refused as invalid saved state`, async () => {
    const { h: seed, filter } = await reloadHold('auto'), saved = seed.stored();
    saved.pending.shotId = shotId;
    const corruptRecord = structuredClone(saved);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    assert.equal(h.status().held, 'invalid_saved_state', 'unreadable saved state is refused, never hydrated');
    assert.equal(h.status().ready, false); assert.equal(h.status().unresolvedIntent, null);
    assert.equal(h.writes.length, 0, 'refused saved state is never rewritten');
    assert.deepEqual(h.stored(), corruptRecord, 'the unreadable record is retained exactly as stored');
    assert.equal((await h.view()).recovery, null, 'no review is offered for unreadable state');
    const response = await h.recover({ context: 'stale', profileKey: 'p:stale', value: 1, confirmSettled: true, action: 'reload_current' });
    assert.equal(response.status, 409); assert.equal(JSON.parse(response.body).error, 'recovery_unavailable');
    assert.equal(h.writes.length, 0); assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
    assert.deepEqual(h.stored(), corruptRecord, 'the unreadable record is still retained');
  });
}

// Provenance is only readable while it is literally the same original intent. A shot id that merely coerces to
// the same text (an array, an object, a number or a boolean), or an empty name standing in for "no shot at all",
// is a different record: it fails closed instead of consuming the retained intent.
// The persisted marker folds an absent shot id and an empty name alike, so every one of these records reproduces
// the retained intent's marker exactly: only the fields themselves can refuse them.
const intentMarker = i => [i.serial, i.model === undefined ? '' : i.model, i.key,
  i.shotId === null || i.shotId === undefined ? '' : String(i.shotId), i.expected, i.command, i.kind].join('|');
const shotIdShapes = [
  ['an array where the intent has no shot', null, audit => { audit.previousIntent.shotId = []; }],
  ['an array where the intent has an empty name', '', audit => { audit.previousIntent.shotId = []; }],
  ['an array around the same name', 'left', audit => { audit.previousIntent.shotId = ['left']; }],
  ['an object where the intent holds the object string', '[object Object]', audit => { audit.previousIntent.shotId = {}; }],
  ['a number where the intent holds its string', '7', audit => { audit.previousIntent.shotId = 7; }],
  ['a boolean where the intent holds its string', 'true', audit => { audit.previousIntent.shotId = true; }],
  ['an empty name where the intent has no shot', omittedShotId, audit => { audit.previousIntent.shotId = ''; }],
  ['no shot where the intent has an empty name', '', audit => { delete audit.previousIntent.shotId; }],
];

for (const [label, shotId, corrupt] of shotIdShapes) {
  test(`a prepared reload whose audit holds a different shot id (${label}) fails closed`, async () => {
    const { saved, filter } = await preparedShot(shotId);
    const record = saved.machines['s:' + serial];
    corrupt(saved.lastRecovery);
    assert.equal(intentMarker(saved.lastRecovery.previousIntent), saved.lastRecovery.intent,
      'the joined marker alone would call this the same attempt');
    const corruptRecord = structuredClone(saved);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    assert.equal(h.status().held, 'unresolved_write_intent');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, 'auto'); assert.equal(review.command, 2);
    const writes = h.writes.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
    assert.equal(response.status, 409, 'a coerced shot id is never a successful recovery');
    assert.equal(body.error, 'invalid_recovery_audit'); assert.equal(body.field, 'previousIntent'); assert.equal(body.saved, undefined);
    const after = h.stored();
    assert.equal(h.writes.length, writes, 'nothing is durably rewritten before the audit is proven readable');
    assert.deepEqual(after, corruptRecord, 'the retained intent, ledger and audit stay exactly as they were');
    assert.deepEqual(after.pending, corruptRecord.pending, 'the retained intent is not consumed');
    assert.deepEqual(after.machines['s:' + serial], record, 'the ledger is not rebased');
    assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
    assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().unresolvedIntent.command, 2);
  });
}

// The two shapes the controller itself writes stay readable, including a legacy record that never recorded a shot
// at all: an absent shot id and an explicit null both mean "this change had no shot".
test('a prepared reload keeps retrying when a legacy audit leaves the shot id absent and the intent records none', async () => {
  const { saved, filter } = await preparedReload('auto');
  delete saved.lastRecovery.previousIntent.shotId; // a legacy record never carried a shot
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  assert.equal(h.status().held, 'unresolved_write_intent');
  const retry = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true);
  const audit = h.stored().lastRecovery, m = h.stored().machines['s:' + serial];
  assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2);
  assert.equal(audit.previousIntent.shotId, undefined, 'an absent shot id is carried forward as absent');
  assert.equal(h.stored().pending, null); assert.equal(h.posts.length, 0);
  assert.equal(m.expected, 1); assert.deepEqual(m.programs[saved.lastRecovery.profileKey], { target: 1, applied: 1 });
});

test('a prepared legacy reload keeps retrying when the audit records no shot id and the intent omits it', async () => {
  const { saved, filter } = await preparedShot(omittedShotId);
  saved.lastRecovery.previousIntent.shotId = null; // the same absence, recorded explicitly
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  assert.equal(h.status().held, 'unresolved_write_intent');
  const retry = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true);
  const audit = h.stored().lastRecovery;
  assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2);
  assert.equal(audit.previousIntent.shotId, null);
  assert.equal(h.stored().pending, null); assert.equal(h.posts.length, 0);
  assert.equal(h.stored().machines['s:' + serial].expected, 1);
});

for (const [label, shotId] of [['the same shot name', 'left'], ['the same empty shot name', '']]) {
  test(`a prepared reload whose audit keeps ${label} still retries`, async () => {
    const { saved, filter } = await preparedShot(shotId);
    assert.equal(saved.lastRecovery.previousIntent.shotId, shotId);
    const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    assert.equal(h.status().held, 'unresolved_write_intent');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true); assert.equal(review.mode, 'auto'); assert.equal(review.command, 2);
    const retry = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(retry.status, 200); assert.equal(JSON.parse(retry.body).saved, true);
    const audit = h.stored().lastRecovery, m = h.stored().machines['s:' + serial];
    assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2);
    assert.equal(audit.previousIntent.shotId, shotId);
    assert.equal(h.stored().pending, null); assert.equal(h.posts.length, 0);
    assert.equal(m.expected, 1); assert.deepEqual(m.programs[saved.lastRecovery.profileKey], { target: 1, applied: 1 });
  });
}

test('a damaged audit on an unrelated finished record never blocks a new reload', async () => {
  const { h, filter, filterKey } = await reloadHold('auto');
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  const saved = h.stored();
  assert.equal(saved.lastRecovery.status, 'completed'); assert.equal(saved.pending, null);
  saved.lastRecovery.previousIntent = 'corrupt'; saved.lastRecovery.previous = []; saved.lastRecovery.attempts = 'bad';
  saved.pending = { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' };
  const next = harness({ saved }); next.current = 2; next.workflow = { profile: structuredClone(filter) }; await next.start();
  const review = (await next.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.value, 2);
  const response = await next.recover({ ...recoveryBody(review), action: 'reload_current' });
  assert.equal(response.status, 200); assert.equal(JSON.parse(response.body).saved, true);
  assert.equal(next.posts.length, 0);
  const audit = next.stored().lastRecovery;
  assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 1, 'a finished record is replaced, not retried');
  assert.equal(audit.previousIntent.command, 2); assert.equal(audit.previousIntent.kind, 'learning');
  assert.equal(audit.previousIntent.key, filterKey); assert.equal(audit.previousIntent.serial, serial);
  assert.deepEqual(audit.previous.program, { target: 1, applied: 1 }); assert.equal(audit.previous.override, null);
  assert.equal(audit.previous.expected, 1);
});

test('a finished reload audit is never lent to a later, byte-identical pause', async () => {
  const { h, filter, filterKey } = await reloadHold('auto');
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  const completed = h.stored();
  assert.equal(completed.lastRecovery.status, 'completed');
  assert.deepEqual(completed.lastRecovery.previous.program, { target: 2, applied: 2 });
  // A new pause with the same fields must be audited from the current record, not from the finished reload.
  const next = structuredClone(completed);
  next.pending = { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' };
  const h2 = harness({ saved: next }); h2.current = 2; h2.workflow = { profile: structuredClone(filter) }; await h2.start();
  assert.equal(h2.status().held, 'unresolved_write_intent');
  const review = (await h2.view()).recovery;
  assert.equal(review.available, true); assert.equal(review.command, 2); assert.equal(review.value, 2);
  assert.equal((await h2.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 200);
  const audit = h2.stored().lastRecovery;
  assert.deepEqual(audit.previous.program, { target: 1, applied: 1 }, 'the current record is audited, not the earlier snapshot');
  assert.equal(audit.previous.expected, 1); assert.equal(audit.attempts, 1);
  assert.equal(h2.posts.length, 0);
});

test('returning to the reviewed value after another read does not resurrect an earlier recovery consent', async () => {
  const { h } = await reloadHold('auto'), review = (await h.view()).recovery, before = h.stored();
  assert.equal(review.value, 1);
  h.current = 1.5; const away = (await h.view()).recovery;
  assert.equal(away.value, 1.5); assert.notEqual(away.context, review.context);
  h.current = 1; const back = (await h.view()).recovery;
  assert.equal(back.value, 1); assert.equal(back.mode, 'auto'); assert.equal(back.available, true);
  assert.notEqual(back.context, review.context, 'the old review cannot come back with the old value');
  assert.notEqual(back.context, away.context);
  const stale = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
  assert.equal(stale.status, 409);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0); assert.ok(h.status().held);
  assert.equal((await h.recover({ ...recoveryBody(back), action: 'reload_current' })).status, 200);
});

test('a busy round-trip also ends the earlier recovery consent', async () => {
  const { h } = await reloadHold('manual'), review = (await h.view()).recovery, before = h.stored();
  assert.equal(review.mode, 'manual');
  h.state = 'espresso'; const busy = (await h.view()).recovery;
  assert.equal(busy.available, false); assert.equal(busy.reason, 'machine_busy');
  h.state = 'idle'; const back = (await h.view()).recovery;
  assert.equal(back.available, true); assert.equal(back.value, 1); assert.equal(back.mode, 'manual');
  assert.notEqual(back.context, review.context);
  assert.equal((await h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 409);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0); assert.ok(h.status().unresolvedIntent);
  assert.equal((await h.recover({ ...recoveryBody(back), action: 'reload_current' })).status, 200);
});

test('a review consent is mode-bound: a partially prepared legacy recovery cannot turn an Automatic consent into Manual', async () => {
  const { h, filter } = await reloadHold('auto');
  h.current = 2; // the machine reads the paused command again, so a matching-only legacy recovery becomes possible
  h.failStorage = true;
  await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
  h.failStorage = false;
  assert.equal(h.status().held, 'storage_write_failed'); assert.equal(h.status().profile.mode, 'auto');
  const consent = (await h.view()).recovery, oldBody = { ...recoveryBody(consent), action: 'reload_current' };
  assert.equal(consent.mode, 'auto'); assert.equal(consent.value, 2);
  // A stale 2.0.1 page sends no action: the matching intent prepares its Manual completion, the completion write fails.
  h.failStorageAt = h.storageAttempts + 2;
  assert.ok((await h.recover(recoveryBody(consent))).status >= 400);
  h.failStorageAt = null;
  assert.equal(h.status().held, 'storage_write_failed'); assert.equal(h.status().profile.mode, 'manual');
  assert.ok(h.stored().pending, 'the old intent stays durable'); assert.equal(h.posts.length, 0);
  const prepared = h.stored();
  assert.equal(bindingOf(prepared.machines['s:' + serial], filter), 2);
  const fresh = (await h.view()).recovery, again = (await h.view()).recovery;
  assert.equal(fresh.mode, 'manual'); assert.equal(fresh.value, 2); assert.equal(fresh.available, true);
  assert.notEqual(fresh.context, consent.context, 'a profile mode change must end the earlier review consent');
  assert.equal(again.context, fresh.context, 'unchanged polls keep one review context');
  // The Automatic consent is void: it may not be replayed as a Manual reload.
  assert.equal((await h.recover(oldBody)).status, 409);
  assert.deepEqual(h.stored(), prepared); assert.equal(h.posts.length, 0);
  const response = await h.recover({ ...recoveryBody(again), action: 'reload_current' }), body = JSON.parse(response.body);
  assert.equal(response.status, 200); assert.equal(body.saved, true); assert.equal(body.mode, 'manual');
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.posts.length, 0, 'recovery never sends a calibration command');
  const m = h.stored().machines['s:' + serial];
  assert.equal(bindingOf(m, filter), 2); assert.equal(m.expected, 2); assert.equal(h.stored().pending, null);
  assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_reload_current');
  assert.equal(h.stored().lastRecovery.mode, 'manual');
});

test('unchanged polls keep one review context so a normal confirmation still works', async () => {
  const { h } = await reloadHold('auto');
  const first = (await h.view()).recovery, second = (await h.view()).recovery, third = (await h.view()).recovery;
  assert.equal(second.context, first.context); assert.equal(third.context, first.context);
  assert.equal(third.value, first.value); assert.equal(third.command, first.command); assert.equal(third.mode, first.mode);
  assert.equal((await h.recover({ ...recoveryBody(third), action: 'reload_current' })).status, 200);
  assert.equal(h.posts.length, 0); assert.equal(h.status().profile.mode, 'auto');
});

test('an invalid saved recovery cutoff fails closed and a rewound clock cannot widen the exclusion', async () => {
  const { h, filter } = await reloadHold('auto');
  for (const bad of ['soon', null, NaN, Infinity, -Infinity, {}]) {
    const corrupt = h.stored(); corrupt.machines['s:' + serial].recoveryCutoff = bad;
    const rejected = harness({ saved: corrupt }); rejected.current = 1; rejected.workflow = h.workflow; await rejected.start();
    assert.equal(rejected.status().held, 'invalid_saved_state'); assert.equal(rejected.posts.length, 0);
  }
  const future = Date.parse('2030-01-01T00:00:00Z'), saved = h.stored();
  saved.machines['s:' + serial].recoveryCutoff = future;
  const reopened = harness({ saved }); reopened.current = 1; reopened.workflow = h.workflow; await reopened.start();
  const review = (await reopened.view()).recovery;
  assert.equal(review.available, true);
  assert.equal((await reopened.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 200);
  const m = reopened.stored().machines['s:' + serial];
  assert.equal(m.recoveryCutoff, future, 'the earlier cutoff is not lowered when the clock is behind it');
  assert.equal(reopened.stored().lastRecovery.cutoff, future);
  const late = retargetShot(shot('late', 1.6), filter);
  late.timestamp = new Date(future - 60000).toISOString(); reopened.shots.push(late);
  await reopened.store('late');
  assert.equal(reopened.posts.length, 0);
  assert.ok(reopened.status().decisions.some(d => d.reason === 'old_or_duplicate_shot'));
});

test('recovery never accepts an unreviewed request or a read-only request as confirmation', async () => {
  const { h } = await legacyVerificationHold(); const before = h.stored();
  assert.equal((await h.recover({ context: h.status().context, profileKey: h.status().profile?.key, value: 2, confirmSettled: true })).status, 409);
  assert.equal(h.plugin.__httpRequestHandler({ endpoint: 'recover', method: 'GET' }).status, 405);
  assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, 0);
});

test('the original plugin upgrade is not serial-pinned, is disabled by default, and read-only status has no effects', async () => {
  assert.equal(payload.manifest.settings.Enabled.default, false);
  assert.equal(payload.manifest.settings.ExpectedSerial, undefined);
  assert.equal(payload.manifest.id, 'auto-flow-cal.reaplugin');
  const h = harness(); await h.start({}); await h.store();
  const before = h.calls.length;
  assert.equal(h.status().calibrationWritesAllowed, false);
  assert.equal(h.status().queuedWriteProtection, 'best_effort_only');
  assert.equal(h.status().persistentManualOverride, true);
  assert.equal(h.plugin.version, payload.manifest.version);
  h.status();
  assert.equal(h.calls.length, before);
  assert.equal(h.writes.length, 0); assert.equal(h.posts.length, 0);
});

test('legacy storage events are ignored: no settings migration or legacy-state overwrite', async () => {
  const h = harness();
  h.plugin.onLoad({ Enabled: true, ExpectedSerial: serial });
  await h.event('storageRead', { key: 'state', value: { version: 1, machines: {} } });
  assert.equal(h.status().ready, false);
  assert.equal(h.writes.length, 0); assert.equal(h.posts.length, 0);
  await h.event('storageRead', { key: 'calibration-v2', value: null });
  assert.equal(h.status().ready, true);
  assert.equal(h.current, 1.13); assert.equal(h.posts.length, 0);
  assert.deepEqual(h.stored().machines['s:' + serial].overrides, {});
});

test('deprecated settings without a serial value adopt the detected machine without a command', async () => {
  const h = harness();
  await h.start({ Enabled: true, Damping: .5, DryRun: false });
  assert.equal(h.status().held, null);
  assert.equal(h.status().ready, true);
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
  assert.equal(h.writes.length, 1); assert.equal(h.posts.length, 0);
});

test('one usable new shot applies its full estimate once, uncapped, with verified read-back', async () => {
  const h = harness(); await h.start(); await h.store(); await h.store();
  assert.equal(h.posts.length, 1);
  assert.ok(Math.abs(h.current - 1.45) < .001);
  assert.equal(h.status().decisions[1].reason, 'applied_verified');
  assert.equal(h.status().unresolvedIntent, null);
  assert.equal(h.stored().machines['s:' + serial].consumed.length, 1);
});

test('zero-lag v2 accepts a valid 3-second trace without optional diagnostic support', () => {
  const input = shot('short', 0.9, 1, 3);
  assert.equal(fitFlow(input).fitted, false, 'preserve original comparison method');
  const fit = fitFlowZeroLag(input);
  assert.equal(fit.fitted, true); assert.equal(fit.fitMethod, 'fixed_zero_lag_v2');
  assert.ok(Math.abs(fit.multiplier - .9) < 1e-9);
  assert.equal(fit.lagDiagnostics.available, false);
});

test('bundled live fitter matches v2 offline fitter and retains a sub-deadband target without writing', async () => {
  const input = shot('new', 1.135), h = harness({ shots: [input] }); await h.start(); await h.store();
  const target = h.status().decisions.find(d => d.reason === 'new_target');
  assert.deepEqual(target.fit, fitFlowZeroLag(input));
  assert.equal(h.posts.length, 0);
  const program = Object.values(h.status().machines['s:' + serial].programs)[0];
  assert.ok(Math.abs(program.target - 1.135) < 1e-9); assert.equal(program.applied, 1.13, 'the startup starting point is retained, nothing was written');
});

test('boot history, pre-hydration events, older shots and restart cannot replay calibration', async () => {
  const h = harness(); await h.store(); await h.start(); await h.store();
  const restart = harness({ saved: h.stored() }); await restart.start(); await restart.store();
  assert.equal(restart.posts.length, 0);
  const old = shot('old', 1.6, 0); restart.shots.push(old); await restart.store('old');
  assert.equal(restart.posts.length, 0);
  assert.ok(restart.status().decisions.some(d => d.reason === 'old_or_duplicate_shot'));
});

test('failed fit consumes the shot but neither erases a value nor restores baseline', async () => {
  const bad = shot('bad', 1, 2); bad.measurements.forEach(m => delete m.scale);
  const h = harness({ shots: [shot(), bad] }); await h.start(); await h.store(); const applied = h.current;
  await h.store('bad'); await h.store('bad');
  assert.equal(h.current, applied); assert.equal(h.posts.length, 1);
  assert.equal(h.stored().machines['s:' + serial].consumed.length, 2);
});

test('busy writes defer once and use machine events without creating extra authorizations', async () => {
  const h = harness(); await h.start(); h.state = 'espresso'; await h.store();
  assert.equal(h.posts.length, 0); assert.ok(h.status().pending);
  h.state = 'idle'; await h.event('stateUpdate', {});
  await h.event('stateUpdate', {}); await h.event('workflowUpdated', h.workflow);
  assert.equal(h.posts.length, 1);
});

test('an unapplied target cannot gain exact-recall authority by toggling profiles', async () => {
  const h = harness(); await h.start(); h.state = 'espresso'; await h.store();
  h.state = 'idle'; await h.select(otherProgram); await h.select(profile);
  assert.equal(h.posts.length, 0); assert.equal(h.current, 1.13);
});

test('manual change observed before dispatch pauses without overwrite', async () => {
  const h = harness(); await h.start();
  h.hook = (u, init) => {
    if (u.pathname.endsWith('/calibration') && init.method === 'GET' && h.stored().pending) h.current = .95;
  };
  await h.store();
  assert.equal(h.posts.length, 0); assert.equal(h.current, .95);
  assert.equal(h.status().held, 'external_change_detected');
});

test('shot start during intent persistence defers rather than dispatching', async () => {
  const h = harness(); await h.start();
  h.hook = () => { if (h.stored().pending) h.state = 'espresso'; };
  await h.store(); assert.equal(h.posts.length, 0); assert.equal(h.status().unresolvedIntent, null);
});

test('known queued-write gap is explicit: a start after final checks cannot be prevented client-side', async () => {
  const h = harness(); await h.start();
  h.hook = (u, init) => { if (init.method === 'POST') h.state = 'espresso'; };
  await h.store();
  assert.equal(h.posts.length, 1, 'documents deferred host-side race, not a safety guarantee');
  assert.equal(h.status().queuedWriteProtection, 'best_effort_only');
  assert.equal(h.status().held, 'write_verification_failed', 'pause once the unsafe outcome is observed');
});

test('workflow changes invalidate in-flight analysis and cannot apply it to the new program', async () => {
  const h = harness(); await h.start(); let switched;
  h.hook = (u) => {
    if (u.pathname.endsWith('/shots') && u.searchParams.has('ids')) {
      h.hook = null; switched = h.select({ ...profile, title: 'Changed while fetching' });
    }
  };
  await h.store(); await switched;
  assert.equal(h.posts.length, 0);
});

test('unsupported models, unsafe enable and corrupt storage fail closed', async () => {
  for (const [change, reason, kind] of [[h => { h.machine.model = 'Bengle'; }, 'unsupported_machine', 'held'],
    [h => { h.state = 'espresso'; }, 'enable_only_while_idle', 'startup'], [h => { h.current = 2.1; }, 'unsupported_live_multiplier', 'held']]) {
    const h = harness(); change(h); await h.start(); await h.store();
    const s = h.status();
    assert.equal(kind === 'startup' ? s.startup.reason : s.held, reason);
    assert.equal(h.posts.length, 0); assert.equal(s.ready, false);
    h.plugin.onUnload();
  }
  const corrupt = harness({ saved: { version: 1, machines: {} } }); await corrupt.start();
  assert.equal(corrupt.status().held, 'invalid_saved_state');
  corrupt.plugin.onUnload();
});

test('wrong shot provenance, unknown final step and out-of-range fit do not write', async () => {
  for (const change of [s => { s.workflow.machine.serialNumber = 'other'; }, s => { delete s.workflow.machine.provenanceStatus; },
    s => { s.measurements.forEach(m => delete m.machine.profileFrame); },
    s => { s.measurements.forEach(m => { m.scale.weightFlow *= 3; }); }]) {
    const input = shot(); change(input); const h = harness({ shots: [input] }); await h.start(); await h.store();
    assert.equal(h.posts.length, 0);
  }
});

test('storage write failure or missing acknowledgement prevents dispatch', async () => {
  const h = harness(); await h.start(); h.failStorage = true; await h.store();
  assert.equal(h.posts.length, 0); assert.equal(h.status().held, 'storage_write_failed');
  const failedRead = harness({ failRead: true }); await failedRead.start();
  assert.equal(failedRead.status().held, 'storage_read_failed'); assert.equal(failedRead.posts.length, 0);
  const noAck = harness({ ack: false }); await noAck.start();
  assert.equal(noAck.status().held, 'storage_ack_timeout'); assert.equal(noAck.posts.length, 0);
});

for (const failure of ['failPost', 'wrongReadback']) {
  test(`${failure}: hold ambiguous intent, never retry on events or restart`, async () => {
    const h = harness(); await h.start(); h[failure] = true; await h.store();
    assert.equal(h.posts.length, 1); assert.ok(h.status().held); assert.ok(h.status().unresolvedIntent);
    await h.event('stateUpdate', {}); await h.store(); assert.equal(h.posts.length, 1);
    const restart = harness({ saved: h.stored() }); await restart.start();
    assert.equal(restart.status().held, 'unresolved_write_intent'); assert.equal(restart.posts.length, 0);
  });
}

test('unload during final checks prevents dispatch; endpoint reads cannot apply pending work', async () => {
  const h = harness(); await h.start();
  h.hook = () => { if (h.stored().pending) h.plugin.onUnload(); };
  await h.store(); assert.equal(h.posts.length, 0);
  const before = h.calls.length; h.status(); assert.equal(h.calls.length, before);
});

test('failure at intent persistence prevents POST; failure after read-back retains unresolved intent', async () => {
  const before = harness(); await before.start();
  before.failStorageAt = before.storageAttempts + 2; await before.store();
  assert.equal(before.posts.length, 0); assert.ok(before.status().held);
  const after = harness(); await after.start();
  after.failStorageAt = after.storageAttempts + 3; await after.store();
  assert.equal(after.posts.length, 1); assert.equal(after.status().held, 'storage_write_failed');
  assert.ok(after.status().unresolvedIntent);
  const restart = harness({ saved: after.stored() }); await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent');
});

test('latest busy target replaces older pending work, without a staircase', async () => {
  const h = harness({ shots: [shot(), shot('second', 1.7, 2)] }); await h.start();
  h.state = 'espresso'; await h.store(); await h.store('second');
  h.state = 'idle'; await h.event('stateUpdate', {});
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [1.7]);
});

test('a changed live model on the same serial is a new target, never a silent write', async () => {
  const h = harness(); await h.start(); h.machine.model = 'DE1Plus'; await h.store();
  assert.equal(h.posts.length, 0); assert.equal(h.status().held, null);
  assert.deepEqual(h.status().target, { model: 'DE1Plus', serial });
  assert.ok(h.status().decisions.some(d => d.reason === 'target_changed'));
});

test('per-shot dose/grind metadata does not create another extraction program or another write token', async () => {
  const h = harness(); await h.start(); await h.store();
  h.workflow.context = { targetDoseWeight: 15, grinderSetting: 'new grind' };
  const before = h.storageAttempts, context = h.status().context; await h.event('workflowUpdated', h.workflow);
  assert.equal(h.storageAttempts, before); assert.equal(h.status().context, context); assert.equal(h.posts.length, 1);
});

test('tile/page reads do not evaluate, write storage or touch calibration; fresh view remains observational', async () => {
  const h = harness(); await h.start();
  const beforeCalls = h.calls.length, beforeWrites = h.writes.length, beforeState = JSON.stringify(h.stored());
  const skin = h.plugin.__httpRequestHandler({ endpoint: 'skin', method: 'GET' });
  assert.match(JSON.parse(skin.body).surfaces[0].text, /1\.130/);
  assert.equal(h.plugin.__httpRequestHandler({ endpoint: 'ui', method: 'GET', query: {} }).status, 200);
  assert.equal(h.calls.length, beforeCalls); assert.equal(h.writes.length, beforeWrites);
  h.current = .95;
  const view = JSON.parse((await h.plugin.__httpRequestHandler({ endpoint: 'view', method: 'GET' })).body);
  assert.equal(view.value, .95); assert.equal(view.outsideUpdater, true);
  assert.equal(h.status().held, null); assert.equal(JSON.stringify(h.stored()), beforeState);
  assert.equal(h.posts.length, 0); assert.equal(h.writes.length, beforeWrites);
  await h.store();
  assert.equal(h.posts.length, 0); assert.equal(h.status().held, 'external_change_detected');
});

test('manual multiplier stays fixed per profile; automatic records survive manual shots', async () => {
  const h = harness(); await h.start(); await h.store();
  const automatic = structuredClone(Object.values(h.stored().machines['s:' + serial].programs)[0]);
  assert.equal((await h.mode('manual', 2)).status, 200);
  assert.equal(h.current, 2); assert.equal(h.status().profile.mode, 'manual');
  const manual = shot('manual-shot', .7, 2); manual.workflow.machine.flowCalibration = 2;
  h.shots.push(manual); await h.store('manual-shot'); await h.store('manual-shot');
  assert.equal(h.current, 2); assert.equal(h.posts.length, 2);
  assert.deepEqual(Object.values(h.stored().machines['s:' + serial].programs)[0], automatic);
  assert.ok(h.stored().machines['s:' + serial].consumed.includes('manual-shot'));
  const other = otherProgram;
  await h.select(other);
  assert.equal(h.current, 2, 'discovering another content version sends no baseline command');
  await h.select(profile); assert.equal(h.current, 2);
  const restart = harness({ saved: h.stored() }); restart.current = h.current; await restart.start();
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.posts.length, 0);
  await restart.select(other); await restart.select(profile);
  assert.equal(restart.current, 2);
});

test('Auto starts from the current machine value, then learns only future shots', async () => {
  const h = harness(); await h.start(); await h.store(); await h.mode('manual', 2);
  const manual = shot('manual-shot', .7, 2); h.shots.push(manual);
  h.history = [{ timestamp: manual.timestamp }]; // Delayed manual-shot event has not arrived yet.
  const writes = h.posts.length;
  assert.equal((await h.mode('auto')).status, 200); assert.equal(h.current, 2);
  assert.equal(h.posts.length, writes, 'selecting Automatic recalls and sends nothing');
  assert.equal(h.status().profile.mode, 'auto'); await h.store('manual-shot'); assert.equal(h.current, 2);
  const future = shot('future', 1.6);
  future.timestamp = new Date(h.stored().machines['s:' + serial].recoveryCutoff + 60000).toISOString();
  h.shots.push(future); await h.store('future'); assert.equal(h.current, 1.6);
});

// Reported case: the saved Manual is 2.000, the machine reads 1.000 and Automatic used to restore 2.000.
test('an explicit Auto selection starts from the live value, sends no calibration command and keeps the saved Manual', async () => {
  const h = harness(); await h.start(); await h.store();
  assert.ok(Math.abs(h.current - 1.45) < .001); // an older automatic estimate exists
  assert.equal((await h.mode('manual', 2)).status, 200); assert.equal(h.current, 2);
  const writes = h.posts.length;
  h.current = 1; // the machine now reads 1.000
  const response = await h.mode('auto'), result = JSON.parse(response.body);
  assert.equal(response.status, 200);
  assert.deepEqual(result, { saved: true, profile: 'Trial', mode: 'auto', value: 1, calibrationCommandSent: false });
  assert.equal(h.posts.length, writes, 'selecting Automatic must never send a calibration command');
  assert.equal(h.current, 1, 'the live value is left alone');
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.expected, 1); assert.equal(m.baseline, 1.13, 'the machine baseline is not rebased');
  assert.equal(bindingOf(m, profile), undefined);
  assert.equal(rememberedOf(m, profile), 2, 'the saved Manual value is remembered, not overwritten');
  assert.deepEqual(Object.values(m.programs), [{ target: 1, applied: 1 }]);
  // A value sent by a stale or modified page is ignored for Automatic: the live reading wins.
  const ignored = JSON.parse((await h.mode('auto', 1.9)).body);
  assert.equal(ignored.value, 1); assert.equal(h.posts.length, writes);
  assert.equal(rememberedOf(h.stored().machines['s:' + serial], profile), 2);
  const s = h.status();
  assert.equal(s.profile.mode, 'auto'); assert.equal(s.profile.manualValue, null); assert.equal(s.profile.rememberedManual, 2);
  assert.equal(s.held, null); assert.equal(s.unresolvedIntent, null);
  const view = await h.view(); // a fresh read keeps the remembered value
  assert.equal(view.profile.rememberedManual, 2); assert.equal(view.profile.mode, 'auto');
});

test('an explicit Auto restart uses the live value even while already Automatic and fences older shots', async () => {
  const h = harness(); await h.start(); await h.store();
  assert.ok(h.current > 1.4); const writes = h.posts.length;
  // A newer shot is recorded but its event has not arrived, so an older shot must not look new after this restart.
  h.history = [{ timestamp: '2026-11-26T12:00:06.000000' }];
  h.shots.push(shot('late', .7, 3));
  h.current = 1.37;
  const response = await h.mode('auto');
  assert.equal(response.status, 200); assert.equal(h.posts.length, writes); assert.equal(h.current, 1.37);
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.expected, 1.37);
  assert.deepEqual(Object.values(m.programs), [{ target: 1.37, applied: 1.37 }], 'not the older estimate or the baseline');
  await h.store('late');
  assert.equal(h.posts.length, writes, 'a shot that predates the explicit Auto start cannot teach it');
  assert.ok(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot'));
  const next = shot('next', 1.6);
  next.timestamp = new Date(m.recoveryCutoff + 60000).toISOString();
  h.shots.push(next); await h.store('next');
  assert.equal(h.posts.length, writes + 1, 'a genuinely new shot still learns'); assert.ok(h.current > 1.5);
});

// AC1: an empty history leaves nothing to fence against, so the start needs its own monotonic fence.
test('a delayed pre-start shot cannot teach Automatic even when the history was empty', async () => {
  const h = harness(); h.history = []; await h.start();
  assert.equal(h.stored().machines['s:' + serial].highWater, -1, 'no recorded history to fence against yet');
  h.current = 1.4;
  const startedAt = h.clock.now;
  assert.equal((await h.mode('auto')).status, 200);
  const writes = h.posts.length, cutoff = h.stored().machines['s:' + serial].recoveryCutoff;
  // Recorded a minute before the explicit start, and its event only arrives afterwards.
  const delayed = shot('delayed', .7); delayed.timestamp = new Date(startedAt - 60000).toISOString();
  h.shots.push(delayed); await h.store('delayed');
  assert.equal(h.posts.length, writes, 'a shot recorded before the explicit start teaches nothing');
  assert.equal(h.current, 1.4); assert.equal(h.status().profile.mode, 'auto');
  assert.ok(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot'));
  assert.equal(typeof cutoff, 'number'); assert.ok(cutoff >= startedAt, 'the start keeps a monotonic fence');
  // Controlled timestamp after the stored fence; a genuinely new shot still teaches.
  const fresh = shot('fresh', 1.6); fresh.timestamp = new Date(cutoff + 60000).toISOString();
  h.shots.push(fresh); await h.store('fresh');
  assert.equal(h.posts.length, writes + 1, 'a genuinely new shot after the start still learns');
  assert.ok(h.current > 1.5);
});

test('Auto never inherits authority from polls or Manual requests and never clears a held cause', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const state = JSON.stringify(h.stored()), writes = h.writes.length;
  h.current = .95;
  const view = await h.view();
  assert.equal(view.value, .95); assert.equal(view.outsideUpdater, true);
  assert.equal(JSON.stringify(h.stored()), state); assert.equal(h.writes.length, writes);
  // A Manual request still pauses on an external change instead of adopting it.
  assert.equal((await h.mode('manual', 2)).status, 503);
  assert.equal(h.status().held, 'external_change_detected'); assert.equal(h.current, .95);
  assert.equal((await h.mode('auto')).status, 409, 'Auto cannot clear an existing hold');
  assert.equal(h.status().held, 'external_change_detected'); assert.equal(h.posts.length, 1);
  // A durable unresolved intent still requires the existing recovery and cannot be dropped by Auto.
  const ambiguous = harness(); await ambiguous.start(); ambiguous.failPost = true;
  assert.equal((await ambiguous.mode('manual', 2)).status, 503);
  const intent = ambiguous.stored().pending; assert.ok(intent);
  assert.equal((await ambiguous.mode('auto')).status, 409);
  assert.deepEqual(ambiguous.stored().pending, intent); assert.equal(ambiguous.status().profile.mode, 'manual');
});

test('legacy title-keyed Manual data stays untouched, never applies by title and is only rebound explicitly', async () => {
  // A 2.0.x ledger: an active override and an older remembered value keyed by exact title, with no content-hash maps.
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial], hash = profileHashOf(profile);
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  const pristine = structuredClone(legacy);
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.5; await h.start();
  assert.equal(h.status().held, null, 'legacy title data never blocks Automatic by itself');
  assert.equal(h.status().profile.mode, 'auto');
  assert.equal(h.status().profile.manualValue, null);
  assert.equal(h.current, 1.5); assert.equal(h.posts.length, 0, 'a legacy value is never applied by title');
  const stored = h.stored().machines['s:' + serial];
  assert.deepEqual(stored.overrides, { 't:Trial': 2 });
  assert.deepEqual(stored.manual, { 't:Trial': 1.5 }, 'both raw maps stay byte-identical across discovery');
  const view = await h.view(), identity = view.identity;
  assert.equal(identity.available, true); assert.equal(identity.reason, 'legacy_manual_rebinding_available');
  assert.equal(identity.optional, true);
  assert.equal(identity.value, 2, 'the active override is the value offered for a rebinding');
  assert.equal(identity.source, 't:Trial'); assert.equal(identity.profileHash, hash);
  assert.equal(identity.profileKey, view.profile.key);
  // A cancellation, stale context, conflicting value or unbound action fails closed without a write.
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'GET' })).status, 405);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'cancel', source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash } })).status, 400, 'an unsupported identity action is never a resolution');
  assert.equal(h.stored().machines['s:' + serial].bindings[hash], undefined);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: 'stale', profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } })).status, 409);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 1.5 } })).status, 409, 'only that source\u2019s own value is rebound');
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } })).status, 409, 'an unbound choice is not a source resolution');
  assert.equal(h.posts.length, 0); assert.equal(h.stored().machines['s:' + serial].bindings[hash], undefined);
  assert.deepEqual(h.stored().machines['s:' + serial].overrides, pristine.machines['s:' + serial].overrides);
  assert.deepEqual(h.stored().machines['s:' + serial].manual, pristine.machines['s:' + serial].manual);
  // The explicit per-source binding keeps the legacy entries and the ledger, and sends no command.
  const body = { binding: true, mode: 'manual', source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 };
  const result = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { saved: true, resolved: true, profile: 'Trial', profileHash: hash, mode: 'manual', value: 2, calibrationCommandSent: false });
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.posts.length, 0, 'identity resolution never sends a calibration command');
  const after = h.stored().machines['s:' + serial];
  assert.deepEqual(after.overrides, { 't:Trial': 2 }, 'the legacy source is not rewritten or erased');
  assert.deepEqual(after.manual, { 't:Trial': 1.5 }, 'the raw remembered bytes are not rewritten by the rebinding');
  assert.deepEqual(after.legacyResolved['t:Trial'].mode, 'manual'); assert.equal(after.legacyResolved['t:Trial'].value, 2);
  assert.equal(after.bindings[hash].value, 2); assert.equal(after.bindings[hash].staged, true); assert.equal(after.remembered[hash].value, 2);
  // A retry after the acknowledged resolution is refused and writes nothing.
  const writes = h.writes.length;
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body })).status, 409);
  assert.equal(h.writes.length, writes); assert.equal(h.posts.length, 0);
  const restart = harness({ saved: h.stored() }); restart.current = 1.5; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.status().profile.awaitingApply, true);
  assert.equal(restart.posts.length, 0);
  assert.deepEqual(restart.stored().machines['s:' + serial].overrides, { 't:Trial': 2 });
  assert.deepEqual(restart.stored().machines['s:' + serial].manual, { 't:Trial': 1.5 });
});

test('legacy remembered-only Manual memory is inactive and never silently becomes a choice', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  assert.equal(h.status().held, null, 'an inactive legacy memory does not pause an Automatic profile');
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.rememberedManual, null);
  assert.deepEqual(h.status().profile.legacy, { source: 't:Trial', active: null, remembered: 2, resolved: false });
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.stored().machines['s:' + serial].manual, { 't:Trial': 2 });
});

test('a preserved remembered map without its active entry is repaired from the binding, not lost', async () => {
  const seed = harness(); await seed.start(); await seed.mode('manual', 2);
  const saved = seed.stored(), hash = profileHashOf(profile);
  saved.machines['s:' + serial].remembered = {}; // an older start preserved the map without this entry
  const h = harness({ saved }); h.current = 2; await h.start();
  assert.equal(h.status().held, null);
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().profile.manualValue, 2);
  assert.equal(h.status().profile.rememberedManual, 2);
  assert.equal(h.stored().machines['s:' + serial].remembered[hash].value, 2);
  h.current = 1;
  assert.equal((await h.mode('auto')).status, 200); assert.equal(h.posts.length, 0);
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.bindings[hash], undefined); assert.equal(record.remembered[hash].value, 2);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.rememberedManual, 2);
  const restart = harness({ saved: h.stored() }); restart.current = 1; await restart.start();
  assert.equal(restart.status().profile.rememberedManual, 2);
  assert.equal((await restart.mode('manual', 2)).status, 200); assert.equal(restart.current, 2);
  const posts = restart.posts.length;
  assert.equal((await restart.mode('manual', 2)).status, 200); assert.equal(restart.posts.length, posts);
  assert.equal(restart.status().profile.manualValue, 2);
});

test('a stale remembered value never overrides the active binding for the same content version', async () => {
  const seed = harness(); await seed.start(); await seed.mode('manual', 2);
  const saved = seed.stored(), hash = profileHashOf(profile);
  saved.machines['s:' + serial].remembered = { [hash]: { value: 1, title: 'Trial', at: '2026-11-26T12:00:00.000Z' },
    [profileHashOf({ ...profile, title: 'Other program', version: '9', steps: [{ name: 'x' }] })]: { value: 1.5, title: 'Other program', at: '2026-11-26T12:00:00.000Z' } };
  const h = harness({ saved }); h.current = 2; await h.start();
  assert.equal(h.status().profile.rememberedManual, 2);
  assert.equal(h.stored().machines['s:' + serial].remembered[hash].value, 2);
  h.current = 1;
  assert.equal((await h.mode('auto')).status, 200); assert.equal(h.posts.length, 0);
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.bindings[hash], undefined); assert.equal(record.remembered[hash].value, 2);
  assert.equal(h.status().profile.rememberedManual, 2);
});

test('an inactive-only remembered value for another content version survives an Auto start untouched', async () => {
  const seed = harness(); await seed.start(); await seed.mode('manual', 2);
  const saved = seed.stored(), record = saved.machines['s:' + serial], hash = profileHashOf(profile);
  const other = profileHashOf({ ...profile, title: 'Other program', version: '9', steps: [{ name: 'x' }] });
  delete record.bindings[hash];
  record.remembered = { [other]: { value: 1.5, title: 'Other program', at: '2026-11-26T12:00:00.000Z' } };
  const h = harness({ saved }); h.current = 1.13; await h.start();
  assert.equal(h.status().held, null);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.rememberedManual, null);
  h.current = 1;
  assert.equal((await h.mode('auto')).status, 200); assert.equal(h.posts.length, 0);
  assert.deepEqual(Object.keys(h.stored().machines['s:' + serial].remembered), [other]);
});

test('malformed content-hash maps fail closed instead of being repaired', async () => {
  const seed = harness(); await seed.start(); await seed.mode('manual', 2);
  const hash = profileHashOf(profile);
  for (const bad of [null, [], { bad: 2 }, { [hash]: 2 }, { [hash]: { value: 3, title: 'Trial' } }, { [hash]: { value: 1.0001, title: 'Trial' } }]) {
    const saved = seed.stored(); saved.machines['s:' + serial].bindings = bad;
    const h = harness({ saved }); await h.start();
    assert.equal(h.status().held, 'invalid_saved_state', JSON.stringify(bad)); assert.equal(h.posts.length, 0); assert.equal(h.status().profile, null);
  }
});

test('a malformed remembered map fails closed instead of being repaired by the active override', async () => {
  const seed = harness(); await seed.start(); await seed.mode('manual', 2);
  for (const manual of [{ 't:Trial': 3 }, { 't:Trial': 1.0001 }, { bad: 2 }]) {
    const saved = seed.stored();
    saved.machines['s:' + serial].manual = manual;
    const h = harness({ saved }); h.current = 2; await h.start();
    assert.equal(h.status().held, 'invalid_saved_state', JSON.stringify(manual));
    assert.equal(h.status().profile, null); assert.equal(h.posts.length, 0);
  }
});

test('profile switches recall the automatic value, never the inactive Manual memory', async () => {
  const h = harness(); await h.start(); await h.store();
  assert.equal((await h.mode('manual', 2)).status, 200);
  h.current = 1;
  assert.equal((await h.mode('auto')).status, 200);
  const posts = h.posts.length;
  await h.select(otherProgram);
  assert.equal(h.current, 1, 'a newly discovered content version starts from the live value, never an old baseline');
  assert.equal(h.posts.length, posts, 'discovery sends no calibration command');
  await h.mode('manual', 2); // an explicit Manual choice moves the machine under the other content version
  assert.equal(h.current, 2);
  await h.select(profile);
  assert.equal(h.current, 1, 'returning recalls the Auto starting value, not the remembered Manual 2.000');
  assert.deepEqual(h.posts.slice(posts).map(p => p.flowMultiplier), [2, 1]);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.rememberedManual, 2);
});

// AC6: the acknowledged write proves the save, never the reading it started from.
test('an Auto start that changes while the write is acknowledged fails clearly and never claims a start', async () => {
  async function raced(mutate) {
    const h = harness(); await h.start(); await h.mode('manual', 2);
    h.current = 1;
    const posts = h.posts.length;
    h.ackHook = () => mutate(h); // lands after the acknowledgement, before the request continues
    const response = await h.mode('auto');
    return { h, response, body: JSON.parse(response.body), posts };
  }
  // A machine that moves on while the start is saved is no confirmed start from the value that was read.
  const value = await raced(h => { h.current = 1.5; });
  assert.equal(value.h.current, 1.5);
  assert.equal(value.response.status, 409, 'a changed reading is never reported as a confirmed start: ' + value.response.body);
  assert.deepEqual(value.body, { error: 'stale_context' });
  assert.equal(value.h.posts.length, value.posts, 'a failed start sends no calibration command');
  assert.equal(value.h.status().decisions[0].reason, 'auto_start_not_confirmed');
  assert.equal(value.h.status().held, null);
  const record = value.h.stored().machines['s:' + serial];
  assert.equal(record.expected, 1, 'the acknowledged record is kept as written; there is no atomic rollback');
  // The committed state is read back honestly: a reload rebases to the live value and sends nothing.
  const reload = harness({ saved: value.h.stored() }); reload.current = 1.5; await reload.start();
  assert.equal(reload.status().held, null); assert.equal(reload.status().profile.mode, 'auto');
  assert.equal(reload.stored().machines['s:' + serial].expected, 1.5); assert.equal(reload.posts.length, 0);
  // A profile that changes in the same window is not started from either.
  const switched = await raced(h => { h.workflow = { profile: structuredClone(otherProgram) }; });
  assert.equal(switched.response.status, 409); assert.deepEqual(switched.body, { error: 'stale_context' });
  assert.equal(switched.h.posts.length, switched.posts);
  // A machine that is busy when the start is acknowledged reports busy instead of success.
  const busy = await raced(h => { h.state = 'espresso'; });
  assert.equal(busy.response.status, 409); assert.deepEqual(busy.body, { error: 'machine_busy' });
  assert.equal(busy.h.posts.length, busy.posts);
  // A different machine answering mid-write is never reported as a started profile; the automatic switch takes over.
  const wrong = await raced(h => { h.machine = { model: 'DE1Pro', serialNumber: 'other-de1' }; });
  assert.equal(wrong.response.status, 409); assert.deepEqual(wrong.body, { error: 'stale_context' });
  assert.equal(wrong.h.posts.length, wrong.posts);
  assert.equal(wrong.h.status().held, null);
  assert.deepEqual(wrong.h.status().target, { model: 'DE1Pro', serial: 'other-de1' });
  // An unloaded plugin never reports a start either.
  const stopped = await raced(h => h.plugin.onUnload());
  assert.equal(stopped.response.status, 409); assert.equal(stopped.body.saved, undefined);
  assert.equal(stopped.h.posts.length, stopped.posts);
});

test('a confirmed Manual reload replaces the remembered Manual value; an Auto reload keeps it', async () => {
  const auto = await reloadHold('auto');
  const review = (await auto.h.view()).recovery;
  assert.equal((await auto.h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 200);
  assert.equal(rememberedOf(auto.h.stored().machines['s:' + serial], auto.dflow), 1);
  const manual = await reloadHold('manual');
  const manualReview = (await manual.h.view()).recovery;
  assert.equal((await manual.h.recover({ ...recoveryBody(manualReview), action: 'reload_current' })).status, 200);
  const m = manual.h.stored().machines['s:' + serial];
  assert.equal(bindingOf(m, manual.filter), 1); assert.equal(rememberedOf(m, manual.filter), 1);
  assert.equal(rememberedOf(m, manual.dflow), 1);
});

test('manual-only profiles use exact multipliers including 1.000, preserve baseline and remain dose/grind independent', async () => {
  const h = harness(); await h.start();
  await h.mode('manual', 2); await h.mode('manual', 1);
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [2, 1]);
  const programs = h.stored().machines['s:' + serial].programs, key = h.status().profile.key;
  assert.deepEqual(programs[key], { target: 1.13, applied: 1.13 }, 'the manual choices never rewrite the startup starting record');
  assert.equal(Object.keys(programs).length, 1);
  assert.equal(h.stored().machines['s:' + serial].baseline, 1.13);
  h.workflow.context = { targetDoseWeight: 15, grinderSetting: 'new grind' };
  await h.event('workflowUpdated', h.workflow); assert.equal(h.status().profile.manualValue, 1);
  assert.equal((await h.mode('auto')).status, 200);
  assert.equal(h.current, 1, 'Auto keeps the live value instead of recalling the baseline');
  assert.equal(h.posts.length, 2); assert.equal(h.stored().machines['s:' + serial].baseline, 1.13);
});

test('a recipe edit becomes Automatic for the new content version and the old version keeps its Manual value', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  assert.equal(h.posts.length, 1);
  const edited = { ...profile, version: '2', steps: [{ name: 'edited pour', pressure: 4, temperature: 85 }] };
  await h.select(edited);
  assert.equal(h.status().held, null, 'an unseen content hash is Automatic by default');
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.manualValue, null);
  assert.equal(h.current, 2); assert.equal(h.posts.length, 1, 'the edit itself sends nothing');
  assert.ok(h.status().decisions.some(d => d.reason === 'auto_adopted_current' && d.calibrationCommandSent === false));
  const stored = h.stored().machines['s:' + serial];
  assert.equal(bindingOf(stored, profile), 2, 'the old content version keeps its own Manual value');
  assert.equal(bindingOf(stored, edited), undefined, 'an edit never inherits a value');
  assert.equal(stored.identityResolved[profileHashOf(edited)].mode, 'auto');
  assert.deepEqual(stored.programs[h.status().profile.key], { target: 2, applied: 2 },
    'Automatic starts from the current machine multiplier, not the old target');
  // A genuinely new shot on the edited content can then teach Automatic.
  const input = retargetShot(shot('edited-shot', .75, 2), edited); h.shots.push(input); await h.store('edited-shot');
  assert.equal(h.posts.length, 2); assert.ok(h.current < 1);
  // Returning to the original content restores its own Manual choice, and a restart keeps the same split.
  await h.select(profile);
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.current, 2);
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: structuredClone(profile) }; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.posts.length, 0);
  const auto = harness({ saved: h.stored() }); auto.current = h.current;
  auto.workflow = { profile: structuredClone(edited) }; await auto.start();
  assert.equal(auto.status().held, null); assert.equal(auto.status().profile.mode, 'auto'); assert.equal(auto.posts.length, 0);
});

test('rename and metadata-only edits retain Manual for the same host content hash', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const renamed = { ...profile, title: 'Trial renamed', author: 'someone', notes: 'metadata only' };
  assert.equal(profileHashOf(renamed), profileHashOf(profile));
  await h.select(renamed);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.status().profile.hash, profileHashOf(profile));
  assert.equal(h.current, 2); assert.equal(h.posts.length, 1, 'the renamed profile already reads its Manual value');
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: structuredClone(renamed) }; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.posts.length, 0);
});

test('mode endpoint rejects invalid methods, values, wrong profile, stale and concurrent requests without mutation', async () => {
  const h = harness(); await h.start(); const state = h.stored(), calls = h.calls.length;
  for (const value of [null, '2', .349, 2.001, 1.0001, NaN, Infinity]) assert.equal((await h.mode('manual', value)).status, 400);
  assert.equal((await h.mode('other')).status, 400);
  assert.equal((await h.mode('manual', 2, { profileKey: 'wrong' })).status, 409);
  assert.equal((await h.mode('manual', 2, { context: 'old' })).status, 409);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'GET' })).status, 405);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: '{' })).status, 400);
  assert.deepEqual(h.stored(), state); assert.equal(h.calls.length, calls);
  const s = h.status(), request = { endpoint: 'mode', method: 'POST', body: JSON.stringify({ mode: 'manual', value: 2, context: s.context, profileKey: s.profile.key }) };
  const first = h.plugin.__httpRequestHandler(request);
  assert.equal((await h.plugin.__httpRequestHandler(request)).status, 409);
  assert.equal((await first).status, 200);
  assert.equal((await h.plugin.__httpRequestHandler(request)).status, 409);
  assert.equal(h.posts.length, 1);
});

test('manual setting supersedes deferred automatic targets but busy requests do not cancel them', async () => {
  const h = harness(); await h.start(); h.state = 'espresso'; await h.store();
  const pending = h.status().pending;
  assert.equal((await h.mode('manual', 2)).status, 409);
  assert.deepEqual(h.status().pending, pending); assert.equal(h.status().profile.mode, 'auto');
  h.state = 'idle'; assert.equal((await h.mode('manual', 2)).status, 200);
  await h.event('stateUpdate', {}); assert.deepEqual(h.posts.map(p => p.flowMultiplier), [2]);
});

test('profile change or unload during mode validation cannot target another profile or write', async () => {
  for (const unload of [false, true]) {
    const h = harness(); await h.start(); let switched;
    const before = h.stored().machines['s:' + serial];
    h.hook = u => { if (u.pathname.endsWith('/calibration')) { h.hook = null; if (unload) h.plugin.onUnload(); else switched = h.select({ ...profile, title: 'Changed', version: '3', steps: [{ name: 'changed pour' }] }); } };
    assert.equal((await h.mode('manual', 2)).status, 409); if (switched) await switched;
    assert.equal(h.posts.length, 0);
    // No unauthorized content-hash ownership is persisted by the stale request. The workflow event may still adopt the
    // newly selected version, which writes only that version's own identity record.
    const after = h.stored().machines['s:' + serial];
    for (const map of ['bindings', 'remembered', 'legacyResolved', 'overrides', 'manual']) assert.deepEqual(after[map], before[map], map);
    assert.equal(after.expected, before.expected);
  }
});

test('shot start after saving a manual choice defers it; manual shots cannot erase the pending choice', async () => {
  const h = harness(); await h.start();
  h.hook = () => { if (Object.keys(h.stored().machines['s:' + serial].bindings).length) h.state = 'espresso'; };
  assert.equal((await h.mode('manual', 2)).status, 202); assert.equal(h.posts.length, 0);
  await h.store(); assert.equal(h.status().pending.target, 2);
  h.hook = null; h.state = 'idle'; await h.event('stateUpdate', {}); assert.equal(h.current, 2);
});

test('manual persistence and ambiguous dispatch failures fail closed, including restart', async () => {
  const failed = harness(); await failed.start(); failed.failStorage = true;
  assert.equal((await failed.mode('manual', 2)).status, 503); assert.equal(failed.posts.length, 0);
  const ambiguous = harness(); await ambiguous.start(); ambiguous.failPost = true;
  assert.equal((await ambiguous.mode('manual', 2)).status, 503); assert.ok(ambiguous.stored().pending);
  const restart = harness({ saved: ambiguous.stored() }); await restart.start();
  assert.equal(restart.status().held, 'unresolved_write_intent'); assert.equal(restart.posts.length, 0);
});

test('external changes cannot be overwritten by a saved manual value, even after restart', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  h.current = .95;
  // A repeated Manual request still checks ownership; a conflict is not an implicit overwrite approval.
  assert.equal((await h.mode('manual', 2)).status, 503); assert.equal(h.current, .95); assert.equal(h.posts.length, 1);
  assert.equal(h.status().held, 'external_change_detected');
  const restart = harness({ saved: h.stored() }); restart.current = .95; await restart.start();
  assert.equal(restart.status().held, 'external_change_detected'); assert.equal(restart.posts.length, 0);
  // Automatic is the different, explicit choice to start from the live reading: it adopts it and sends nothing.
  const auto = harness(); await auto.start(); await auto.mode('manual', 2); auto.current = .95;
  assert.equal((await auto.mode('auto')).status, 200);
  assert.equal(auto.current, .95); assert.equal(auto.posts.length, 1); assert.equal(auto.status().held, null);
  assert.equal(auto.status().profile.mode, 'auto'); assert.equal(auto.status().profile.rememberedManual, 2);
  const again = harness({ saved: auto.stored() }); again.current = .95; await again.start();
  assert.equal(again.status().held, null); assert.equal(again.status().profile.mode, 'auto'); assert.equal(again.posts.length, 0);
});

test('v1 ledger migrates without losing authority/history; corrupt overrides fail closed', async () => {
  const h = harness(); await h.start(); await h.store();
  const old = h.stored(); old.version = 1; Object.values(old.machines).forEach(m => delete m.overrides);
  const restart = harness({ saved: old }); restart.current = h.current; await restart.start();
  assert.equal(restart.stored().version, 2);
  assert.deepEqual(restart.stored().machines['s:' + serial].programs, old.machines['s:' + serial].programs);
  assert.deepEqual(restart.stored().machines['s:' + serial].consumed, old.machines['s:' + serial].consumed);
  for (const field of ['baseline', 'expected', 'highWater']) assert.equal(restart.stored().machines['s:' + serial][field], old.machines['s:' + serial][field]);
  for (const overrides of [null, [], { bad: 2 }, { 't:bad': 3 }, { 't:bad': 1.0001 }]) {
    const corrupt = h.stored(); corrupt.machines['s:' + serial].overrides = overrides;
    const bad = harness({ saved: corrupt }); await bad.start(); assert.equal(bad.status().held, 'invalid_saved_state'); assert.equal(bad.posts.length, 0);
  }
});

for (const name of ['short-output-tail', 'noisy-pressure-plateau', 'accepted-control', 'missing-scale-control']) {
  test(`v2 live bundle agrees with offline fitting on captured ${name}`, async () => {
    const input = shot();
    input.measurements = structuredClone(require(`./fixtures/real-shots/${name}.json`).measurements);
    const h = harness({ shots: [input] }); await h.start(); await h.store();
    const result = h.status().decisions.find(d => d.reason === 'new_target' || d.reason === 'no_fit');
    assert.deepEqual(result.fit, fitFlowZeroLag(input));
    assert.equal(result.fit.fitted, name !== 'missing-scale-control');
  });
}

// 2.0.3 read reuse: an immediate activation → application pair may hand its own reading to the first check, but
// only when that reading already plans a safe write. Every other path keeps its fresh reads.
test('a stable activation that applies a saved Manual reuses its reading: three snapshots instead of four, one POST', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  await h.select(otherProgram);
  await h.mode('manual', 1); // an explicit Manual choice on the other content version leaves the machine at 1.000
  const posted = h.posts.length, written = h.writes.length;
  const mark = await markSwitch(h, profile);
  // The initial reuse, the pre-command read and the read-back verification are the only snapshots it evaluates.
  assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.posts.length, posted + 1); assert.equal(h.posts.at(-1).flowMultiplier, 2);
  // Intent durability and the verified record keep their exact order: acknowledged intent first, record afterwards.
  const attempted = h.writes.slice(written);
  assert.equal(attempted.length, 2);
  assert.deepEqual(attempted[0].pending, { serial, model: 'DE1Pro', key: h.status().profile.key, hash: profileHashOf(profile), shotId: null, expected: 1, command: 2, kind: 'manual' });
  assert.equal(attempted[1].pending, null);
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.expected, 2); assert.equal(bindingOf(record, profile), 2);
  assert.equal(h.current, 2); assert.equal(h.status().profile.manualValue, 2); assert.equal(h.status().held, null);
  assert.equal(h.status().decisions[0].reason, 'applied_verified');
});

test('an unseen content version is adopted from the live value and a known program is still recalled exactly', async () => {
  const h = harness(); await h.start(); await h.store(); // learning leaves the machine at 1.450
  const learned = h.current;
  assert.ok(Math.abs(learned - 1.45) < .001);
  const baseline = await markSwitch(h, otherProgram);
  assert.equal(h.current, learned, 'discovering another content version never recalls a stale baseline');
  assert.ok(reads(h, baseline).length >= 4);
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [learned], 'only the learned value was ever sent');
  assert.ok(h.status().decisions.some(d => d.reason === 'auto_adopted_current' && d.calibrationCommandSent === false));
  const adopted = h.status().profile, m = h.stored().machines['s:' + serial];
  assert.deepEqual(m.programs[adopted.key], { target: learned, applied: learned });
  // A shot on the adopted version moves the machine under Automatic.
  const fresh = retargetShot(shot('adopted-shot', 0.7, 2), otherProgram); h.shots.push(fresh); await h.store('adopted-shot');
  assert.equal(h.posts.length, 2); const moved = h.current; assert.notEqual(moved, learned);
  // Returning to the first content version recalls its own verified value, not the machine baseline.
  const recall = await markSwitch(h, profile);
  assert.deepEqual(reads(h, recall), [...snapshotPaths, ...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.current, learned);
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [learned, moved, learned]);
});

// A content version whose first sight is a restart is still a first sight. It shares its automatic key with the version
// it was edited from, so that version's record must never be recalled for content this machine never started.
test('a content version first seen across a restart adopts the live value instead of another version\u2019s record', async () => {
  const h = harness(); await h.start(); await h.store();
  const learned = h.current, key = h.status().profile.key;
  assert.ok(Math.abs(learned - 1.45) < .001);
  assert.equal(h.stored().machines['s:' + serial].programs[key].applied, learned);
  h.plugin.onUnload();
  const edited = { ...profile, targetWeight: 40 }; // a target edit: the same automatic key, a different host hash
  assert.equal(profileHashOf(edited) === profileHashOf(profile), false);
  const restart = harness({ saved: h.stored() }); restart.current = 1.2; // changed outside the plugin while unloaded
  restart.workflow = { profile: structuredClone(edited) }; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'auto');
  assert.equal(restart.status().profile.key, key);
  assert.equal(restart.posts.length, 0, 'a first sight across a restart sends nothing');
  const adopted = restart.stored().machines['s:' + serial];
  assert.deepEqual(adopted.programs[key], { target: 1.2, applied: 1.2 }, 'the new version starts from the live value');
  assert.equal(adopted.identityResolved[profileHashOf(edited)].mode, 'auto');
  // Leaving and re-entering that version therefore recalls nothing: the older version's applied value is never sent.
  await restart.select(otherProgram); await restart.select(edited);
  assert.equal(restart.posts.length, 0, 'no other version\u2019s applied value is recalled for this content');
  assert.equal(restart.current, 1.2); assert.equal(restart.status().held, null);
});

// The same first sight can arrive with no automatic record at all under its own {title, version, steps} key (a
// different profile): the live starting point must still be persisted, or returning to that content version would
// recall the machine baseline instead of what the machine actually read when it was first used.
test('a content version first seen at startup without any automatic record persists its live start and never recalls the baseline', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  assert.deepEqual(h.posts.map(p => p.flowMultiplier), [2]);
  const seeded = h.stored().machines['s:' + serial];
  assert.equal(seeded.baseline, 1.13); assert.equal(seeded.expected, 2);
  const unseen = { title: 'Never started here', version: '1', steps: [{ name: 'unrelated pour' }] };
  h.plugin.onUnload();
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: structuredClone(unseen) }; await restart.start();
  assert.equal(restart.status().held, null);
  assert.equal(restart.status().profile.mode, 'auto');
  assert.equal(restart.status().profile.manualValue, null);
  assert.equal(restart.posts.length, 0, 'the first sight at startup sends no calibration command');
  const record = restart.stored().machines['s:' + serial], key = restart.status().profile.key;
  assert.equal(record.identityResolved[profileHashOf(unseen)].mode, 'auto');
  assert(record.programs[key], 'the first-seen version keeps a recoverable live starting record');
  assert.deepEqual(record.programs[key], { target: 2, applied: 2 }, 'it starts from the live value, not the baseline');
  // Returning to the Manual version restores its own value, and coming back to the first-seen version recalls its own
  // live start -- never the 1.130 machine baseline that belonged to neither of them.
  await restart.select(profile);
  assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.current, 2);
  await restart.select(unseen);
  assert.equal(restart.posts.length, 0, 'returning to the first-seen version sends no unrelated baseline command');
  assert.equal(restart.current, 2); assert.equal(restart.status().held, null);
});

test('a busy or already-satisfied activation still re-reads before deciding and sends nothing', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  await h.select(otherProgram); await h.mode('manual', 2); // both profiles 2.000, machine 2.000
  const posted = h.posts.length;
  // Nothing to write: the fresh second reading is still taken, so the no-write decision is never based on one read.
  let mark = await markSwitch(h, profile);
  assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.posts.length, posted); assert.equal(h.status().pending, null);
  assert.equal(h.status().decisions[0].reason, 'no_write_needed');
  // Busy: also re-read, and only the authorization is kept for a later safe moment.
  h.state = 'espresso';
  mark = await markSwitch(h, otherProgram);
  assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.posts.length, posted); assert.ok(h.status().pending);
  assert.equal(h.status().decisions[0].reason, 'deferred_busy');
  h.state = 'idle';
  mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 7); // the equal target needs no command after the deferral either
  assert.equal(h.posts.length, posted); assert.equal(h.status().pending, null);
});

test('a busy prediction is re-read: a machine that goes idle in that window still writes exactly once', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  await h.select(otherProgram);
  await h.mode('manual', 1); // an explicit Manual choice moves the machine to 1.000
  const posted = h.posts.length;
  h.state = 'espresso';
  let mark = null, states = 0;
  h.hook = u => {
    if (mark === null && u.pathname.endsWith('/workflow')) { mark = h.calls.length; return; }
    // The second state read is the fresh second look: the machine is idle by then and no idle event was delivered.
    if (u.pathname.endsWith('/machine/state') && ++states === 2) h.state = 'idle';
  };
  await h.select(profile);
  h.hook = null; // the prediction was busy, so this fallback legitimately keeps all four snapshots
  assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths, ...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.posts.length, posted + 1); assert.equal(h.posts.at(-1).flowMultiplier, 2); assert.equal(h.current, 2);
});

test('the fresh fallback observes value, profile and machine drift that a single reused reading would miss', async () => {
  // Both profiles are 2.000 and the machine reads 2.000, so the activation's reading predicts no write and the
  // second, fresh reading decides. Each change below lands before that second reading answers.
  async function switched(driftPath, mutate) {
    const h = harness(); await h.start(); await h.mode('manual', 2);
    await h.select(otherProgram); await h.mode('manual', 2);
    const posted = h.posts.length, before = JSON.stringify(h.stored());
    let mark = null, seen = 0;
    h.hook = u => {
      if (mark === null) { if (u.pathname.endsWith('/workflow')) mark = h.calls.length; return; }
      if (u.pathname.endsWith(driftPath) && ++seen === 2) mutate(h);
    };
    await h.select(profile);
    h.hook = null;
    return { h, reads: reads(h, mark), posted, before };
  }
  const value = await switched('/machine/calibration', h => { h.current = 1.5; });
  assert.equal(value.reads.length, 14); assert.equal(value.h.posts.length, value.posted);
  assert.equal(value.h.status().held, 'external_change_detected');
  assert.equal(value.h.stored().machines['s:' + serial].expected, 2, 'the changed reading is never written back');
  assert.equal(JSON.stringify(value.h.stored().machines), JSON.stringify(JSON.parse(value.before).machines));
  // A metadata-only rename keeps the host content hash while changing the automatic key, and a content edit changes both.
  const renamed = await switched('/workflow', h => { h.workflow = { profile: { ...profile, title: 'Changed' } }; });
  assert.equal(renamed.reads.length, 14); assert.equal(renamed.h.posts.length, renamed.posted);
  assert.equal(renamed.h.status().pending, null); assert.equal(renamed.h.status().held, null);
  assert.equal(renamed.h.status().decisions[0].reason, 'stale_context');
  assert.equal(JSON.stringify(renamed.h.stored()), renamed.before);
  const switchedProfile = await switched('/workflow', h => { h.workflow = { profile: { ...profile, title: 'Changed', version: '3', steps: [{ name: 'changed pour' }] } }; });
  assert.equal(switchedProfile.reads.length, 14); assert.equal(switchedProfile.h.posts.length, switchedProfile.posted);
  assert.equal(switchedProfile.h.status().pending, null); assert.equal(switchedProfile.h.status().held, null);
  assert.equal(switchedProfile.h.status().decisions[0].reason, 'stale_context');
  assert.equal(JSON.stringify(switchedProfile.h.stored()), switchedProfile.before);
  const machine = await switched('/machine/info', h => { h.machine.model = 'DE1Plus'; });
  assert.deepEqual(machine.reads, snapshotPaths, 'the changed identity is rejected by the closing read of the observation');
  assert.equal(machine.h.posts.length, machine.posted); assert.equal(machine.h.status().held, 'machine_changed');
  assert.equal(JSON.stringify(machine.h.stored()), machine.before);
});

test('learning keeps its own fresh reads and the exact 0.010 deadband boundary', async () => {
  const input = shot('new', 1.14), fit = fitFlowZeroLag(input), fitted = Math.round(fit.multiplier * 1000);
  assert.equal(fit.fitted, true);
  // Exactly 0.010 away is still a write; the learning path never receives an activation reading.
  const at = harness({ shots: [structuredClone(input)] });
  at.current = (fitted - 10) / 1000; await at.start();
  let mark = at.calls.length; await at.store();
  assert.deepEqual(at.status().decisions.find(d => d.reason === 'new_target').fit, fit);
  assert.equal(reads(at, mark).length, 21); assert.equal(at.posts.length, 1);
  assert.equal(at.posts[0].flowMultiplier, fitted / 1000); assert.equal(at.status().decisions[0].reason, 'applied_verified');
  // 0.009 away keeps the machine as it is after a single read.
  const below = harness({ shots: [structuredClone(input)] });
  below.current = (fitted - 9) / 1000; await below.start();
  mark = below.calls.length; await below.store();
  assert.equal(reads(below, mark).length, 7); assert.equal(below.posts.length, 0);
  assert.equal(below.status().decisions[0].reason, 'no_write_needed');
  assert.equal(below.status().decisions[0].current, (fitted - 9) / 1000);
});

test('deferred retries read fresh: four reads while still busy, twelve when they can write, duplicates send nothing', async () => {
  const busy = harness(); await busy.start(); busy.state = 'espresso'; await busy.store();
  assert.equal(busy.posts.length, 0); assert.ok(busy.status().pending);
  let mark = busy.calls.length; await busy.event('stateUpdate', {});
  assert.equal(reads(busy, mark).length, 7); assert.equal(busy.posts.length, 0);
  mark = busy.calls.length; await busy.event('stateUpdate', {}); // throttled duplicate
  assert.equal(reads(busy, mark).length, 0);
  const h = harness(); await h.start(); h.state = 'espresso'; await h.store();
  h.state = 'idle';
  mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 21); assert.deepEqual(h.posts.map(p => p.flowMultiplier), [1.45]);
  mark = h.calls.length;
  await h.event('stateUpdate', {}); await h.event('workflowUpdated', h.workflow);
  assert.equal(h.posts.length, 1); assert.deepEqual(reads(h, mark), ['/workflow'], 'only the event\'s own read');
});

test('an activation whose controller unloads during its reading installs no authorization and sends nothing', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  await h.select(otherProgram);
  await h.mode('manual', 1); // an explicit Manual choice leaves the machine at 1.000, so returning really would write
  const posted = h.posts.length, written = h.writes.length;
  let planned = null;
  h.hook = u => {
    if (u.pathname.endsWith('/machine/calibration')) {
      h.hook = null;
      // The interrupted activation really had something to send: Trial's Manual 2.000 against a machine reading 1.000.
      planned = { target: h.status().profile.manualValue, machine: h.current };
      h.plugin.onUnload();
    }
  };
  await h.select(profile); // would recall 2.000
  assert.deepEqual(planned, { target: 2, machine: 1 }, 'the interrupted activation planned a differing target');
  assert.equal(h.posts.length, posted); assert.equal(h.writes.length, written);
  assert.equal(h.status().pending, null); assert.equal(h.status().stopped, true);
  // Control: the same selection without the unload really sends the recalled 2.000 once, so the zero-write assertions
  // above are never vacuous.
  const control = harness(); await control.start(); await control.mode('manual', 2);
  await control.select(otherProgram); await control.mode('manual', 1);
  const sent = control.posts.length;
  await control.select(profile);
  assert.deepEqual(control.posts.slice(sent).map(p => p.flowMultiplier), [2]);
});

test('an explicit Auto start keeps its own three fresh reads, one history fence and zero commands', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  h.current = 1;
  const posted = h.posts.length;
  const mark = h.calls.length, response = await h.mode('auto');
  assert.equal(response.status, 200); assert.equal(h.posts.length, posted);
  assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths, ...snapshotPaths]);
  assert.equal(h.calls.slice(mark).filter(c => c.url && c.url.includes('/shots')).length, 1, 'one history fence');
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.expected, 1); assert.deepEqual(record.programs[h.status().profile.key], { target: 1, applied: 1 });
  assert.equal(rememberedOf(record, profile), 2);
});

// 2.0.3 authorization ownership: an awaited check is an ownership boundary. A continuation that loses its
// authorization — by losing the generation, or because a newer authorization took the slot — must neither install
// its own plan nor erase the newer one. The seams only pause the plugin's own check; every decision, read and write
// is made by the compiled functions themselves.
test('a stale continuation drops only its own authorization and never erases a newer one', { timeout: 15000 }, async () => {
  // Trial learns 1.450 from a shot; Other carries a saved Manual 1.500, so leaving to it plans a real write.
  const gate = seamedCheck();
  const h = harness({ seam: { check: gate.hook } }); await h.start();
  await h.store(); // Trial learns and applies 1.450
  await h.select(otherProgram); // the baseline fallback writes 1.130 back
  await h.mode('manual', 1.5); // Other keeps Manual 1.500
  await h.select(profile); // Trial recalls 1.450
  h.state = 'espresso'; h.shots.push(shot('second', 1.7, 2)); await h.store('second'); // a busy machine keeps the 1.700 learning plan
  const internals = h.plugin.__internals();
  assert.equal(internals.pending().kind, 'learning');
  const posted = h.posts.length;
  let stale;
  try {
    gate.pause(); stale = internals.apply(); await gate.entered; // the older continuation, paused in its own check
    await h.select(otherProgram); // the generation moves on and installs its own plan
  } finally { gate.release(); await stale; }
  const newer = h.status().pending;
  assert.ok(newer, 'the newer authorization survives a stale check');
  assert.equal(newer.kind, 'manual'); assert.equal(newer.target, 1.5);
  assert.equal(h.status().decisions[0].reason, 'stale_context');
  assert.equal(h.posts.length, posted); assert.equal(h.current, 1.45);
});

test('an activation that loses the authorization slot installs nothing and leaves the newer plan intact', { timeout: 15000 }, async () => {
  const gate = seamedCheck();
  const h = harness({ seam: { check: gate.hook } }); await h.start();
  await h.store(); // Trial learns and applies 1.450, so a later activation plans a recall of it
  h.state = 'espresso';
  const internals = h.plugin.__internals();
  let activation;
  try {
    gate.pause(); activation = internals.activate(internals.generation()); await gate.entered;
    h.shots.push(shot('second', 1.7, 2)); await h.store('second'); // a new shot installs its own authorization
  } finally { gate.release(); await activation; }
  const newer = h.status().pending;
  assert.ok(newer, 'the newer authorization is not replaced');
  assert.equal(newer.kind, 'learning'); assert.equal(newer.shotId, 'second');
  assert.equal(h.posts.length, 1); // only the learning write that preceded the window
  // The authorization that was kept is the one that eventually writes: once, to its own target.
  h.state = 'idle'; const mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 21); assert.equal(h.posts.length, 2);
  assert.equal(h.posts.at(-1).flowMultiplier, Math.round(newer.target * 1000) / 1000);
  assert.equal(h.status().pending, null);
});

test('an application that loses the authorization slot neither consumes nor stages the newer plan', { timeout: 15000 }, async () => {
  const gate = seamedCheck();
  const h = harness({ seam: { check: gate.hook } }); await h.start();
  h.state = 'espresso'; h.shots.push(shot('second', 1.7, 2)); await h.store('second'); // deferred learning plan
  const internals = h.plugin.__internals();
  assert.equal(internals.pending().shotId, 'second');
  h.state = 'idle'; // idle again, but nothing re-runs the deferred plan without an event
  let written, stale;
  try {
    gate.pause(); stale = internals.apply(); await gate.entered; // a fresh application, paused inside its own check
    h.state = 'espresso'; h.shots.push(shot('third', 1.9, 3)); await h.store('third'); // a newer plan takes the slot
    written = h.writes.length; // after the newer plan landed, before the older continuation resumes
  } finally { gate.release(); await stale; }
  const kept = h.status().pending;
  assert.ok(kept, 'the newer plan is not consumed by the older application');
  assert.equal(kept.shotId, 'third');
  assert.equal(h.writes.length, written, 'the older application stages no intent');
  assert.equal(h.stored().pending, null, 'no durable intent was left behind');
  assert.equal(h.posts.length, 0);
});

test('a profile left and re-entered while a continuation awaits its check never revives the older authority', { timeout: 15000 }, async () => {
  const gate = seamedCheck();
  const h = harness({ seam: { check: gate.hook } }); await h.start();
  await h.mode('manual', 2); // Trial keeps Manual 2.000
  await h.select(otherProgram);
  await h.mode('manual', 1); // an explicit Manual choice on the other content version leaves the machine at 1.000
  h.state = 'espresso';
  await h.select(profile); // Trial's recall of 2.000 is deferred by the busy machine
  const posted = h.posts.length;
  const internals = h.plugin.__internals();
  assert.equal(internals.pending().kind, 'manual');
  let stale;
  try {
    gate.pause(); stale = internals.apply(); await gate.entered;
    await h.select(otherProgram); // leaving Trial
    await h.select(profile); // and returning to it installs a fresh plan
  } finally { gate.release(); await stale; }
  const newest = h.status().pending;
  assert.ok(newest, 'the re-entered profile keeps its own authorization');
  assert.equal(newest.kind, 'manual'); assert.equal(newest.target, 2);
  assert.equal(h.status().decisions[0].reason, 'stale_context');
  h.state = 'idle';
  const mark = h.calls.length; await h.event('stateUpdate', {});
  // One write, the returning plan's 2.000: a revived older plan would carry a dead token and grant nothing here.
  assert.deepEqual(h.posts.slice(posted).map(p => p.flowMultiplier), [2]);
  assert.equal(reads(h, mark).length, 21); assert.equal(h.status().pending, null);
});

test('an activation unloaded after its awaited check installs no authorization and sends nothing', { timeout: 15000 }, async () => {
  const gate = seamedCheck();
  const h = harness({ seam: { afterActivateCheck: gate.hook } }); await h.start(); await h.mode('manual', 2);
  await h.select(otherProgram);
  await h.mode('manual', 1); // an explicit Manual choice leaves the machine at 1.000, so Trial still has 2.000 to recall
  const posted = h.posts.length, written = h.writes.length;
  let planned = null, switched;
  try {
    gate.pause(); switched = h.select(profile); await gate.entered; // the check passes, then the controller unloads
    // The interrupted activation really had something to send: Trial's Manual 2.000 against a machine reading 1.000.
    planned = { target: h.status().profile.manualValue, machine: h.current };
    h.plugin.onUnload();
  } finally { gate.release(); await switched; }
  assert.deepEqual(planned, { target: 2, machine: 1 }, 'the interrupted activation planned a differing target');
  assert.equal(h.status().stopped, true); assert.equal(h.status().pending, null);
  assert.equal(h.posts.length, posted); assert.equal(h.writes.length, written);
});

// OP2/OP4: both deferred retry callers are throttled by the controller clock, read fresh, and never mistake a
// serialized predecessor's fulfillment value for a reading.
test('both deferred retry callers keep the pinned 500ms throttle and their own fresh reads', { timeout: 15000 }, async () => {
  const clock = controlledClock();
  const h = harness({ clock }); await h.start(); h.state = 'espresso'; await h.store();
  assert.ok(h.status().pending);
  let mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 7); // one fresh snapshot, still busy: nothing to send
  clock.tick(499);
  mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 0, 'below the boundary the duplicate is throttled');
  mark = h.calls.length; await h.event('workflowUpdated', h.workflow);
  assert.deepEqual(reads(h, mark), ['/workflow'], 'the workflow caller is throttled too and only reads its profile');
  clock.tick(1);
  mark = h.calls.length; await h.event('workflowUpdated', h.workflow);
  assert.deepEqual(reads(h, mark), ['/workflow', ...snapshotPaths], 'exactly at the boundary the workflow retry reads fresh');
  clock.tick(499);
  mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 0);
  // At the boundary again, now idle: its own three snapshots, one command.
  h.state = 'idle'; clock.tick(1);
  mark = h.calls.length; await h.event('stateUpdate', {});
  assert.equal(reads(h, mark).length, 21); assert.equal(h.posts.length, 1);
});

test('neither retry caller trusts a serialized predecessor value as its reading', { timeout: 15000 }, async () => {
  // `serialized` hands a work function its predecessor's fulfillment value. No current product path resolves with
  // one, so the decoy below is the worst case: it carries the live authorization itself and a plausible idle
  // reading of the value the record already expects. Only the explicit zero-argument wrapper keeps it out.
  async function retried(trigger) {
    const h = harness({ seam: {} }); await h.start();
    h.state = 'espresso'; await h.store();
    const internals = h.plugin.__internals(), p = internals.pending();
    assert.equal(p.kind, 'learning');
    const decoy = { pending: p, snapshot: { key: p.key, serial: p.serial, model: 'DE1Pro', state: 'idle', safe: true, value: 1.13 } };
    await internals.serialized(function () { return decoy; }); // the chain now resolves with the decoy
    const mark = h.calls.length, written = h.writes.length;
    await trigger(h);
    return { h, internals, p, mark, written };
  }
  const state = await retried(h => h.event('stateUpdate', {}));
  assert.equal(reads(state.h, state.mark).length, 7, 'the retry reads the machine instead of using the decoy');
  assert.equal(state.h.writes.length, state.written, 'nothing is staged from the decoy');
  assert.equal(state.h.status().decisions[0].reason, 'deferred_busy');
  assert.equal(state.internals.pending(), state.p, 'the authorization is neither consumed nor replaced');
  const workflow = await retried(h => h.event('workflowUpdated', h.workflow));
  assert.deepEqual(reads(workflow.h, workflow.mark), ['/workflow', ...snapshotPaths]);
  assert.equal(workflow.h.writes.length, workflow.written);
  assert.equal(workflow.h.status().decisions[0].reason, 'deferred_busy');
  assert.equal(workflow.internals.pending(), workflow.p);
});

// Issue #8, verbatim: the plugin writes a value for profile A, the operator switches to profile B before the
// verification read, and the plugin holds the unresolved intent while B is the active profile. The paused
// intent stays authoritative: nothing here resumes by itself or clears a hold from a matching number.
async function crossProfileHold(options = {}) {
  const filter = { title: 'Filter3', version: '1', steps: [{ name: 'pour', flow: 2 }] };
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const h = harness(options); h.current = 1;
  if (options.emptyHistory) h.history = [];
  h.workflow = { profile: structuredClone(filter) }; await h.start();
  const filterKey = h.status().profile.key;
  let inFlight = null, switched = null;
  h.hook = (u, init) => {
    if (inFlight === null && init.method === 'POST') {
      inFlight = h.status(); // A's write is already accepted and durable; verification has not read back yet
      h.workflow = { profile: structuredClone(dflow) };
      switched = h.event('workflowUpdated', h.workflow); // the operator switches profile in that window
    }
  };
  const response = await h.mode('manual', 2); // A's accepted write: POST 2.000 exactly once
  await switched; h.hook = null;
  const dflowKey = h.status().profile.key;
  return { h, filter, dflow, filterKey, dflowKey, inFlight, response };
}

test('the reported #8 switch is held, distinguishes in-flight verification, and offers a cross-profile review', async () => {
  const { h, dflow, filterKey, dflowKey, inFlight } = await crossProfileHold();
  try {
    assert.equal(h.posts.length, 1, 'ISSUE8_ZERO_RECOVERY_POSTS: the fixture sends A\'s command once');
    assert.deepEqual(h.posts.map(p => p.flowMultiplier), [2]);
    // In-flight: the intent is durable and unresolved, but nothing has been verified and no pause exists yet.
    assert.ok(inFlight, 'ISSUE8_INFLIGHT_DISTINCT: the verification window was entered');
    assert.equal(inFlight.held, null, 'ISSUE8_INFLIGHT_DISTINCT: an in-flight intent is not a held pause');
    assert.equal(inFlight.verificationFailure, null, 'ISSUE8_INFLIGHT_DISTINCT: nothing failed yet');
    assert.equal(inFlight.recovery, null, 'ISSUE8_INFLIGHT_DISTINCT: no recovery review exists in flight');
    assert.equal(inFlight.unresolvedIntent.command, 2, 'ISSUE8_INFLIGHT_DISTINCT: the accepted command is durable');
    // Held: the same intent now carries a failed verification and the active profile is B.
    const s = h.status();
    assert.equal(s.held, 'write_verification_failed', 'ISSUE8_INFLIGHT_DISTINCT: the failed verification holds');
    assert.equal(s.unresolvedIntent.key, filterKey, 'ISSUE8_CROSS_PROFILE_PROVENANCE: A owns the intent');
    assert.equal(s.profile.key, dflowKey, 'ISSUE8_CROSS_PROFILE_PROVENANCE: B is active');
    assert.equal(s.verificationFailure.observed.profileKey, dflowKey);
    assert.ok(s.verificationFailure.reasons.includes('profile_changed'));
    assert.ok(s.verificationFailure.reasons.includes('controller_context_changed'));
    assert.equal(s.calibrationWritesAllowed, false);
    const review = (await h.view()).recovery;
    assert.equal(review.available, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: the pause is not a dead end');
    assert.equal(review.action, 'reload_current');
    assert.equal(review.profileKey, dflowKey, 'ISSUE8_CROSS_PROFILE_PROVENANCE: the review is the active profile');
    assert.equal(review.profileTitle, dflow.title);
    assert.equal(review.profileChanged, true, 'ISSUE8_CROSS_PROFILE_PROVENANCE: a differing profile is explicit');
    assert.equal(review.intentProfileKey, filterKey, 'ISSUE8_CROSS_PROFILE_PROVENANCE: A stays visible');
    assert.equal(review.command, 2); assert.equal(review.value, 2); assert.equal(review.mode, 'auto');
    assert.equal(review.requiresSettledConfirmation, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: still explicit');
    assert.equal(h.posts.length, 1, 'ISSUE8_ZERO_RECOVERY_POSTS: reviewing sends nothing');
    assert.ok(h.status().held, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: reviewing never clears the hold');
  } finally { h.plugin.onUnload(); }
});

test('a cross-profile reload rebases only the active profile, keeps A and audits A as the paused intent', async () => {
  const { h, filter, dflow, filterKey, dflowKey } = await crossProfileHold();
  try {
    const before = h.stored(), posted = h.posts.length;
    const review = (await h.view()).recovery;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: the explicit reload is accepted');
    const body = JSON.parse(response.body);
    assert.equal(body.saved, true); assert.equal(body.mode, 'auto'); assert.equal(body.value, 2);
    assert.equal(body.calibrationCommandSent, false);
    assert.equal(h.status().held, null); assert.equal(h.status().unresolvedIntent, null);
    assert.equal(h.status().profile.title, 'D-Flow / Step-down');
    assert.equal(h.status().profile.mode, 'auto', 'ISSUE8_CROSS_PROFILE_RELOAD_ONLY_ACTIVE: B keeps its own mode');
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS: recovery never resends A\'s command');
    assert.equal(h.current, 2, 'ISSUE8_ZERO_RECOVERY_POSTS: the machine value is untouched');
    const m = h.stored().machines['s:' + serial];
    assert.deepEqual(m.programs[dflowKey], { target: 2, applied: 2 },
      'ISSUE8_CROSS_PROFILE_RELOAD_ONLY_ACTIVE: the checked value is B\'s starting point');
    assert.deepEqual(m.programs[filterKey], { target: 1, applied: 1 },
      'ISSUE8_CROSS_PROFILE_PROVENANCE: A keeps its own starting record, not B\'s checked value');
    assert.deepEqual(m.programs[filterKey], before.machines['s:' + serial].programs[filterKey],
      'ISSUE8_CROSS_PROFILE_PROVENANCE: A\'s record is untouched');
    assert.equal(bindingOf(m, filter), 2, 'ISSUE8_CROSS_PROFILE_PROVENANCE: A\'s Manual choice survives');
    assert.equal(bindingOf(m, dflow), undefined,
      'ISSUE8_CROSS_PROFILE_RELOAD_ONLY_ACTIVE: Automatic is not turned into Manual');
    assert.equal(m.expected, 2);
    const audit = h.stored().lastRecovery;
    assert.equal(audit.authority, 'operator_confirmed_reload_current');
    assert.equal(audit.status, 'completed');
    assert.equal(audit.profileKey, dflowKey); assert.equal(audit.profileTitle, 'D-Flow / Step-down');
    assert.equal(audit.previousIntent.key, filterKey, 'ISSUE8_CROSS_PROFILE_PROVENANCE: A stays in the audit');
    assert.equal(audit.previousIntent.command, 2); assert.equal(audit.previousIntent.kind, 'manual');
    assert.equal(audit.previous.program, null); assert.equal(audit.previous.override, null);
    assert.equal(audit.calibrationCommandSent, false);
    assert.equal(h.status().decisions[0].reason, 'recovered_auto');
    assert.ok(!h.status().decisions.some(d => d.reason === 'applied_verified'),
      'ISSUE8_CROSS_PROFILE_PROVENANCE: A\'s command is never called verified');
    // The same reviewed confirmation cannot be replayed: a second confirmation is a stale request.
    assert.equal((await h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 409);
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS: a replayed confirmation');
  } finally { h.plugin.onUnload(); }
});

test('a cross-profile reload on a third profile is a fresh review and leaves the other profiles untouched', async () => {
  const { h, filter, dflow, filterKey, dflowKey } = await crossProfileHold();
  const third = { title: 'Third profile', version: '1', steps: [{ name: 'pour', pressure: 8 }] };
  try {
    await h.select(third);
    const thirdKey = h.status().profile.key;
    const review = (await h.view()).recovery;
    assert.equal(review.available, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: A->B->C is reviewable');
    assert.equal(review.profileKey, thirdKey); assert.equal(review.profileChanged, true);
    assert.equal(review.intentProfileKey, filterKey);
    const before = h.stored(), posted = h.posts.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200);
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS');
    const m = h.stored().machines['s:' + serial];
    assert.deepEqual(m.programs[thirdKey], { target: 2, applied: 2 });
    assert.equal(Object.prototype.hasOwnProperty.call(m.programs, dflowKey), false,
      'ISSUE8_CROSS_PROFILE_PROVENANCE: B\'s record is never created from A\'s write');
    assert.equal(bindingOf(m, filter), 2);
    assert.equal(bindingOf(m, dflow), undefined);
    assert.deepEqual(m.programs[filterKey], before.machines['s:' + serial].programs[filterKey]);
    assert.equal(h.stored().lastRecovery.profileKey, thirdKey);
    assert.equal(h.stored().lastRecovery.previousIntent.key, filterKey);
    assert.equal(h.status().profile.title, 'Third profile');
  } finally { h.plugin.onUnload(); }
});

test('a prepared cross-profile reload cannot be lent to a third profile; its own profile can finish it', async () => {
  const { h, dflowKey } = await crossProfileHold();
  const third = { title: 'Third profile', version: '1', steps: [{ name: 'pour', pressure: 8 }] };
  try {
    h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
    const first = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
    assert.ok(first.status >= 400, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: the failed preparation is not a success');
    const prepared = h.stored();
    assert.ok(prepared.pending, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: the old intent stays durable');
    assert.ok(prepared.lastRecovery, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: a prepared attempt exists');
    assert.equal(prepared.lastRecovery.status, 'prepared');
    assert.equal(prepared.lastRecovery.profileKey, dflowKey);
    const previous = structuredClone(prepared.lastRecovery.previous);
    await h.select(third);
    const thirdKey = h.status().profile.key;
    const review = (await h.view()).recovery;
    // P2: the prepared attempt is bound to B, so C's review is unavailable and names the profile to select.
    assert.equal(review.available, false, 'ISSUE8_PREPARED_PROFILE_BINDING: C cannot borrow B\'s prepared attempt');
    assert.equal(review.reason, 'prepared_profile_mismatch', 'ISSUE8_PREPARED_PROFILE_BINDING: the cause is named');
    assert.equal(review.profileKey, thirdKey);
    assert.equal(review.preparedProfileKey, dflowKey, 'ISSUE8_PREPARED_PROFILE_BINDING: the prepared profile is named');
    assert.equal(review.preparedProfileTitle, 'D-Flow / Step-down', 'ISSUE8_PREPARED_PROFILE_BINDING: actionable profile');
    const before = h.stored(), posted = h.posts.length;
    const refused = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    const body = JSON.parse(refused.body);
    assert.equal(refused.status, 409, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: B\'s prepared attempt is not C\'s');
    assert.notEqual(body.saved, true);
    assert.deepEqual(h.stored(), before, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: nothing is overwritten');
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS');
    assert.equal(Object.prototype.hasOwnProperty.call(h.stored().machines['s:' + serial].programs, thirdKey), false);
    // Returning to the profile the attempt was prepared for lets that same attempt finish.
    await h.select({ title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] });
    const retryReview = (await h.view()).recovery;
    assert.equal(retryReview.available, true); assert.equal(retryReview.profileKey, dflowKey);
    const retry = await h.recover({ ...recoveryBody(retryReview), action: 'reload_current' });
    assert.equal(retry.status, 200, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: the same attempt can finish');
    const audit = h.stored().lastRecovery, m = h.stored().machines['s:' + serial];
    assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2);
    assert.equal(audit.profileKey, dflowKey);
    assert.deepEqual(audit.previous, previous, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: the audit is not rebuilt');
    assert.deepEqual(m.programs[dflowKey], { target: 2, applied: 2 });
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS');
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

// P2, verbatim: a prepared recovery must be bound to its profile on every recovery path. A 2.0.1 page omits the
// action and only matches the paused command -- on the very profile that owns the retained intent -- so it is the
// request that could overwrite or bypass the prepared attempt. It must fail closed and change nothing.
test('a legacy action-omitted recovery cannot bypass a prepared reload bound to another profile', async () => {
  const { h, filter, filterKey } = await crossProfileHold();
  try {
    h.failStorageAt = h.storageAttempts + 2; // the preparation lands, the completion write fails
    assert.ok((await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' })).status >= 400);
    const prepared = h.stored();
    assert.ok(prepared.pending); assert.equal(prepared.lastRecovery.status, 'prepared');
    const provenance = { previousIntent: structuredClone(prepared.lastRecovery.previousIntent),
      previous: structuredClone(prepared.lastRecovery.previous), profileKey: prepared.lastRecovery.profileKey,
      profileTitle: prepared.lastRecovery.profileTitle };
    h.failStorageAt = null;
    // Back on A, the profile that owns the retained intent, and the machine reads the paused command again: the
    // matching-only legacy request would be accepted here if the prepared attempt did not bind the profile.
    await h.select(filter); h.current = 2;
    assert.equal(h.status().profile.key, filterKey);
    const review = (await h.view()).recovery;
    assert.equal(review.available, false, 'ISSUE8_LEGACY_BYPASS: A cannot finish B\'s prepared attempt');
    assert.equal(review.reason, 'prepared_profile_mismatch');
    assert.equal(review.preparedProfileTitle, 'D-Flow / Step-down');
    const before = h.stored(), posted = h.posts.length, writes = h.writes.length;
    const legacy = await h.recover({ context: review.context, profileKey: filterKey, value: 2, confirmSettled: true });
    assert.equal(legacy.status, 409, 'ISSUE8_LEGACY_BYPASS: an action-omitted request never overwrites it');
    assert.notEqual(JSON.parse(legacy.body).saved, true);
    assert.deepEqual(h.stored(), before, 'ISSUE8_LEGACY_BYPASS: nothing is durably rewritten');
    assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
    const after = h.stored().lastRecovery;
    assert.deepEqual({ previousIntent: after.previousIntent, previous: after.previous, profileKey: after.profileKey,
      profileTitle: after.profileTitle }, provenance, 'ISSUE8_LEGACY_BYPASS: the prepared provenance is intact');
    assert.equal(after.status, 'prepared');
    assert.ok(h.status().held, 'ISSUE8_LEGACY_BYPASS: the controller stays paused');
    assert.ok(h.status().unresolvedIntent, 'ISSUE8_LEGACY_BYPASS: the retained intent is not consumed');
  } finally { h.plugin.onUnload(); }
});

// The same bypass on the profile the attempt was prepared for: only the explicit reload may finish a prepared
// attempt, so an action-omitted request on its own profile cannot replace the retained audit either.
test('a legacy action-omitted recovery cannot overwrite a prepared reload on its own profile', async () => {
  const { saved, filter } = await preparedReload('auto');
  const prepared = structuredClone(saved);
  const h = harness({ saved }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true, 'ISSUE8_PREPARED_SELF_BINDING: its own profile can finish it');
    const before = h.stored(), posted = h.posts.length, writes = h.writes.length;
    const legacy = await h.recover(recoveryBody(review)), body = JSON.parse(legacy.body);
    assert.equal(legacy.status, 409, 'ISSUE8_PREPARED_SELF_BINDING: the matching-only request is not a finish');
    assert.equal(body.error, 'prepared_recovery_requires_reload');
    assert.notEqual(body.saved, true);
    assert.deepEqual(h.stored(), before, 'ISSUE8_PREPARED_SELF_BINDING: the retained audit is not replaced');
    assert.deepEqual(h.stored().lastRecovery.previous, prepared.lastRecovery.previous);
    assert.deepEqual(h.stored().lastRecovery.previousIntent, prepared.lastRecovery.previousIntent);
    assert.equal(h.stored().lastRecovery.profileKey, prepared.lastRecovery.profileKey);
    assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
    // The explicit reload on that same profile still finishes the prepared attempt.
    const retry = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(retry.status, 200, 'ISSUE8_PREPARED_SELF_BINDING: the same attempt can still finish');
    const audit = h.stored().lastRecovery;
    assert.equal(audit.status, 'completed'); assert.equal(audit.attempts, 2);
    assert.deepEqual(audit.previous, prepared.lastRecovery.previous, 'the audit is not rebuilt');
    assert.equal(h.stored().pending, null); assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }
});

// A reload attempt whose record lost its status is a partial attempt, not history: it must keep binding its profile
// and stay closed for every recovery request, including the legacy action-omitted one.
for (const [label, corrupt] of [
  ['its status is missing', audit => { delete audit.status; }],
  ['its status is unreadable', audit => { audit.status = 'interrupted'; }],
]) {
  test(`a legacy action-omitted recovery cannot overwrite a retained reload audit whose ${label}`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    corrupt(prepared.lastRecovery);
    const h = harness({ saved: prepared }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      assert.equal(review.available, true, 'the profile the attempt was prepared for is still reviewed');
      assert.equal(review.preparedProfileTitle, 'Filter3');
      const before = h.stored(), posted = h.posts.length, writes = h.writes.length;
      const legacy = await h.recover(recoveryBody(review)), body = JSON.parse(legacy.body);
      assert.equal(legacy.status, 409, 'ISSUE8_PARTIAL_AUDIT_ALL_ACTIONS: a partial attempt is never overwritten');
      assert.equal(body.error, 'invalid_recovery_audit');
      assert.equal(body.field, 'status', 'ISSUE8_PARTIAL_AUDIT_ALL_ACTIONS: the unreadable status is named');
      assert.notEqual(body.saved, true);
      assert.deepEqual(h.stored(), before, 'ISSUE8_PARTIAL_AUDIT_ALL_ACTIONS: the retained intent and audit stay as they were');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      const reload = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), reloadBody = JSON.parse(reload.body);
      assert.equal(reload.status, 409); assert.equal(reloadBody.error, 'invalid_recovery_audit');
      assert.equal(reloadBody.field, 'status');
      assert.deepEqual(h.stored(), before, 'ISSUE8_PARTIAL_AUDIT_ALL_ACTIONS: the reload path reports the same reason');
    } finally { h.plugin.onUnload(); }
  });
}

// The same partial attempt must not be lent to another active profile either, in the review or on the write path.
test('a retained reload audit whose status is missing still binds its profile', async () => {
  const { saved, filterKey } = await preparedReload('auto');
  const prepared = structuredClone(saved);
  delete prepared.lastRecovery.status;
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(dflow) }; await h.start();
  try {
    const review = (await h.view()).recovery;
    assert.equal(review.available, false, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: a partial attempt is not lent');
    assert.equal(review.reason, 'prepared_profile_mismatch');
    assert.equal(review.preparedProfileKey, filterKey);
    assert.equal(review.preparedProfileTitle, 'Filter3');
    const before = h.stored(), posted = h.posts.length;
    const legacy = await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true });
    assert.equal(legacy.status, 409, 'ISSUE8_PARTIAL_AUDIT_PROFILE_BINDING: no action-omitted request may finish it');
    assert.notEqual(JSON.parse(legacy.body).saved, true);
    assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, posted);
    assert.equal(h.stored().lastRecovery.status, undefined, 'the partial attempt is never rewritten into another request');
  } finally { h.plugin.onUnload(); }
});

// The same recognition must not depend on the record's own discriminator: a prepared attempt whose status survived but
// whose authority did not stays bound to its profile and stays closed for every recovery request.
for (const [label, corrupt] of [
  ['its authority is missing', audit => { delete audit.authority; }],
  ['its authority is unreadable', audit => { audit.authority = 'operator_confirmed_reload'; }],
]) {
  test(`a retained prepared audit whose ${label} fails closed instead of being rebuilt`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    corrupt(prepared.lastRecovery);
    const h = harness({ saved: prepared }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      assert.equal(review.available, true, 'the prepared profile is still reviewed');
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
      assert.equal(response.status, 409, 'ISSUE8_AUDIT_AUTHORITY: a damaged discriminator never rebuilds the attempt');
      assert.equal(body.error, 'invalid_recovery_audit');
      assert.equal(body.field, 'authority', 'ISSUE8_AUDIT_AUTHORITY: the unreadable authority is named');
      assert.notEqual(body.saved, true);
      assert.deepEqual(h.stored(), before, 'ISSUE8_AUDIT_AUTHORITY: nothing is durably rewritten');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'the retained audit is unchanged');
      assert.ok(h.stored().pending, 'the retained intent is not consumed');
      // The same record still binds its profile in the review.
      const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
      await h.select(dflow);
      const elsewhere = (await h.view()).recovery;
      assert.equal(elsewhere.available, false, 'ISSUE8_AUDIT_AUTHORITY: the damaged attempt still binds');
      assert.equal(elsewhere.reason, 'prepared_profile_mismatch');
      assert.equal(elsewhere.preparedProfileTitle, 'Filter3');
      const legacy = await h.recover({ context: elsewhere.context, profileKey: elsewhere.profileKey, value: elsewhere.value, confirmSettled: true });
      assert.equal(legacy.status, 409);
      assert.deepEqual(h.stored(), before);
    } finally { h.plugin.onUnload(); }
  });
}

// A retained attempt with no readable identity at all is still that attempt: identity never decides whether the
// provenance is validated, so it fails closed instead of being rebuilt from the values a recovery would write.
for (const [label, action, expected] of [
  ['a reload request', 'reload_current', { error: 'invalid_recovery_audit', field: 'intent' }],
  ['a qualifying legacy request', undefined, { error: 'prepared_recovery_requires_reload', field: undefined }],
]) {
  test(`a retained reload audit with no readable identity fails closed for ${label}`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    delete prepared.lastRecovery.intent;
    delete prepared.lastRecovery.previousIntent;
    const h = harness({ saved: prepared }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      assert.equal(review.available, true);
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const body = action ? { ...recoveryBody(review), action } : recoveryBody(review);
      const response = await h.recover(body), answer = JSON.parse(response.body);
      assert.equal(response.status, 409, 'ISSUE8_AUDIT_IDENTITY: an unreadable attempt is never replaced');
      assert.equal(answer.error, expected.error);
      assert.equal(answer.field, expected.field);
      assert.notEqual(answer.saved, true);
      assert.deepEqual(h.stored(), before, 'ISSUE8_AUDIT_IDENTITY: nothing is durably rewritten');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'ISSUE8_AUDIT_IDENTITY: the audit is unchanged');
      assert.ok(h.stored().pending, 'ISSUE8_AUDIT_IDENTITY: the retained intent is not consumed');
      assert.ok(h.status().held);
    } finally { h.plugin.onUnload(); }
  });
}

// Losing every discriminator is not the same as having no retained attempt: the surviving profile and provenance
// fields must still bind it, and no request shape may rebuild it.
for (const [label, corrupt] of [
  ['both are missing', audit => { delete audit.status; delete audit.authority; }],
  ['both are unreadable', audit => { audit.status = 'interrupted'; audit.authority = 'operator_confirmed_reload'; }],
]) {
  test(`a retained reload attempt whose status and authority are ${label} fails closed`, async () => {
    const { saved, filter, filterKey } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    corrupt(prepared.lastRecovery);
    const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
    const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(dflow) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const elsewhere = (await h.view()).recovery;
      assert.equal(elsewhere.available, false, 'ISSUE8_AUDIT_DISCRIMINATORS: a damaged attempt is not lent to another profile');
      assert.equal(elsewhere.reason, 'prepared_profile_mismatch');
      assert.equal(elsewhere.preparedProfileKey, filterKey);
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const refused = await h.recover({ ...recoveryBody(elsewhere), action: 'reload_current' });
      assert.equal(refused.status, 409, 'ISSUE8_AUDIT_DISCRIMINATORS: an unavailable review is enforced');
      assert.deepEqual(h.stored(), before); assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      // Back on the prepared profile the backend guard itself refuses both request shapes.
      await h.select(filter); h.current = 2; // the machine reads the paused command, so a legacy request qualifies
      const review = (await h.view()).recovery;
      assert.equal(review.available, true);
      for (const body of [{ ...recoveryBody(review), action: 'reload_current' }, recoveryBody(review)]) {
        const response = await h.recover(body), answer = JSON.parse(response.body);
        assert.equal(response.status, 409, 'ISSUE8_AUDIT_DISCRIMINATORS: no request shape may rebuild the attempt');
        assert.equal(answer.error, 'invalid_recovery_audit');
        assert.notEqual(answer.saved, true);
        assert.deepEqual(h.stored(), before, 'ISSUE8_AUDIT_DISCRIMINATORS: nothing is durably rewritten');
        assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
        assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'ISSUE8_AUDIT_DISCRIMINATORS: the raw audit is preserved');
        assert.ok(h.stored().pending, 'ISSUE8_AUDIT_DISCRIMINATORS: the retained intent is not consumed');
      }
    } finally { h.plugin.onUnload(); }
  });
}

// A non-null audit with no recognizable marker at all is unknown, not absent, and is never reconstructed.
test('a markerless retained audit is never treated as absent', async () => {
  const { saved, filter } = await preparedReload('auto');
  const prepared = structuredClone(saved);
  prepared.lastRecovery = {};
  const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    const review = (await h.view()).recovery;
    assert.equal(review.available, false, 'ISSUE8_AUDIT_UNKNOWN: an unknown audit is not history');
    assert.equal(review.reason, 'prepared_profile_mismatch');
    const before = h.stored(), writes = h.writes.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 409);
    assert.deepEqual(h.stored(), before); assert.equal(h.writes.length, writes);
    assert.deepEqual(h.stored().lastRecovery, {}, 'the unknown audit is untouched');
    assert.ok(h.stored().pending);
  } finally { h.plugin.onUnload(); }
});

// A foreign authority on a record that still claims to be prepared must reject, never rebuild.
test('a retained audit with a foreign authority cannot rebuild its provenance', async () => {
  const { saved, filter } = await preparedReload('auto');
  const prepared = structuredClone(saved);
  prepared.lastRecovery.authority = 'operator_accepted_current';
  const h = harness({ saved: prepared }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    const review = (await h.view()).recovery;
    assert.equal(review.available, true);
    const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
    assert.equal(response.status, 409, 'ISSUE8_AUDIT_UNKNOWN: a foreign authority never rebuilds the attempt');
    assert.equal(body.error, 'invalid_recovery_audit'); assert.equal(body.field, 'authority');
    assert.deepEqual(h.stored(), before); assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
    assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery);
    assert.ok(h.stored().pending);
  } finally { h.plugin.onUnload(); }
});

// The prepared audit's envelope records the machine the attempt was prepared on, exactly like its profile, and every
// audit this plugin writes carries one. A record whose serial is missing, unreadable or names another DE1 is therefore
// not history and not this attempt: the review says so, and no request may rewrite its provenance with this machine.
const foreignAuditSerial = [
  ['another machine', audit => { audit.serial = 'another-de1'; }],
  ['missing', audit => { delete audit.serial; }],
  ['unreadable', audit => { audit.serial = 42; }],
  ['empty', audit => { audit.serial = ''; }],
  ['the empty identity', audit => { audit.serial = '0'; }],
];

for (const [label, corrupt] of foreignAuditSerial) {
  test(`a prepared reload whose audit serial is ${label} is unavailable and fails closed`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    corrupt(prepared.lastRecovery);
    const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      assert.equal(review.available, false, 'PREPARED_AUDIT_MACHINE_BINDING: another machine\'s audit is not reviewed here');
      assert.equal(review.reason, 'invalid_recovery_audit', 'PREPARED_AUDIT_MACHINE_BINDING: the unreadable binding is named');
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
      assert.equal(response.status, 409, 'PREPARED_AUDIT_MACHINE_BINDING: an unavailable review is enforced');
      assert.notEqual(body.saved, true);
      assert.deepEqual(h.stored(), before, 'PREPARED_AUDIT_MACHINE_BINDING: the retained intent and audit stay as they were');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'PREPARED_AUDIT_MACHINE_BINDING: the audit is never rewritten with this machine');
      assert.ok(h.stored().pending, 'PREPARED_AUDIT_MACHINE_BINDING: the retained intent is not consumed');
      assert.ok(h.status().held);
    } finally { h.plugin.onUnload(); }
  });
}

// The guard does not trust the review: the record this process read at startup can still change between the review and
// the request, and the request must refuse it for both shapes -- the explicit reload and the legacy action-omitted one.
test('a prepared reload whose audit machine changes after the review still fails closed before any write', async () => {
  const { saved, filter } = await preparedReload('auto');
  const h = harness({ saved }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    const review = (await h.view()).recovery;
    assert.equal(review.available, true, 'PREPARED_AUDIT_MACHINE_BINDING: the review is admissible before the seam changes');
    // `saved` is the record this process read at startup, so changing it is the in-memory/storage seam after the review.
    saved.lastRecovery.serial = 'another-de1';
    const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
    for (const body of [{ ...recoveryBody(review), action: 'reload_current' }, recoveryBody(review)]) {
      const response = await h.recover(body), answer = JSON.parse(response.body);
      assert.equal(response.status, 409, 'PREPARED_AUDIT_MACHINE_BINDING: execution rejects without re-reading the review');
      assert.equal(answer.error, 'invalid_recovery_audit');
      assert.equal(answer.field, 'serial', 'PREPARED_AUDIT_MACHINE_BINDING: the damaged machine binding is named');
      assert.notEqual(answer.saved, true);
      assert.deepEqual(h.stored(), before, 'PREPARED_AUDIT_MACHINE_BINDING: nothing is durably rewritten');
    }
    assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
    assert.deepEqual(h.stored().lastRecovery, before.lastRecovery, 'PREPARED_AUDIT_MACHINE_BINDING: the audit is preserved as stored');
    assert.ok(h.stored().pending, 'PREPARED_AUDIT_MACHINE_BINDING: the retained intent is not consumed');
    assert.ok(h.status().held, 'PREPARED_AUDIT_MACHINE_BINDING: the controller stays paused');
    // Control: only the serial blocked it, so the same review finishes once the envelope names this machine again.
    saved.lastRecovery.serial = serial;
    const retry = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(retry.status, 200, 'PREPARED_AUDIT_MACHINE_BINDING: a valid prepared audit still completes');
    assert.equal(h.stored().lastRecovery.status, 'completed'); assert.equal(h.stored().pending, null);
    assert.equal(h.posts.length, posted, 'PREPARED_AUDIT_MACHINE_BINDING: recovery never sends a calibration command');
  } finally { h.plugin.onUnload(); }
});

// History is not a prepared attempt: a recognized legacy record keeps whatever machine it was written on, so it is
// never machine-bound and never blocks the next recovery.
test('a recognized legacy history record is not machine-bound', async () => {
  const { saved, filter, filterKey } = await preparedReload('auto');
  const prepared = structuredClone(saved);
  prepared.lastRecovery = { previousIntent: { serial: 'previous-de1', model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' },
    authority: 'operator_confirmed_manual', serial: 'previous-de1', profileKey: filterKey, value: 1, confirmedSettled: true, at: '2026-11-26T12:00:00.000Z' };
  const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const review = (await h.view()).recovery;
    assert.equal(review.available, true, 'PREPARED_AUDIT_MACHINE_BINDING: recognized history is not an attempt');
    assert.equal(review.preparedProfileKey, null);
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200, 'PREPARED_AUDIT_MACHINE_BINDING: a history record never blocks a new recovery');
    assert.equal(h.stored().lastRecovery.serial, serial); assert.equal(h.stored().lastRecovery.status, 'completed');
    assert.equal(h.stored().pending, null); assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

// Positive controls: the historical shapes this plugin writes are still history, so a new pause can recover normally.
const knownHistory = [
  ['legacy Manual', filterKey => ({ previousIntent: { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 2, command: 2, kind: 'learning' },
    authority: 'operator_confirmed_manual', serial, profileKey: filterKey, value: 1, confirmedSettled: true, at: '2026-11-26T12:00:00.000Z' })],
  ['accepted current', filterKey => ({ authority: 'operator_accepted_current', serial, profileKey: filterKey, mode: 'auto', value: 1,
    previousExpected: 2, calibrationCommandSent: false, at: '2026-11-26T12:00:00.000Z' })],
  ['a damaged completed reload', filterKey => ({ authority: 'operator_confirmed_reload_current', status: 'completed', intent: 'stale',
    previousIntent: 'corrupt', previous: [], attempts: 'bad', firstAt: 'bad', serial, profileKey: 'p:other', profileTitle: 'Other', value: 1, at: '2026-11-26T12:00:00.000Z' })],
];
for (const [label, history] of knownHistory) {
  test(`recognized history (${label}) never blocks a new recovery`, async () => {
    const { saved, filter, filterKey } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    prepared.lastRecovery = history(filterKey);
    const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      const review = (await h.view()).recovery;
      assert.equal(review.available, true, 'ISSUE8_AUDIT_HISTORY: recognized history is not an unfinished attempt');
      assert.equal(review.preparedProfileKey, null);
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
      assert.equal(response.status, 200, 'ISSUE8_AUDIT_HISTORY: the new attempt replaces the recognized history');
      const audit = h.stored().lastRecovery;
      assert.equal(audit.authority, 'operator_confirmed_reload_current'); assert.equal(audit.status, 'completed');
      assert.equal(audit.attempts, 1, 'the new attempt is audited from the current record, not the history');
      assert.equal(audit.previousIntent.command, 2);
      assert.equal(h.stored().pending, null); assert.equal(h.posts.length, 0);
    } finally { h.plugin.onUnload(); }
  });
}

// A malformed non-null audit must not read as absent, and the persisted value must stay exactly as it was.
for (const [label, value] of [['false', false], ['zero', 0], ['an empty string', ''], ['an array', []]]) {
  test(`a retained audit stored as ${label} fails closed and is never rewritten`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    prepared.lastRecovery = value;
    const h = harness({ saved: prepared }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      assert.equal(review.available, false, 'ISSUE8_AUDIT_SHAPE: a malformed audit is not absent');
      assert.equal(review.reason, 'prepared_profile_mismatch');
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
      assert.equal(response.status, 409, 'ISSUE8_AUDIT_SHAPE: a malformed audit is never rebuilt');
      assert.deepEqual(h.stored(), before);
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, value, 'ISSUE8_AUDIT_SHAPE: the raw value is left as persisted');
      assert.ok(h.stored().pending);
    } finally { h.plugin.onUnload(); }
  });
}

// A prepared attempt whose authority was damaged to a value a history record uses, and whose status did not survive,
// must not be mistaken for that history: the reload-only markers say it is an attempt.
for (const [label, corrupt] of [
  ['a legacy Manual authority with the status lost', audit => { audit.authority = 'operator_confirmed_manual'; delete audit.status; }],
  ['a legacy Manual authority with an unreadable status', audit => { audit.authority = 'operator_confirmed_manual'; audit.status = 'interrupted'; }],
  ['an accepted-current authority with the status lost', audit => { audit.authority = 'operator_accepted_current'; delete audit.status; }],
]) {
  test(`a prepared attempt demoted to ${label} is not recognized history`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    corrupt(prepared.lastRecovery);
    const h = harness({ saved: prepared }); h.current = 2; h.workflow = { profile: structuredClone(filter) }; await h.start();
    try {
      const review = (await h.view()).recovery;
      assert.equal(review.available, true, 'the prepared profile is still reviewed');
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' }), body = JSON.parse(response.body);
      assert.equal(response.status, 409, 'ISSUE8_AUDIT_SHAPE: surviving reload markers mean this is not history');
      assert.equal(body.error, 'invalid_recovery_audit');
      assert.notEqual(body.saved, true);
      assert.deepEqual(h.stored(), before, 'ISSUE8_AUDIT_SHAPE: nothing is durably rewritten');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'ISSUE8_AUDIT_SHAPE: the raw audit is preserved');
      assert.ok(h.stored().pending, 'ISSUE8_AUDIT_SHAPE: the retained intent is not consumed');
    } finally { h.plugin.onUnload(); }
  });
}

// A pause that ends with no intent of its own must not replace a retained or unrecognizable audit: that state is
// corrupt, so it fails closed instead of routing a no-intent resume over it.
for (const [action, pause] of [
  ['accept_current', async h => {
    h.current = 1.25;
    assert.equal((await h.mode('manual', 2)).status, 503, 'the outside change pauses the plugin');
    assert.equal(h.status().held, 'external_change_detected');
  }],
  // The runtime lost-connection pause is the remaining retry_read case: an exhausted startup is no longer a pause, it
  // resumes by itself, so it cannot be the pause a no-intent resume is routed through.
  ['retry_read', async (h, clock) => {
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true, 'the replacement finishes its own startup first');
    h.connection = 'disconnected';
    clock.tick(3000);
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(h.status().held, 'no_current_machine');
    h.connection = 'connected';
  }],
]) {
  test(`a ${action} resume never replaces a retained audit when the intent is gone`, async () => {
    const { saved, filter } = await preparedReload('auto');
    const prepared = structuredClone(saved);
    prepared.pending = null; // the retained attempt survived, its intent did not
    const clock = controlledClock();
    const h = harness({ saved: prepared, clock });
    h.current = 1; h.workflow = { profile: structuredClone(filter) };
    if (action === 'retry_read') h.state = 'espresso';
    await h.start();
    try {
      if (action === 'accept_current') h.state = 'idle';
      await pause(h, clock);
      const review = (await h.view()).recovery;
      if (action === 'accept_current') assert.equal(review.action, 'accept_current', 'the review has no intent to work from');
      const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
      const response = await h.recover(action === 'accept_current'
        ? { action, confirmCurrent: true, context: review.context, profileKey: review.profileKey, value: review.value }
        : { action, context: h.status().context, profileKey: h.status().profile ? h.status().profile.key : null });
      assert.equal(response.status, 409, 'ISSUE8_RESUME_AUDIT: a retained audit is never replaced by a resume');
      assert.notEqual(JSON.parse(response.body).saved, true);
      assert.deepEqual(h.stored(), before, 'ISSUE8_RESUME_AUDIT: nothing is durably rewritten');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posted);
      assert.deepEqual(h.stored().lastRecovery, prepared.lastRecovery, 'ISSUE8_RESUME_AUDIT: the audit is preserved');
      assert.ok(h.status().held, 'ISSUE8_RESUME_AUDIT: the pause stays');
    } finally { h.plugin.onUnload(); }
  });
}

// An earlier consent is bound to the observed context, not to the number on the machine: it cannot be replayed
// while the review reports that the prepared attempt belongs to another profile, nor after returning to its profile.
test('a prepared-profile review ends the earlier consent even after the profile returns', async () => {
  const { saved, filter, filterKey } = await preparedReload('auto');
  const dflow = { title: 'D-Flow / Step-down', version: '1', steps: [{ name: 'pour', pressure: 6 }] };
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(filter) }; await h.start();
  try {
    const first = (await h.view()).recovery;
    assert.equal(first.available, true); assert.equal(first.profileKey, filterKey);
    const consent = { ...recoveryBody(first), action: 'reload_current' };
    await h.select(dflow);
    const elsewhere = (await h.view()).recovery;
    assert.equal(elsewhere.available, false, 'ISSUE8_STALE_PREPARED_CONSENT: the review says unavailable now');
    assert.equal(elsewhere.reason, 'prepared_profile_mismatch');
    const before = h.stored(), posted = h.posts.length;
    assert.equal((await h.recover(consent)).status, 409, 'ISSUE8_STALE_PREPARED_CONSENT: the old consent is void');
    assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, posted);
    await h.select(filter);
    const back = (await h.view()).recovery;
    assert.equal(back.available, true); assert.notEqual(back.context, first.context);
    assert.equal((await h.recover(consent)).status, 409, 'ISSUE8_STALE_PREPARED_CONSENT: a returned value is not a consent');
    assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, posted);
    assert.equal((await h.recover({ ...recoveryBody(back), action: 'reload_current' })).status, 200);
    assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }
});

test('returning to the written profile before recovery reviews that profile and still needs confirmation', async () => {
  const { h, filter, filterKey } = await crossProfileHold();
  try {
    await h.select(filter);
    await h.event('workflowUpdated', h.workflow); // an identical workflow refresh keeps the same review
    const review = (await h.view()).recovery;
    assert.equal(review.available, true);
    assert.equal(review.profileKey, filterKey);
    assert.equal(review.profileChanged, false, 'A->B->A reviews the written profile itself');
    const posted = h.posts.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200);
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS');
    assert.equal(h.status().profile.title, 'Filter3');
    assert.equal(h.status().profile.mode, 'manual', 'the written profile keeps its own Manual choice');
    assert.equal(h.stored().lastRecovery.profileKey, filterKey);
    assert.equal(h.stored().lastRecovery.previousIntent.key, filterKey);
    assert.equal(h.status().decisions[0].reason, 'recovered_manual');
  } finally { h.plugin.onUnload(); }
});

for (const change of ['value', 'busy', 'wrong serial', 'wrong model', 'unload', 'disable']) {
  test(`a cross-profile review is void after ${change} changes, with no writes and no commands`, async () => {
    const { h } = await crossProfileHold();
    try {
      const review = (await h.view()).recovery, before = h.stored(), posted = h.posts.length;
      assert.equal(review.available, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE');
      if (change === 'value') h.current = 1;
      if (change === 'busy') h.state = 'espresso';
      if (change === 'wrong serial') h.machine.serialNumber = 'another-de1';
      if (change === 'wrong model') h.machine.model = 'DE1Plus';
      if (change === 'unload') h.plugin.onUnload();
      if (change === 'disable') h.plugin.onLoad({ Enabled: false, ExpectedSerial: serial });
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
      assert.ok(response.status >= 400, change);
      assert.deepEqual(h.stored(), before, change + ': durable state is untouched');
      assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS: ' + change);
      assert.ok(h.status().unresolvedIntent, change + ': the intent stays retained');
      assert.notEqual(h.status().held, null, change + ': the pause stays');
    } finally { h.plugin.onUnload(); }
  });
}

test('a busy cross-profile review is unavailable rather than a pause with no review', async () => {
  const { h } = await crossProfileHold();
  try {
    h.state = 'espresso';
    const review = (await h.view()).recovery;
    assert.equal(review.available, false); assert.equal(review.reason, 'machine_busy');
    const before = h.stored(), posted = h.posts.length;
    assert.equal((await h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 409);
    assert.deepEqual(h.stored(), before); assert.equal(h.posts.length, posted);
    h.state = 'idle';
    const fresh = (await h.view()).recovery;
    assert.equal(fresh.available, true);
    assert.notEqual(fresh.context, review.context, 'a busy round-trip ends the earlier consent');
    assert.equal((await h.recover({ ...recoveryBody(fresh), action: 'reload_current' })).status, 200);
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS');
  } finally { h.plugin.onUnload(); }
});

for (const failure of ['write', 'ack']) {
  test(`a cross-profile reload ${failure} failure retains the hold, the intent and the paused count`, async () => {
    const options = {}, { h } = await crossProfileHold(options);
    try {
      const review = (await h.view()).recovery, posted = h.posts.length, intentBefore = h.stored().pending;
      assert.equal(review.available, true);
      if (failure === 'write') h.failStorage = true; else options.ackAt = h.storageAttempts + 1;
      const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
      assert.ok(response.status >= 400, failure);
      assert.ok(h.status().unresolvedIntent, failure + ': the intent is retained');
      assert.notEqual(h.status().held, null, failure + ': the pause is retained');
      assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS: ' + failure);
      if (failure === 'ack') {
        assert.equal(h.status().held, 'storage_ack_timeout');
        assert.ok(h.stored().pending, 'the possibly durable preparation is readable, not claimed as success');
      } else assert.deepEqual(h.stored().pending, intentBefore, 'the retained intent is not consumed');
    } finally { h.plugin.onUnload(); }
  });
}

test('a restarted controller can explicitly reload a cross-profile hold with zero commands', async () => {
  const first = await crossProfileHold();
  try {
    const saved = first.h.stored();
    const restart = harness({ saved }); restart.current = 2;
    restart.workflow = { profile: structuredClone(first.dflow) }; await restart.start();
    try {
      assert.equal(restart.status().held, 'unresolved_write_intent');
      const review = (await restart.view()).recovery;
      assert.equal(review.available, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE: the review survives a restart');
      assert.equal(review.profileChanged, true);
      assert.equal(review.profileKey, first.dflowKey);
      assert.equal((await restart.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 200);
      assert.equal(restart.status().held, null);
      assert.equal(restart.posts.length, 0, 'ISSUE8_ZERO_RECOVERY_POSTS: nothing is sent after a restart');
      assert.equal(restart.stored().lastRecovery.previousIntent.key, first.filterKey);
    } finally { restart.plugin.onUnload(); }
  } finally { first.h.plugin.onUnload(); }
});

test('shots stored while paused are explicitly skipped and cannot replay into writes later', async () => {
  const { h, filter, dflow } = await crossProfileHold({ emptyHistory: true });
  try {
    const heldShot = shot('held', 1.7, 2), machine = 's:' + serial;
    heldShot.timestamp = new Date(h.clock.now - 60000).toISOString();
    retargetShot(heldShot, filter); // the shot belongs to the paused profile A
    h.shots.push(heldShot);
    const before = h.stored(), posted = h.posts.length;
    await h.store('held');
    const s = h.status();
    assert.equal(s.decisions[0].reason, 'shot_skipped_while_paused',
      'ISSUE8_SHOT_SKIP_EXPLICIT: a paused shot is logged, not silently consumed');
    assert.equal(s.decisions[0].shotId, 'held');
    assert.equal(s.decisions[0].held, 'write_verification_failed');
    assert.equal(s.shotsSkippedWhilePaused.active, true);
    assert.equal(s.shotsSkippedWhilePaused.count, 1);
    assert.equal(s.shotsSkippedWhilePaused.lastShotId, 'held');
    assert.equal(s.calibrationWritesAllowed, false);
    assert.deepEqual(h.stored().machines[machine], before.machines[machine],
      'ISSUE8_SHOT_SKIP_EXPLICIT: a paused shot is neither learned nor applied, and it is not yet durable separately');
    assert.equal(h.posts.length, posted, 'ISSUE8_SHOT_SKIP_EXPLICIT');
    assert.ok(h.status().held, 'ISSUE8_SHOT_SKIP_EXPLICIT: the pause is unchanged');
    // Recovery fences the window: the same delayed shot cannot teach afterwards, and the acknowledged resume
    // carries its exclusion durably.
    const review = (await h.view()).recovery;
    assert.equal((await h.recover({ ...recoveryBody(review), action: 'reload_current' })).status, 200);
    assert.equal(h.stored().machines[machine].consumed.includes('held'), true,
      'ISSUE8_SHOT_FENCE: the acknowledged resume excludes the reported skip');
    await h.store('held');
    assert.equal(h.posts.length, posted, 'ISSUE8_SHOT_FENCE: a held shot cannot replay into a write');
    assert.ok(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'held'),
      'ISSUE8_SHOT_FENCE: the fenced shot is recorded as old');
    // A genuinely new shot is evaluated again after recovery.
    const fresh = shot('fresh', 2, 3);
    fresh.timestamp = new Date(Date.now() + 60000).toISOString();
    retargetShot(fresh, dflow);
    h.shots.push(fresh); await h.store('fresh');
    assert.equal(h.posts.length, posted, 'ISSUE8_SHOT_FENCE: the estimate equals the kept value');
    assert.ok(h.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'fresh'),
      'ISSUE8_SHOT_FENCE: new shots are evaluated again once calibration resumes');
  } finally { h.plugin.onUnload(); }
});

// A shot recorded after the recovery captured its cutoff and after the retained history fence: only a durable
// exclusion of the reported skip can keep it from teaching Auto.
function lateShot(id, multiplier, program, later = 60000) {
  const at = Math.max(Date.now(), Date.parse('2026-11-26T12:00:00.000Z')) + later;
  const late = shot(id, multiplier);
  late.timestamp = new Date(at).toISOString();
  retargetShot(late, program);
  return late;
}

// P2, verbatim: every shot reported as skipped during the pause must stay excluded for the whole paused interval --
// including one delivered while a recovery acknowledgement is deliberately held open, and including when the resume
// is restarted from the state it acknowledged. The pause may not end before the write that carries the exclusion is
// acknowledged, so the three windows below are driven by real held acknowledgements.
function holdAck(h, offset) {
  h.holdAckAt = h.storageAttempts + offset;
  return { await: () => h.waitAck(), release: () => { h.holdAckAt = null; h.releaseAck(); } };
}
const skipWindows = [
  ['the held preparation acknowledgement', h => {
    const gate = holdAck(h, 1); let injected = null;
    return { await: gate.await, inject: () => { injected = h.store('late'); }, release: gate.release, event: () => injected };
  }],
  ['the held completion acknowledgement', h => {
    const gate = holdAck(h, 2); let injected = null;
    return { await: gate.await, inject: () => { injected = h.store('late'); }, release: gate.release, event: () => injected };
  }],
  ['the context read after the last acknowledgement', h => {
    const gate = holdAck(h, 2); let injected = null;
    return { await: gate.await, inject: () => {
      h.hook = u => { if (!injected && u.pathname.endsWith('/machine/info')) { h.hook = null; injected = h.store('late'); } };
    }, release: gate.release, event: () => injected };
  }],
];

for (const [label, arm] of skipWindows) {
  test(`a shot skipped during ${label} cannot teach Auto, in this process or after a restart`, async () => {
    const { h, filter, filterKey } = await reloadHold('auto');
    try {
      const machine = 's:' + serial, posted = h.posts.length;
      const late = lateShot('late', 1.6, filter);
      h.shots.push(late);
      const pause = arm(h), review = (await h.view()).recovery;
      assert.equal(review.available, true);
      const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
      let answered = null; response.then(answer => { answered = answer; });
      await pause.await();
      assert.ok(h.status().held, 'ISSUE8_HELD_ACK: the recovery is still waiting for its own write');
      assert.equal(h.status().calibrationWritesAllowed, false);
      pause.inject(); // the shot event and its returned promise are deliberately not awaited before the checkpoint
      // Hold the acknowledgement of the write that would durably exclude the skipped shot while resuming.
      h.holdAckWhere = data => !!(data && data.pending === null && data.machines && data.machines[machine] &&
        data.machines[machine].consumed && data.machines[machine].consumed.includes('late'));
      pause.release();
      await h.settle();
      assert.equal(answered, null,
        'ISSUE8_RESUME_EXCLUSION_DURABLE: the recovery must not report success before the exclusion is acknowledged');
      h.holdAckWhere = null; h.releaseAck();
      const settledResponse = await response;
      assert.equal(settledResponse.status, 200, 'the pause ends once that write is acknowledged');
      assert.ok(h.status().decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.shotId === 'late'),
        'ISSUE8_PAUSED_SHOT_REPORTED: the paused shot is reported as skipped');
      // Checkpoint at the moment success is reported: the durable state already excludes the whole paused interval.
      const settled = h.stored(), record = structuredClone(settled.machines[machine]);
      assert.equal(record.consumed.includes('late'), true,
        'ISSUE8_RESUME_EXCLUSION_DURABLE: the resume snapshot carries the exclusion');
      assert.equal(record.highWater < Date.parse(late.timestamp), true,
        'ISSUE8_RESUME_EXCLUSION_DURABLE: the history fence cannot reject this shot');
      assert.equal(Date.parse(late.timestamp) > record.recoveryCutoff, true,
        'ISSUE8_RESUME_EXCLUSION_DURABLE: the recovery cutoff cannot reject this shot either');
      assert.equal(h.posts.length, posted, 'ISSUE8_PAUSED_SHOT_REPLAY: a skipped shot is not applied');
      // A restart from exactly that durable state must not learn from the replayed event, and a realistic host
      // history (the paused shot is the newest entry) must not change that.
      const restart = harness({ saved: settled, shots: h.shots });
      restart.history = [{ timestamp: late.timestamp }];
      restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
      try {
        assert.equal(restart.status().held, null);
        await restart.store('late');
        assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false,
          'ISSUE8_RESUME_EXCLUSION_DURABLE: a restart from the acknowledged resume never learns the skipped shot');
        assert.equal(restart.posts.length, 0, 'ISSUE8_RESUME_EXCLUSION_DURABLE: no calibration command after a restart');
        assert.deepEqual(restart.stored().machines[machine].programs, record.programs,
          'ISSUE8_RESUME_EXCLUSION_DURABLE: no estimator or target write after a restart');
        // An adjacent, genuinely new shot still teaches: the exclusion is not a blanket reject-all.
        const fresh = lateShot('fresh', 2, filter, 120000);
        restart.shots.push(fresh); await restart.store('fresh');
        assert.ok(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'fresh'),
          'ISSUE8_PAUSED_SHOT_ADJACENT: a genuinely new shot still teaches Auto');
        assert.notEqual(restart.stored().machines[machine].programs[filterKey].target, record.programs[filterKey].target);
      } finally { restart.plugin.onUnload(); }
      const injected = pause.event();
      if (injected) await injected;
      // The same durable event delivered again in this process is still refused.
      await h.store('late');
      assert.equal(h.posts.length, posted, 'ISSUE8_PAUSED_SHOT_REPLAY: the replay sends no calibration command');
      assert.ok(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'late'));
      assert.equal(h.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false);
      assert.deepEqual(h.stored().machines[machine], record, 'ISSUE8_PAUSED_SHOT_REPLAY: no learning or calibration write');
    } finally { h.plugin.onUnload(); }
  });
}

// Every wait the resume adds is a window in which the workflow, the value, the machine state, the enable setting or
// the controller itself can move. The pause may only be cleared in the same synchronous step that confirmed the last
// exclusion was acknowledged AND that nothing moved while it was being acknowledged.
const exclusionWaitChanges = [
  ['the workflow moves to another profile', h => {
    h.workflow = { profile: { title: 'Moved during the write', version: '1', steps: [{ name: 'pour', pressure: 9 }] } };
  }],
  ['the machine value moves', h => { h.current = 1.25; }],
  ['the machine becomes busy', h => { h.state = 'espresso'; }],
  ['calibration is switched off', h => { h.plugin.onLoad({ Enabled: false, ExpectedSerial: serial }); }],
];

// Holds the acknowledgement of the write that carries the skipped shot, after the skip is deliberately observed
// during the completion acknowledgement, so that one more write is required before the pause can end.
async function holdExclusionWrite(h, machine, id) {
  const base = h.storageAttempts;
  h.holdAckAt = base + 2; // the completion acknowledgement
  const gate = { event: null };
  gate.upToCompletion = () => h.waitAck();
  gate.armExclusion = async function () {
    gate.event = h.store(id);
    h.holdAckWhere = data => !!(data && data.pending === null && data.machines && data.machines[machine] &&
      data.machines[machine].consumed && data.machines[machine].consumed.includes(id));
    h.holdAckAt = null; h.releaseAck();
    await h.waitAck();
  };
  gate.release = function () { h.holdAckWhere = null; h.releaseAck(); };
  return gate;
}

for (const [label, change] of exclusionWaitChanges) {
  test(`a recovery is not resumed when ${label} while the exclusion is being acknowledged`, async () => {
    const { h, filter } = await reloadHold('auto');
    try {
      const machine = 's:' + serial, posted = h.posts.length;
      const late = lateShot('late', 1.6, filter);
      h.shots.push(late);
      const exclusion = await holdExclusionWrite(h, machine, 'late');
      const review = (await h.view()).recovery;
      const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
      let answered = null; response.then(answer => { answered = answer; });
      await exclusion.upToCompletion();
      await exclusion.armExclusion();
      assert.ok(h.status().held, 'ISSUE8_EXCLUSION_WAIT: the pause is still the authority');
      change(h);
      exclusion.release();
      await h.settle();
      assert.ok(answered, 'ISSUE8_EXCLUSION_WAIT: the recovery answered');
      assert.equal(answered.status, 409, 'ISSUE8_EXCLUSION_WAIT: a change during the added wait is revalidated');
      assert.equal(JSON.parse(answered.body).saved, undefined);
      assert.ok(h.status().held, 'ISSUE8_EXCLUSION_WAIT: the pause stays');
      assert.equal(h.status().calibrationWritesAllowed, false);
      assert.equal(h.posts.length, posted, 'ISSUE8_EXCLUSION_WAIT: no calibration command');
      await exclusion.event;
      // The failed attempt leaves a fail-closed durable state; a restart holds and never learns the skipped shot.
      const restart = harness({ saved: h.acked(), shots: h.shots });
      restart.history = [{ timestamp: late.timestamp }];
      restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
      try {
        assert.ok(restart.status().held, 'ISSUE8_EXCLUSION_WAIT: a restart of the failed attempt stays paused');
        const beforeReplay = structuredClone(restart.stored().machines[machine]);
        await restart.store('late');
        assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false,
          'ISSUE8_EXCLUSION_WAIT: the replay never teaches');
        assert.equal(restart.posts.length, 0, 'ISSUE8_EXCLUSION_WAIT: no calibration command after a restart');
        assert.deepEqual(restart.stored().machines[machine], beforeReplay);
      } finally { restart.plugin.onUnload(); }
    } finally { h.plugin.onUnload(); }
  });
}

// A further skip observed while the exclusion write waits must be excluded too, before the pause can end.
test('a skip observed while the exclusion is being acknowledged is excluded before the resume', async () => {
  const { h, filter } = await reloadHold('auto');
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter), second = lateShot('late2', 1.7, filter, 90000);
    h.shots.push(late, second);
    const exclusion = await holdExclusionWrite(h, machine, 'late');
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' });
    await exclusion.upToCompletion();
    await exclusion.armExclusion();
    // The second skip is delivered in the acknowledgement hook of the exclusion write itself: after that write is
    // acknowledged and before the controller continues, the tightest window a host can produce.
    let again = null;
    h.ackHook = () => { h.ackHook = null; again = h.store('late2'); };
    exclusion.release();
    const answered = await response;
    assert.equal(answered.status, 200, 'the pause ends once every reported skip is acknowledged');
    await exclusion.event; await again;
    const settled = h.acked(), record = structuredClone(settled.machines[machine]);
    assert.equal(record.consumed.includes('late'), true, 'ISSUE8_EXCLUSION_WAIT: the first skip is durable');
    assert.equal(record.consumed.includes('late2'), true,
      'ISSUE8_EXCLUSION_WAIT: a skip observed during the exclusion write is durable before the resume');
    assert.equal(h.posts.length, posted);
    const restart = harness({ saved: settled, shots: h.shots });
    restart.history = [{ timestamp: second.timestamp }];
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      await restart.store('late'); await restart.store('late2');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target'), false,
        'ISSUE8_EXCLUSION_WAIT: neither replayed skip teaches after a restart');
      assert.equal(restart.posts.length, 0);
      assert.deepEqual(restart.stored().machines[machine].programs, record.programs);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// Unloading while the exclusion write waits must never report success, and the state the host acknowledged must stay
// fail-closed for a restart.
test('an unload while the exclusion is being acknowledged never reports success', async () => {
  const { h, filter } = await reloadHold('auto');
  const machine = 's:' + serial, posted = h.posts.length;
  const late = lateShot('late', 1.6, filter);
  h.shots.push(late);
  try {
    const exclusion = await holdExclusionWrite(h, machine, 'late');
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' });
    let answered = null; response.then(answer => { answered = answer; });
    await exclusion.upToCompletion();
    await exclusion.armExclusion();
    // The exclusion write has been handed to the host but not acknowledged. If the host persisted it, a restart must
    // not learn from the replayed skip; if it did not, that event's storage update was never acknowledged -- the
    // documented hard-kill window of the bounded contract, not a silent success.
    const handedOver = h.stored();
    h.plugin.onUnload();
    exclusion.release();
    await h.settle();
    assert.ok(answered, 'ISSUE8_EXCLUSION_UNLOAD: the request answered');
    assert.ok(answered.status >= 400, 'ISSUE8_EXCLUSION_UNLOAD: an unloaded controller never reports success');
    assert.notEqual(JSON.parse(answered.body).saved, true);
    assert.equal(h.status().stopped, true);
    assert.equal(h.posts.length, posted);
    await exclusion.event.catch(() => {});
    assert.equal(handedOver.machines[machine].consumed.includes('late'), true,
      'ISSUE8_EXCLUSION_UNLOAD: the write in flight already carries the skip');
    const restart = harness({ saved: handedOver, shots: h.shots });
    restart.history = [{ timestamp: late.timestamp }];
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      await restart.store('late');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false,
        'ISSUE8_EXCLUSION_UNLOAD: the replayed skip never teaches');
      assert.equal(restart.posts.length, 0);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// A missing acknowledgement of the exclusion write is an ordinary storage failure: no success, the retained intent
// stays, and a restart from the persisted state neither resumes nor learns the skipped shot.
test('a missing exclusion acknowledgement keeps the pause and the retained intent', async () => {
  const { h, filter } = await reloadHold('auto', { ackAt: -1 }); // short acknowledgement deadline, every write acked
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter);
    h.shots.push(late);
    const base = h.storageAttempts;
    h.holdAckAt = base + 2;
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
    await h.waitAck();
    const injected = h.store('late');
    // The exclusion write is issued but its acknowledgement never arrives: the controller must time out and fail closed.
    h.holdAckWhere = data => !!(data && data.pending === null && data.machines && data.machines[machine] &&
      data.machines[machine].consumed && data.machines[machine].consumed.includes('late'));
    h.holdAckAt = null; h.releaseAck();
    const answered = await response;
    assert.ok(answered.status >= 400, 'ISSUE8_EXCLUSION_ACK_LOST: the recovery never reports success');
    assert.notEqual(JSON.parse(answered.body).saved, true);
    assert.ok(h.status().held, 'ISSUE8_EXCLUSION_ACK_LOST: the pause stays');
    assert.equal(h.status().calibrationWritesAllowed, false);
    assert.equal(h.posts.length, posted);
    await injected.catch(() => {});
    const restart = harness({ saved: h.acked(), shots: h.shots });
    restart.history = [{ timestamp: late.timestamp }];
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.ok(restart.status().held, 'ISSUE8_EXCLUSION_ACK_LOST: a restart of the persisted state stays paused');
      await restart.store('late');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false);
      assert.equal(restart.posts.length, 0);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// The crash window that cannot be closed is the host write itself, so the snapshot that resumes must already carry
// the exclusion: a skip observed before that snapshot is written is part of it, not a later follow-up write.
test('a skip observed before the resume snapshot is already part of that snapshot', async () => {
  const { h, filter } = await reloadHold('auto');
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter);
    h.shots.push(late);
    const base = h.storageAttempts;
    h.holdAckAt = base + 1; // the preparation acknowledgement
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
    await h.waitAck();
    const injected = h.store('late');
    h.holdAckAt = base + 2; // and the resume snapshot itself is never acknowledged: the crash window
    h.releaseAck();
    await h.waitAck();
    assert.ok(h.status().held, 'ISSUE8_RESUME_SNAPSHOT: the controller never resumed');
    const crashed = h.stored(), record = structuredClone(crashed.machines[machine]);
    assert.equal(record.consumed.includes('late'), true,
      'ISSUE8_RESUME_SNAPSHOT: the resume snapshot already excludes the reported skip');
    assert.equal(h.posts.length, posted);
    const restart = harness({ saved: crashed, shots: h.shots });
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      await restart.store('late');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false,
        'ISSUE8_RESUME_SNAPSHOT: a restart of that snapshot never learns the skipped shot');
      assert.equal(restart.posts.length, 0, 'ISSUE8_RESUME_SNAPSHOT: no calibration command');
      assert.deepEqual(restart.stored().machines[machine].programs, record.programs);
    } finally { restart.plugin.onUnload(); }
    await injected; h.releaseAck(); await response;
  } finally { h.plugin.onUnload(); }
});

// The same rule on the resume that carries no retained intent: an accepted outside value is only kept if the
// snapshot that also excludes the paused-interval skips is acknowledged.
test('an accepted outside value is not kept when the exclusion cannot be written', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  h.current = .95;
  assert.equal((await h.mode('manual', 2)).status, 503, 'the outside edit pauses the plugin');
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, profile);
    h.shots.push(late);
    const base = h.storageAttempts;
    h.holdAckAt = base + 1; // the resume snapshot
    const review = (await h.view()).recovery;
    assert.equal(review.action, 'accept_current'); assert.equal(review.available, true);
    const response = h.recover({ action: 'accept_current', confirmCurrent: true, context: review.context,
      profileKey: review.profileKey, value: review.value }); // deliberately not awaited
    await h.waitAck();
    const injected = h.store('late');
    h.failStorageAt = base + 2; // the write that must carry the exclusion of the paused interval
    h.holdAckAt = null; h.releaseAck();
    const answered = await response;
    assert.ok(answered.status >= 400, 'ISSUE8_RESUME_EXCLUSION_FAILURE: the accepted value is never kept');
    assert.notEqual(JSON.parse(answered.body).saved, true);
    assert.ok(h.status().held, 'ISSUE8_RESUME_EXCLUSION_FAILURE: the pause stays');
    assert.equal(h.status().calibrationWritesAllowed, false);
    const durable = h.stored();
    assert.equal(bindingOf(durable.machines[machine], profile), 2, 'ISSUE8_RESUME_EXCLUSION_FAILURE: the paused choice is unchanged');
    assert.equal(durable.machines[machine].expected, 2);
    assert.equal(h.posts.length, posted);
    await injected;
    const restart = harness({ saved: durable, shots: h.shots });
    restart.current = .95; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.ok(restart.status().held, 'ISSUE8_RESUME_EXCLUSION_FAILURE: a restart stays paused');
      const beforeReplay = structuredClone(restart.stored().machines[machine]);
      await restart.store('late');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target'), false);
      assert.equal(restart.posts.length, 0);
      assert.deepEqual(restart.stored().machines[machine], beforeReplay);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// An aborted recovery must keep the pause, the retained intent and the reported skip: nothing resumes, and after a
// restart the same held state still reports the replayed shot as skipped instead of learning from it.
test('a recovery aborted during the completion acknowledgement keeps the pause and the retained intent', async () => {
  const { h, filter } = await crossProfileHold();
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter);
    h.shots.push(late);
    const base = h.storageAttempts, postedRecord = structuredClone(h.stored().machines[machine]);
    h.holdAckAt = base + 2; // the completion acknowledgement
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
    await h.waitAck();
    const injected = h.store('late');
    // The workflow moves on while that write is acknowledged: the recovery must abort instead of resuming.
    let acks = 0;
    h.ackHook = () => { if (++acks === 1) { h.ackHook = null; h.hook = u => { if (u.pathname.endsWith('/workflow')) h.workflow = { profile: structuredClone(filter) }; }; } };
    h.holdAckAt = null; h.releaseAck();
    const answered = await response;
    assert.equal(answered.status, 409, 'ISSUE8_ABORTED_RECOVERY: an aborted recovery never reports success');
    assert.ok(h.status().held, 'ISSUE8_ABORTED_RECOVERY: the pause stays');
    assert.ok(h.stored().pending, 'ISSUE8_ABORTED_RECOVERY: the retained intent stays durable');
    assert.equal(h.stored().lastRecovery.status, 'prepared');
    assert.equal(h.posts.length, posted, 'ISSUE8_ABORTED_RECOVERY: no calibration command');
    await injected;
    const restart = harness({ saved: h.stored(), shots: h.shots, clock: h.clock });
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.ok(restart.status().held, 'ISSUE8_ABORTED_RECOVERY: a restart of the aborted state stays paused');
      assert.equal(restart.status().calibrationWritesAllowed, false);
      const beforeReplay = structuredClone(restart.stored().machines[machine]);
      await restart.store('late');
      assert.ok(restart.status().decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.shotId === 'late'));
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false);
      assert.equal(restart.posts.length, 0, 'ISSUE8_ABORTED_RECOVERY: no calibration command after a restart');
      assert.deepEqual(restart.stored().machines[machine], beforeReplay);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// Accepted follow-up P2: an acknowledged completion write is durable, but acknowledging it says nothing about the
// snapshot that is read back afterwards. That read is not part of the acknowledgement, so when it fails the prepared
// recovery and its retained intent must be restored instead of leaving the completion as the durable state.
test('an acknowledged completion whose following read fails restores the prepared recovery and never resumes', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const { h } = await reloadHold('auto', { clock, timers });
  try {
    const posted = h.posts.length;
    const base = h.storageAttempts, intent = structuredClone(h.stored().pending);
    let failing = false;
    // Only the machine identity read that follows the acknowledgement fails, and its retries are exhausted.
    h.response = u => failing && u.pathname.endsWith('/machine/info') ? { ok: false, status: 503, json: async () => ({}) } : null;
    h.holdAckAt = base + 2; // the completion acknowledgement
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
    await h.waitAck();
    // The completion write is acknowledged first; the read-back after it starts failing only from that point on.
    h.ackHook = () => { h.ackHook = null; failing = true; };
    h.holdAckAt = null; h.releaseAck();
    let answered = null;
    response.then(result => { answered = result; });
    for (let i = 0; i < 40 && !answered; i++) { await new Promise(resolve => setImmediate(resolve)); if (!answered && timers.size) await timers.next(); }
    assert.ok(answered, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: the recovery must answer instead of waiting forever');
    assert.ok(answered.status >= 400, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: the recovery never reports success');
    assert.notEqual(JSON.parse(answered.body).saved, true, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: no saved claim');
    assert.ok(h.status().held, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: the pause stays');
    assert.equal(h.status().calibrationWritesAllowed, false);
    assert.equal(h.posts.length, posted, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: no calibration command');
    // The acknowledged completion is rolled back, and the retained intent stays exactly as it was.
    const durable = h.acked();
    assert.deepEqual({ pending: durable.pending, status: durable.lastRecovery.status }, { pending: intent, status: 'prepared' },
      'ISSUE8_COMPLETION_ACKED_READ_FAILED: the retained intent and prepared recovery stay durable');
    assert.deepEqual(durable.lastRecovery.previousIntent, intent, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: its provenance is unchanged');
    assert.equal(h.storageAttempts, base + 3, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: exactly one restore write');
    const restart = harness({ saved: durable, shots: h.shots });
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.equal(restart.status().held, 'unresolved_write_intent', 'ISSUE8_COMPLETION_ACKED_READ_FAILED: a restart stays paused');
      assert.equal(restart.status().ready, false, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: the restart never arms silently');
      assert.deepEqual(restart.status().unresolvedIntent, intent, 'ISSUE8_COMPLETION_ACKED_READ_FAILED: the restart keeps the intent');
      assert.equal(restart.posts.length, 0);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// The adjacent phase control: here the completion write itself is never acknowledged, so the host may or may not have
// persisted it. That phase keeps its established behavior -- the ambiguous write is left exactly as written and no
// rollback write of its own is attempted -- which is what the acknowledged-then-unreadable phase above must not do.
test('an unacknowledged completion write is left as written without a rollback write', async () => {
  const { h } = await reloadHold('auto');
  try {
    const posted = h.posts.length;
    const base = h.storageAttempts, intent = structuredClone(h.stored().pending);
    h.failStorageAt = base + 2; // the preparation lands, the completion write fails
    const answered = await h.recover({ ...recoveryBody((await h.view()).recovery), action: 'reload_current' });
    assert.ok(answered.status >= 400, 'ISSUE8_COMPLETION_ACK_LOST: the recovery never reports success');
    assert.notEqual(JSON.parse(answered.body).saved, true);
    assert.equal(h.storageAttempts, base + 2, 'ISSUE8_COMPLETION_ACK_LOST: the ambiguous write is not duplicated');
    assert.ok(h.status().held, 'ISSUE8_COMPLETION_ACK_LOST: the pause stays');
    assert.equal(h.posts.length, posted, 'ISSUE8_COMPLETION_ACK_LOST: no calibration command');
    const durable = h.stored();
    assert.deepEqual(durable.pending, intent, 'ISSUE8_COMPLETION_ACK_LOST: the retained intent stays durable');
    assert.equal(durable.lastRecovery.status, 'prepared');
    const restart = harness({ saved: h.acked() });
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.equal(restart.status().held, 'unresolved_write_intent', 'ISSUE8_COMPLETION_ACK_LOST: a restart stays paused');
      assert.deepEqual(restart.status().unresolvedIntent, intent);
      assert.equal(restart.posts.length, 0);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// The exclusion of the paused interval is part of the resume snapshot: if that write cannot be acknowledged the
// recovery must not report success, and the pause with its retained intent stays authoritative.
test('a resume whose exclusion cannot be written keeps the pause and the retained intent', async () => {
  const { h, filter } = await reloadHold('auto');
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter);
    h.shots.push(late);
    const base = h.storageAttempts;
    h.holdAckAt = base + 2; // the completion acknowledgement: the skip is observed after that snapshot
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' }); // deliberately not awaited
    await h.waitAck();
    const injected = h.store('late');
    h.failStorageAt = base + 3; // the write that must carry the exclusion of the paused interval
    h.holdAckAt = null; h.releaseAck();
    const answered = await response;
    assert.ok(answered.status >= 400, 'ISSUE8_EXCLUSION_WRITE_FAILURE: the recovery never reports success');
    assert.notEqual(JSON.parse(answered.body).saved, true);
    assert.ok(h.status().held, 'ISSUE8_EXCLUSION_WRITE_FAILURE: the pause stays');
    assert.equal(h.status().calibrationWritesAllowed, false);
    assert.ok(h.stored().pending, 'ISSUE8_EXCLUSION_WRITE_FAILURE: the retained intent stays durable');
    assert.equal(h.posts.length, posted, 'ISSUE8_EXCLUSION_WRITE_FAILURE: no calibration command');
    await injected;
    const restart = harness({ saved: h.stored(), shots: h.shots, clock: h.clock });
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.equal(restart.status().held, 'unresolved_write_intent', 'ISSUE8_EXCLUSION_WRITE_FAILURE: fail closed');
      const beforeReplay = structuredClone(restart.stored().machines[machine]);
      await restart.store('late');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target'), false);
      assert.equal(restart.posts.length, 0);
      assert.deepEqual(restart.stored().machines[machine], beforeReplay);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// Delivers a shot exactly while the resume snapshot is being read back, after its acknowledgement.
function injectDuringPostAckRead(h, id) {
  let injected = null;
  h.ackHook = () => {
    h.ackHook = null;
    h.hook = u => { if (!injected && u.pathname.endsWith('/machine/info')) { h.hook = null; injected = h.store(id); } };
  };
  return () => injected;
}

// A pause that ends without a retained intent, for the two actions that resume one.
async function resumePause(action) {
  if (action === 'retry_read') {
    // A runtime lost-connection pause: an interrupted startup resumes by itself and is no longer a pause.
    const clock = controlledClock(), h = harness({ clock });
    await h.start();
    h.connection = 'disconnected';
    clock.tick(3000);
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(h.status().held, 'no_current_machine');
    h.connection = 'connected';
    return h;
  }
  const h = harness();
  await h.start();
  h.current = .95;
  await h.store('new'); // the shot observes the outside change and pauses an Automatic profile
  assert.equal(h.status().held, 'external_change_detected');
  return h;
}

// P2 panel: a skip delivered while the resume snapshot is read back must be acknowledged before success is reported,
// otherwise the acknowledged state omits it although the resume succeeded.
for (const action of ['accept_current', 'retry_read']) {
  test(`a skip delivered while the ${action} resume is read back is acknowledged before success`, async () => {
    const h = await resumePause(action);
    try {
      const machine = 's:' + serial, posted = h.posts.length;
      const late = lateShot('late', 1.6, profile);
      h.shots.push(late);
      const injected = injectDuringPostAckRead(h, 'late');
      const review = (await h.view()).recovery;
      const body = action === 'accept_current'
        ? { action, confirmCurrent: true, context: review.context, profileKey: review.profileKey, value: review.value }
        : { action, context: h.status().context, profileKey: h.status().profile ? h.status().profile.key : null };
      if (action === 'accept_current') { assert.equal(review.action, action); assert.equal(review.available, true); }
      const response = await h.recover(body);
      assert.equal(response.status, 200, 'the pause ends');
      assert.ok(injected(), 'ISSUE8_RESUME_POST_READ: the shot landed inside the read-back of the resume snapshot');
      await injected();
      const acknowledged = h.acked();
      assert.equal(acknowledged.machines[machine].consumed.includes('late'), true,
        'ISSUE8_RESUME_POST_READ: the acknowledged state carries the skip observed during the read-back');
      assert.equal(acknowledged.pending, null);
      assert.equal(h.posts.length, posted, 'ISSUE8_RESUME_POST_READ: no calibration command');
      // Restart from that acknowledged state with no usable history: only the ledger can reject the replay.
      const restart = harness({ saved: acknowledged, shots: h.shots });
      restart.history = [];
      restart.current = h.current; restart.workflow = structuredClone(h.workflow); await restart.start();
      try {
        assert.equal(restart.status().held, null);
        const record = restart.status().machines[machine];
        assert.equal(record.consumed.includes('late'), true);
        assert.equal(Date.parse(late.timestamp) > record.highWater, true, 'ISSUE8_RESUME_POST_READ: beyond the persisted fence');
        assert.equal(Date.parse(late.timestamp) > record.recoveryCutoff, true, 'ISSUE8_RESUME_POST_READ: beyond the persisted cutoff');
        const beforeReplay = structuredClone(restart.stored().machines[machine]);
        await restart.store('late');
        assert.ok(restart.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'late'),
          'ISSUE8_RESUME_POST_READ: the ledger rejects the replay');
        assert.equal(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'late'), false);
        assert.equal(restart.posts.length, 0);
        assert.deepEqual(restart.stored().machines[machine], beforeReplay, 'ISSUE8_RESUME_POST_READ: no fit, target or program write');
        const fresh = lateShot('fresh', 2, profile, 180000);
        restart.shots.push(fresh); await restart.store('fresh');
        assert.ok(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'fresh'),
          'ISSUE8_RESUME_POST_READ: a genuinely new shot still learns');
      } finally { restart.plugin.onUnload(); }
    } finally { h.plugin.onUnload(); }
  });
}

// Isolated ledger restart: the actual acknowledged snapshot is untouched, the host returns no history at all, and the
// replay is timestamped beyond every persisted fence, so only the persisted consumed ledger can reject it.
test('the acknowledged exclusion alone rejects a replay after a restart with no usable history', async () => {
  const { h, filter, filterKey } = await reloadHold('auto');
  try {
    const machine = 's:' + serial, posted = h.posts.length;
    const late = lateShot('late', 1.6, filter);
    h.shots.push(late);
    const exclusion = await holdExclusionWrite(h, machine, 'late');
    const review = (await h.view()).recovery;
    const response = h.recover({ ...recoveryBody(review), action: 'reload_current' });
    await exclusion.upToCompletion();
    await exclusion.armExclusion();
    exclusion.release();
    assert.equal((await response).status, 200);
    await exclusion.event;
    const acknowledged = h.acked(), record = structuredClone(acknowledged.machines[machine]);
    assert.equal(h.posts.length, posted);
    const restart = harness({ saved: acknowledged, shots: h.shots });
    restart.history = []; // the host returns no shot history at startup
    restart.current = 1; restart.workflow = structuredClone(h.workflow); await restart.start();
    try {
      assert.equal(restart.status().held, null);
      const persisted = restart.status().machines[machine];
      assert.deepEqual(persisted.consumed, record.consumed, 'the acknowledged snapshot is unchanged');
      assert.equal(Date.parse(late.timestamp) > persisted.highWater, true, 'ISSUE8_LEDGER_ONLY: beyond the persisted high-water mark');
      assert.equal(Date.parse(late.timestamp) > persisted.recoveryCutoff, true, 'ISSUE8_LEDGER_ONLY: beyond the persisted cutoff');
      const beforeReplay = structuredClone(restart.stored().machines[machine]);
      await restart.store('late');
      assert.ok(restart.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'late'),
        'ISSUE8_LEDGER_ONLY: the consumed ledger alone rejects the replay');
      assert.equal(restart.status().decisions.some(d => d.reason === 'new_target'), false);
      assert.equal(restart.posts.length, 0, 'ISSUE8_LEDGER_ONLY: no calibration command');
      assert.deepEqual(restart.stored().machines[machine], beforeReplay, 'ISSUE8_LEDGER_ONLY: no fit, target or program write');
      const fresh = lateShot('fresh', 2, filter, 180000);
      restart.shots.push(fresh); await restart.store('fresh');
      assert.ok(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'fresh'),
        'ISSUE8_LEDGER_ONLY: a genuinely new shot still learns');
      assert.notEqual(restart.stored().machines[machine].programs[filterKey].target, beforeReplay.programs[filterKey].target);
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

test('a workflow read that moves to another profile during a cross-profile reload resumes nothing', async () => {
  const { h } = await crossProfileHold();
  const third = { title: 'Third profile', version: '1', steps: [{ name: 'pour', pressure: 8 }] };
  try {
    const review = (await h.view()).recovery, before = h.stored(), posted = h.posts.length;
    assert.equal(review.available, true, 'ISSUE8_CROSS_PROFILE_RECOVERY_AVAILABLE');
    let reads = 0;
    h.hook = u => {
      if (u.pathname.endsWith('/workflow') && ++reads === 2) h.workflow = { profile: structuredClone(third) };
    };
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 409);
    assert.deepEqual(h.stored(), before, 'a concurrent workflow read never commits');
    assert.equal(h.posts.length, posted, 'ISSUE8_ZERO_RECOVERY_POSTS: a concurrent workflow read');
    assert.ok(h.status().unresolvedIntent);
    assert.notEqual(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

// #3 automatic current-DE1 discovery. The operator reversed the issue's earlier
// confirmation policy: a detected machine is bound and a switch is adopted without a
// prompt. Only the separate uncertain-write recovery keeps its explicit confirmation.
const secondSerial = 'second-de1';
function machineEntry(id, extra = {}) {
  return { name: 'DE1 machine', id: 'usb-' + id, type: 'machine', state: 'connected', available: true, ...extra };
}

test('the connected DE1 is detected without a typed serial and arming sends no calibration command', async () => {
  const h = harness();
  await h.start({ Enabled: true });
  const s = h.status();
  assert.deepEqual(s.target, { model: 'DE1Pro', serial });
  assert.equal(s.expectedSerial, undefined, 'the removed typed pin is not part of the status contract');
  assert.equal(s.ready, true); assert.equal(s.held, null);
  assert.equal(h.posts.length, 0);
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.baseline, 1.13); assert.equal(record.expected, 1.13, 'detection adopts its own live value only');
  h.plugin.onUnload();
});

test('a deprecated ExpectedSerial value neither blocks nor authorizes the detected machine', async () => {
  for (const value of ['', 'other-de1', serial]) {
    const h = harness(); await h.start({ Enabled: true, ExpectedSerial: value });
    assert.equal(h.status().ready, true, value);
    assert.deepEqual(h.status().target, { model: 'DE1Pro', serial }, value);
    assert.equal(h.posts.length, 0, value);
    h.plugin.onUnload();
  }
  const second = harness(); second.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  await second.start({ Enabled: true, ExpectedSerial: serial });
  assert.deepEqual(second.status().target, { model: 'DE1Pro', serial: secondSerial });
  assert.equal(second.stored().machines['s:' + serial], undefined, 'the saved setting never binds a target');
  second.plugin.onUnload();
});

test('absent, invalid, zero or unsupported identity leaves calibration inactive with no command', async () => {
  for (const [label, machine, reason, kind] of [
    ['missing fields', {}, 'read_failed:/machine/info', 'startup'],
    ['missing serial', { model: 'DE1Pro' }, 'read_failed:/machine/info', 'startup'],
    ['missing model', { serialNumber: serial }, 'read_failed:/machine/info', 'startup'],
    ['zero serial', { model: 'DE1Pro', serialNumber: '0' }, 'invalid_machine_identity', 'held'],
    ['non-string serial', { model: 'DE1Pro', serialNumber: 12 }, 'read_failed:/machine/info', 'startup'],
    ['unsupported model', { model: 'Bengle', serialNumber: serial }, 'unsupported_machine', 'held'],
  ]) {
    const h = harness(); h.machine = machine;
    await h.start();
    const s = h.status();
    // An unreadable identity is retried as availability; a malformed or unsupported one still fails closed for review.
    assert.equal(kind === 'startup' ? s.startup.reason : s.held, reason, label);
    assert.equal(s.ready, false, label);
    assert.equal(s.target, null, label);
    assert.equal(h.writes.length, 0, label);
    await h.store();
    assert.equal(h.posts.length, 0, label);
    h.plugin.onUnload();
  }
});

test('historical shot identity is never a fallback binding source', async () => {
  const h = harness({ shots: [shot()] });
  h.machine = {};
  await h.start(); await h.store();
  assert.equal(h.status().startup.reason, 'read_failed:/machine/info');
  assert.equal(h.status().target, null);
  assert.equal(h.posts.length, 0);
  assert.equal(h.writes.length, 0, 'no ledger record is created for an unidentified machine');
  h.plugin.onUnload();
});

test('the machine inventory must show exactly one connected, available machine', async () => {
  for (const [label, devices, reason, kind] of [
    ['no machine entry', [{ name: 'Scale', id: 'scale-1', type: 'scale', state: 'connected', available: true }], 'no_current_machine', 'startup'],
    ['disconnected machine', [machineEntry(serial, { state: 'disconnected', available: false })], 'no_current_machine', 'startup'],
    ['discovered but not connected', [machineEntry(serial, { state: 'discovered' })], 'no_current_machine', 'startup'],
    ['connected but unavailable', [machineEntry(serial, { available: false })], 'no_current_machine', 'startup'],
    ['two connected machines', [machineEntry(serial), machineEntry(secondSerial)], 'ambiguous_current_machine', 'held'],
    ['connecting selection', [machineEntry(serial, { state: 'connecting' })], 'machine_connection_uncertain', 'startup'],
    ['disconnecting selection', [machineEntry(serial), machineEntry(secondSerial, { state: 'disconnecting' })], 'machine_connection_uncertain', 'startup'],
    ['malformed entry', [{ type: 'machine', state: 'connected', available: true }], 'machine_inventory_invalid', 'startup'],
    ['unknown state', [machineEntry(serial, { state: 'sideways' })], 'machine_inventory_invalid', 'startup'],
  ]) {
    const h = harness(); h.devices = devices;
    await h.start(); await h.store();
    const s = h.status();
    // A missing, transitional or malformed inventory is availability; two connected machines stay an explicit target
    // ambiguity that fails closed instead of guessing one.
    assert.equal(kind === 'startup' ? s.startup.reason : s.held, reason, label);
    assert.equal(s.ready, false, label);
    assert.equal(s.target, null, label);
    assert.equal(h.posts.length, 0, label);
    h.plugin.onUnload();
  }
});

test('an identity change inside one observation is discarded instead of binding either machine', async () => {
  const h = harness(); await h.start();
  let reads = 0;
  h.hook = u => { if (u.pathname.endsWith('/machine/info') && ++reads === 2) h.machine = { model: 'DE1Pro', serialNumber: secondSerial }; };
  await h.store();
  assert.equal(h.status().held, 'machine_changed');
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial }, 'neither identity is trusted from an inconsistent read');
  assert.equal(h.posts.length, 0);
  assert.equal(h.stored().machines['s:' + secondSerial], undefined);
});

test('an observed switch rebinds automatically to the new DE1 with its own baseline and no command', async () => {
  const h = harness(); await h.start();
  const before = h.status().context, posted = h.posts.length, previous = JSON.stringify(h.stored().machines['s:' + serial]);
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  await h.select({ ...profile, title: 'Other program' });
  await h.settle();
  const s = h.status();
  assert.notEqual(s.context, before, 'the old authorization context is invalidated');
  assert.deepEqual(s.target, { model: 'DE1Pro', serial: secondSerial });
  assert.equal(s.ready, true); assert.equal(s.held, null);
  assert.equal(h.posts.length, posted, 'the switch itself sends no calibration command');
  assert.ok(s.decisions.some(d => d.reason === 'target_changed'));
  const record = h.stored().machines['s:' + secondSerial];
  assert.equal(record.baseline, 1.13); assert.equal(record.expected, 1.13);
  assert.equal(JSON.stringify(h.stored().machines['s:' + serial]), previous, 'the previous DE1 record is untouched');
  h.plugin.onUnload();
});

test('a switch observed while a deferred write waits drops that authorization and never sends it', async () => {
  const h = harness({ shots: [shot()] });
  await h.start(); h.state = 'espresso'; await h.store();
  assert.ok(h.status().pending); assert.equal(h.posts.length, 0);
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  h.state = 'idle';
  await h.event('stateUpdate', {});
  await h.settle();
  assert.equal(h.posts.length, 0, 'the old authorization is never dispatched at the new machine');
  assert.equal(h.status().pending, null);
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial: secondSerial });
  assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
  h.plugin.onUnload();
});

test('a switch during an awaited storage acknowledgement invalidates the staged authorization', async () => {
  const h = harness({ shots: [shot()] });
  await h.start();
  h.holdAckWhere = payload => !!payload.pending;
  const storing = h.store();
  await h.waitAck();
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  h.releaseAck();
  await storing;
  await h.settle();
  assert.equal(h.posts.length, 0);
  assert.equal(h.stored().pending, null, 'a staged intent that was never dispatched is rolled back, not retained');
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial: secondSerial });
  assert.equal(h.status().ready, true);
  h.plugin.onUnload();
});

test('a retained unresolved intent is never cleared, moved or resent by an automatic switch', async () => {
  const seed = harness(); await seed.start(); seed.failPost = true; await seed.store();
  const saved = seed.stored(), pending = JSON.stringify(saved.pending);
  assert.ok(saved.pending); seed.plugin.onUnload();
  const h = harness({ saved }); h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  await h.start();
  assert.equal(h.status().held, 'unresolved_write_intent');
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial: secondSerial }, 'the detected target stays readable');
  assert.equal(JSON.stringify(h.stored().pending), pending, 'the retained intent is preserved exactly');
  assert.equal(h.posts.length, 0);
  assert.equal(h.stored().machines['s:' + secondSerial], undefined, 'the new target gets no record or command');
  h.plugin.onUnload();
});

test('a disconnected machine at startup is re-detected automatically, with no command and no Check again', async () => {
  const h = harness(); h.connection = 'disconnected';
  await h.start();
  assert.equal(h.status().held, null);
  assert.equal(h.status().startup.reason, 'no_current_machine');
  assert.equal(h.status().canRetryRead, false);
  assert.equal(h.status().target, null);
  h.connection = 'connected';
  const before = h.status();
  assert.equal((await h.recover({ action: 'retry_read', context: before.context, profileKey: before.profile?.key ?? null })).status, 409,
    'an unavailable machine is not a paused one, so there is nothing to confirm');
  await h.event('stateUpdate', {});
  await h.settle();
  assert.equal(h.status().ready, true); assert.equal(h.status().held, null);
  assert.equal(h.status().startup, null);
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
  assert.equal(h.posts.length, 0);
  h.plugin.onUnload();
});

test('a shot from another DE1 is rejected and never rebinds the target', async () => {
  const h = harness(); await h.start();
  const foreign = shot('foreign'); foreign.workflow.machine.serialNumber = secondSerial;
  h.shots.push(foreign);
  await h.store('foreign');
  assert.equal(h.status().target.serial, serial);
  assert.equal(h.posts.length, 0);
  assert.ok(h.status().decisions.some(d => d.reason === 'wrong_shot_machine' && d.shotId === 'foreign'));
  assert.equal(h.stored().machines['s:' + secondSerial], undefined);
  h.plugin.onUnload();
});

test('a mode request that observes a switch reports stale context and sends nothing', async () => {
  const h = harness(); await h.start();
  const s = h.status(), body = { mode: 'manual', value: 2, profileKey: s.profile.key, context: s.context };
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  const response = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body });
  assert.equal(response.status, 409);
  assert.equal(JSON.parse(response.body).error, 'stale_context');
  assert.equal(h.posts.length, 0);
  await h.settle();
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial: secondSerial });
  h.plugin.onUnload();
});

test('a new DE1 never inherits the previous machine Manual choice', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const posted = h.posts.length;
  assert.equal(posted, 1, 'A applies its own remembered Manual choice');
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  assert.equal((await h.mode('auto')).status, 409);
  await h.settle();
  assert.equal(h.posts.length, posted, 'the unseen DE1 receives no inherited Manual command');
  assert.deepEqual(h.stored().machines['s:' + secondSerial].bindings, {});
  assert.deepEqual(h.stored().machines['s:' + secondSerial].remembered, {});
  assert.deepEqual(h.stored().machines['s:' + secondSerial].overrides, {});
  assert.deepEqual(h.stored().machines['s:' + secondSerial].manual, {});
  assert.equal(bindingOf(h.stored().machines['s:' + serial], profile), 2, "A's own choice is untouched");
  assert.deepEqual(h.stored().machines['s:' + serial].overrides, {}, 'no title-keyed owner is invented');
  h.plugin.onUnload();
});

test('a switch uses that DE1\'s own saved record, never the previous machine\'s settings', async () => {
  const saved = { version: 2, machines: {
    ['s:' + serial]: { baseline: 1.13, expected: 1.13, highWater: -1, consumed: [], programs: {}, overrides: {}, manual: {} },
    ['s:' + secondSerial]: { baseline: 1.4, expected: 1.4, highWater: -1, consumed: [], programs: {}, overrides: {}, manual: {} },
  }, pending: null };
  const h = harness({ saved }); await h.start(); await h.settle();
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
  h.current = 1.4;                                 // DE1 B is connected with its own calibration
  h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
  const posted = h.posts.length;
  assert.equal((await h.mode('auto')).status, 409);
  await h.settle();
  assert.deepEqual(h.status().target, { model: 'DE1Pro', serial: secondSerial });
  assert.equal(h.status().ready, true); assert.equal(h.status().held, null);
  assert.equal(h.stored().machines['s:' + secondSerial].expected, 1.4, 'B keeps its own expected value');
  assert.equal(h.stored().machines['s:' + serial].expected, 1.13, 'A is untouched');
  assert.equal(h.posts.length, posted, 'the recorded state alone never sends a calibration command');
  h.plugin.onUnload();
});

// #3 follow-up: the controller must observe a new target from routine host events and from the
// panel's own read-only correlation, so an idle A -> B with an unchanged profile no longer waits
// for a mode action. Observation is throttled, never overlaps and stays on the serialized chain.
const thirdSerial = 'third-de1';
function shotAt(id, serialNumber, multiplier, second) {
  const record = shot(id, multiplier, second);
  record.workflow.machine.serialNumber = serialNumber;
  return record;
}

test('an idle switch with an unchanged profile is observed and bound without a mode action, and the new DE1 then learns', async () => {
  const clock = controlledClock();
  const h = harness({ clock, shots: [] });
  try {
    await h.start();
    assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
    const before = h.status().context, posted = h.posts.length;
    const previous = JSON.stringify(h.stored().machines['s:' + serial]);
    clock.tick(3000);
    h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
    h.current = 1.02;
    h.shots = [shotAt('b-first', secondSerial, 1.6, 4)];
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    const switched = h.status();
    assert.deepEqual(switched.target, { model: 'DE1Pro', serial: secondSerial });
    assert.equal(switched.ready, true); assert.equal(switched.held, null); assert.equal(switched.pending, null);
    assert.notEqual(switched.context, before, 'the previous context and any draft bound to it are invalidated');
    assert.equal(h.posts.length, posted, 'observing and arming the new DE1 send no calibration command');
    const record = h.stored().machines['s:' + secondSerial];
    assert.equal(record.baseline, 1.02, 'the new DE1 adopts its own live value');
    assert.equal(record.expected, 1.02);
    assert.equal(JSON.stringify(h.stored().machines['s:' + serial]), previous, 'the previous DE1 record is untouched');
    await h.store('b-first');
    await h.settle();
    assert.equal(h.posts.length, posted + 1, 'a shot stored at the new DE1 is learned and applied to it');
    assert.equal(h.posts.at(-1).flowMultiplier, Math.round(fitFlowZeroLag(h.shots[0]).multiplier * 1000) / 1000);
  } finally { h.plugin.onUnload(); }
});

test('routine state telemetry never polls calibration, including while sleeping', async () => {
  const h = harness();
  try {
    await h.start();
    const mark = h.calls.length;
    for (const state of ['idle', 'sleeping', 'sleeping', 'sleeping']) {
      h.state = state;
      h.clock.tick(3000);
      await h.event('stateUpdate', { state: { state } });
    }
    assert.deepEqual(reads(h, mark), Array.from({ length: 4 }, () => identityPaths).flat(),
      'ordinary telemetry only checks identity/inventory, never calibration or workflow');
  } finally { h.plugin.onUnload(); }
});

test('identity-only telemetry checks stay throttled and single-flight without touching calibration', async () => {
  const h = harness();
  let release;
  try {
    await h.start();
    const saved = h.stored();
    let mark = h.calls.length;
    h.clock.tick(1999);
    await h.event('stateUpdate', { state: { state: 'idle' } });
    assert.deepEqual(reads(h, mark), [], 'recent startup observations share the cooldown');
    h.clock.tick(1);
    await h.event('stateUpdate', { state: { state: 'idle' } });
    assert.deepEqual(reads(h, mark), identityPaths);
    mark = h.calls.length;
    for (let i = 0; i < 50; i++) await h.event('stateUpdate', { state: { state: 'idle' } });
    assert.deepEqual(reads(h, mark), [], 'a burst cannot bypass the two-second limit');
    h.clock.tick(2000);
    h.hook = u => {
      if (u.pathname.endsWith('/machine/info')) {
        h.hook = null; return new Promise(resolve => { release = resolve; });
      }
    };
    const checking = h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(typeof release, 'function');
    h.clock.tick(3000);
    for (let i = 0; i < 50; i++) await h.event('stateUpdate', { state: { state: 'idle' } });
    release();
    await checking;
    assert.deepEqual(reads(h, mark), identityPaths, 'even an expired cooldown cannot overlap the in-flight check');
    assert.deepEqual(h.stored(), saved); assert.equal(h.posts.length, 0);
  } finally { if (release) release(); h.plugin.onUnload(); }
});

test('ordinary telemetry cannot clear or move a live unresolved intent to another machine', async () => {
  const h = harness();
  try {
    await h.start(); h.failPost = true; await h.store();
    const saved = h.stored(), held = h.status().held, posts = h.posts.length;
    assert.ok(saved.pending);
    h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
    const mark = h.calls.length;
    for (let i = 0; i < 3; i++) {
      h.clock.tick(3000);
      await h.event('stateUpdate', { state: { state: 'idle' } });
    }
    assert.deepEqual(reads(h, mark), [], 'a safety hold is not a discovery authorization');
    assert.equal(h.status().held, held);
    assert.deepEqual(h.stored(), saved);
    assert.equal(h.posts.length, posts);
    assert.equal(h.stored().machines['s:' + secondSerial], undefined);
  } finally { h.plugin.onUnload(); }
});

test('waking checks calibration even inside the former polling cooldown and detects an outside change', async () => {
  const h = harness();
  try {
    await h.start();
    h.state = 'sleeping';
    await h.event('stateUpdate', { state: { state: 'sleeping' } });
    h.current = 1.2;
    h.state = 'idle';
    const mark = h.calls.length;
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.deepEqual(reads(h, mark), snapshotPaths);
    assert.equal(h.status().held, 'external_change_detected');
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('profile changes while sleeping defer calibration until wake, using the latest profile', async () => {
  const h = harness();
  try {
    await h.start();
    h.state = 'sleeping'; // No event: the REST state must prevent reads even if telemetry was missed.
    const mark = h.calls.length;
    await h.select(otherProgram);
    await h.select({ ...otherProgram, title: 'Latest' });
    assert.ok(!reads(h, mark).includes('/machine/calibration'));
    assert.equal(h.posts.length, 0);
    h.state = 'idle';
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.ok(reads(h, mark).includes('/machine/calibration'));
    assert.equal(h.status().profile.title, 'Latest');
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

test('pending learning waits through busy and sleeping telemetry, then applies on wake', async () => {
  const h = harness();
  try {
    await h.start();
    h.state = 'espresso';
    await h.store();
    assert.ok(h.status().pending);
    const mark = h.calls.length;
    for (const state of ['espresso', 'espresso', 'sleeping', 'sleeping', 'heating']) {
      h.state = state; h.clock.tick(3000);
      await h.event('stateUpdate', { state: { state } });
    }
    assert.deepEqual(reads(h, mark), [], 'a pending change does not turn telemetry into calibration polling');
    assert.equal(h.posts.length, 0);
    h.state = 'idle';
    await h.event('stateUpdate', { state: { state: 'idle' } });
    assert.equal(h.posts.length, 1);
    assert.equal(h.status().pending, null);
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

test('sleeping immediately before dispatch defers the command until wake', async () => {
  const h = harness();
  try {
    await h.start();
    let slept = false;
    h.ackHook = () => {
      if (!slept && h.stored().pending) { slept = true; h.state = 'sleeping'; }
    };
    await h.store();
    assert.equal(slept, true);
    assert.equal(h.posts.length, 0, 'the final state check prevents a sleeping write');
    assert.ok(h.status().pending);
    assert.equal(h.status().unresolvedIntent, null, 'the unsent durable intent is cleared');
    await h.wake();
    assert.equal(h.posts.length, 1);
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

test('unchanged workflows and malformed state events do not request calibration', async () => {
  const h = harness();
  try {
    await h.start();
    const mark = h.calls.length;
    await h.event('workflowUpdated', h.workflow);
    for (const payload of [null, {}, { state: 'idle' }, { state: {} }]) {
      h.clock.tick(3000);
      await h.event('stateUpdate', payload);
    }
    assert.deepEqual(reads(h, mark), ['/workflow', ...Array.from({ length: 4 }, () => identityPaths).flat()]);
    await h.select(otherProgram);
    assert.ok(reads(h, mark).includes('/machine/calibration'), 'a newly selected profile still checks the value');
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

test('cached panel polls perform no reads, including during a recovery hold', async () => {
  const h = harness();
  try {
    await h.start();
    const cached = () => h.plugin.__httpRequestHandler({ endpoint: 'view', method: 'GET', query: { cached: 'true' } });
    let mark = h.calls.length;
    assert.equal((await cached()).status, 200);
    assert.deepEqual(reads(h, mark), []);
    h.current = 1.2;
    await h.wake();
    assert.equal(h.status().held, 'external_change_detected');
    mark = h.calls.length;
    assert.equal((await cached()).status, 200);
    assert.deepEqual(reads(h, mark), [], 'periodic display refresh does not start a recovery review');
    await h.view();
    assert.ok(reads(h, mark).includes('/machine/calibration'), 'explicit Check again still reviews a hold');
  } finally { h.plugin.onUnload(); }
});

for (const kind of ['external_change', 'unresolved_intent']) {
  test(`sleeping recovery views defer calibration and preserve ${kind}`, async () => {
    const h = kind === 'unresolved_intent' ? (await reloadHold()).h : harness();
    try {
      if (kind === 'external_change') {
        await h.start(); h.current = 1.2; await h.wake();
      }
      const oldReview = (await h.view()).recovery;
      assert.equal(oldReview.available, true);
      const held = h.status().held, saved = h.stored(), writes = h.writes.length, posts = h.posts.length;
      h.state = 'sleeping'; // The REST state, not an event or cached UI value, must guard fresh reviews.
      let mark = h.calls.length;
      const cached = async () => JSON.parse((await h.plugin.__httpRequestHandler({
        endpoint: 'view', method: 'GET', query: { cached: 'true' }
      })).body);
      await cached();
      assert.deepEqual(reads(h, mark), [], 'cached review is still I/O-free');
      for (let i = 0; i < 3; i++) {
        const view = await h.view();
        assert.ok(!reads(h, mark).includes('/machine/calibration'), 'fresh recovery must not bypass the sleep guard');
        assert.equal(view.recovery.available, false);
        assert.equal(view.recovery.reason, 'machine_sleeping');
        assert.match(view.recoveryText, /wake.*Check again/i);
      }
      mark = h.calls.length;
      assert.equal((await cached()).recovery.available, false);
      assert.deepEqual(reads(h, mark), []);
      assert.equal(h.status().held, held);
      assert.deepEqual(h.stored(), saved, 'neither intent nor per-machine records are rewritten by a sleeping review');
      assert.equal(h.writes.length, writes); assert.equal(h.posts.length, posts);
      await h.wake();
      assert.equal(h.status().held, held, 'wake is not recovery consent');
      assert.equal((await h.recover({ ...recoveryBody(oldReview), confirmCurrent: true, action: oldReview.action })).status, 409,
        'the pre-sleep confirmation cannot be reused');
      mark = h.calls.length;
      const review = (await h.view()).recovery;
      assert.equal(review.available, true);
      assert.ok(reads(h, mark).includes('/machine/calibration'), 'explicit review reads fresh after wake');
      assert.equal(h.status().held, held);
      assert.deepEqual(h.stored(), saved);
      const body = { ...recoveryBody(review), confirmCurrent: true, action: review.action };
      assert.ok((await h.recover({ ...body, confirmCurrent: false, confirmSettled: false })).status >= 400);
      assert.equal(h.status().held, held);
      assert.equal((await h.recover(body)).status, 200);
      assert.equal(h.status().held, null);
      assert.equal(h.posts.length, posts, 'explicit recovery never resends calibration');
    } finally { h.plugin.onUnload(); }
  });
}

test('startup while sleeping waits without calibration reads and arms on wake', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  try {
    h.state = 'sleeping';
    await h.start();
    assert.equal(h.status().ready, false);
    assert.ok(!reads(h, 0).includes('/machine/calibration'));
    await timers.next();
    assert.ok(!reads(h, 0).includes('/machine/calibration'));
    h.state = 'idle';
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().held, null);
  } finally { h.plugin.onUnload(); }
});

test('wake checks are serialized and repeated idle events never schedule more checks', async () => {
  const h = harness();
  try {
    await h.start();
    let mark = h.calls.length;
    await h.wake();
    assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths], 'activation retains its no-write confirmation');
    mark = h.calls.length;
    for (let i = 0; i < 10; i++) {
      h.clock.tick(3000);
      await h.event('stateUpdate', { state: { state: 'idle' } });
    }
    assert.deepEqual(reads(h, mark), Array.from({ length: 10 }, () => identityPaths).flat(),
      'elapsed time authorizes identity checks, not calibration reads');
    let release;
    h.hook = u => { if (u.pathname.endsWith('/machine/calibration')) { h.hook = null; return new Promise(resolve => { release = resolve; }); } };
    mark = h.calls.length;
    const first = h.wake();
    await h.settle();
    assert.equal(typeof release, 'function', 'the wake check is still reading');
    await h.event('stateUpdate', { state: { state: 'idle' } });
    release();
    await first;
    assert.deepEqual(reads(h, mark), [...snapshotPaths, ...snapshotPaths], 'telemetry during the check starts no additional activation');
  } finally { h.plugin.onUnload(); }
  const acked = harness({ shots: [shot('acked', 1.45, 2)] });
  try {
    await acked.start();
    let hold = true;
    acked.holdAckWhere = () => { const holdThis = hold; hold = false; return holdThis; };
    const storing = acked.store('acked');
    await acked.waitAck();
    const mark = acked.calls.length;
    const waking = acked.wake();
    await acked.settle();
    assert.deepEqual(reads(acked, mark), [], 'wake waits behind the outstanding acknowledgement');
    acked.releaseAck();
    await storing;
    await waking;
    assert.equal(acked.status().held, null);
    assert.equal(acked.posts.length, 1, 'wake does not resend a consumed command');
  } finally { acked.plugin.onUnload(); }
});

test('a panel read of another DE1 makes the controller observe it and bind it with no command', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    const before = h.status().context, posted = h.posts.length;
    clock.tick(3000);
    h.machine = { model: 'DE1Pro', serialNumber: secondSerial };
    const model = await h.view();
    const s = h.status();
    assert.deepEqual(s.target, { model: 'DE1Pro', serial: secondSerial });
    assert.notEqual(s.context, before, 'the panel read invalidates the previous context');
    assert.deepEqual(model.target, { model: 'DE1Pro', serial: secondSerial });
    assert.equal(model.targetText, 'Detected DE1: DE1Pro · second-de1');
    assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }
});

test('repeated switches each move the context, and an old panel context can never save afterwards', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    const contexts = [h.status().context], posted = h.posts.length;
    // A -> B by machine event, B -> C and C -> A by the panel's own read: both triggers must invalidate.
    for (const [model, serialNumber, trigger] of [['DE1Pro', secondSerial, 'event'], ['DE1Plus', thirdSerial, 'view'], ['DE1Pro', serial, 'view']]) {
      clock.tick(3000);
      h.machine = { model, serialNumber };
      if (trigger === 'event') { await h.event('stateUpdate', { state: { state: 'idle' } }); await h.settle(); }
      else { const served = await h.view(); assert.equal(served.context, h.status().context, 'the served panel context follows the observation'); }
      const s = h.status();
      assert.deepEqual(s.target, { model, serial: serialNumber });
      assert.equal(s.ready, true); assert.equal(s.held, null);
      contexts.push(s.context);
    }
    assert.equal(new Set(contexts).size, contexts.length, 'every observed switch is a new context');
    const s = h.status(), body = { mode: 'manual', value: 2, profileKey: s.profile.key, context: contexts[0] };
    assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body })).status, 409,
      'returning to the original DE1 does not revive the original context');
    assert.equal(h.posts.length, posted, 'no switch sends a calibration command');
  } finally { h.plugin.onUnload(); }
});

test('a controller inventory read failure stops the skin and the served panel presenting the last machine as current', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  const surface = () => JSON.parse(h.plugin.__httpRequestHandler({ endpoint: 'skin' }).body).surfaces[0];
  try {
    await h.start();
    const fresh = await h.view();
    assert.equal(fresh.value, 1.13, 'the panel caches the machine and value its own bracket read');
    assert.match(fresh.targetText, /Detected DE1: DE1Pro · trial-de1/);
    assert.match(surface().text, /1\.130/);
    clock.tick(3000);
    // Only the inventory GET fails: the cached machine/info stays readable and unchanged, which is the stale-cache trap.
    h.response = u => u.pathname === '/api/v1/devices' ? { ok: false, status: 503, json: async () => ({}) } : null;
    const routine = h.event('stateUpdate', { state: { state: 'idle' } });
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await routine;
    const lost = h.status();
    assert.equal(lost.held, 'read_failed:/devices');
    assert.equal(lost.target, null);
    assert.equal(lost.ready, false);
    assert.equal(h.posts.length, 0);
    // skin renders the panel's cache without any I/O, so this can only be the controller's own invalidation reaching it.
    assert.equal(surface().text, 'Cal —');
    const served = await h.view();
    assert.equal(served.value, null, 'a failed inventory read is never served as a current value');
    assert.equal(served.target, null);
    assert.equal(served.targetText, 'No current DE1 detected');
    assert.equal(served.lastDetected, null, 'the controller has no bound machine left to label as last seen');
    // The controller is paused on that read failure, so the pause guidance (which is also a read-failure message and
    // asks for Check again) takes precedence over the panel's own notice; either way the value is not presented.
    assert.match(served.notice, /could not be read/i);
    assert.match(served.notice, /Check again/i);
    assert.equal(served.canSetMode, false);
  } finally { h.plugin.onUnload(); }
});

test('a transport id that changes inside one observation is discarded instead of bound', async () => {
  // The closing inventory read is the only evidence that the single connected machine that answered the first read is
  // still the one that answered the last one: an entry re-appearing under another transport id fails closed.
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    const before = h.status();
    assert.deepEqual(before.target, { model: 'DE1Pro', serial });
    let reads = 0;
    h.response = u => {
      if (u.pathname !== '/api/v1/devices') return null;
      // The opening read of the observation is answered twice (arm already used a pair), so replace the closing one.
      if (++reads === 2) return { ok: true, status: 200, json: async () => [{ name: 'DE1 machine', id: 'usb-replaced',
        type: 'machine', state: 'connected', available: true }] };
      return null;
    };
    clock.tick(3000);
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(h.status().held, 'machine_changed');
    assert.equal(h.status().target, null, 'neither transport is trusted from an uncorrelated observation');
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a routine observation that loses the host profile hash keeps the detected machine and fails closed on identity', async () => {
  // Cross-lane: automatic discovery must not turn a missing host identity into a lost machine. The connected DE1 is
  // still there, so the target stays readable and only the unsupported-host pause is reported; nothing is written.
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
    clock.tick(3000);
    h.noProfileHash = true;
    await h.wake();
    await h.settle();
    const s = h.status();
    assert.equal(s.held, 'profile_identity_unavailable');
    assert.deepEqual(s.target, { model: 'DE1Pro', serial }, 'the detected machine is not forgotten for a host limitation');
    assert.equal(s.calibrationWritesAllowed, false, 'a missing host identity still closes every write');
    assert.equal(h.posts.length, 0);
    // A host that starts reporting the hash again resumes through the existing Check again path, with no command.
    h.noProfileHash = false;
    const before = h.status();
    const result = await h.recover({ action: 'retry_read', context: before.context, profileKey: before.profile?.key ?? null });
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).calibrationCommandSent, false);
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
    assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('an observed disconnection clears readiness and the last target, and only Check again re-detects it', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    const before = h.status();
    clock.tick(3000);
    h.connection = 'disconnected';
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    const lost = h.status();
    assert.equal(lost.ready, false);
    assert.equal(lost.held, 'no_current_machine');
    assert.equal(lost.target, null, 'the last bound machine is never reported as current');
    assert.notEqual(lost.context, before.context, 'the context moves so drafts and deferred work die');
    assert.equal(lost.canRetryRead, true); assert.equal(lost.canSetMode, false);
    assert.equal(h.posts.length, 0);
    clock.tick(3000);
    await h.wake();
    await h.settle();
    assert.equal(h.status().held, 'no_current_machine', 'wake never recovers a pause implicitly');
    h.connection = 'connected';
    const result = await h.recover({ action: 'retry_read', context: lost.context, profileKey: lost.profile.key });
    assert.equal(result.status, 200);
    const back = h.status();
    assert.equal(back.ready, true); assert.equal(back.held, null);
    assert.deepEqual(back.target, { model: 'DE1Pro', serial });
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('the same serial reporting another supported model moves the context and rebinds without a write', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    const before = h.status(), posted = h.posts.length;
    clock.tick(3000);
    h.machine = { model: 'DE1Plus', serialNumber: serial };
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    const s = h.status();
    assert.deepEqual(s.target, { model: 'DE1Plus', serial }, 'a model change on the same serial is a new target identity');
    assert.notEqual(s.context, before.context);
    assert.equal(s.ready, true); assert.equal(s.held, null);
    assert.equal(h.posts.length, posted);
    const body = { mode: 'manual', value: 2, profileKey: s.profile.key, context: before.context };
    assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body })).status, 409);
  } finally { h.plugin.onUnload(); }
});

// --- Profile identity regressions (#1) -------------------------------------------------------------------------

test('same-name profiles with different content never inherit a Manual value by title', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  assert.equal(h.posts.length, 1);
  const sameName = { ...profile, steps: [{ name: 'pour', flow: 3 }] }; // same title, different content
  assert.notEqual(profileHashOf(sameName), profileHashOf(profile));
  await h.select(sameName);
  assert.equal(h.status().held, null, 'an unseen content hash is Automatic by default');
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.manualValue, null);
  assert.equal(h.current, 2); assert.equal(h.posts.length, 1, 'neither the old nor a guessed value is sent');
  assert.equal((await h.view()).identity, null, 'another content version\u2019s Manual value is not an identity review');
  const m = h.stored().machines['s:' + serial];
  assert.equal(bindingOf(m, profile), 2, 'the original content version keeps its own value');
  assert.equal(bindingOf(m, sameName), undefined, 'the new content version inherits nothing');
  assert.equal(m.identityResolved[profileHashOf(sameName)].mode, 'auto');
  // The new content version can then learn from its own shots.
  const input = retargetShot(shot('same-name', .75, 2), sameName); h.shots.push(input); await h.store('same-name');
  assert.equal(h.posts.length, 2); assert.ok(h.current < 1);
  // Returning to the original content restores its own Manual value.
  await h.select(profile);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.current, 2); assert.equal(h.posts.length, 3);
});

test('equal content shares Manual ownership across a rename, a copy and parent metadata', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const copy = { ...profile, title: 'Trial copy', parentId: 'profile:00000000000000000000', recordId: 'x' };
  assert.equal(profileHashOf(copy), profileHashOf(profile), 'host content hash ignores metadata and record ids');
  await h.select(copy);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.manualValue, 2); assert.equal(h.status().profile.hash, profileHashOf(profile));
  assert.equal(h.posts.length, 1, 'the machine already reads the same Manual value');
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: structuredClone(copy) }; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.posts.length, 0);
});

test('a parent or copied-profile hint cannot transfer a value to different content', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const child = { ...profile, steps: [{ name: 'child pour', temperature: 90 }], parentId: profileHashOf(profile) };
  await h.select(child);
  assert.equal(h.status().held, null, 'parent metadata is never inheritance authority');
  assert.equal(h.status().profile.mode, 'auto');
  assert.equal(h.posts.length, 1);
  const m = h.stored().machines['s:' + serial];
  assert.equal(bindingOf(m, child), undefined);
  assert.equal(bindingOf(m, profile), 2);
});

// Acceptance #4, equivalent serialization and import/export: the host computes the content hash, so the plugin must take
// the opaque value it is given as the whole identity. These hashes are supplied in the workflow payload and are never
// derived here; the test makes no claim about what Decaid's own hashing produces for any payload.
const OPAQUE_TRIAL = 'profile:0123456789abcdef0123';
const OPAQUE_TRIAL_EDITS = { weight: 'profile:11111111111111111111', volume: 'profile:22222222222222222222',
  countStart: 'profile:33333333333333333333' };
test('equivalent serializations and an imported copy of one host hash share one Manual value', async () => {
  const h = harness(); h.workflow = { profile: structuredClone(profile), profileHash: OPAQUE_TRIAL }; await h.start();
  assert.equal(h.status().profile.hash, OPAQUE_TRIAL);
  await h.mode('manual', 2);
  assert.equal(h.posts.length, 1);
  // The same content, serialized differently by an export/import round trip: reordered keys, explicit defaults and
  // nulls, and record/import metadata the host does not treat as content. No payload detail is hashed or normalized
  // here, so a representation the host maps to one content hash cannot become a second identity.
  for (const representation of [
    { steps: [{ name: 'pour' }], version: '1', title: 'Trial' },
    { title: 'Trial', notes: null, version: '1', author: null, steps: [{ name: 'pour' }] },
    { title: 'Trial', version: '1', steps: [{ name: 'pour' }], recordId: OPAQUE_TRIAL,
      metadataHash: 'profile:ffffffffffffffffffff', compoundHash: 'profile:eeeeeeeeeeeeeeeeeeee', parentId: null,
      importedAt: '2026-12-01T00:00:00.000Z' },
  ]) {
    h.workflow = { profile: representation, profileHash: OPAQUE_TRIAL };
    await h.event('workflowUpdated', h.workflow);
    assert.equal(h.status().held, null, JSON.stringify(representation));
    assert.equal(h.status().profile.mode, 'manual', JSON.stringify(representation));
    assert.equal(h.status().profile.manualValue, 2, JSON.stringify(representation));
    assert.equal(h.current, 2);
  }
  assert.equal(h.posts.length, 1, 'the machine already reads the shared Manual value and nothing else is sent');
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.bindings[OPAQUE_TRIAL].value, 2);
  assert.equal(Object.keys(m.bindings).length, 1, 'one content version keeps exactly one owner');
  // A restart on another representation of that hash restores the same value without a command.
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: { title: 'Trial', version: '1', steps: [{ name: 'pour' }], notes: null }, profileHash: OPAQUE_TRIAL };
  await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.posts.length, 0);
});

// Acceptance #4, profile-level target edits: weight, volume and count-start targets change the host content hash while
// the automatic key {title, version, steps} stays the same. Each new version is Automatic with nothing inherited, the
// previous version keeps its own Manual value, and no identity discovery sends a calibration command.
test('each profile-level target edit is a new host version that runs Automatic and inherits nothing', async () => {
  const base = { ...profile, targetWeight: 36 };
  const h = harness(); h.workflow = { profile: structuredClone(base), profileHash: OPAQUE_TRIAL }; await h.start();
  await h.mode('manual', 2);
  assert.equal(h.posts.length, 1); assert.equal(h.current, 2);
  const key = h.status().profile.key;
  for (const [name, hash, edited] of [
    ['target weight', OPAQUE_TRIAL_EDITS.weight, { ...base, targetWeight: 40 }],
    ['target volume', OPAQUE_TRIAL_EDITS.volume, { ...base, targetVolume: 40 }],
    ['count start', OPAQUE_TRIAL_EDITS.countStart, { ...base, countStart: 2 }],
  ]) {
    h.workflow = { profile: edited, profileHash: hash };
    await h.event('workflowUpdated', h.workflow);
    assert.equal(h.status().profile.key, key, 'these edits keep the automatic key and only change the host hash');
    assert.equal(h.status().held, null, name);
    assert.equal(h.status().profile.mode, 'auto', name);
    assert.equal(h.status().profile.manualValue, null, name);
    assert.equal(h.current, 2, name + ' sends no calibration command');
    assert.equal(h.posts.length, 1, name + ' discovery sends nothing');
    assert.ok(h.status().decisions.some(d => d.reason === 'auto_adopted_current' && d.profileHash === hash), name);
  }
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.bindings[OPAQUE_TRIAL].value, 2, 'the edited-from version keeps its own Manual value');
  for (const hash of Object.values(OPAQUE_TRIAL_EDITS)) assert.equal(m.bindings[hash], undefined, 'nothing is inherited');
  assert.deepEqual(m.programs[key], { target: 2, applied: 2 }, 'the last version starts from the live multiplier');
  // Returning to the original content version restores its own Manual value, still without a command.
  h.workflow = { profile: structuredClone(base), profileHash: OPAQUE_TRIAL };
  await h.event('workflowUpdated', h.workflow);
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().profile.manualValue, 2);
  assert.equal(h.current, 2); assert.equal(h.posts.length, 1);
});

test('a present but malformed host profile hash fails closed with actionable guidance and sends nothing', async () => {
  // Field absence is its own case below (and in test/name-fallback.test.js): only a value that is present but unusable
  // fails closed, because it is not evidence that the host lacks the capability.
  for (const bad of [null, '', 'profile:XYZ', 'PROFILE:0123456789abcdef0123', 'profile:0123', 42, true]) {
    const h = harness(); h.workflow.profileHash = bad;
    await h.start();
    assert.equal(h.status().held, 'profile_identity_unavailable', String(bad));
    assert.equal(h.status().ready, false); assert.equal(h.posts.length, 0); assert.equal(h.status().unresolvedIntent, null);
    const model = await h.view();
    assert.equal(model.identity.available, false); assert.equal(model.identity.reason, 'profile_identity_unavailable');
    assert.match(model.notice, /does not report a usable profile content hash/);
    assert.match(model.notice, /Update Decaid/);
    assert.equal(h.status().canSetMode, false);
    assert.equal((await h.mode('manual', 2)).status, 409);
    assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { binding: true, mode: 'auto', context: 'x', profileKey: 'p:x', profileHash: 'profile:00000000000000000000' } })).status, 409);
    assert.equal(h.posts.length, 0); assert.equal(h.writes.length, 0);
  }
});

test('a host that genuinely omits the field runs name compatibility instead of pausing every write', async () => {
  const h = harness(); h.noProfileHash = true;
  await h.start();
  const s = h.status();
  assert.equal(s.held, null); assert.equal(s.ready, true);
  assert.equal(s.profile.hash, null); assert.equal(s.profile.compatibility, 'name');
  assert.equal(s.profile.mode, 'auto');
  assert.equal(s.calibrationWritesAllowed, true);
  assert.equal(h.posts.length, 0); assert.equal(s.unresolvedIntent, null);
  // Nothing is invented: no synthetic hash and no Manual choice in either namespace.
  const record = h.stored().machines['s:' + serial];
  assert.deepEqual(record.bindings, {}); assert.deepEqual(record.remembered, {}); assert.deepEqual(record.overrides, {});
});

test('a synchronously refused rebinding changes nothing and pauses until a restart re-reads the stored state', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.5; await h.start();
  assert.equal(h.status().held, null, 'legacy title data never blocks Automatic by itself');
  assert.equal(h.status().profile.mode, 'auto');
  const identity = (await h.view()).identity, before = h.stored();
  assert.equal(identity.reason, 'legacy_manual_rebinding_available'); assert.equal(identity.source, 't:Trial');
  assert.equal(identity.value, 2, 'the active override is the value offered for a rebinding');
  h.failStorage = true;
  const request = { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
    profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 };
  const failed = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: request });
  assert.equal(failed.status, 503);
  assert.deepEqual(h.stored(), before, 'a refused rebinding changes nothing here');
  assert.deepEqual(h.stored().machines['s:' + serial].manual, { 't:Trial': 1.5 }, 'the remembered bytes are preserved');
  assert.equal(h.posts.length, 0);
  // host.storage returns void: a synchronous refusal is not proof that the choice stayed unsaved (the host may have
  // enqueued or stored it before throwing). Calibration therefore stays closed and no retry of this request is offered.
  assert.equal(h.status().held, 'storage_write_failed');
  assert.equal(h.status().calibrationWritesAllowed, false); assert.equal(h.status().canRetryRead, false);
  h.failStorage = false;
  const writes = h.writes.length;
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: request })).status, 409,
    'not even the same choice is rewritten over an unknown durable state');
  assert.equal(h.writes.length, writes); assert.equal(h.posts.length, 0);
  h.plugin.onUnload();
  // Only a restart can establish what the host stored. Here nothing was stored, so the offer is still available.
  const restart = harness({ saved: h.stored() }); restart.current = 1.5; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'auto');
  assert.equal(restart.posts.length, 0, 'a restart never sends the refused choice');
  const fresh = (await restart.view()).identity;
  assert.equal(fresh.reason, 'legacy_manual_rebinding_available', 'a refused write does not invent a stored choice');
  const ok = await restart.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { ...request, context: fresh.context, profileKey: fresh.profileKey, profileHash: fresh.profileHash } });
  assert.equal(ok.status, 200);
  assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.status().profile.awaitingApply, true);
  assert.equal(restart.posts.length, 0, 'a rebinding never sends a calibration command');
  const after = restart.stored().machines['s:' + serial];
  assert.deepEqual(after.overrides, { 't:Trial': 2 }, 'the active legacy entry is unchanged');
  assert.deepEqual(after.manual, { 't:Trial': 1.5 }, 'the raw remembered bytes are unchanged');
  assert.equal(after.bindings[profileHashOf(profile)].value, 2);
  assert.equal(after.bindings[profileHashOf(profile)].staged, true);
  // The separate explicit Manual action is the only path that applies the staged value, and it still keeps both maps.
  const applied = await restart.mode('manual', 2);
  assert.equal(applied.status, 200); assert.deepEqual(restart.posts, [{ flowMultiplier: 2 }]); assert.equal(restart.current, 2);
  const settled = restart.stored().machines['s:' + serial];
  assert.deepEqual(settled.overrides, { 't:Trial': 2 }); assert.deepEqual(settled.manual, { 't:Trial': 1.5 });
  const again = harness({ saved: restart.stored() }); again.current = 2; await again.start();
  assert.equal(again.status().held, null); assert.equal(again.status().profile.mode, 'manual');
  assert.equal(again.posts.length, 0);
  assert.deepEqual(again.stored().machines['s:' + serial].manual, { 't:Trial': 1.5 });
});

// The host can persist the staged choice and still lose its acknowledgement. The plugin cannot tell that apart from a
// write that never landed, so continuing Automatic would erase the operator's choice on the next write and act on a
// calibration value nobody chose. The pause is the only honest state; a restart reads whichever state was stored.
test('a rebinding whose acknowledgement is lost pauses calibration and resumes only from stored state', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ saved: legacy, clock, timers }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available');
  // The host stores the staged choice but withholds the acknowledgement, so the durable outcome is unknown.
  h.holdAckWhere = payload => !!(payload.machines['s:' + serial].legacyResolved || {})['t:Trial'];
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  await h.waitAck();
  await timers.next(); // the acknowledgement deadline expires
  const lost = await pending;
  assert.equal(lost.status, 503);
  assert.deepEqual(JSON.parse(lost.body), { error: 'storage_ack_timeout', uncertain: true });
  assert.equal(h.status().held, 'storage_ack_timeout', 'an unknown durable outcome pauses instead of failing quietly');
  assert.equal(h.status().calibrationWritesAllowed, false);
  assert.equal(h.posts.length, 0);
  const written = h.stored(), writeCount = h.writes.length;
  assert.equal(written.machines['s:' + serial].bindings[profileHashOf(profile)].staged, true,
    'the host did persist the staged choice; only the acknowledgement was lost');

  // A usable shot while the pause is the authority is skipped: no evaluation, no learning, no command, no write.
  const usable = shot('after-lost-ack', .8, 2); h.shots.push(usable); await h.store('after-lost-ack');
  assert.equal(h.posts.length, 0, 'a shot never continues Automatic over an uncertain binding');
  assert.deepEqual(h.stored(), written, 'the paused plugin writes nothing at all');
  assert.equal(h.status().shotsSkippedWhilePaused.count, 1);
  assert.ok(h.status().decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.held === 'storage_ack_timeout'));

  // The late acknowledgement cannot resume learning or sending, and neither can an ordinary repeated request.
  h.releaseAck(); await h.settle();
  assert.equal(h.status().held, 'storage_ack_timeout');
  assert.equal(h.posts.length, 0); assert.equal(h.writes.length, writeCount); assert.deepEqual(h.stored(), written);
  const retried = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  assert.equal(retried.status, 409, 'not even the same choice is rewritten over an unknown durable state');
  assert.equal(h.writes.length, writeCount); assert.deepEqual(h.stored(), written);

  // A restart reads what the host actually stored: the staged choice, Manual, unauthorized to send.
  h.plugin.onUnload();
  const restart = harness({ saved: written }); restart.current = 1.13; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.awaitingApply, true); assert.equal(restart.current, 1.13);
  assert.equal(restart.posts.length, 0, 'a restart never sends the uncertain stored choice');
  assert.deepEqual(restart.stored().machines['s:' + serial].manual, { 't:Trial': 2 });
  // The shot skipped while paused cannot replay into learning after that restart: the stored choice is Manual.
  restart.shots.push(usable); await restart.store('after-lost-ack');
  assert.equal(restart.posts.length, 0);
  assert.equal(restart.status().decisions[0].reason, 'manual_shot_ignored');
});

// host.storage returns void, so a synchronous throw is not proof that the choice stayed unsaved: a host may accept,
// enqueue or persist the write and then refuse to return. This seam persists first and throws afterwards, and the
// plugin must treat it exactly like a lost acknowledgement: closed until a restart re-reads what was stored.
test('a rebinding the host persists and then refuses pauses calibration until a restart reads the stored choice', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available'); assert.equal(h.posts.length, 0);
  h.persistThenThrow = true;
  const request = { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
    profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 };
  const failed = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: request });
  assert.equal(failed.status, 503);
  assert.deepEqual(JSON.parse(failed.body), { error: 'storage_write_failed', uncertain: true });
  assert.equal(h.status().held, 'storage_write_failed', 'a refused write with an unknown durable outcome pauses');
  assert.equal(h.status().calibrationWritesAllowed, false); assert.equal(h.status().canRetryRead, false);
  assert.equal(h.posts.length, 0);
  const persisted = h.stored(), writeCount = h.writes.length;
  assert.equal(persisted.machines['s:' + serial].bindings[profileHashOf(profile)].staged, true,
    'the seam persisted the staged choice before throwing');
  assert.equal(persisted.machines['s:' + serial].legacyResolved['t:Trial'].mode, 'manual');

  // A usable shot while the pause is the authority is skipped: no evaluation, no learning, no command, no write.
  const usable = shot('after-sync-throw', .8, 2); h.shots.push(usable); await h.store('after-sync-throw');
  assert.equal(h.posts.length, 0, 'a shot never continues Automatic over an uncertain binding');
  assert.deepEqual(h.stored(), persisted, 'the paused plugin writes nothing at all');
  assert.equal(h.status().shotsSkippedWhilePaused.count, 1);
  assert.ok(h.status().decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.held === 'storage_write_failed'));

  // A late acknowledgement for the persisted write resumes nothing, and neither does repeating the request.
  await h.event('storageWrite', { writeToken: persisted.writeToken }); await h.settle();
  assert.equal(h.status().held, 'storage_write_failed');
  assert.equal(h.posts.length, 0); assert.equal(h.writes.length, writeCount); assert.deepEqual(h.stored(), persisted);
  h.persistThenThrow = false;
  const retried = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: request });
  assert.equal(retried.status, 409, 'not even the same choice is rewritten over an unknown durable state');
  assert.equal(h.writes.length, writeCount); assert.deepEqual(h.stored(), persisted);

  // A restart reads what the host actually stored: the staged choice, Manual, unauthorized to send.
  h.plugin.onUnload();
  const restart = harness({ saved: persisted }); restart.current = 1.13; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.awaitingApply, true); assert.equal(restart.current, 1.13);
  assert.equal(restart.posts.length, 0, 'a restart never sends the uncertain stored choice');
  assert.deepEqual(restart.stored().machines['s:' + serial].manual, { 't:Trial': 1.5 });
  restart.shots.push(usable); await restart.store('after-sync-throw');
  assert.equal(restart.posts.length, 0, 'the skipped shot cannot replay into learning');
  assert.equal(restart.status().decisions[0].reason, 'manual_shot_ignored');
});

// The confirming read is the only other failure of that write. It pauses too, but because the write was acknowledged,
// the plugin already holds exactly what was stored: a later read retry resumes from that record, never from stale memory.
test('a confirming read failure after an acknowledged rebinding pauses, and a read retry resumes only from the stored choice', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ saved: legacy, clock, timers }); h.current = 2; await h.start();
  const identity = (await h.view()).identity;
  const staged = () => h.stored().machines['s:' + serial].bindings[profileHashOf(profile)];
  // The host acknowledges the write, then its workflow read fails for every attempt of the confirming observation.
  h.response = u => staged() && u.pathname.endsWith('/workflow') ? { ok: false, status: 503, json: async () => ({}) } : null;
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 10 && timers.size; i++) await timers.next();
  const result = await pending;
  assert.equal(result.status, 503); assert.deepEqual(JSON.parse(result.body), { error: 'read_failed:/workflow', uncertain: true });
  assert.equal(h.status().held, 'read_failed:/workflow'); assert.equal(h.status().calibrationWritesAllowed, false);
  assert.equal(h.posts.length, 0); assert.equal(staged().staged, true, 'the acknowledged staged choice is the only record');
  // Check again may re-read, but it saves that acknowledged record rather than any earlier memory.
  h.response = null;
  const s = h.status();
  const resumed = await h.recover({ action: 'retry_read', context: s.context, profileKey: s.profile.key });
  assert.equal(resumed.status, 200); assert.equal(h.status().held, null);
  assert.equal(h.posts.length, 0); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.awaitingApply, true); assert.equal(staged().value, 2);
  const restart = harness({ saved: h.stored() }); restart.current = 2; await restart.start();
  assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.posts.length, 0);
});

// A write whose durable outcome is unknown is the strongest pause the plugin has: the host may have stored the staged
// choice and then refused, or stored it and lost the acknowledgement, and neither fact can be established from inside
// this process. No later observation may replace that pause with a weaker, retryable reason: the retry it offers would
// save this process's stale memory over the possibly persisted choice and let Auto learn from shots nobody authorized.
// Every row below drives one host seam to that unknown outcome and then one weaker reason, with the host healthy again
// so a demoted pause really could write and send. The prefix markers are only ever the message of a failing assertion.
async function legacyOnlyRecord() {
  const seed = harness(); await seed.start();
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  return saved;
}

async function uncertainStagedChoice(kind) {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ saved: await legacyOnlyRecord(), clock, timers }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available');
  const body = () => ({ binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
    profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 });
  let lost;
  if (kind === 'persistThenThrow') {
    h.persistThenThrow = true;
    lost = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: body() });
    h.persistThenThrow = false; // every later write would land, so a demoted pause would really persist and send
  } else {
    h.holdAckWhere = payload => !!(payload.machines['s:' + serial].legacyResolved || {})['t:Trial'];
    const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: body() });
    await h.waitAck();
    await timers.next(); // the acknowledgement deadline expires
    lost = await pending;
    h.holdAckWhere = null;
  }
  assert.equal(lost.status, 503);
  assert.deepEqual(JSON.parse(lost.body), { error: kind === 'persistThenThrow' ? 'storage_write_failed' : 'storage_ack_timeout',
    uncertain: true });
  const written = h.stored();
  assert.equal(written.machines['s:' + serial].bindings[profileHashOf(profile)].staged, true,
    'the host did persist the staged choice; only its acknowledgement is missing');
  return { h, timers, written, writes: h.writes.length, posted: h.posts.length };
}

// Runs the fake clock until the plugin has no queued work left, so an exhausted read really exhausts its retries.
async function drainTimers(timers, rounds = 12) {
  for (let round = 0; round < rounds; round++) {
    await new Promise(resolve => setImmediate(resolve));
    if (!timers.size) return;
    await timers.next();
  }
}

for (const [kind, hold] of [['persistThenThrow', 'storage_write_failed'], ['lostAck', 'storage_ack_timeout']]) {
  for (const weaker of ['a missing profile hash', 'an exhausted workflow read']) {
    test(`an unknown storage outcome is never demoted to ${weaker} (${kind})`, async () => {
      const { h, timers, written, writes, posted } = await uncertainStagedChoice(kind);
      assert.equal(h.status().held, hold);
      // The host is healthy again: from here on only the pause itself stands in the way of a write.
      if (weaker === 'a missing profile hash') { h.noProfileHash = true; await h.event('workflowUpdated'); h.noProfileHash = false; }
      else {
        h.response = u => u.pathname.endsWith('/workflow') ? { ok: false, status: 503, json: async () => ({}) } : null;
        const observed = h.event('workflowUpdated');
        await drainTimers(timers);
        await observed;
        h.response = null;
      }
      assert.equal(h.status().held, hold, 'STORAGE_AUTHORITY_HELD: a weaker reason replaced the storage pause');
      assert.equal(h.status().canRetryRead, false, 'STORAGE_AUTHORITY_NO_RETRY: the storage pause offered a read retry');
      const s = h.status(), identity = (await h.view()).identity || {};
      assert.ok((await h.recover({ action: 'retry_read', context: s.context, profileKey: s.profile.key })).status >= 400,
        'STORAGE_AUTHORITY_RETRY_READ: a read retry resumed over an unknown durable outcome');
      assert.ok((await h.recover({ action: 'accept_current', confirmCurrent: true, value: 2, context: s.context,
        profileKey: s.profile.key })).status >= 400, 'STORAGE_AUTHORITY_ACCEPT_CURRENT: acceptance resumed over it');
      assert.ok((await h.mode('manual', 2)).status >= 400, 'STORAGE_AUTHORITY_MODE: a mode request was accepted over it');
      assert.ok((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: { binding: true, mode: 'manual',
        source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash,
        value: 2 } })).status >= 400, 'STORAGE_AUTHORITY_REBIND: the uncertain choice was rewritten over itself');
      assert.equal(h.writes.length, writes); assert.deepEqual(h.stored(), written); assert.equal(h.posts.length, posted);
      // A profile switch, a machine change and every event the plugin listens to leave the pause exactly where it was.
      await h.select(otherProgram);
      assert.equal(h.status().held, hold, 'STORAGE_AUTHORITY_SWITCH: a profile switch demoted the storage pause');
      await h.select(profile);
      h.machine.serialNumber = 'another-de1';
      await h.event('workflowUpdated'); await h.event('stateUpdate', {}); await h.event('storageRead', { key: 'calibration-v2' });
      assert.equal(h.status().held, hold, 'STORAGE_AUTHORITY_SWITCH: a machine change demoted the storage pause');
      h.machine.serialNumber = serial;
      // A fitted shot after the host is healthy again is skipped, never learned from, applied or persisted.
      const fitted = shot('after-uncertain', 1.6, 3); // 12:00:03Z: after readiness, excluded only by the pause
      h.shots.push(fitted); await h.store('after-uncertain');
      assert.equal(h.posts.length, posted, 'STORAGE_AUTHORITY_SHOT: a shot resumed over an unknown durable outcome');
      assert.equal(h.writes.length, writes); assert.deepEqual(h.stored(), written);
      assert.equal(h.status().shotsSkippedWhilePaused.count, 1);
      // A late acknowledgement of the uncertain write resumes nothing either.
      if (kind === 'lostAck') h.releaseAck();
      else await h.event('storageWrite', { writeToken: written.writeToken });
      await h.settle();
      assert.equal(h.status().held, hold, 'STORAGE_AUTHORITY_LATE_ACK: a late acknowledgement resumed the pause');
      assert.equal(h.writes.length, writes); assert.deepEqual(h.stored(), written); assert.equal(h.posts.length, posted);
      // Only a restart establishes what the host stored: the staged choice, Manual, unauthorized to send.
      h.plugin.onUnload();
      const restart = harness({ saved: written }); restart.current = 1.13; await restart.start();
      assert.equal(restart.status().held, null);
      assert.equal(restart.status().profile.mode, 'manual');
      assert.equal(restart.status().profile.awaitingApply, true);
      assert.equal(restart.posts.length, 0, 'STORAGE_AUTHORITY_RESTART: a restart sent the uncertain stored choice');
      restart.shots.push(structuredClone(fitted)); await restart.store('after-uncertain');
      assert.equal(restart.posts.length, 0, 'STORAGE_AUTHORITY_RESTART: the skipped shot replayed into learning');
      assert.equal(restart.status().decisions[0].reason, 'manual_shot_ignored');
    });
  }
}

// The control for the shot above: with nothing uncertain, that same fitted shot is learned from and applied once, so a
// zero-command assertion in the rows above is never vacuous.
test('the fitted shot used above is learned from and applied once when nothing is uncertain', async () => {
  const h = harness(); await h.start();
  const fitted = shot('after-uncertain', 1.6, 3); // 12:00:03Z: genuinely after readiness
  h.shots.push(fitted); await h.store('after-uncertain');
  assert.equal(h.posts.length, 1, 'STORAGE_AUTHORITY_CONTROL: the fitted shot must really write when nothing is uncertain');
  assert.equal(h.posts[0].flowMultiplier, Math.round(fitFlowZeroLag(fitted).multiplier * 1000) / 1000);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().held, null);
});

test('an explicit Automatic rebinding of a legacy source is storage-only, starts from the live value and is never recalled', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial], key = seed.status().profile.key;
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  record.programs[key] = { target: 0.5, applied: 0.5 }; // a stale automatic record for this content key
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  assert.equal(identity.value, 2); assert.equal(h.posts.length, 0);
  const result = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'auto', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash } });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { saved: true, resolved: true, profile: 'Trial', profileHash: profileHashOf(profile),
    mode: 'auto', value: null, calibrationCommandSent: false });
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'auto');
  assert.equal(h.status().profile.manualValue, null); assert.equal(h.status().profile.rememberedManual, null);
  assert.equal(h.current, 1.13); assert.equal(h.posts.length, 0);
  const m = h.stored().machines['s:' + serial];
  assert.deepEqual(m.overrides, { 't:Trial': 2 }, 'the legacy source is preserved');
  assert.deepEqual(m.manual, { 't:Trial': 1.5 }, 'the raw remembered bytes are preserved');
  assert.equal(m.legacyResolved['t:Trial'].mode, 'auto');
  assert.equal(m.bindings[profileHashOf(profile)], undefined, 'Automatic never becomes Manual');
  assert.deepEqual(m.programs[key], { target: 1.13, applied: 1.13 }, 'Automatic starts from the current multiplier');
  assert.equal(m.expected, 1.13);
  // A later workflow event and a restart must not recall the stale automatic target or the old legacy value.
  await h.select(otherProgram); await h.select(profile);
  assert.equal(h.posts.length, 0); assert.equal(h.current, 1.13);
  const restart = harness({ saved: h.stored() }); restart.current = 1.13; await restart.start();
  await restart.select(otherProgram); await restart.select(profile);
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'auto');
  assert.equal(restart.posts.length, 0); assert.equal(restart.current, 1.13);
});

test('a content edit without an automatic-key change still invalidates an in-flight pending write', async () => {
  const h = harness(); await h.start();
  // Same title/version/steps, different profile content: the automatic key is unchanged, the host hash is not.
  const edited = { ...profile, temperature: 92 };
  assert.equal(h.status().profile.key, (await (async () => {
    const probe = harness(); await probe.start(); probe.workflow = { profile: structuredClone(edited) };
    await probe.event('workflowUpdated'); const key = probe.status().profile.key; probe.plugin.onUnload(); return key;
  })()));
  let changed = false;
  h.hook = (u, init) => {
    if (!changed && u.pathname.endsWith('/calibration') && init.method === 'POST') {
      changed = true; h.workflow = { profile: structuredClone(edited) };
    }
  };
  const result = await h.mode('manual', 2);
  assert.equal(result.status, 503, JSON.stringify(result.body));
  assert.equal(h.posts.length, 1, 'exactly the accepted command is sent once');
  assert.equal(h.status().held, 'write_verification_failed');
  assert.ok(h.status().verificationFailure.reasons.includes('content_changed'), JSON.stringify(h.status().verificationFailure));
  assert.equal(h.status().unresolvedIntent.hash, profileHashOf(profile));
  const writes = h.posts.length; await h.store();
  assert.equal(h.posts.length, writes, 'the content change is never written over automatically');
});

test('a content hash change with the same automatic key still moves the served context', async () => {
  // Combined identity/target boundary: a temperature edit keeps {title, version, steps} and therefore the automatic key
  // and the machine, so only the host content hash can tell the panel and any deferred work that its context is dead.
  const h = harness(); await h.start();
  const before = h.status();
  assert.equal(before.profile.hash, profileHashOf(profile));
  h.workflow = { profile: { ...profile, temperature: 92 } };
  await h.event('workflowUpdated', h.workflow);
  const after = h.status();
  assert.equal(after.profile.key, before.profile.key, 'the automatic key is unchanged by the edit');
  assert.equal(after.profile.hash, profileHashOf({ ...profile, temperature: 92 }));
  assert.notEqual(after.context, before.context, 'the stale panel context is invalidated by the content version alone');
  const stale = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { mode: 'manual', value: 2, profileKey: before.profile.key, context: before.context } });
  assert.equal(stale.status, 409); assert.equal(JSON.parse(stale.body).error, 'stale_context');
  assert.equal(h.posts.length, 0); assert.equal(h.status().held, null, 'a content edit is a different version, not a fault');
});

test('a content version change inside a planned write is never dispatched with the stale reading', async () => {
  // The second observation of a manual activation is where the plan is confirmed. A content edit that lands there keeps
  // the automatic key, the machine and the value, so only the host content hash can stop the staged command.
  const h = harness(); await h.start();
  const edited = { ...profile, temperature: 92 };
  let states = 0;
  h.hook = u => { if (u.pathname.endsWith('/machine/state') && ++states === 2) h.workflow = { profile: structuredClone(edited) }; };
  const result = await h.mode('manual', 2);
  h.hook = null;
  assert.equal(JSON.parse(result.body).calibrationCommandSent, undefined, 'a saved mode never claims to have written calibration');
  assert.equal(h.posts.length, 0, 'the planned command is never sent for content that changed under it');
  assert.ok(h.status().decisions.some(d => d.reason === 'stale_context'), JSON.stringify(h.status().decisions.map(d => d.reason)));
  assert.equal(h.stored().pending, null, 'no durable intent is left behind by the abandoned plan');
});

test('one DE1 never shares a Manual value with another machine, even for equal content', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const saved = h.stored();
  const other = harness({ saved }); other.machine.serialNumber = 'other-de1';
  other.plugin.onLoad({ Enabled: true, ExpectedSerial: 'other-de1' });
  await other.plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: saved } });
  assert.equal(other.status().profile.mode, 'auto');
  assert.equal(other.status().profile.manualValue, null);
  assert.equal(other.posts.length, 0);
  const machines = other.stored().machines;
  assert.equal(bindingOf(machines['s:' + serial], profile), 2, 'the first machine keeps its own value');
  assert.equal(bindingOf(machines['s:other-de1'], profile), undefined, 'the second machine has no Manual value');
  assert.equal(machines['s:other-de1'].expected, 1.13);
});

test('per-shot dose and grind context never creates, transfers or clears Manual ownership', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const hash = profileHashOf(profile), posts = h.posts.length;
  h.workflow.context = { targetDoseWeight: 15, grinderSetting: 'fine' };
  await h.event('workflowUpdated', h.workflow);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.hash, hash); assert.equal(h.status().profile.manualValue, 2);
  assert.equal(bindingOf(h.stored().machines['s:' + serial], profile), 2);
  assert.equal(h.posts.length, posts);
});

test('a bound legacy value is stored staged without a command and applied only by the later explicit Manual action', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  const bound = JSON.parse((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } })).body);
  assert.equal(bound.resolved, true); assert.equal(bound.calibrationCommandSent, false);
  assert.equal(h.current, 1.13); assert.equal(h.posts.length, 0, 'migration/binding never applies the stored value');
  const record0 = h.stored().machines['s:' + serial];
  assert.equal(record0.bindings[profileHashOf(profile)].staged, true, 'the rebinding is staged, not an application');
  assert.deepEqual(record0.overrides, { 't:Trial': 2 });
  assert.deepEqual(record0.manual, { 't:Trial': 2 }, 'the legacy source keeps its bytes');
  // A restart reads the staged choice as Manual but must not send it.
  h.plugin.onUnload();
  const restart = harness({ saved: h.stored() }); restart.current = 1.13; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.awaitingApply, true); assert.equal(restart.posts.length, 0);
  await restart.select({ ...profile, title: 'Trial renamed' });
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.posts.length, 0, 'a profile event never applies a staged value');
  const applied = await restart.mode('manual', 2);
  assert.equal(applied.status, 200);
  assert.deepEqual(restart.posts, [{ flowMultiplier: 2 }], 'the separate explicit Manual action is the guarded application');
  assert.equal(restart.current, 2);
});

test('a live host upgrade from name compatibility to the host hash resumes Automatic without applying the legacy source', async () => {
  // Clean state: an old host that omits the field now runs in name-based compatibility mode instead of pausing.
  const clean = harness(); clean.noProfileHash = true; await clean.start();
  assert.equal(clean.status().held, null, 'an omitted host field is no longer an identity pause');
  assert.equal(clean.status().ready, true);
  assert.equal(clean.status().profile.compatibility, 'name');
  assert.equal(clean.status().canRetryRead, false, 'there is no identity pause to retry');
  clean.noProfileHash = false;
  await clean.event('workflowUpdated', clean.workflow);
  assert.equal(clean.status().held, null); assert.equal(clean.status().ready, true);
  assert.equal(clean.status().profile.hash, profileHashOf(profile)); assert.equal(clean.posts.length, 0);
  assert.equal(clean.status().profile.compatibility, null);

  // Legacy title data: the upgrade resumes Automatic, and the old entries stay stored but inactive.
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const upgraded = harness({ saved: legacy }); upgraded.current = 1.13; upgraded.noProfileHash = true; await upgraded.start();
  // In compatibility mode the active override is the local Manual choice for this exact name, and it is recalled.
  assert.equal(upgraded.status().held, null);
  assert.equal(upgraded.status().profile.mode, 'manual');
  assert.equal(upgraded.status().profile.manualValue, 2);
  assert.deepEqual(upgraded.posts, [{ flowMultiplier: 2 }], 'the name choice is applied once on the old host');
  const posted = upgraded.posts.length;
  upgraded.noProfileHash = false;
  await upgraded.event('workflowUpdated', upgraded.workflow);
  assert.equal(upgraded.status().held, null, 'legacy title data never blocks Automatic by itself');
  assert.equal(upgraded.status().profile.mode, 'auto', 'the host hash does not promote the name choice');
  assert.equal(upgraded.status().profile.manualValue, null);
  assert.equal(upgraded.posts.length, posted, 'the upgrade sends no calibration command');
  const saved = upgraded.stored().machines['s:' + serial];
  assert.deepEqual(saved.overrides, { 't:Trial': 2 }); assert.deepEqual(saved.manual, { 't:Trial': 1.5 });
  assert.equal(saved.bindings[profileHashOf(profile)], undefined, 'a host upgrade never applies or promotes a legacy value');
  // The optional staged rebinding is the only explicit way to move that named value to this content version.
  const identity = (await upgraded.view()).identity;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available'); assert.equal(identity.source, 't:Trial');
  assert.equal((await upgraded.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: { binding: true, mode: 'manual',
    source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } })).status, 200);
  assert.equal(upgraded.stored().machines['s:' + serial].bindings[profileHashOf(profile)].staged, true);
  assert.equal(upgraded.posts.length, posted, 'the rebinding sends no calibration command');
});

test('a historical shot without a host hash cannot teach or overwrite the profile that is Manual now', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const posted = h.posts.length;
  const historical = shot('historical-no-hash', .7, 2);
  historical.workflow.machine.flowCalibration = 2;
  delete historical.workflow.profileHash;
  h.shots.push(historical);
  await h.store('historical-no-hash');
  assert.equal(h.posts.length, posted, 'an unidentifiable shot never writes for a Manual profile');
  assert.ok(h.stored().machines['s:' + serial].consumed.includes('historical-no-hash'));
  assert.ok(h.status().decisions.some(d => d.reason === 'manual_shot_ignored' && d.profileHash === null));
  assert.equal(h.current, 2);
});

test('a historical shot without a host hash still teaches an Automatic profile, as before the field existed', async () => {
  const h = harness(); await h.start();
  const historical = shot('historical-auto', .7, 2);
  delete historical.workflow.profileHash;
  h.shots.push(historical);
  await h.store('historical-auto');
  assert.equal(h.posts.length, 1, 'automatic learning keeps its existing {title,version,steps} behavior');
  assert.ok(h.current < 1, 'the learned value came from the shot, not from stale Manual ownership');
});

test('a storage-only identity binding is never applied by a restart or a profile event, only by the explicit Manual action', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  const bound = JSON.parse((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } })).body);
  assert.equal(bound.resolved, true); assert.equal(bound.calibrationCommandSent, false);
  assert.equal(h.current, 1.13); assert.equal(h.posts.length, 0, 'the identity choice never sends a command');
  assert.equal(h.stored().machines['s:' + serial].bindings[profileHashOf(profile)].staged, true,
    'the saved choice is staged, not an application authorization');
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().profile.awaitingApply, true);
  h.plugin.onUnload();

  // A restart reads the staged choice as Manual but must not send it.
  const restart = harness({ saved: h.stored() }); restart.current = 1.13; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.awaitingApply, true);
  assert.equal(restart.current, 1.13); assert.equal(restart.posts.length, 0, 'a restart never applies a storage-only choice');
  // A same-hash rename and repeated workflow events keep it Manual without sending anything either.
  const renamed = { ...profile, title: 'Trial renamed', notes: 'metadata only' };
  assert.equal(profileHashOf(renamed), profileHashOf(profile));
  await restart.select(renamed);
  await restart.event('workflowUpdated', restart.workflow);
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.manualValue, 2); assert.equal(restart.status().profile.awaitingApply, true);
  assert.equal(restart.posts.length, 0, 'profile events never apply a staged value');
  // The separate explicit Manual action is the guarded application, and only it sends the value.
  const applied = await restart.mode('manual', 2);
  assert.equal(applied.status, 200); assert.deepEqual(restart.posts, [{ flowMultiplier: 2 }]);
  assert.equal(restart.current, 2); assert.equal(restart.status().profile.awaitingApply, false);
  assert.equal(restart.stored().machines['s:' + serial].bindings[profileHashOf(profile)].staged, false);
});

test('a content change inside a rebinding acknowledgement is reconciled to the version the host reports now', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.5; await h.start();
  const identity = (await h.view()).identity;
  const next = { ...profile, steps: [{ name: 'changed' }] };
  // The host moves to another content version inside the acknowledgement window without a workflow event.
  h.ackHook = () => { h.ackHook = null; h.workflow = { profile: structuredClone(next) }; };
  const result = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  assert.equal(result.status, 409, result.body);
  assert.deepEqual(JSON.parse(result.body), { error: 'stale_context' });
  assert.equal(h.posts.length, 0);
  // The active profile is the content version the host reports now, so its hash and context are the ones a panel can use.
  const s = h.status();
  assert.equal(s.profile.hash, profileHashOf(next));
  assert.equal(s.profile.mode, 'auto'); assert.equal(s.held, null);
  assert.equal((await h.view()).identity, null);
  const durable = h.stored().machines['s:' + serial];
  assert.equal(durable.bindings[profileHashOf(profile)].staged, true, 'the acknowledged rebinding keeps its bytes');
  assert.equal(durable.legacyResolved['t:Trial'].hash, profileHashOf(profile));
  // The freshly reported context is usable: an explicit Automatic start for the new version is accepted and sends nothing.
  const started = await h.mode('auto');
  assert.equal(started.status, 200, started.body);
  assert.equal(JSON.parse(started.body).calibrationCommandSent, false);
  assert.equal(h.posts.length, 0);
});

test('a rebinding is not confirmed when a workflow event moves the profile during its acknowledgement', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 2; await h.start();
  const identity = (await h.view()).identity;
  h.holdAckAt = h.storageAttempts + 1;
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  await h.waitAck();
  const other = { ...profile, title: 'Other program', version: '2', steps: [{ name: 'other pour' }] };
  const switched = h.select(other); // a workflow event moves on while the storage acknowledgement is in flight
  h.releaseAck();
  const result = await pending;
  await switched;
  assert.equal(result.status, 409, result.body);
  assert.deepEqual(JSON.parse(result.body), { error: 'stale_context' });
  assert.equal(h.posts.length, 0);
  // The acknowledged rebinding stays durable, but a request reviewed for another content version never claims success.
  assert.ok(h.stored().machines['s:' + serial].legacyResolved['t:Trial']);
  const s = h.status();
  assert.equal(s.held, null); assert.equal(s.profile.hash, profileHashOf(other));
  assert.equal(s.profile.mode, 'auto');
  assert.ok(s.decisions.some(d => d.reason === 'profile_identity_not_confirmed' && d.calibrationCommandSent === false));
  // Returning to the reviewed content version finds the staged choice and still sends nothing until Manual is chosen.
  await h.select(profile);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'manual');
  assert.equal(h.status().profile.awaitingApply, true); assert.equal(h.posts.length, 0);
});

test('a rebinding never overwrites a newer pause that arrived inside its acknowledgement window', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 2; await h.start();
  const identity = (await h.view()).identity;
  h.holdAckAt = h.storageAttempts + 1;
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  await h.waitAck();
  // The host stops reporting the content hash: a newer, stronger pause becomes the authority in that window.
  h.noProfileHash = true;
  const switched = h.event('workflowUpdated', h.workflow);
  h.releaseAck();
  const result = await pending;
  await switched;
  assert.ok(result.status >= 400, result.body);
  assert.equal(h.status().held, 'profile_identity_unavailable', 'the newer pause is never cleared by the older request');
  assert.equal(h.status().profile.hash, null);
  assert.equal(h.posts.length, 0);
});

// Admission only sees the pause and the durable intent of the moment it ran; the serialized chain can hand the request
// a predecessor that has since failed a storage write or retained a command intent. host.storage returns void, so that
// failed write leaves the stored record unknown and this process's memory is no longer a safe base for a choice.
test('a rebinding queued behind a failed shot write is refused instead of saving over an unknown store', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity, before = h.stored(), writes = h.writes.length;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available');
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), gate = new Promise(resolve => { entered = resolve; });
  h.hook = async u => {
    if (u.pathname === '/api/v1/shots' && u.searchParams.has('ids')) { h.hook = null; entered(); await waiting; }
  };
  const inspecting = h.store();
  await gate;
  const body = { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
    profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 };
  const binding = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body });
  h.failStorageAt = h.storageAttempts + 1; // the inspection's own evaluation write is refused
  release();
  await inspecting;
  const refused = await binding;
  assert.equal(refused.status, 409, refused.body);
  assert.deepEqual(JSON.parse(refused.body), { error: 'identity_unavailable' }, 'no success is reported over an unknown store');
  assert.equal(h.status().held, 'storage_write_failed');
  assert.equal(h.writes.length, writes, 'the refused rebinding writes nothing at all');
  assert.deepEqual(h.stored(), before, 'the stored record is left exactly as the failed write left it');
  assert.equal(h.posts.length, 0);
  assert.deepEqual(h.stored().machines['s:' + serial].overrides, { 't:Trial': 2 });
  assert.deepEqual(h.stored().machines['s:' + serial].manual, { 't:Trial': 1.5 });
  // The reviewed context is not reused over the pause: only a restart re-reads what the host actually stored.
  h.failStorageAt = null;
  const repeated = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body });
  assert.equal(repeated.status, 409); assert.equal(h.writes.length, writes); assert.equal(h.posts.length, 0);
  assert.deepEqual(h.stored(), before);
});

// The same window with a predecessor that reached its own command: the intent is retained and nobody knows whether the
// machine applied it, so a storage-only choice must not be saved over that record or claim success.
test('a rebinding queued behind a shot with an unknown command outcome is refused and changes nothing', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity, hash = profileHashOf(profile);
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), gate = new Promise(resolve => { entered = resolve; });
  h.hook = async u => {
    if (u.pathname === '/api/v1/shots' && u.searchParams.has('ids')) { h.hook = null; entered(); await waiting; }
  };
  const inspecting = h.store();
  await gate;
  const binding = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  let sent = null;
  h.hook = (u, init) => { if (init.method === 'POST') sent = { stored: h.stored(), writes: h.writes.length }; };
  h.failPost = true; // the command goes out and its outcome is never known
  release();
  await inspecting;
  const refused = await binding;
  assert.ok(sent, 'the inspection really reached its own command');
  assert.equal(h.posts.length, 1, 'no command beyond the inspection\u2019s own ambiguous one');
  assert.equal(refused.status, 409, refused.body);
  assert.deepEqual(JSON.parse(refused.body), { error: 'identity_unavailable' }, 'no success is reported while an intent is retained');
  assert.equal(h.writes.length, sent.writes, 'the refused rebinding writes nothing at all');
  assert.deepEqual(h.stored(), sent.stored, 'the retained intent and its audit are left exactly as written');
  const durable = h.stored();
  assert.equal(durable.pending.kind, 'learning'); assert.equal(durable.pending.shotId, 'new');
  assert.equal(durable.machines['s:' + serial].bindings[hash], undefined, 'no Manual choice is invented for this version');
  assert.equal(durable.machines['s:' + serial].legacyResolved['t:Trial'], undefined);
  assert.deepEqual(durable.machines['s:' + serial].overrides, { 't:Trial': 2 });
  assert.deepEqual(durable.machines['s:' + serial].manual, { 't:Trial': 1.5 });
  assert.equal(h.status().unresolvedIntent.command, durable.pending.command);
  assert.equal(h.status().calibrationWritesAllowed, false);
  assert.equal(h.status().decisions.some(d => d.reason === 'profile_identity_resolved'), false);
});

// The control for the two rows above: the same request, queued behind a shot that settles normally, is still confirmed
// with the reviewed context, so neither the guard nor the review is merely refusing every queued request.
test('a rebinding queued behind a successful shot is still confirmed with the reviewed context', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 1.5 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 1.13; await h.start();
  const identity = (await h.view()).identity;
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; }), gate = new Promise(resolve => { entered = resolve; });
  h.hook = async u => {
    if (u.pathname === '/api/v1/shots' && u.searchParams.has('ids')) { h.hook = null; entered(); await waiting; }
  };
  const inspecting = h.store();
  await gate;
  const binding = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 } });
  release();
  await inspecting;
  const result = await binding;
  assert.equal(result.status, 200, result.body);
  const outcome = JSON.parse(result.body);
  assert.deepEqual(outcome, { saved: true, resolved: true, profile: 'Trial', profileHash: profileHashOf(profile),
    mode: 'manual', value: 2, calibrationCommandSent: false });
  assert.equal(h.posts.length, 1, 'only the predecessor shot sent one command');
  assert.equal(h.status().held, null);
  assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().profile.awaitingApply, true);
  const m = h.stored().machines['s:' + serial];
  assert.equal(m.bindings[profileHashOf(profile)].value, 2); assert.equal(m.bindings[profileHashOf(profile)].staged, true);
  assert.equal(m.legacyResolved['t:Trial'].mode, 'manual');
  assert.deepEqual(m.overrides, { 't:Trial': 2 }); assert.deepEqual(m.manual, { 't:Trial': 1.5 });
});

test('a rebinding is not confirmed when the machine value changes inside its acknowledgement window', async () => {
  const seed = harness(); await seed.start();
  const legacy = seed.stored(), record = legacy.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved: legacy }); h.current = 2; await h.start();
  const identity = (await h.view()).identity;
  h.holdAckAt = h.storageAttempts + 1;
  const request = { binding: true, mode: 'manual', source: 't:Trial', context: identity.context,
    profileKey: identity.profileKey, profileHash: identity.profileHash, value: 2 };
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: request });
  await h.waitAck();
  h.current = 1.5; // the machine reading moves in the same window
  h.releaseAck();
  const result = await pending;
  assert.equal(result.status, 409, result.body);
  assert.equal(h.status().profile.awaitingApply, true, 'the acknowledged staged choice is kept');
  assert.equal(h.posts.length, 0);
  // The resolved source is no longer an open review, and the existing external-change guard still owns the difference
  // between the staged 2.000 and the machine: nothing is applied without an explicit, checked action.
  assert.equal((await h.view()).identity, null);
  assert.equal((await h.mode('manual', 2)).status, 503);
  assert.equal(h.status().held, 'external_change_detected'); assert.equal(h.posts.length, 0);
  // A restart reads the machine afresh: the staged choice is Manual and awaiting the explicit action, which applies it.
  const restart = harness({ saved: h.stored() }); restart.current = 1.5; await restart.start();
  assert.equal(restart.status().held, null); assert.equal(restart.status().profile.mode, 'manual');
  assert.equal(restart.status().profile.awaitingApply, true); assert.equal(restart.posts.length, 0);
  const applied = await restart.mode('manual', 2);
  assert.equal(applied.status, 200, applied.body);
  assert.deepEqual(restart.posts, [{ flowMultiplier: 2 }]); assert.equal(restart.current, 2);
});

test('another content version\u2019s Manual values are never offered by title as a transfer', async () => {
  const v2 = { ...profile, version: '2', steps: [{ name: 'v2 pour' }] };
  const v3 = { ...profile, version: '3', steps: [{ name: 'v3 pour' }] };
  const seed = harness(); await seed.start();
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.bindings = {
    [profileHashOf(v2)]: { value: 2, title: 'Trial', at: '2026-11-26T12:00:00.000Z' },
    [profileHashOf(v3)]: { value: 1.5, title: 'Trial', at: '2026-11-26T12:00:00.000Z' },
  };
  record.remembered = structuredClone(record.bindings);
  record.legacyResolved = {}; record.identityResolved = {};
  seed.plugin.onUnload();

  const h = harness({ saved }); h.current = 1.13; await h.start();
  assert.equal(h.status().held, null);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.manualValue, null);
  assert.equal((await h.view()).identity, null, 'title equality is not an association');
  assert.equal(h.posts.length, 0);
  // A new shot on this content version teaches Automatic; the other versions keep their own values exactly.
  const input = retargetShot(shot('new-version', .8, 2), profile); h.shots.push(input); await h.store('new-version');
  assert.equal(h.posts.length, 1);
  const after = h.stored().machines['s:' + serial];
  assert.equal(after.bindings[profileHashOf(v2)].value, 2); assert.equal(after.bindings[profileHashOf(v3)].value, 1.5);
  assert.equal(after.bindings[profileHashOf(profile)], undefined);
  // A binding without a named legacy source is refused: only an explicit per-source rebinding is ever accepted.
  const s = h.status();
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'manual', context: s.context, profileKey: s.profile.key, profileHash: s.profile.hash, value: 2 } })).status, 409);
});

test('a Manual content version stays Manual, a different unseen version is Automatic live and after a restart', async () => {
  const h = harness(); await h.start(); await h.mode('manual', 2);
  const other = { ...profile, steps: [{ name: 'different pour', flow: 3 }] };
  assert.notEqual(profileHashOf(other), profileHashOf(profile));
  await h.select(other);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().held, null);
  assert.equal(h.current, 2); assert.equal(h.posts.length, 1, 'an unseen version is adopted without a command');
  // A restart on the Automatic version keeps it Automatic; the old version's Manual value stays stored but inactive.
  const restart = harness({ saved: h.stored() }); restart.current = 2;
  restart.workflow = { profile: structuredClone(other) }; await restart.start();
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.status().profile.manualValue, null);
  assert.equal(restart.status().held, null); assert.equal(restart.posts.length, 0);
  assert.equal(bindingOf(restart.stored().machines['s:' + serial], profile), 2);
  assert.equal(bindingOf(restart.stored().machines['s:' + serial], other), undefined);
  // Returning to the Manual version restores its own value, still without a command because the machine matches.
  await restart.select(profile);
  assert.equal(restart.status().profile.mode, 'manual'); assert.equal(restart.status().profile.manualValue, 2);
  assert.equal(restart.current, 2); assert.equal(restart.posts.length, 0);
  assert.equal(restart.status().held, null);
});

test('a known Automatic content version keeps its automatic records and learns from new shots', async () => {
  const h = harness(); await h.start();
  const key = h.status().profile.key;
  await h.store();
  const learned = h.current; assert.ok(Math.abs(learned - 1.45) < .001);
  assert.equal(h.status().held, null); assert.equal(h.status().profile.mode, 'auto');
  const second = shot('second', 1.7, 2); second.timestamp = new Date(Date.now() + 60000).toISOString();
  h.shots.push(second); await h.store('second');
  assert.equal(h.posts.length, 2, 'known Automatic still learns and applies');
  assert.notEqual(h.current, learned);
  const record = h.stored().machines['s:' + serial];
  assert.equal(record.identityResolved[profileHashOf(profile)].mode, 'auto');
  assert.equal(typeof record.programs[key].applied, 'number');
  const restart = harness({ saved: h.stored() }); restart.current = h.current; await restart.start();
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.posts.length, 0);
});

// A title-only rename keeps the host content hash but not the automatic {title, version, steps} key, so a known
// Automatic version can have no record under the key the host reports now. Automatic has nothing to recall there: it
// adopts the live value for that key, never the machine baseline or another key's record, and sends no command.
test('a metadata rename of a known Automatic version adopts the live value instead of recalling the baseline', async () => {
  const h = harness(); await h.start();
  await h.store(); // learns 1.450 under the original {title, version, steps} key
  const learned = h.current, key = h.status().profile.key, hash = profileHashOf(profile);
  assert.ok(Math.abs(learned - 1.45) < .001);
  const stored = h.stored().machines['s:' + serial];
  assert.equal(stored.identityResolved[hash].mode, 'auto');
  const original = structuredClone(stored.programs[key]);
  assert.equal(original.applied, learned);
  const posted = h.posts.length;
  const renamed = { ...profile, title: 'Trial renamed', notes: 'metadata only' };
  assert.equal(profileHashOf(renamed), hash);
  await h.select(renamed);
  assert.equal(h.status().held, null);
  assert.equal(h.status().profile.mode, 'auto'); assert.equal(h.status().profile.hash, hash);
  assert.equal(h.posts.length, posted, 'a known Automatic version with no record under its new key sends nothing');
  assert.equal(h.current, learned, 'the machine keeps its live value instead of recalling the baseline');
  const renamedKey = h.status().profile.key;
  assert.notEqual(renamedKey, key);
  const adopted = h.stored().machines['s:' + serial];
  assert.deepEqual(adopted.programs[renamedKey], { target: learned, applied: learned }, 'the new key starts from the live value');
  assert.deepEqual(adopted.programs[key], original, 'the older key\u2019s record keeps its bytes');
  assert.equal(adopted.expected, learned);
  assert.equal(adopted.identityResolved[hash].mode, 'auto');
  assert.equal(adopted.bindings[hash], undefined, 'Automatic never becomes Manual');
  // A genuinely new shot then teaches the renamed key exactly like any other known Automatic version.
  const input = retargetShot(shot('renamed-shot', .75, 2), renamed); h.shots.push(input); await h.store('renamed-shot');
  assert.equal(h.posts.length, posted + 1);
  const taught = h.stored().machines['s:' + serial];
  assert.equal(taught.programs[renamedKey].target, fitFlowZeroLag(input).multiplier);
  assert.equal(taught.programs[renamedKey].applied, Math.round(fitFlowZeroLag(input).multiplier * 1000) / 1000);
  assert.deepEqual(taught.programs[key], original, 'the original record is never touched by the new key\u2019s learning');
  // An equal-hash copy (an import under a new title) is the same case: zero commands and the live value kept.
  const current = h.current;
  h.plugin.onUnload();
  const restart = harness({ saved: h.stored() }); restart.current = current;
  restart.workflow = { profile: structuredClone(renamed) }; await restart.start();
  await restart.select({ ...profile, title: 'Trial copy', author: 'importer', parentId: 'imported-copy' });
  assert.equal(restart.posts.length, 0, 'an equal-hash copy sends no calibration command');
  assert.equal(restart.current, current); assert.equal(restart.status().held, null);
  assert.equal(restart.status().profile.mode, 'auto');
});

// A rename seen for the first time across a restart is the same rename: the known hash is not a licence to recall the
// machine baseline later, when the operator leaves and returns to the renamed version.
test('a known Automatic version renamed before a restart never later recalls the baseline', async () => {
  const h = harness(); await h.start(); await h.store();
  const learned = h.current, key = h.status().profile.key, hash = profileHashOf(profile);
  assert.ok(Math.abs(learned - 1.45) < .001);
  const original = structuredClone(h.stored().machines['s:' + serial].programs[key]);
  h.plugin.onUnload();
  const renamed = { ...profile, title: 'Trial renamed', notes: 'metadata only' };
  const restart = harness({ saved: h.stored() }); restart.current = learned;
  restart.workflow = { profile: structuredClone(renamed) }; await restart.start();
  assert.equal(restart.status().held, null);
  assert.equal(restart.status().profile.mode, 'auto'); assert.equal(restart.status().profile.hash, hash);
  assert.equal(restart.posts.length, 0, 'the rename seen at startup sends nothing');
  const renamedKey = restart.status().profile.key;
  assert.notEqual(renamedKey, key);
  assert.equal(restart.stored().machines['s:' + serial].programs[renamedKey], undefined,
    'a restart does not invent a record for the new key');
  await restart.select(otherProgram);
  await restart.select(renamed);
  assert.equal(restart.posts.length, 0, 'returning to the renamed version sends no baseline command');
  assert.equal(restart.current, learned); assert.equal(restart.status().held, null);
  const adopted = restart.stored().machines['s:' + serial];
  assert.deepEqual(adopted.programs[renamedKey], { target: learned, applied: learned });
  assert.deepEqual(adopted.programs[key], original, 'the original key\u2019s record keeps its bytes');
});

test('with the master setting off no profile or shot path writes or sends a command', async () => {
  const h = harness(); h.current = 1.5;
  h.plugin.onLoad({ Enabled: false, ExpectedSerial: serial });
  await h.plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: null } });
  assert.equal(h.status().enabled, false);
  await h.select({ ...profile, steps: [{ name: 'changed' }] });
  assert.equal((await h.mode('manual', 2)).status, 409);
  assert.equal((await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'auto', source: 't:Trial', context: 'x', profileKey: 'p:x', profileHash: 'profile:00000000000000000000' } })).status, 409);
  await h.store();
  assert.equal(h.posts.length, 0); assert.equal(h.writes.length, 0);
  assert.equal(h.status().ready, false); assert.equal(h.status().profile, null);
});

test('a shot reported while paused is excluded by a storage-only rebinding and never replays after a restart', async () => {
  const seed = harness(); await seed.start();
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  ['bindings', 'remembered', 'legacyResolved', 'identityResolved'].forEach(name => delete record[name]);
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  seed.plugin.onUnload();
  const h = harness({ saved }); h.current = 1.13; await h.start();
  // An unrelated pause owns the machine while shots keep arriving; the optional legacy review is still offered.
  h.current = 1.5;
  await h.select(otherProgram);
  assert.equal(h.status().held, 'external_change_detected');
  await h.select(profile);
  assert.equal(h.status().held, 'external_change_detected');
  const identity = (await h.view()).identity;
  assert.equal(identity.reason, 'legacy_manual_rebinding_available');
  const late = lateShot('late', 1.6, profile); h.shots.push(late);
  const posted = h.posts.length;
  await h.store('late');
  assert.ok(h.status().decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.shotId === 'late'));
  assert.equal(h.posts.length, posted);
  // A skip that arrives inside the rebinding's own acknowledgement window must be written before success is reported.
  h.holdAckAt = h.storageAttempts + 1;
  const pending = h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
    body: { binding: true, mode: 'auto', source: 't:Trial', context: identity.context,
      profileKey: identity.profileKey, profileHash: identity.profileHash } });
  await h.waitAck();
  h.shots.push(lateShot('late2', 1.7, profile, 120000));
  h.ackHook = () => { h.ackHook = null; h.store('late2'); };
  h.releaseAck();
  const result = await pending;
  assert.equal(result.status, 200, result.body);
  const acknowledged = h.acked().machines['s:' + serial];
  assert.ok(acknowledged.consumed.includes('late'), 'the reported skip is part of the pause-ending write');
  assert.ok(acknowledged.consumed.includes('late2'), 'a skip observed in that window is durable before success');
  assert.equal(h.posts.length, posted);
  assert.equal(h.status().held, 'external_change_detected', 'a storage-only choice never clears an unrelated pause');
  // A restart from the acknowledged state never learns either replay, and the exclusion is not a blanket reject-all.
  const restart = harness({ saved: h.acked(), shots: h.shots });
  restart.history = [{ timestamp: '2026-11-26T12:00:00.000000' }];
  restart.current = 1.5; restart.workflow = { profile: structuredClone(profile) };
  await restart.start();
  assert.equal(restart.status().held, null);
  await restart.store('late'); await restart.store('late2');
  assert.equal(restart.posts.length, 0);
  assert.equal(restart.status().decisions.some(d => d.reason === 'new_target'), false);
  const fresh = lateShot('fresh', 1.9, profile, 180000); restart.shots.push(fresh);
  await restart.store('fresh');
  assert.ok(restart.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'fresh'),
    'a genuinely new shot still teaches after the acknowledgement');
});

test('a prepared reload is bound to the exact content hash, not only the automatic key', async () => {
  const { saved, filter } = await preparedReload('auto');
  assert.equal(saved.lastRecovery.profileHash, profileHashOf(filter));
  assert.equal(saved.lastRecovery.previousIntent.hash, undefined, 'the original intent is never rewritten');
  // Same title/version/steps, different temperature: the automatic key is unchanged and the host hash is not.
  const edited = { ...filter, temperature: 92 };
  assert.notEqual(profileHashOf(edited), profileHashOf(filter));
  const h = harness({ saved }); h.current = 1; h.workflow = { profile: structuredClone(edited) }; await h.start();
  assert.equal(h.status().held, 'unresolved_write_intent');
  const review = (await h.view()).recovery;
  assert.equal(review.available, false, 'the prepared attempt belongs to another content version');
  assert.equal(review.reason, 'prepared_profile_mismatch');
  const writes = h.writes.length;
  const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
  assert.equal(response.status, 409); assert.notEqual(JSON.parse(response.body).saved, true);
  assert.equal(h.writes.length, writes); assert.equal(h.posts.length, 0);
  assert.deepEqual(h.stored(), saved, 'the prepared attempt is left exactly as it was');
  // A prepared attempt written before this field existed keeps the compatibility it was prepared under.
  const legacy = structuredClone(saved);
  delete legacy.lastRecovery.profileHash;
  const retry = harness({ saved: legacy }); retry.current = 1; retry.workflow = { profile: structuredClone(filter) };
  await retry.start();
  const legacyReview = (await retry.view()).recovery;
  assert.equal(legacyReview.available, true);
  assert.equal((await retry.recover({ ...recoveryBody(legacyReview), action: 'reload_current' })).status, 200);
  assert.equal(retry.posts.length, 0);
});

// A retained intent records the exact content version it was authorized for. A profile-level target edit keeps the
// automatic key {title, version, steps} and only changes the host content hash, so that hash is the only evidence that
// the content the intent was prepared against is no longer the active one. The action-omitted (matching-only) shape is
// the old authority and must not finish an intent under another version: only the explicit reload may accept it.
const HASHED_INTENT = { original: 'profile:44444444444444444444', edited: 'profile:55555555555555555555' };

async function hashBoundHold(options = {}) {
  const base = { ...profile, targetWeight: 36 }, edited = { ...base, targetWeight: 40 };
  const seed = harness();
  seed.current = 2;
  seed.workflow = { profile: structuredClone(base), profileHash: HASHED_INTENT.original };
  await seed.start();
  const key = seed.status().profile.key;
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[key] = { target: 2, applied: 2 };
  saved.pending = { serial, model: 'DE1Pro', key, hash: HASHED_INTENT.original, shotId: null, expected: 2, command: 2, kind: 'learning' };
  seed.plugin.onUnload();
  const h = harness({ ...options, saved });
  h.current = 2;
  h.noProfileHash = !!options.omittedHash;
  h.workflow = options.omittedHash ? { profile: structuredClone(edited) }
    : { profile: structuredClone(options.sameHash ? base : edited), profileHash: options.sameHash ? HASHED_INTENT.original : HASHED_INTENT.edited };
  await h.start();
  return { h, key };
}

test('a matching-only recovery cannot accept another content version that shares the automatic key', async () => {
  const { h, key } = await hashBoundHold();
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const model = await h.view(), review = model.recovery;
    assert.equal(model.profile.key, key, 'a profile-level target edit keeps the automatic key');
    assert.equal(model.profile.hash, HASHED_INTENT.edited, 'the host content hash is not the intent\'s');
    assert.equal(review.available, true, 'the pause stays reviewable on the active version');
    assert.equal(review.profileChanged, true);
    assert.equal(review.action, 'reload_current');
    assert.equal(review.value, 2, 'the read-back equals the paused command');
    const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
    const legacy = await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true });
    assert.equal(legacy.status, 409, 'MATCHING_ONLY_RECOVERY_HONORS_INTENT_HASH: the action-omitted request is refused');
    const answer = JSON.parse(legacy.body);
    assert.equal(answer.error, 'recovery_context_changed');
    assert.notEqual(answer.saved, true);
    assert.deepEqual(h.stored(), before, 'the retained intent, its records and its maps are unchanged');
    assert.equal(h.stored().pending.hash, HASHED_INTENT.original);
    assert.equal(h.stored().lastRecovery, undefined, 'no audit is written for the wrong version');
    assert.deepEqual(h.stored().machines['s:' + serial].bindings, {}, 'no Manual choice is created from the mismatch');
    assert.equal(h.writes.length, writes, 'nothing is durably rewritten');
    assert.equal(h.posts.length, posted, 'no recovery calibration POSTs');
    assert.equal(h.current, 2);
    assert.equal(h.status().held, 'unresolved_write_intent');
    assert.equal(h.status().unresolvedIntent.hash, HASHED_INTENT.original);
  } finally { h.plugin.onUnload(); }
});

test('a retained hashed intent is not finished by an old host that genuinely omits the profile hash', async () => {
  const { h, key } = await hashBoundHold({ omittedHash: true });
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const model = await h.view(), review = model.recovery;
    assert.equal(model.profile.key, key);
    assert.equal(model.profile.hash, null, 'a host that omits the field reports no hash in this session');
    assert.equal(model.profile.compatibility, 'name');
    assert.equal(review.available, true, 'the pause is still reviewable');
    assert.equal(review.value, 2);
    const before = h.stored(), writes = h.writes.length, posted = h.posts.length;
    const legacy = await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true });
    assert.equal(legacy.status, 409, 'MATCHING_ONLY_RECOVERY_HONORS_INTENT_HASH: no hash is not the intent\'s hash');
    assert.equal(JSON.parse(legacy.body).error, 'recovery_context_changed');
    assert.deepEqual(h.stored(), before, 'the retained intent and the name namespace are unchanged');
    assert.equal(h.stored().pending.hash, HASHED_INTENT.original);
    assert.equal(h.stored().lastRecovery, undefined);
    assert.equal(h.stored().machines['s:' + serial].overrides['t:Trial'], undefined, 'no name Manual choice is written');
    assert.equal(h.writes.length, writes);
    assert.equal(h.posts.length, posted, 'no recovery calibration POSTs');
    assert.equal(h.status().held, 'unresolved_write_intent');
  } finally { h.plugin.onUnload(); }
});

// Positive control: the same matching-only shape still finishes the version the intent was prepared on.
test('a matching-only recovery still finishes its own exact content version without a calibration command', async () => {
  const { h } = await hashBoundHold({ sameHash: true });
  try {
    const model = await h.view(), review = model.recovery;
    assert.equal(model.profile.hash, HASHED_INTENT.original);
    assert.equal(review.available, true);
    assert.equal(review.profileChanged, false);
    assert.equal(review.value, 2);
    const posted = h.posts.length;
    const response = await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true });
    assert.equal(response.status, 200, response.body);
    const answer = JSON.parse(response.body);
    assert.equal(answer.saved, true); assert.equal(answer.mode, 'manual'); assert.equal(answer.value, 2);
    assert.equal(answer.calibrationCommandSent, false);
    assert.equal(h.posts.length, posted, 'no recovery calibration POSTs');
    assert.equal(h.current, 2);
    assert.equal(h.status().held, null);
    assert.equal(h.stored().pending, null);
    assert.equal(h.stored().machines['s:' + serial].bindings[HASHED_INTENT.original].value, 2);
    assert.equal(h.stored().machines['s:' + serial].bindings[HASHED_INTENT.edited], undefined);
    assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_manual');
  } finally { h.plugin.onUnload(); }
});

// The explicit path is preserved: a reviewed reload accepts the version that is active now, with its own provenance.
test('the explicit reload still accepts the edited content version with its own audit and no command', async () => {
  const { h, key } = await hashBoundHold();
  try {
    const review = (await h.view()).recovery;
    const posted = h.posts.length;
    const response = await h.recover({ ...recoveryBody(review), action: 'reload_current' });
    assert.equal(response.status, 200, response.body);
    const answer = JSON.parse(response.body);
    assert.equal(answer.saved, true); assert.equal(answer.calibrationCommandSent, false); assert.equal(answer.mode, 'auto');
    assert.equal(h.posts.length, posted, 'ZERO_RECOVERY_POSTS: the reload never resends the paused command');
    assert.equal(h.current, 2);
    assert.equal(h.status().held, null); assert.equal(h.status().unresolvedIntent, null);
    const m = h.stored().machines['s:' + serial], audit = h.stored().lastRecovery;
    assert.equal(audit.authority, 'operator_confirmed_reload_current');
    assert.equal(audit.status, 'completed');
    assert.equal(audit.profileHash, HASHED_INTENT.edited, 'the audit names the version it actually reviewed');
    assert.equal(audit.previousIntent.hash, HASHED_INTENT.original, 'the paused intent keeps its own version');
    assert.equal(audit.previousIntent.key, key);
    assert.equal(audit.previousIntent.command, 2);
    assert.deepEqual(m.programs[key], { target: 2, applied: 2 });
    assert.deepEqual(m.bindings, {}, 'an Automatic reload creates no Manual choice');
    assert.equal(m.identityResolved[HASHED_INTENT.edited].mode, 'auto');
  } finally { h.plugin.onUnload(); }
});

// Deliberate legacy recovery: an intent that never recorded a hash keeps its matching-only authority.
test('a genuinely legacy hashless intent still recovers by matching its own profile and command', async () => {
  const seed = harness();
  seed.current = 2;
  seed.noProfileHash = true;
  await seed.start();
  const key = seed.status().profile.key;
  const saved = seed.stored(), record = saved.machines['s:' + serial];
  record.programs[key] = { target: 2, applied: 2 };
  saved.pending = { serial, key, shotId: null, expected: 2, command: 2, kind: 'manual' };
  seed.plugin.onUnload();
  const h = harness({ saved });
  h.current = 2;
  h.noProfileHash = true;
  await h.start();
  try {
    assert.equal(h.status().held, 'unresolved_write_intent');
    const model = await h.view(), review = model.recovery;
    assert.equal(model.profile.hash, null, 'an old host reports no content hash');
    assert.equal(review.available, true);
    const response = await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true });
    assert.equal(response.status, 200, 'a hashless intent is not a hash mismatch: ' + response.body);
    assert.equal(JSON.parse(response.body).mode, 'manual');
    assert.equal(h.posts.length, 0, 'no recovery calibration POSTs');
    assert.equal(h.stored().machines['s:' + serial].overrides['t:Trial'], 2);
    assert.equal(h.stored().lastRecovery.authority, 'operator_confirmed_manual');
    assert.deepEqual(h.stored().machines['s:' + serial].bindings, {}, 'a name-mode recovery writes no hash choice');
  } finally { h.plugin.onUnload(); }
});

// Malformed intent validation is unchanged: a hash that is present but unusable is unreadable saved state, never a
// legacy hashless intent that the new comparison could be tricked into accepting.
test('a malformed intent hash is still invalid saved state and never a hashless legacy intent', async () => {
  const { h: seed } = await hashBoundHold({ sameHash: true });
  seed.plugin.onUnload();
  const saved = seed.stored();
  saved.pending.hash = 'profile:XYZ';
  const corrupt = structuredClone(saved);
  const h = harness({ saved });
  h.current = 2;
  h.workflow = { profile: structuredClone(profile), profileHash: HASHED_INTENT.original };
  await h.start();
  try {
    assert.equal(h.status().held, 'invalid_saved_state');
    assert.equal(h.status().ready, false);
    assert.equal((await h.view()).recovery, null, 'no review is offered for unreadable state');
    const response = await h.recover({ context: 'stale', profileKey: saved.pending.key, value: 2, confirmSettled: true });
    assert.equal(response.status, 409);
    assert.equal(JSON.parse(response.body).error, 'recovery_unavailable');
    assert.equal(h.writes.length, 0); assert.equal(h.posts.length, 0);
    assert.deepEqual(h.stored(), corrupt, 'the unreadable record is retained exactly as stored');
  } finally { h.plugin.onUnload(); }
});
