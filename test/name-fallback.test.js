// Legacy-host name compatibility. A Decaid build that predates the additive top-level `workflow.profileHash` genuinely
// omits the field, so the plugin keeps working with the old exact-title identity instead of pausing every write. These
// cases run against the real compiled bundle and pin the accepted policy: field absence only, hash preferred whenever
// the host reports one, names and hashes stored in separate namespaces, and every existing guard still fail closed.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { buildPlugin } = require('../tools/build-plugin');

const payload = buildPlugin();
const profile = { title: 'Trial', version: '1', steps: [{ name: 'pour' }] };
const serial = 'trial-de1';
const otherSerial = 'second-de1';
// Test-only stand-in for Decaid's host-computed content hash. The plugin never computes this value itself.
const HOST_HASH = 'profile:0123456789abcdef0123';

function shot(id = 'new', multiplier = 1.45, second = 1) {
  return { id, timestamp: `2026-11-26T12:00:${String(second).padStart(2, '0')}.000001`,
    workflow: { profile: structuredClone(profile),
      machine: { model: 'DE1Pro', serialNumber: serial, provenanceStatus: 'captured', flowCalibration: 1.13 } },
    measurements: Array.from({ length: 41 }, (_, i) => {
      const t = i / 4;
      return { machine: { timestamp: t, state: { state: 'espresso' }, profileFrame: 0, pressure: 6, flow: 2 * 1.13 },
        scale: { timestamp: t, weight: 10 + 2 * multiplier * t, weightFlow: 2 * multiplier } };
    }) };
}

// A clock for the two-second observation cooldown; the plugin's only time source is Date.now().
function controlledClock(start = Date.parse('2026-11-26T12:00:00.000Z')) {
  const clock = { now: start, tick(ms) { clock.now += ms; return clock.now; } };
  class Clock extends Date {
    constructor(...args) { if (args.length) super(...args); else super(clock.now); }
    static now() { return clock.now; }
  }
  clock.Date = Clock;
  return clock;
}

// The workflow the host answers with is exactly what a test set: no hash is added anywhere, so "field absent" stays an
// absence an older host can really produce. `HOST_HASH` is used verbatim when a case wants a hash-capable host.
//
// Every instance runs on an explicit frozen clock on the fixture timeline, so the readiness fence and the retry windows
// are deterministic: fixture shots are genuinely after readiness, nothing drifts with real elapsed time, and a test
// that needs time to pass ticks `h.clock` itself. A restart or an upgrade in the same test passes the same clock, so
// time never rewinds between instances.
function harness(options = {}) {
  const calls = [], writes = [], posts = [];
  let plugin, stored = options.saved, acknowledged = options.saved;
  const clock = options.clock || controlledClock();
  const h = { current: 1.13, state: 'idle', workflow: { profile: structuredClone(profile) },
    machine: { model: 'DE1Pro', serialNumber: serial }, connection: 'connected', shots: options.shots || [shot()],
    history: [{ timestamp: '2026-11-26T12:00:00.000000' }], clock, calls, writes, posts,
    failStorage: false, failStorageAt: null, persistThenThrow: false, storageAttempts: 0,
    holdAckWhere: null, heldAck: null, ackHook: null, hook: null, response: null,
    status: () => JSON.parse(plugin.__httpRequestHandler({ endpoint: 'status' }).body),
    stored: () => structuredClone(stored),
    acked: () => structuredClone(acknowledged),
    async mode(mode, value, extra = {}) {
      const s = h.status();
      return await plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
        body: { mode, value, profileKey: s.profile?.key, context: s.context, ...extra } });
    },
    async start(settings = { Enabled: true }) {
      plugin.onLoad(settings);
      await plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: stored } });
    },
    async event(name, payload) { await plugin.onEvent({ name, payload }); },
    async view() { return JSON.parse((await plugin.__httpRequestHandler({ endpoint: 'view', method: 'GET' })).body); },
    async recover(body) { return await plugin.__httpRequestHandler({ endpoint: 'recover', method: 'POST', body }); },
    async select(next) { h.workflow = { ...h.workflow, profile: structuredClone(next) }; await h.event('workflowUpdated', h.workflow); },
    async store(id = 'new') { await h.event('shotStored', { id }); },
    releaseAck() { const ack = h.heldAck; h.heldAck = null; if (ack) ack(); },
    async waitAck() {
      for (let i = 0; i < 500 && !h.heldAck; i++) await new Promise(resolve => setImmediate(resolve));
      assert.ok(h.heldAck, 'the storage acknowledgement was never held');
    },
    async settle(ticks = 60) { for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve)); },
  };
  const host = { log() {}, storage(command) {
    assert.equal(command.namespace, 'auto-flow-cal.reaplugin');
    assert.equal(command.key, 'calibration-v2');
    calls.push({ storage: command.type });
    if (command.type !== 'write') return; // The real host returns void.
    h.storageAttempts++;
    if (h.failStorage || h.storageAttempts === h.failStorageAt) throw new Error('disk failure');
    stored = structuredClone(command.data); writes.push(stored);
    if (h.persistThenThrow) throw new Error('disk failure after persist');
    const answer = structuredClone(stored), fire = () => {
      acknowledged = structuredClone(answer);
      plugin.onEvent({ name: 'storageWrite', payload: structuredClone(answer) });
      // Runs after the acknowledgement and before the request continues, so a real-world change can land in that window.
      if (h.ackHook) h.ackHook();
    };
    if (h.holdAckWhere && h.holdAckWhere(answer)) h.heldAck = () => queueMicrotask(fire);
    else queueMicrotask(fire);
  } };
  // `source` allows a single mutated copy of the same bundle (used by the cutoff-discrimination proof below); every
  // ordinary test runs the real compiled bundle.
  plugin = vm.runInNewContext((options.source || payload.plugin) + '\ncreatePlugin', {
    Date: clock.Date,
    setTimeout: (fn, delay) => setTimeout(fn, delay), clearTimeout,
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method });
      const u = new URL(url);
      if (h.hook) await h.hook(u, init, h);
      if (h.response) { const answer = await h.response(u, init, h); if (answer) return answer; }
      let body;
      if (u.pathname === '/api/v1/machine/info') body = h.machine;
      else if (u.pathname === '/api/v1/devices') body = [{ name: 'DE1 machine', id: 'usb-' + h.machine.serialNumber,
        type: 'machine', state: h.connection, available: h.connection !== 'disconnected' }];
      else if (u.pathname === '/api/v1/workflow') body = structuredClone(h.workflow);
      else if (u.pathname === '/api/v1/machine/state') body = { state: { state: h.state } };
      else if (u.pathname === '/api/v1/machine/calibration') {
        if (init.method === 'POST') {
          posts.push(JSON.parse(init.body));
          assert.ok(h.stored().pending, 'a durably acknowledged intent must precede the POST');
          h.current = JSON.parse(init.body).flowMultiplier;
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

const nameOverride = (storage, machine = serial) =>
  ((storage.machines['s:' + machine] || {}).overrides || {})['t:Trial'];
const nameRemembered = (storage, machine = serial) =>
  ((storage.machines['s:' + machine] || {}).manual || {})['t:Trial'];
const machineRecord = (storage, machine = serial) => storage.machines['s:' + machine] || {};

// A real hash-capable session supplies a valid stored record; the fallback cases then edit the namespaces they test.
async function seedRecord() {
  const seed = harness();
  seed.workflow.profileHash = HOST_HASH;
  await seed.start();
  const saved = seed.stored(), key = seed.status().profile.key;
  seed.plugin.onUnload();
  return { saved, key };
}

test('a host that omits the profile hash starts Automatic in name-based compatibility mode and sends nothing', async () => {
  const h = harness();
  try {
    await h.start();
    const s = h.status();
    assert.equal(s.held, null, 'an omitted host field is not an identity pause');
    assert.equal(s.ready, true);
    assert.equal(s.profile.mode, 'auto', 'a content version without a Manual choice is Automatic by default');
    assert.equal(s.profile.hash, null, 'no hash is invented for a host that does not report one');
    assert.equal(s.profile.compatibility, 'name', 'status names the compatibility mode');
    assert.equal(s.identity, null, 'there is nothing to resolve without a host hash');
    assert.equal(s.canSetMode, true);
    const model = await h.view();
    assert.match(model.notice, /Name-based compatibility mode/);
    assert.equal(model.identity, null);
    assert.equal(model.canSetMode, true);
    assert.equal(h.posts.length, 0);
    const record = machineRecord(h.stored());
    assert.deepEqual(record.bindings, {}); assert.deepEqual(record.remembered, {});
    assert.deepEqual(record.identityResolved, {}, 'name compatibility never writes the hash namespace');
    assert.equal(record.overrides['t:Trial'], undefined, 'Automatic by default saves no Manual choice');
  } finally { h.plugin.onUnload(); }
});

test('a Manual choice in name compatibility is stored in the name namespace and recalled after a restart', async () => {
  const h = harness();
  try {
    await h.start();
    const saved = await h.mode('manual', 2);
    assert.equal(saved.status, 200, saved.body);
    assert.deepEqual(h.posts, [{ flowMultiplier: 2 }], 'an explicit Manual choice still applies through the guarded path');
    assert.equal(h.current, 2);
    let storage = h.stored();
    assert.equal(nameOverride(storage), 2, 'the active legacy override is the latest saved choice');
    assert.equal(nameRemembered(storage), 2, 'the remembered legacy value follows it');
    assert.deepEqual(machineRecord(storage).bindings, {}, 'the hash namespace stays untouched');
    assert.deepEqual(machineRecord(storage).remembered, {});

    h.plugin.onUnload();
    const restart = harness({ saved: h.acked() });
    restart.current = 2;
    await restart.start();
    const s = restart.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.mode, 'manual', 'the active name choice survives a restart');
    assert.equal(s.profile.manualValue, 2);
    assert.equal(s.profile.compatibility, 'name');
    assert.equal(restart.posts.length, 0, 'a restart recalls a value the machine already matches without a command');
    storage = restart.stored();
    assert.equal(nameOverride(storage), 2); assert.deepEqual(machineRecord(storage).bindings, {});
  } finally { h.plugin.onUnload(); }
});

test('name compatibility keeps an active legacy override and a merely remembered value distinct', async () => {
  const { saved: remembered } = await seedRecord();
  const record = remembered.machines['s:' + serial];
  record.overrides = {};
  delete record.bindings; delete record.remembered; delete record.identityResolved;
  record.manual = { 't:Trial': 1.5 };
  const h = harness({ saved: remembered });
  try {
    await h.start();
    const s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.mode, 'auto', 'a remembered-only legacy value is never activated as Manual');
    assert.equal(s.profile.manualValue, null);
    assert.equal(s.profile.rememberedManual, 1.5, 'it is reported as remembered instead');
    assert.equal(h.current, 1.13, 'the remembered value is not applied to the machine');
    assert.equal(h.posts.length, 0);
    assert.equal(nameOverride(h.stored()), undefined, 'nothing is promoted to an active override');
    assert.equal(nameRemembered(h.stored()), 1.5, 'the stored bytes are preserved');
  } finally { h.plugin.onUnload(); }

  const { saved: activeSaved } = await seedRecord();
  const activeRecord = activeSaved.machines['s:' + serial];
  delete activeRecord.bindings; delete activeRecord.remembered; delete activeRecord.identityResolved;
  activeRecord.overrides = { 't:Trial': 2 }; activeRecord.manual = { 't:Trial': 2 };
  const recalled = harness({ saved: activeSaved });
  try {
    await recalled.start();
    assert.equal(recalled.status().held, null);
    assert.equal(recalled.status().profile.mode, 'manual');
    assert.equal(recalled.status().profile.manualValue, 2);
    assert.deepEqual(recalled.posts, [{ flowMultiplier: 2 }], 'the active legacy choice is applied once');
    assert.equal(recalled.current, 2);
  } finally { recalled.plugin.onUnload(); }
});

test('choosing Auto in name compatibility clears only the active override and keeps the remembered value', async () => {
  const h = harness();
  try {
    await h.start();
    await h.mode('manual', 2);
    const started = await h.mode('auto');
    assert.equal(started.status, 200, started.body);
    assert.equal(JSON.parse(started.body).calibrationCommandSent, false, 'starting Automatic sends no command');
    assert.equal(h.posts.length, 1);
    const s = h.status();
    assert.equal(s.profile.mode, 'auto');
    assert.equal(s.profile.manualValue, null);
    assert.equal(s.profile.rememberedManual, 2, 'the saved value is remembered for a later explicit choice');
    const storage = h.stored();
    assert.equal(nameOverride(storage), undefined, 'Automatic clears the active name choice');
    assert.equal(nameRemembered(storage), 2, 'and never deletes the remembered one');
    assert.equal(h.current, 2, 'the live value is the new Automatic starting point');
    assert.deepEqual(machineRecord(storage).programs[s.profile.key], { target: 2, applied: 2 });

    h.plugin.onUnload();
    const restart = harness({ saved: h.acked() });
    restart.current = 2;
    await restart.start();
    assert.equal(restart.status().profile.mode, 'auto', 'a remembered-only value is not activated by a restart');
    assert.equal(restart.status().profile.rememberedManual, 2);
    assert.equal(restart.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('name compatibility keeps learning from new shots in Automatic and excludes them while Manual', async () => {
  const h = harness();
  try {
    await h.start();
    // Automatic: a usable shot teaches the profile exactly as it did before the hash field existed.
    h.shots.push(shot('auto-learns', 1.45, 1));
    await h.store('auto-learns');
    assert.equal(h.posts.length, 1, 'legacy Automatic learning is not disabled');
    assert.equal(h.current, h.posts[0].flowMultiplier);
    assert.ok(Math.abs(h.current - 1.45) < 0.002, 'the learned value came from the shot');
    // Manual: the same evidence is excluded instead of teaching or overwriting the operator's choice.
    await h.mode('manual', 2);
    const posted = h.posts.length;
    const manualShot = shot('manual-excluded', .7, 2);
    h.shots.push(manualShot);
    await h.store('manual-excluded');
    assert.equal(h.posts.length, posted, 'an active name Manual choice is never taught or overwritten');
    assert.equal(h.current, 2);
    assert.ok(h.status().decisions.some(d => d.reason === 'manual_shot_ignored' && d.shotId === 'manual-excluded'));
    // Back in Automatic a genuinely new shot learns again.
    await h.mode('auto');
    const autoShot = shot('auto-again', 1.6, 3);
    h.shots.push(autoShot);
    await h.store('auto-again');
    assert.equal(h.posts.length, posted + 1, 'Automatic learning resumes after an explicit Auto start');
    assert.equal(nameOverride(h.stored()), undefined);
  } finally { h.plugin.onUnload(); }
});

test('a valid host hash takes precedence over conflicting name records and is never promoted automatically', async () => {
  const { saved } = await seedRecord();
  const record = saved.machines['s:' + serial];
  delete record.bindings; delete record.remembered; delete record.identityResolved;
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  const h = harness({ saved });
  h.workflow.profileHash = HOST_HASH;
  try {
    await h.start();
    const s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.hash, HOST_HASH);
    assert.equal(s.profile.compatibility, null, 'a hash-capable host is never in compatibility mode');
    assert.equal(s.profile.mode, 'auto', 'a name record never owns a content hash');
    assert.equal(s.profile.manualValue, null);
    assert.equal(h.current, 1.13); assert.equal(h.posts.length, 0, 'the name value is not applied on a hash host');
    let storage = h.stored();
    assert.equal(machineRecord(storage).bindings[HOST_HASH], undefined, 'no automatic name-to-hash promotion');
    assert.equal(nameOverride(storage), 2, 'the name record is preserved exactly as stored');
    assert.equal(nameRemembered(storage), 2);
    // An explicit Manual choice on the hash host writes only the hash namespace.
    await h.mode('manual', 2);
    storage = h.stored();
    assert.equal(machineRecord(storage).bindings[HOST_HASH].value, 2);
    assert.equal(nameOverride(storage), 2, 'the name namespace is not rewritten by a hash choice');
    assert.deepEqual(h.posts, [{ flowMultiplier: 2 }]);
    h.plugin.onUnload();
    const restart = harness({ saved: h.acked() });
    restart.workflow.profileHash = HOST_HASH; restart.current = 2;
    await restart.start();
    assert.equal(restart.status().profile.mode, 'manual', 'the hash-owned choice is recalled');
    assert.equal(restart.status().profile.manualValue, 2);
    assert.equal(restart.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a name choice never bleeds into a hash host and hash records are never used as name Manual', async () => {
  // A host upgrade in a live session: the choice stays in the name namespace and the content version starts Automatic.
  const h = harness();
  try {
    await h.start();
    await h.mode('manual', 1.5);
    assert.deepEqual(h.posts, [{ flowMultiplier: 1.5 }]);
    const posted = h.posts.length;
    h.workflow.profileHash = HOST_HASH;
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    const s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.hash, HOST_HASH);
    assert.equal(s.profile.mode, 'auto', 'a name Manual choice is not promoted to the content version by an upgrade');
    assert.equal(s.profile.manualValue, null);
    assert.equal(h.posts.length, posted, 'the upgrade sends no calibration command');
    assert.equal(machineRecord(h.stored()).bindings[HOST_HASH], undefined);
    assert.equal(nameOverride(h.stored()), 1.5, 'the name choice is preserved where it was stored');
    // The explicit staged rebinding is still the only way to move that named value to hash ownership.
    const identity = (await h.view()).identity;
    assert.equal(identity.reason, 'legacy_manual_rebinding_available');
    assert.equal(identity.source, 't:Trial');
    const bound = await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST', body: { binding: true, mode: 'manual',
      source: 't:Trial', context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash, value: 1.5 } });
    assert.equal(bound.status, 200, bound.body);
    assert.equal(JSON.parse(bound.body).calibrationCommandSent, false);
    assert.equal(machineRecord(h.stored()).bindings[HOST_HASH].staged, true, 'the rebinding stays staged, never applied');
    assert.equal(nameOverride(h.stored()), 1.5, 'the named source keeps its bytes');
    assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }

  // The other direction: hash-owned records in storage are invisible to a host that omits the field.
  const seed = harness();
  seed.workflow.profileHash = HOST_HASH;
  await seed.start();
  await seed.mode('manual', 2);
  const saved = seed.acked();
  seed.plugin.onUnload();
  const old = harness({ saved, shots: [] });
  old.current = 1.13;
  try {
    await old.start();
    const s = old.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.hash, null);
    assert.equal(s.profile.mode, 'auto', 'a stored hash binding is not mistaken for a name Manual choice');
    assert.equal(s.profile.manualValue, null);
    assert.equal(old.current, 1.13);
    assert.equal(old.posts.length, 0);
    assert.equal(machineRecord(old.stored()).bindings[HOST_HASH].value, 2, 'the hash record is preserved untouched');
  } finally { old.plugin.onUnload(); }
});

test('a present but unusable profile hash still fails closed in name compatibility mode', async () => {
  for (const bad of [null, '', 'profile:XYZ', 'PROFILE:0123456789abcdef0123', 42, true]) {
    const h = harness();
    try {
      await h.start();
      assert.equal(h.status().held, null, String(bad));
      h.workflow.profileHash = bad;
      await h.event('workflowUpdated', h.workflow);
      await h.settle();
      const s = h.status();
      assert.equal(s.held, 'profile_identity_unavailable', String(bad));
      assert.equal(s.calibrationWritesAllowed, false, String(bad));
      assert.equal(s.profile.compatibility, null, 'an unreadable hash is not absence');
      assert.equal((await h.mode('manual', 2)).status, 409, String(bad));
      assert.equal(h.posts.length, 0);
      assert.equal(s.unresolvedIntent, null);
    } finally { h.plugin.onUnload(); }
  }
});

test('a failed workflow read is never taken as evidence that the host lacks the field', async () => {
  const h = harness();
  h.workflow.profileHash = HOST_HASH;
  try {
    await h.start();
    assert.equal(h.status().profile.hash, HOST_HASH);
    const writes = h.writes.length;
    // Only the workflow GET fails: the bounded retries are exhausted and the read failure owns the pause.
    h.response = u => u.pathname.endsWith('/workflow') ? { ok: false, status: 503, json: async () => ({}) } : null;
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    const s = h.status();
    assert.match(String(s.held), /^read_failed:\/workflow$/, 'the read failure is reported, not swallowed');
    assert.equal(s.profile.compatibility, null, 'a failed read is not an absence of the field');
    assert.equal(s.profile.hash, HOST_HASH, 'the last verified identity is kept');
    assert.equal(s.calibrationWritesAllowed, false);
    assert.equal(h.posts.length, 0);
    assert.equal(h.writes.length, writes);
  } finally { h.plugin.onUnload(); }
});

test('a target change inside a name-mode Manual acknowledgement sends nothing to the new machine', async () => {
  const h = harness();
  try {
    await h.start();
    const posted = h.posts.length;
    // The tracked DE1 changes after the choice is durably acknowledged and before the guarded application runs.
    h.ackHook = () => { h.ackHook = null; h.machine = { model: 'DE1Pro', serialNumber: otherSerial }; };
    await h.mode('manual', 2);
    await h.settle();
    assert.equal(h.posts.length, posted, 'no calibration command is sent for a machine the choice was not made on');
    assert.equal(h.current, 1.13);
    assert.equal(nameOverride(h.stored()), 2, 'the acknowledged choice stays with its own machine');
    const other = machineRecord(h.stored(), otherSerial);
    assert.equal((other.overrides || {})['t:Trial'], undefined, 'the other DE1 never inherits this name choice');
    assert.equal(h.status().target.serial, otherSerial);
    assert.equal(h.status().profile.mode, 'auto', 'the detected machine is Automatic on its first visit');
  } finally { h.plugin.onUnload(); }
});

test('a name-mode learning write is abandoned when the target changes before dispatch', async () => {
  const h = harness();
  try {
    await h.start();
    const posted = h.posts.length;
    h.ackHook = () => { h.ackHook = null; h.machine = { model: 'DE1Pro', serialNumber: otherSerial }; };
    h.shots.push(shot('auto-learns', 1.45, 1));
    await h.store('auto-learns');
    await h.settle();
    assert.equal(h.posts.length, posted, 'the queued learning command is never dispatched to another machine');
    assert.equal(h.current, 1.13);
    assert.equal(h.status().unresolvedIntent, null, 'the abandoned intent is not left durable');
    assert.equal(h.status().target.serial, otherSerial);
  } finally { h.plugin.onUnload(); }
});

test('a lost acknowledgement of a name-mode Manual choice pauses and a restart re-reads the namespace', async () => {
  const h = harness();
  try {
    await h.start();
    h.persistThenThrow = true;
    const lost = await h.mode('manual', 2);
    assert.equal(lost.status, 503);
    assert.equal(JSON.parse(lost.body).uncertain, true);
    assert.equal(h.status().held, 'storage_write_failed');
    assert.equal(h.status().calibrationWritesAllowed, false);
    assert.equal(h.posts.length, 0, 'an unknown storage outcome never dispatches calibration');
    assert.equal(nameOverride(h.stored()), 2, 'the host did store the choice; only its acknowledgement is missing');
    h.persistThenThrow = false;
    // Nothing resumes from memory: a machine event and a shot both leave the pause in place.
    await h.event('stateUpdate', {}); await h.settle();
    await h.store('new'); await h.settle();
    assert.equal(h.status().held, 'storage_write_failed');
    assert.equal(h.posts.length, 0);
    h.plugin.onUnload();
    // The acknowledgement was lost, not the write: the restart must read exactly what the host stored. The machine
    // still reads its old value, so the stored choice is recalled through the ordinary guarded application, exactly as
    // the old plugin and the hash-owned path recall an unstaged Manual value.
    const restart = harness({ saved: h.stored() });
    restart.current = 1.13;
    await restart.start();
    assert.equal(restart.status().held, null);
    assert.equal(restart.status().profile.mode, 'manual', 'the restart reads the stored name choice');
    assert.equal(restart.status().profile.manualValue, 2);
    assert.deepEqual(restart.posts, [{ flowMultiplier: 2 }], 'and only the guarded recall sends it');
    assert.equal(restart.posts.length, 1);
  } finally { h.plugin.onUnload(); }
});

// The intent marker the controller persists, rebuilt here so a seeded audit reads back as the same attempt.
function intentMarker(p) {
  return [p.serial, p.model === undefined ? '' : p.model, p.key,
    p.shotId === null || p.shotId === undefined ? '' : String(p.shotId), p.expected, p.command, p.kind].join('|');
}

function intentFor(key) {
  return { serial, key, shotId: null, expected: 2, command: 2, kind: 'learning' };
}

function preparedAudit(key, extra = {}) {
  return { previousIntent: intentFor(key), authority: 'operator_confirmed_reload_current', status: 'prepared',
    intent: intentMarker(intentFor(key)), attempts: 1, firstAt: '2026-11-26T12:00:00.000Z', mode: 'auto', serial,
    profileKey: key, profileTitle: profile.title, value: 1, command: 2, cutoff: 0,
    previous: { expected: 2, baseline: 2, program: null, override: null }, confirmedSettled: true,
    at: '2026-11-26T12:00:00.000Z', ...extra };
}

// A name-compatibility session that starts on a retained write intent: the pause is reviewable, nothing is written.
async function nameModeHold(audit) {
  const { saved, key } = await seedRecord();
  saved.machines['s:' + serial].programs[key] = { target: 2, applied: 2 };
  saved.pending = intentFor(key);
  if (audit) saved.lastRecovery = audit(key);
  const h = harness({ saved });
  h.current = 1;
  await h.start();
  return { h, key };
}

test('a prepared hash-bound audit cannot be resumed by a name-compatibility session', async () => {
  const { h } = await nameModeHold(key => preparedAudit(key, { profileHash: HOST_HASH }));
  try {
    assert.equal(h.status().held, 'unresolved_write_intent', 'the retained intent owns the pause');
    const model = await h.view();
    assert.equal(model.recovery.available, false, 'a hash-bound preparation is not reviewable without the hash');
    assert.equal(model.recovery.reason, 'prepared_profile_mismatch');
    const before = h.stored();
    const refused = await h.recover({ action: 'reload_current', context: model.recovery.context || h.status().context,
      profileKey: h.status().profile.key, value: 1, confirmSettled: true });
    assert.ok(refused.status >= 400, refused.body);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.stored(), before, 'the retained intent and its audit are left exactly as stored');
  } finally { h.plugin.onUnload(); }
});

test('a title-only match cannot finish a prepared audit for another content version', async () => {
  const { h, key } = await nameModeHold(k => preparedAudit(k, { profileKey: k + '|other', profileTitle: profile.title }));
  try {
    const model = await h.view();
    assert.equal(model.recovery.available, false, 'the same title is not enough to rebind a prepared attempt');
    assert.equal(model.recovery.reason, 'prepared_profile_mismatch');
    const before = h.stored();
    assert.ok((await h.recover({ action: 'reload_current', context: h.status().context, profileKey: key,
      value: 1, confirmSettled: true })).status >= 400);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.stored(), before);
  } finally { h.plugin.onUnload(); }
});

test('a prepared name-mode reload needs the explicit reload action and keeps its durable intent on mismatch', async () => {
  const { h } = await nameModeHold();
  h.current = 2;
  try {
    const review = (await h.view()).recovery;
    assert.equal(review.available, true);
    assert.equal(review.action, 'reload_current');
    assert.equal(review.mode, 'auto');
    assert.equal(review.value, 2);
    // The preparation lands; the write that ends the pause fails, so the attempt is retained as prepared.
    h.failStorageAt = h.storageAttempts + 2;
    const failed = await h.recover({ action: 'reload_current', context: review.context, profileKey: review.profileKey,
      value: review.value, confirmSettled: true });
    assert.ok(failed.status >= 400, failed.body);
    const prepared = h.stored();
    assert.ok(prepared.pending, 'the paused intent is retained');
    assert.equal(prepared.lastRecovery.status, 'prepared');
    assert.equal(prepared.lastRecovery.authority, 'operator_confirmed_reload_current');
    assert.equal('profileHash' in prepared.lastRecovery, false, 'a name-mode audit records no hash binding');
    assert.equal(h.posts.length, 0, 'recovery sends no calibration command');
    // An older request without the reload discriminator can neither finish nor replace it.
    const next = (await h.view()).recovery;
    const bypass = await h.recover({ context: next.context, profileKey: next.profileKey, value: next.value, confirmSettled: true });
    assert.equal(bypass.status, 409);
    assert.deepEqual(JSON.parse(bypass.body), { error: 'prepared_recovery_requires_reload' });
    assert.deepEqual(h.stored(), prepared);
    // A mismatched value is refused and leaves the durable attempt exactly as it was.
    const stale = await h.recover({ action: 'reload_current', context: next.context, profileKey: next.profileKey, value: 1.5, confirmSettled: true });
    assert.equal(stale.status, 409);
    assert.deepEqual(h.stored(), prepared);
    // The reviewed reload finishes it: no command, the current value kept in the reviewed mode.
    const done = await h.recover({ action: 'reload_current', context: next.context, profileKey: next.profileKey,
      value: next.value, confirmSettled: true });
    assert.equal(done.status, 200, done.body);
    assert.equal(JSON.parse(done.body).calibrationCommandSent, false);
    const finished = h.stored();
    assert.equal(finished.pending, null);
    assert.equal(finished.lastRecovery.status, 'completed');
    assert.equal(h.status().held, null);
    assert.equal(h.status().profile.mode, 'auto');
    assert.equal(nameOverride(finished), undefined, 'an Automatic reload writes no name Manual choice');
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a profile change during a name-mode pause invalidates the reviewed recovery', async () => {
  const { saved, key } = await seedRecord();
  const record = saved.machines['s:' + serial];
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  delete record.bindings; delete record.remembered; delete record.identityResolved;
  saved.pending = intentFor(key);
  const h = harness({ saved });
  h.current = 1;
  try {
    await h.start();
    const first = await h.view();
    assert.equal(first.recovery.available, true);
    assert.equal(first.recovery.mode, 'manual', 'the active name choice is the reviewed mode');
    const before = h.stored();
    // The workflow moves to another profile whose name has no Manual choice.
    await h.select({ title: 'Other profile', version: '1', steps: [{ name: 'other' }] });
    await h.settle();
    const second = await h.view();
    assert.equal(second.profile.title, 'Other profile');
    assert.equal(second.profile.mode, 'auto', 'the other name has no Manual choice of its own');
    assert.notEqual(second.context, first.context, 'the reviewed context moves with the profile');
    assert.equal(second.recovery.mode, 'auto', 'and so does the reviewed mode');
    // The older confirmation can never be reused.
    const staleConfirm = await h.recover({ action: 'reload_current', context: first.recovery.context,
      profileKey: first.recovery.profileKey, value: first.recovery.value, confirmSettled: true });
    assert.equal(staleConfirm.status, 409);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.stored().pending, before.pending, 'the retained intent is unchanged');
  } finally { h.plugin.onUnload(); }
});

test('a profile without a usable name fails closed instead of being matched loosely', async () => {
  const h = harness();
  h.workflow = { profile: { title: '   ', version: '1', steps: [{ name: 'pour' }] } };
  try {
    await h.start();
    const s = h.status();
    assert.equal(s.held, 'profile_name_unavailable', 'the exact name is the whole identity in this mode');
    assert.equal(s.calibrationWritesAllowed, false);
    assert.equal((await h.mode('manual', 2)).status, 409);
    assert.equal(h.posts.length, 0);
    assert.equal((await h.view()).notice.match(/no usable name for name-based matching/) !== null, true);
  } finally { h.plugin.onUnload(); }
});

test('a name-mode Manual prepared audit is never resumed as hash Manual after a host upgrade', async () => {
  const { saved, key } = await seedRecord();
  const record = saved.machines['s:' + serial];
  delete record.bindings; delete record.remembered; delete record.identityResolved;
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  record.programs[key] = { target: 2, applied: 2 };
  saved.pending = intentFor(key);
  const nameSession = harness({ saved });
  nameSession.current = 2;
  await nameSession.start();
  try {
    const review = (await nameSession.view()).recovery;
    assert.equal(review.mode, 'manual', 'the active name choice is the reviewed mode');
    nameSession.failStorageAt = nameSession.storageAttempts + 2;
    assert.ok((await nameSession.recover({ action: 'reload_current', context: review.context, profileKey: review.profileKey,
      value: review.value, confirmSettled: true })).status >= 400);
    const prepared = nameSession.stored();
    assert.equal(prepared.lastRecovery.status, 'prepared');
    assert.equal(prepared.lastRecovery.mode, 'manual');
    assert.equal('profileHash' in prepared.lastRecovery, false, 'a name-mode audit records no hash binding');
    // The same paused attempt after Decaid starts reporting the hash: the name Manual choice is not promoted.
    const upgraded = harness({ saved: prepared });
    upgraded.workflow.profileHash = HOST_HASH;
    upgraded.current = 2;
    await upgraded.start();
    const next = (await upgraded.view()).recovery;
    assert.equal(next.mode, 'auto', 'the content version has no Manual choice of its own');
    const before = upgraded.stored();
    // The stale review of the name-mode pause is refused, so nothing is finished on numbers the operator never saw.
    const stale = await upgraded.recover({ action: 'reload_current', context: next.context, profileKey: next.profileKey,
      value: 1.5, confirmSettled: true });
    assert.equal(stale.status, 409, stale.body);
    assert.deepEqual(upgraded.stored(), before);
    // A fresh review of the same attempt can only finish it as Automatic: the name Manual choice is never promoted.
    const fresh = (await upgraded.view()).recovery;
    assert.equal(fresh.available, true); assert.equal(fresh.mode, 'auto');
    const done = await upgraded.recover({ action: 'reload_current', context: fresh.context, profileKey: fresh.profileKey,
      value: fresh.value, confirmSettled: true });
    assert.equal(done.status, 200, done.body);
    assert.equal(JSON.parse(done.body).mode, 'auto', 'the reviewed mode is the live mode, never the audit\u2019s name mode');
    assert.equal(upgraded.status().held, null);
    assert.equal(machineRecord(upgraded.stored()).bindings[HOST_HASH], undefined, 'no name-to-hash Manual promotion');
    assert.equal(machineRecord(upgraded.stored()).identityResolved[HOST_HASH].mode, 'auto');
    assert.equal(nameOverride(upgraded.stored()), 2, 'the name choice keeps its own bytes');
    assert.equal(upgraded.posts.length, 0, 'recovery never sends a calibration command');
    upgraded.plugin.onUnload();
  } finally { nameSession.plugin.onUnload(); }
});

test('an outside edit to a name-mode Manual value pauses without rebasing its saved expectation', async () => {
  // The hash-owned Manual path holds and never adopts the outside value as this profile's saved state. The name-owned
  // path must behave the same; only an Automatic profile (nothing owned) is rebased on an outside edit.
  for (const mode of ['name', 'hash']) {
    const h = harness();
    if (mode === 'hash') h.workflow.profileHash = HOST_HASH;
    try {
      await h.start();
      await h.mode('manual', 2);
      const before = machineRecord(h.stored());
      assert.equal(h.current, 2, mode);
      assert.equal(before.expected, 2, mode);
      // The value is changed outside the plugin. A mode action must pause; it must not adopt the outside value.
      h.current = 1.5;
      const paused = await h.mode('manual', 2);
      assert.ok(paused.status >= 400, mode + ': ' + paused.body);
      const s = h.status();
      assert.equal(s.held, 'external_change_detected', mode);
      assert.equal(s.profile.mode, 'manual', mode + ': the Manual choice is not dropped by the outside edit');
      assert.equal(s.profile.manualValue, 2, mode);
      const after = machineRecord(h.stored());
      assert.equal(after.expected, 2, mode + ': the saved expectation is not rebased by an outside edit');
      assert.equal(after.baseline, before.baseline, mode + ': the baseline is not rebased either');
      assert.equal(h.current, 1.5, mode + ': the machine value is never overwritten by review');
      assert.deepEqual(h.posts, [{ flowMultiplier: 2 }], mode + ': no calibration command is sent for the paused edit');
      if (mode === 'name') assert.equal(nameOverride(h.stored()), 2, mode + ': the name choice keeps its bytes');
      else assert.equal(machineRecord(h.stored()).bindings[HOST_HASH].value, 2, mode + ': the hash choice keeps its bytes');
    } finally { h.plugin.onUnload(); }
  }
});

test('in name compatibility an in-place content edit and a same-name profile keep the one Manual value', async () => {
  const h = harness();
  try {
    await h.start();
    await h.mode('manual', 2);
    const posted = h.posts.length;
    // Editing the recipe under the same name is the same identity here, so the choice stays (a documented trade-off).
    h.workflow = { profile: { title: 'Trial', version: '1', steps: [{ name: 'changed pour' }] } };
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    let s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.mode, 'manual', 'the exact name is the identity, so an in-place edit keeps its Manual choice');
    assert.equal(s.profile.manualValue, 2);
    assert.equal(h.posts.length, posted, 'the machine already matches, so no command is sent');
    assert.equal(nameOverride(h.stored()), 2);
    assert.deepEqual(machineRecord(h.stored()).identityResolved, {}, 'no content-version record is invented in name mode');
    // A separate profile carrying the same name shares the same value: names are not content versions.
    h.workflow = { profile: { title: 'Trial', version: '2', steps: [{ name: 'other pour' }] } };
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    s = h.status();
    assert.equal(s.profile.mode, 'manual', 'a different profile with the same name shares the name Manual value');
    assert.equal(s.profile.manualValue, 2);
    assert.equal(h.posts.length, posted);
    assert.equal(nameOverride(h.stored()), 2);
    // The sharing is only about the name: the profile title shown now is still named exactly as stored.
    assert.equal(s.profile.title, 'Trial');
  } finally { h.plugin.onUnload(); }
});

test('in name compatibility a rename is a new identity: it starts Automatic and never inherits the old value', async () => {
  const h = harness();
  try {
    await h.start();
    await h.mode('manual', 2);
    const posted = h.posts.length;
    // Spelling, case and whitespace all change the exact name, so none of them may inherit the choice or apply it.
    for (const renamed of ['trial', 'Trial ', ' Trial', 'TRIAL']) {
      h.workflow = { profile: { title: renamed, version: '1', steps: [{ name: 'pour' }] } };
      await h.event('workflowUpdated', h.workflow);
      await h.settle();
      const s = h.status();
      assert.equal(s.held, null, renamed);
      assert.equal(s.profile.mode, 'auto', JSON.stringify(renamed) + ': a rename is a new exact name, not the old owner');
      assert.equal(s.profile.manualValue, null, JSON.stringify(renamed));
      assert.equal(h.posts.length, posted, JSON.stringify(renamed) + ': the old name value is never applied to the new name');
      assert.equal(h.current, 2, JSON.stringify(renamed) + ': the machine value is left alone');
    }
    assert.deepEqual(Object.keys(machineRecord(h.stored()).overrides), ['t:Trial'], 'the old name keeps its own bytes');
    assert.deepEqual(machineRecord(h.stored()).bindings, {}, 'a rename never creates hash ownership');
    // Returning to the exact name restores its own Manual choice, and the machine already matches.
    h.workflow = { profile: structuredClone(profile) };
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    assert.equal(h.status().profile.mode, 'manual');
    assert.equal(h.status().profile.manualValue, 2);
    assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }
});

test('name compatibility keeps Manual ownership per machine and never inherits it on another DE1', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    await h.start();
    await h.mode('manual', 2);
    assert.deepEqual(h.posts, [{ flowMultiplier: 2 }]);
    // The other DE1 runs first, so its own first visit is what the switch observes: Automatic, nothing sent.
    clock.tick(3000);
    h.machine = { model: 'DE1Pro', serialNumber: otherSerial };
    await h.event('stateUpdate', { state: { state: 'sleeping' } });
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    let s = h.status();
    assert.equal(s.target.serial, otherSerial);
    assert.equal(s.held, null);
    assert.equal(s.profile.mode, 'auto', 'the other machine is Automatic on its first visit');
    assert.equal(s.profile.manualValue, null);
    assert.equal(h.posts.length, 1, 'a machine switch sends no calibration command');
    assert.equal((machineRecord(h.stored(), otherSerial).overrides || {})['t:Trial'], undefined);
    assert.equal(nameOverride(h.stored()), 2, 'the first machine keeps its own choice');
    // Back on the first machine its Manual choice is recalled, and the machine already matches.
    clock.tick(3000);
    h.machine = { model: 'DE1Pro', serialNumber: serial };
    await h.event('stateUpdate', { state: { state: 'sleeping' } });
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    s = h.status();
    assert.equal(s.target.serial, serial);
    assert.equal(s.profile.mode, 'manual', 'the first machine recalls its own Manual choice');
    assert.equal(s.profile.manualValue, 2);
    assert.equal(h.posts.length, 1, 'recalling a value the machine already matches sends no command');
    assert.equal(nameOverride(h.stored(), otherSerial), undefined);
  } finally { h.plugin.onUnload(); }
});

test('a disabled old host writes no storage and sends no calibration command', async () => {
  const h = harness();
  try {
    await h.start({ Enabled: false });
    const s = h.status();
    assert.equal(s.enabled, false);
    assert.equal(s.ready, false);
    assert.equal(s.calibrationWritesAllowed, false);
    assert.equal(h.writes.length, 0, 'master off means no state writes at all');
    // A shot, a workflow event and a mode request all change nothing.
    h.shots.push(shot('while-off', 1.45, 1));
    await h.store('while-off');
    await h.event('workflowUpdated', h.workflow);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal((await h.mode('manual', 2)).status, 409);
    assert.equal(h.writes.length, 0, 'still no state writes');
    assert.equal(h.posts.length, 0, 'no calibration command');
    assert.equal(h.stored(), undefined, 'nothing durable was ever created');
  } finally { h.plugin.onUnload(); }
});

test('a valid host hash that disappears after being observed keeps failing closed and recovers explicitly', async () => {
  const h = harness();
  h.workflow.profileHash = HOST_HASH;
  try {
    await h.start();
    assert.equal(h.status().profile.hash, HOST_HASH);
    const writes = h.writes.length;
    // The same live host context stops reporting the field: this is not an older host, it is an unsupported read.
    h.workflow.profileHash = undefined;
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    let s = h.status();
    assert.equal(s.held, 'profile_identity_unavailable');
    assert.equal(s.calibrationWritesAllowed, false);
    assert.equal(s.profile.compatibility, null, 'a disappearance is never downgraded to name compatibility');
    assert.equal((await h.mode('manual', 2)).status, 409);
    assert.equal(h.posts.length, 0);
    assert.equal(h.writes.length, writes, 'the pause writes nothing');
    // Only the explicit retry re-reads identity; once the field is back it resumes with zero commands.
    h.workflow.profileHash = HOST_HASH;
    s = h.status();
    const resumed = await h.recover({ action: 'retry_read', context: s.context, profileKey: s.profile.key });
    assert.equal(resumed.status, 200, resumed.body);
    assert.equal(JSON.parse(resumed.body).calibrationCommandSent, false);
    assert.equal(h.status().held, null);
    assert.equal(h.status().profile.hash, HOST_HASH);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a host that starts reporting the hash inside a name-mode acknowledgement promotes nothing', async () => {
  const h = harness();
  try {
    await h.start();
    const posted = h.posts.length;
    // The choice is durably acknowledged only after the host begins reporting the content hash.
    h.holdAckWhere = payload => !!(payload.machines['s:' + serial].overrides || {})['t:Trial'];
    const pending = h.mode('manual', 2);
    await h.waitAck();
    h.holdAckWhere = null; // only this one choice is held; the transition's own writes acknowledge normally
    h.workflow.profileHash = HOST_HASH;
    const switched = h.event('workflowUpdated', h.workflow);
    await h.settle();
    h.releaseAck();
    const result = await pending;
    await switched;
    await h.settle();
    const s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.hash, HOST_HASH);
    assert.equal(s.profile.compatibility, null);
    assert.equal(h.posts.length, posted, 'the queued identity transition sends no calibration command');
    assert.equal(machineRecord(h.stored()).bindings[HOST_HASH], undefined, 'the name choice is never promoted to hash ownership');
    assert.equal(nameOverride(h.stored()), 2, 'the acknowledged name choice stays in its own namespace');
    // The content version is Automatic (storage-only adoption), so nothing may have been applied either.
    assert.equal(s.profile.mode, 'auto', 'the content version has no Manual choice of its own');
    assert.equal(h.current, 1.13);
    assert.ok(result.status === 200 || result.status === 202, result.body);
  } finally { h.plugin.onUnload(); }
});

test('a malformed or missing profile fails closed in name compatibility without writing anything', async () => {
  for (const broken of [{}, { profile: undefined }, { profile: { title: 42, steps: [{ name: 'pour' }] } },
    { profile: { title: 'Trial' } }, { profile: null }]) {
    const h = harness();
    h.workflow = structuredClone(broken);
    try {
      await h.start();
      const s = h.status();
      assert.equal(s.held, 'invalid_program', JSON.stringify(broken));
      assert.equal(s.calibrationWritesAllowed, false);
      assert.equal(s.ready, false);
      assert.equal(h.writes.length, 0, 'an unreadable profile writes nothing');
      assert.equal(h.posts.length, 0);
      assert.equal((await h.mode('manual', 2)).status, 409);
      assert.equal((await h.view()).profile, null);
      assert.equal(h.posts.length, 0);
    } finally { h.plugin.onUnload(); }
  }
});

// Panel blocker C1: a known Automatic group in the name namespace must keep its guarded recall. Adoption is only for
// an identity the machine has no Automatic record for.
test('returning to a known Automatic name group recalls its own learned value', async () => {
  const h = harness();
  try {
    await h.start();
    const aKey = h.status().profile.key;
    const learned = shot('learned', 1.45, 1);
    h.shots.push(learned);
    await h.store('learned');
    assert.ok(Math.abs(h.current - 1.45) < 0.002, 'A learned its own value');
    const groupA = structuredClone(machineRecord(h.stored()).programs[aKey]);
    assert.ok(groupA && groupA.applied !== null, 'A has an Automatic group');
    // Another profile takes Manual 2.000, which moves the machine value.
    await h.select({ title: 'Other', version: '1', steps: [{ name: 'other' }] });
    await h.mode('manual', 2);
    assert.equal(h.current, 2);
    const posted = h.posts.length;
    // Returning to A must recall A's own group, never adopt the other profile's live value into it.
    await h.select(profile);
    await h.settle();
    assert.deepEqual(h.posts.slice(posted).map(p => p.flowMultiplier), [1.45], 'the known Automatic group is recalled once');
    assert.ok(Math.abs(h.current - 1.45) < 0.002, 'the machine is recalled to A own learned value');
    assert.deepEqual(machineRecord(h.stored()).programs[aKey], groupA, 'the learned group is never overwritten by adoption');
    assert.ok(h.status().decisions.some(d => d.reason === 'applied_verified' && d.kind === 'recall'));
    assert.ok(!h.status().decisions.some(d => d.reason === 'auto_adopted_current' && d.profileKey === aKey),
      'a known group is recalled, not adopted');
    // A genuinely unseen exact name is still adopted from the live value, storage-only (no command, no baseline recall).
    const before = h.posts.length, live = h.current;
    await h.select({ title: 'Brand new', version: '1', steps: [{ name: 'new' }] });
    await h.settle();
    assert.equal(h.posts.length, before, 'an unseen name is adopted without a command');
    const newKey = h.status().profile.key;
    assert.deepEqual(machineRecord(h.stored()).programs[newKey], { target: live, applied: live });
  } finally { h.plugin.onUnload(); }
});

// Panel blocker C2: a name-mode authorization is bound to the name identity. A hash that appears in a *fresh reading*
// (no workflow event, so no generation change) must invalidate it before dispatch, at a deferred dispatch and after a
// command was already sent (verification).
test('a hash that appears without a workflow event invalidates a queued name-mode intent before dispatch', async () => {
  const h = harness();
  try {
    await h.start();
    const posted = h.posts.length;
    // The host starts reporting the content hash exactly when the durable intent is acknowledged. No workflow event.
    h.ackHook = () => {
      if (h.stored() && h.stored().pending) { h.ackHook = null; h.workflow.profileHash = HOST_HASH; }
    };
    const answer = await h.mode('manual', 2);
    await h.settle();
    assert.equal(h.posts.length, posted, 'the pre-dispatch reading already shows the new identity: no command is sent');
    assert.equal(h.current, 1.13);
    const storage = h.stored();
    assert.equal(storage.pending, null, 'the abandoned intent is not left durable');
    assert.equal(nameOverride(storage), 2, 'the explicit name choice is still saved in its own namespace');
    assert.equal(machineRecord(storage).bindings[HOST_HASH], undefined, 'the name choice is never promoted');
    assert.ok(answer.status === 200 || answer.status === 202, answer.body);
    assert.ok(h.status().decisions.some(d => d.reason === 'stale_context'));
  } finally { h.plugin.onUnload(); }
});

test('a hash that appears while a name-mode learning plan is deferred blocks the later dispatch', async () => {
  const h = harness();
  try {
    await h.start();
    h.state = 'espresso'; // busy: the learning write is deferred and its authorization stays in memory
    const deferred = shot('deferred', 1.45, 1);
    h.shots.push(deferred);
    await h.store('deferred');
    await h.settle();
    assert.equal(h.posts.length, 0, 'a busy machine defers the write');
    assert.ok(h.status().pending, 'the authorization is retained in memory');
    h.workflow.profileHash = HOST_HASH; // no workflow event, so the generation does not move
    h.state = 'idle';
    h.clock.tick(600); // the deferred retry window elapses, so the retry really runs
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.posts.length, 0, 'the deferred dispatch stays bound to the name identity it was planned under');
    assert.equal(h.status().unresolvedIntent, null);
  } finally { h.plugin.onUnload(); }
});

test('a hash that appears after a name-mode command is sent fails verification and retains the intent', async () => {
  const h = harness();
  try {
    await h.start();
    // The guarded dispatch is authorized under the name identity; the very next read reports the content hash.
    h.hook = (u, init) => {
      if (init.method === 'POST' && u.pathname.endsWith('/calibration')) h.workflow.profileHash = HOST_HASH;
    };
    await h.mode('manual', 2);
    await h.settle();
    assert.deepEqual(h.posts, [{ flowMultiplier: 2 }], 'the dispatch itself was authorized before the identity changed');
    const s = h.status();
    assert.equal(s.held, 'write_verification_failed');
    assert.ok(s.unresolvedIntent, 'the intent is retained for explicit recovery');
    assert.ok(s.verificationFailure.reasons.includes('content_changed'), 'the identity change is the failed check');
    assert.equal(h.current, 2);
    // Nothing is resent or re-marked applied: a later event only keeps the retained intent and its pause.
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.posts.length, 1);
    assert.equal(h.status().held, 'write_verification_failed');
    assert.ok(h.status().unresolvedIntent);
  } finally { h.plugin.onUnload(); }
});

// Panel blocker C3: the legacy exact-name Manual exclusion must not depend on the historical shot's own hash. A shot
// hash is history, never proof that the current workflow reports one.
test('name-mode Manual excludes a same-name shot whatever hash it carries, and Automatic still learns', async () => {
  const manual = harness();
  try {
    await manual.start();
    await manual.mode('manual', 2);
    const key = manual.status().profile.key;
    const before = structuredClone(machineRecord(manual.stored()).programs[key]);
    const posted = manual.posts.length;
    const historical = shot('hash-history', .7, 2);
    historical.workflow.profileHash = HOST_HASH;
    manual.shots.push(historical);
    await manual.store('hash-history');
    await manual.settle();
    assert.equal(manual.posts.length, posted, 'a Manual exact name never teaches or applies');
    assert.equal(manual.current, 2);
    assert.deepEqual(machineRecord(manual.stored()).programs[key], before, 'no fitting target or applied change is persisted');
    const ignored = manual.status().decisions.find(d => d.reason === 'manual_shot_ignored' && d.shotId === 'hash-history');
    assert.ok(ignored, 'the shot is reported as ignored');
    assert.equal(ignored.profileHash, null, 'it is excluded by the name, not attributed to a hash');
    assert.equal(nameOverride(manual.stored()), 2);
    assert.deepEqual(machineRecord(manual.stored()).bindings, {}, 'a historical shot hash never creates hash ownership');
  } finally { manual.plugin.onUnload(); }

  // Neighbouring control: in Automatic the same history genuinely teaches — hashless and hash-bearing alike.
  const auto = harness();
  try {
    await auto.start();
    const hashless = shot('hashless', .8, 1);
    auto.shots.push(hashless);
    await auto.store('hashless');
    assert.equal(auto.posts.length, 1, 'hashless history learns in name-mode Automatic');
    const key = auto.status().profile.key;
    assert.equal(machineRecord(auto.stored()).programs[key].applied, auto.posts[0].flowMultiplier);
    const bearing = shot('bearing', 1.6, 3);
    bearing.workflow.profileHash = HOST_HASH;
    auto.shots.push(bearing);
    await auto.store('bearing');
    assert.equal(auto.posts.length, 2, 'hash-bearing history learns too: a shot hash is not live capability');
    assert.ok(Math.abs(auto.current - 1.6) < 0.002);
    assert.equal(auto.status().held, null);
    assert.deepEqual(machineRecord(auto.stored()).bindings, {});
  } finally { auto.plugin.onUnload(); }
});

// A stored hash Manual choice belongs to the hash namespace of a hash-capable host. On a host that genuinely omits the
// field the exact name is the identity, so an inactive hash binding neither defines host capability nor owns a Manual
// choice there: an eligible new shot teaches the Automatic profile instead of being excluded by its own historical hash.
async function hashManualRecord() {
  const { saved, key } = await seedRecord();
  const record = saved.machines['s:' + serial];
  const at = '2026-11-26T12:00:00.000Z';
  record.bindings = { [HOST_HASH]: { value: 2, title: profile.title, at } };
  record.remembered = { [HOST_HASH]: { value: 2, title: profile.title, at } };
  record.overrides = {}; record.manual = {};
  record.programs[key] = { target: 1.13, applied: 1.13 };
  return { saved, key };
}

// A new-shot timestamp beyond anything the fixtures already fenced: eligible evidence, not replay. The shot carries the
// stored hash; a shot hash is history, never proof that the live workflow reports one.
function eligible(id, multiplier, second) {
  // The fixture timestamp already sits after readiness on the frozen test clock (12:00:00Z), so eligibility never needs
  // a far-future fixture.
  const next = shot(id, multiplier, second);
  next.workflow.profileHash = HOST_HASH;
  return next;
}

test('name-mode Automatic learns a new shot whose hash only has an inactive hash Manual binding', async () => {
  const { saved, key } = await hashManualRecord();
  const before = machineRecord(saved);
  const h = harness({ saved });
  h.current = 1.13;
  try {
    await h.start();
    assert.equal(h.status().held, null);
    assert.equal(h.status().profile.compatibility, 'name');
    assert.equal(h.status().profile.mode, 'auto', 'a stored hash binding is not a name Manual choice');
    assert.equal(h.posts.length, 0, 'starting Automatic sends nothing');
    h.shots.push(eligible('hash-manual-history', 1.45, 1));
    await h.store('hash-manual-history');
    assert.equal(h.posts.length, 1, 'SHOT_HASH_IS_NOT_HOST_CAPABILITY: the new shot is eligible evidence');
    const command = h.posts[0].flowMultiplier;
    assert.ok(Math.abs(command - 1.45) < 0.01, 'the fitted target comes from the shot');
    assert.equal(h.current, command);
    const after = h.stored(), record = machineRecord(after);
    assert.equal(record.programs[key].applied, command, 'the guarded result is the expected fitted calibration');
    assert.deepEqual(record.bindings, before.bindings, 'the inactive hash Manual binding is byte-identical afterwards');
    assert.deepEqual(record.remembered, before.remembered);
    assert.equal(nameOverride(after), undefined, 'no name Manual promotion');
    assert.equal(nameRemembered(after), undefined);
    assert.equal(h.status().profile.mode, 'auto');
    assert.equal(h.status().held, null);
    assert.ok(h.status().decisions.some(d => d.reason === 'new_target' && d.shotId === 'hash-manual-history'));
    assert.ok(!h.status().decisions.some(d => d.reason === 'manual_shot_ignored'), 'the shot is not treated as Manual evidence');
  } finally { h.plugin.onUnload(); }
});

// Adjacent control: the same fixture with an active exact-name Manual choice excludes that shot, whatever hash it
// carries, and neither learns nor writes anything.
test('an exact-name Manual choice still excludes the same shot whatever hash it carries', async () => {
  const { saved, key } = await hashManualRecord();
  const record = saved.machines['s:' + serial];
  record.overrides = { 't:Trial': 2 }; record.manual = { 't:Trial': 2 };
  record.programs[key] = { target: 2, applied: 2 };
  record.expected = 2;
  const h = harness({ saved });
  h.current = 2;
  try {
    await h.start();
    assert.equal(h.status().profile.mode, 'manual');
    const posted = h.posts.length, recordBefore = structuredClone(machineRecord(h.stored()));
    h.shots.push(eligible('name-manual-history', .7, 2));
    await h.store('name-manual-history');
    assert.equal(h.posts.length, posted, 'an exact-name Manual choice is never taught or overwritten');
    assert.equal(h.current, 2);
    const recordAfter = machineRecord(h.stored());
    const same = { ...recordAfter, consumed: recordBefore.consumed, highWater: recordBefore.highWater };
    assert.deepEqual(same, recordBefore, 'the shot is only fenced: no learning, no Manual change');
    assert.deepEqual(recordAfter.programs, recordBefore.programs, 'no fitting target is persisted');
    assert.equal(nameOverride(h.stored()), 2);
    const ignored = h.status().decisions.find(d => d.reason === 'manual_shot_ignored' && d.shotId === 'name-manual-history');
    assert.ok(ignored, 'the shot is reported as ignored');
    // The exclusion outcome is the control; which internal basis reports it is the separate delta above.
    assert.deepEqual(recordAfter.bindings, recordBefore.bindings, 'the hash namespace is untouched');
  } finally { h.plugin.onUnload(); }
});

// Adjacent control in the other direction: on a hash-capable host the same known Manual hash still excludes the shot.
test('hash mode still excludes a shot whose content version has a Manual binding', async () => {
  const { saved, key } = await hashManualRecord();
  saved.machines['s:' + serial].programs[key] = { target: 2, applied: 2 };
  saved.machines['s:' + serial].expected = 2;
  const h = harness({ saved });
  h.current = 2;
  h.workflow.profileHash = HOST_HASH;
  try {
    await h.start();
    assert.equal(h.status().profile.hash, HOST_HASH);
    assert.equal(h.status().profile.mode, 'manual', 'the hash binding is the Manual authority on this host');
    const posted = h.posts.length, recordBefore = structuredClone(machineRecord(h.stored()));
    h.shots.push(eligible('hash-manual-history', .7, 2));
    await h.store('hash-manual-history');
    assert.equal(h.posts.length, posted, 'a known Manual hash is never taught or overwritten');
    assert.equal(h.current, 2);
    const recordAfter = machineRecord(h.stored());
    // The readiness fence is allowed to move forward and never backward; it is asserted explicitly instead of being
    // silently dropped from the record comparison.
    assert.equal(Number.isFinite(recordBefore.recoveryCutoff), true, 'the previous record carries a finite readiness fence');
    assert.equal(Number.isFinite(recordAfter.recoveryCutoff), true, 'the record still carries a finite readiness fence');
    assert.equal(recordAfter.recoveryCutoff >= recordBefore.recoveryCutoff, true,
      'the readiness fence is monotone: ' + recordAfter.recoveryCutoff + ' >= ' + recordBefore.recoveryCutoff);
    const same = { ...recordAfter, consumed: recordBefore.consumed, highWater: recordBefore.highWater,
      recoveryCutoff: recordBefore.recoveryCutoff };
    assert.deepEqual(same, recordBefore, 'the shot is only fenced: no learning, no Manual change');
    assert.deepEqual(recordAfter.programs, recordBefore.programs);
    const ignored = h.status().decisions.find(d => d.reason === 'manual_shot_ignored' && d.shotId === 'hash-manual-history');
    assert.ok(ignored, 'the shot is reported as ignored');
    assert.equal(ignored.profileHash, HOST_HASH);
    assert.equal(ignored.basis, 'known_manual_hash', 'the hash the shot carries owns the Manual choice');
  } finally { h.plugin.onUnload(); }
});

// Acceptance 5 boundary on an old (name-only) host: the readiness fence rejects a shot stamped at or before the moment
// this instance became ready, and accepts one genuinely after it. The clock is explicit and ticked, so neither boundary
// depends on real elapsed time.
test('a name-only host rejects shots at or before readiness and learns from one genuinely after it', async () => {
  const clock = controlledClock(Date.parse('2026-11-26T12:00:00.000Z'));
  const h = harness({ clock, shots: [] });
  h.history = []; // nothing in history: only the readiness fence can reject the boundary shots
  try {
    await h.start();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().profile.compatibility, 'name');
    const readyAt = clock.now;
    const record = machineRecord(h.stored());
    assert.equal(Number.isFinite(record.recoveryCutoff), true, 'readiness recorded a finite fence');
    assert.equal(record.recoveryCutoff >= readyAt, true, 'the fence is at or after the readiness instant');
    assert.equal(record.highWater, -1, 'an empty history leaves the fence as the only guard');

    // Both boundary shots are stamped strictly after the history fence, so the history cannot be what rejects them.
    const before = shot('before-ready');
    before.timestamp = new Date(readyAt - 1000).toISOString();
    const at = shot('at-ready');
    at.timestamp = new Date(readyAt).toISOString();
    for (const boundary of [before, at]) {
      assert.equal(Date.parse(boundary.timestamp) > record.highWater, true,
        boundary.id + ' is newer than the history fence, so only the readiness cutoff can exclude it');
    }
    h.shots.push(before, at);
    await h.store('before-ready');
    await h.store('at-ready');
    assert.equal(h.posts.length, 0, 'AT_OR_BEFORE_READINESS_LEARNED: a shot stamped at or before readiness was learned');
    assert.equal(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'before-ready'), true);
    assert.equal(h.status().decisions.some(d => d.reason === 'old_or_duplicate_shot' && d.shotId === 'at-ready'), true);

    // A shot genuinely after readiness still teaches, and the fence never moves backwards.
    clock.tick(1000);
    const after = shot('after-ready');
    after.timestamp = new Date(clock.now).toISOString();
    h.shots.push(after);
    await h.store('after-ready');
    assert.equal(h.posts.length, 1, 'a shot after readiness still learns on a name-only host');
    assert.ok(Math.abs(h.posts[0].flowMultiplier - 1.45) < 0.01);
    const later = machineRecord(h.stored());
    assert.equal(Number.isFinite(later.recoveryCutoff), true, 'the fence stays finite');
    assert.equal(later.recoveryCutoff >= record.recoveryCutoff, true, 'the fence stayed monotone');
  } finally { h.plugin.onUnload(); }

  // Discrimination proof: with the readiness fence removed from the same compiled bundle, the SAME boundary fixture
  // learns. Without this the test could pass on the history fence alone and never exercise the cutoff.
  const unfenced = payload.plugin
    .split("    m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());\n").join('')
    .split('    m.recoveryCutoff = Math.max(m.recoveryCutoff, Date.now());\n').join('');
  assert.notEqual(unfenced, payload.plugin, 'the cutoff enforcement was removed from the mutated copy');
  const probeClock = controlledClock(Date.parse('2026-11-26T12:00:00.000Z'));
  const probe = harness({ clock: probeClock, shots: [], source: unfenced });
  probe.history = [];
  try {
    await probe.start();
    const atReady = shot('at-ready');
    atReady.timestamp = new Date(probeClock.now).toISOString();
    probe.shots.push(atReady);
    await probe.store('at-ready');
    assert.equal(probe.posts.length, 1,
      'CUTOFF_PROBE_NOT_DISCRIMINATING: without the cutoff the same boundary shot must learn');
  } finally { probe.plugin.onUnload(); }
});
