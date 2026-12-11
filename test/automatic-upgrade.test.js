// Unattended automatic upgrade contract (PR11): Decaid polls and replaces plugin instances itself, so an enabled
// plugin must finish its own startup after the replacement without an operator turning calibration off, waiting for an
// attended update, reopening the panel, choosing a mode or pressing Check again.
//
// The new side is the real compiled bundle from tools/build-plugin (the bytes the packaging gate compares with the
// installable artifact). The old side is the exact plugin bundle of tag v2.0.4 (commit
// a4abe61f5f905dd15c9bd967dd599a087d868387): test/legacy/v2.0.4-plugin.js and test/legacy/v2.0.4-manifest.json are
// byte-identical copies, pinned below by SHA-256. Both run on the same host simulation as test/plugin.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

// The controller harness, its controlled clock and its fixtures are shared with the main regression module, which
// keeps this suite on exactly the host behavior the rest of the tests use instead of a second hand-written host.
function shared() {
  const file = path.join(__dirname, 'plugin.test.js');
  const text = fs.readFileSync(file, 'utf8');
  const index = text.indexOf('\ntest(');
  assert.ok(index > 0, 'the shared harness prefix is present');
  const moduleContext = { exports: {} };
  const compile = vm.runInThisContext(Module.wrap(text.slice(0, index) +
    '\nmodule.exports = { harness, controlledClock, controlledTimers, profile, profileHashOf, serial, shot };\n'), { filename: file });
  compile(moduleContext.exports, Module.createRequire(file), moduleContext, file, __dirname);
  return moduleContext.exports;
}
const { harness, controlledClock, controlledTimers, profile, profileHashOf, serial, shot } = shared();
const { buildPlugin } = require('../tools/build-plugin');

const legacyDir = path.join(__dirname, 'legacy');
const legacySource = fs.readFileSync(path.join(legacyDir, 'v2.0.4-plugin.js'), 'utf8');
const legacyManifest = fs.readFileSync(path.join(legacyDir, 'v2.0.4-manifest.json'), 'utf8');
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
// Provenance: these bytes are the published v2.0.4 tag, not a newly downloaded release ZIP.
assert.equal(sha256(legacySource), '873789c515fa6ea481d7bca93c433dc78a69b8ce053421f10c0b9f4e06833690');
assert.equal(sha256(legacyManifest), 'aa9fa36d9069eaab2f397d08d690fe05a5d102747d05233f438588da80b92a22');
assert.equal(JSON.parse(legacyManifest).version, '2.0.4');
const legacySettings = { Enabled: true, ExpectedSerial: serial };

// The host loads the replacement plugin under the same ID with the settings the operator already had, and the plugin
// reads the same `calibration-v2` key it wrote before. `saved` is what the old instance actually had acknowledged.
async function oldInstance() {
  const old = harness({ source: legacySource });
  await old.start(legacySettings);
  assert.equal(old.status().ready, true);
  return old;
}

test('an enabled reload during espresso resumes its own startup once the machine is idle, with no operator action', async () => {
  const old = await oldInstance();
  const saved = old.stored(), machine = old.current;
  old.plugin.onUnload();
  const next = harness({ saved });
  next.current = machine;
  try {
    next.state = 'espresso';
    await next.start(legacySettings);
    const waiting = next.status();
    assert.equal(waiting.enabled, true, 'the stored Enabled:true survives the replacement');
    assert.equal(waiting.ready, false, 'a busy machine is never armed');
    assert.equal(waiting.held, null, 'ordinary startup availability is not a recovery pause');
    assert.equal(waiting.startup.reason, 'enable_only_while_idle');
    assert.equal(waiting.startup.automatic, true);
    assert.equal(waiting.canRetryRead, false, 'waiting for the machine is not routed through Check again');
    assert.equal(next.posts.length, 0, 'no calibration command while unarmed');
    next.state = 'idle';
    await next.event('stateUpdate', {});
    await next.settle();
    const ready = next.status();
    assert.equal(ready.ready, true, 'UNATTENDED_UPDATE_STUCK_AT_IDLE: preserved Enabled must resume safely');
    assert.equal(ready.held, null); assert.equal(ready.startup, null);
    assert.equal(ready.target.serial, serial);
    assert.equal(next.posts.length, 0, 'resuming startup never sends a calibration command');
    assert.equal(ready.decisions.some(d => d.reason === 'startup_waiting' && d.automaticResume === true), true);
    assert.equal(ready.decisions.some(d => d.reason === 'startup_resumed'), true);
  } finally { next.plugin.onUnload(); }
});

test('a 2.0.4 ledger on an idle machine is adopted automatically, keeps its record and sends no command', async () => {
  const old = await oldInstance();
  await old.store('new'); // a real fitted shot: the old instance learned and applied a value
  const saved = old.stored(), machine = old.current, record = saved.machines['s:' + serial];
  assert.ok(record.consumed.includes('new'), 'the old instance consumed the shot it learned from');
  assert.equal(saved.version, 2);
  old.plugin.onUnload();
  const next = harness({ saved });
  next.current = machine;
  next.shots = [];
  try {
    await next.start(legacySettings);
    const s = next.status();
    assert.equal(s.ready, true, 'an idle replacement arms itself');
    assert.equal(s.held, null); assert.equal(s.startup, null);
    assert.equal(s.enabled, true);
    assert.equal(next.posts.length, 0, 'the update itself sends no calibration command');
    assert.equal(next.current, machine, 'the live machine value is never reset or forced off');
    const after = next.stored();
    assert.equal(after.version, 2, 'the storage schema version is unchanged');
    assert.equal(after.lastRecovery, undefined, 'no recovery record is invented by an update');
    assert.equal(after.pending, null);
    const kept = after.machines['s:' + serial];
    assert.ok(kept, 'the per-machine ledger record stays under the same key');
    assert.deepEqual(kept.consumed, record.consumed, 'the consumed shot ledger persists');
    assert.equal(kept.highWater, record.highWater, 'the history fence persists');
    assert.deepEqual(Object.keys(kept.programs), Object.keys(record.programs), 'the automatic program record persists');
    assert.equal(kept.identityResolved[s.profile.hash].mode, 'auto', 'the valid unseen host hash defaults to Automatic');
    assert.equal(s.profile.mode, 'auto');
    assert.equal(next.posts.length, 0);
  } finally { next.plugin.onUnload(); }
});

test('a 2.0.4 title-keyed Manual value is preserved but never silently promoted by the replacement', async () => {
  const old = await oldInstance();
  await old.mode('manual', 1.4);
  const saved = old.stored(), machine = old.current;
  assert.equal(machine, 1.4);
  assert.equal(saved.machines['s:' + serial].overrides['t:Trial'], 1.4);
  old.plugin.onUnload();
  const next = harness({ saved });
  next.current = machine;
  try {
    await next.start(legacySettings);
    const s = next.status();
    assert.equal(s.ready, true);
    assert.equal(next.posts.length, 0, 'the old name choice is not applied as a hash-owned Manual command');
    assert.equal(s.profile.mode, 'auto', 'an unseen content hash runs Automatic, exactly as before this correction');
    assert.equal(s.profile.manualValue, null);
    assert.equal(next.stored().machines['s:' + serial].overrides['t:Trial'], 1.4, 'the old record is left exactly as stored');
    assert.deepEqual(next.stored().machines['s:' + serial].bindings, {}, 'nothing is promoted into the hash namespace');
    const issue = s.identity;
    assert.equal(issue.reason, 'legacy_manual_rebinding_available');
    assert.equal(issue.available, true); assert.equal(issue.optional, true); assert.equal(issue.value, 1.4);
    assert.equal(s.profile.owner.remembered, false);
    // The optional rebinding the upgraded instance offers is still storage-only and staged: it never sends the value,
    // and a later restart keeps it exactly as staged instead of applying it.
    const rebind = await next.mode('manual', 1.4, { binding: true, source: issue.source, context: issue.context,
      profileKey: issue.profileKey, profileHash: issue.profileHash });
    const rebound = JSON.parse(rebind.body);
    assert.equal(rebind.status, 200); assert.equal(rebound.saved, true); assert.equal(rebound.calibrationCommandSent, false);
    const staged = next.stored().machines['s:' + serial].bindings[issue.hash];
    assert.equal(staged.value, 1.4); assert.equal(staged.staged, true);
    assert.equal(next.posts.length, 0, 'the optional rebinding sends no calibration command');
    assert.equal(next.status().profile.awaitingApply, true);
    next.plugin.onUnload();
    const restart = harness({ saved: next.stored() });
    restart.current = 1.4;
    try {
      await restart.start({ Enabled: true });
      assert.equal(restart.status().ready, true);
      assert.equal(restart.status().profile.mode, 'manual');
      assert.equal(restart.status().profile.awaitingApply, true);
      assert.equal(restart.posts.length, 0, 'a staged rebinding is never applied by a restart or an update');
    } finally { restart.plugin.onUnload(); }
  } finally { next.plugin.onUnload(); }
});

test('a stored Enabled:false replacement stays inert: late events arm nothing and write nothing', async () => {
  const old = await oldInstance();
  const saved = old.stored();
  old.plugin.onUnload();
  const next = harness({ saved });
  try {
    await next.start({ Enabled: false, ExpectedSerial: serial });
    const s = next.status();
    assert.equal(s.enabled, false, 'the stored Enabled:false is preserved, never turned on by the update');
    assert.equal(s.ready, false); assert.equal(s.held, null); assert.equal(s.startup, null);
    assert.equal(next.writes.length, 0, 'a disabled replacement never writes its ledger');
    assert.equal(next.posts.length, 0);
    await next.event('stateUpdate', {});
    await next.event('shotStored', { id: 'late' });
    await next.event('workflowUpdated', next.workflow);
    await next.settle();
    assert.equal(next.status().ready, false, 'a disabled plugin never arms');
    assert.equal(next.posts.length, 0, 'late events send no calibration command');
    assert.equal(next.writes.length, 0, 'late events write no calibration state');
    assert.equal(next.calls.filter(c => c.method === 'POST').length, 0);
  } finally { next.plugin.onUnload(); }
});

test('unreadable settings never implicitly enable the replacement', async () => {
  const old = await oldInstance();
  const saved = old.stored();
  old.plugin.onUnload();
  for (const settings of [null, {}, { Enabled: 'true' }]) {
    const next = harness({ saved });
    try {
      await next.start(settings);
      assert.equal(next.status().enabled, false, String(JSON.stringify(settings)));
      assert.equal(next.status().ready, false, String(JSON.stringify(settings)));
      assert.equal(next.posts.length, 0);
    } finally { next.plugin.onUnload(); }
  }
  const undef = harness({ saved });
  try {
    undef.plugin.onLoad(undefined);
    await undef.event('storageRead', { key: 'calibration-v2', value: saved });
    assert.equal(undef.status().enabled, false, 'no settings object at all');
    assert.equal(undef.status().ready, false);
    assert.equal(undef.posts.length, 0);
  } finally { undef.plugin.onUnload(); }
});

test('offline startup waits without a recovery pause and resumes by itself when the machine returns', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock), h = harness({ clock, timers });
  h.response = u => u.pathname.endsWith('/machine/info') ? { ok: false, status: 503, json: async () => ({}) } : null;
  try {
    const start = h.start();
    await new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 10 && timers.size; i++) await timers.next();
    await start;
    const waiting = h.status();
    assert.equal(waiting.held, null, 'an unreadable machine at startup is not a consent question');
    assert.equal(waiting.startup.reason, 'read_failed:/machine/info');
    assert.equal(waiting.canRetryRead, false);
    assert.equal(waiting.calibrationWritesAllowed, false);
    assert.equal(timers.size, 1, 'exactly one bounded recheck is pending, not a storm');
    h.response = null;
    // The pending recheck is the only trigger: no event, no operator call.
    await timers.next();
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().held, null); assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
    assert.equal(timers.size, 0, 'the recheck chain stops once startup is ready');
  } finally { h.plugin.onUnload(); }
});

test('a connecting or disconnected machine is rechecked automatically instead of becoming a permanent pause', async () => {
  const h = harness();
  h.connection = 'connecting';
  try {
    await h.start();
    let s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.startup.reason, 'machine_connection_uncertain');
    assert.equal(h.posts.length, 0);
    h.connection = 'disconnected';
    h.clock.tick(600);
    await h.event('stateUpdate', {});
    s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.startup.reason, 'no_current_machine');
    h.connection = 'connected';
    h.clock.tick(600);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.status().target, { model: 'DE1Pro', serial });
  } finally { h.plugin.onUnload(); }
});

test('startup rechecks stay serialized, throttled and are canceled by unload', async () => {
  const h = harness();
  h.state = 'espresso';
  let active = 0, peak = 0, observations = 0;
  h.hook = async u => {
    if (!u.pathname.endsWith('/devices')) return;
    active++; observations++; peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
  };
  try {
    await h.start();
    const initial = h.status().startup.attempts;
    // A same-clock burst is coalesced: only the first event of the window runs an observation.
    for (let i = 0; i < 4; i++) await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().startup.attempts - initial <= 1, true, 'a same-clock burst runs at most one recheck');
    // Spaced genuine events each run exactly one bounded observation, and never two at once.
    for (let i = 0; i < 3; i++) {
      h.clock.tick(600);
      await h.event('stateUpdate', {});
      await h.settle();
    }
    assert.equal(h.status().startup.attempts - initial >= 3, true, 'spaced events each perform one bounded recheck');
    assert.equal(peak, 1, 'startup rechecks never overlap the serialized chain');
    assert.equal(observations, 2 * h.status().startup.attempts, 'one observation per recheck, none doubled');
    assert.equal(h.posts.length, 0);
    h.plugin.onUnload();
    const after = h.calls.length;
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.calls.length, after, 'an unloaded controller never resumes through a later callback');
  } finally { h.plugin.onUnload(); }
});

test('a retained pre-dispatch intent survives the replacement paused, with zero replayed commands', async () => {
  // The durable intent write is stored, its acknowledgement is lost before dispatch.
  const seed = harness({ ackAt: 3 });
  await seed.start();
  await seed.store();
  const saved = seed.stored(), intentBytes = JSON.stringify(saved.pending);
  assert.equal(seed.posts.length, 0, 'no command was dispatched before the replacement');
  assert.ok(saved.pending, 'the intent is retained durably');
  seed.plugin.onUnload();
  const next = harness({ saved });
  next.state = 'espresso';
  try {
    await next.start({ Enabled: true });
    assert.equal(next.status().held, 'unresolved_write_intent');
    assert.equal(next.status().startup, null, 'a retained intent is not ordinary startup availability');
    next.state = 'idle';
    await next.event('stateUpdate', {});
    await next.settle();
    assert.equal(next.status().held, 'unresolved_write_intent', 'automatic startup never clears a retained intent');
    assert.equal(next.status().ready, false);
    assert.equal(next.posts.length, 0, 'the intent is never replayed by the update');
    assert.equal(JSON.stringify(next.stored().pending), intentBytes, 'intent bytes and provenance are unchanged');
  } finally { next.plugin.onUnload(); }
});

test('an uncertain write stays paused across the replacement at both ACK and verification boundaries', async () => {
  for (const [label, options, prepare] of [
    ['lost acknowledgement', { ackAt: 3 }, async h => { await h.store(); }],
    ['failed verification', {}, async h => { h.wrongReadback = true; await h.store(); }],
  ]) {
    const seed = harness(options);
    await seed.start();
    await prepare(seed);
    const saved = seed.stored(), intentBytes = JSON.stringify(saved.pending);
    assert.equal(seed.status().held !== null, true, label);
    assert.ok(saved.pending, label + ': the intent is retained');
    const posted = seed.posts.length;
    seed.plugin.onUnload();
    const next = harness({ saved });
    try {
      await next.start({ Enabled: true });
      const s = next.status();
      assert.equal(s.held, 'unresolved_write_intent', label);
      assert.equal(s.ready, false, label);
      assert.equal(next.posts.length, 0, label + ': the update is never proof the command finished');
      assert.equal(JSON.stringify(next.stored().pending), intentBytes, label + ': intent bytes are preserved');
      await next.event('stateUpdate', {});
      await next.settle();
      assert.equal(next.status().held, 'unresolved_write_intent', label + ': a routine event never resumes it');
      assert.equal(next.posts.length, 0, label);
      assert.equal(posted > 0, label !== 'lost acknowledgement', label + ': the old instance is the only one that may have dispatched');
      // The explicit settled recovery is still the only way on, and it never resends the command.
      const review = (await next.view()).recovery;
      assert.equal(review.action, 'reload_current');
      assert.equal(review.requiresSettledConfirmation, true);
    } finally { next.plugin.onUnload(); }
  }
});

test('a delayed old-generation storage acknowledgement never completes the new instance write', async () => {
  const old = harness();
  await old.start();
  const seed = old.stored(), oldToken = seed.writeToken;
  old.plugin.onUnload();
  const next = harness({ saved: seed });
  try {
    // The replacement's own write is accepted by the store, only its acknowledgement is held back.
    next.holdAckAt = 1;
    const start = next.start({ Enabled: true });
    await next.waitAck();
    const own = next.stored().writeToken;
    assert.ok(own && own !== oldToken, 'the replacement names its own write');
    await next.event('storageWrite', { writeToken: oldToken });
    await next.settle();
    assert.equal(next.status().ready, false, 'an old-generation acknowledgement does not finish the new write');
    next.releaseAck();
    await start;
    assert.equal(next.status().ready, true);
    assert.equal(next.posts.length, 0);
  } finally { next.plugin.onUnload(); }
});

test('a shot fired during the deferred startup cannot teach later, while a genuinely new shot still can', async () => {
  const h = harness();
  h.state = 'espresso';
  try {
    await h.start();
    assert.equal(h.status().startup.reason, 'enable_only_while_idle');
    // The shot is recorded by the host while the replacement is still unready; its event is reported to the plugin.
    const during = shot('during', 1.3, 2);
    h.shots.push(during);
    h.history = [{ timestamp: during.timestamp }];
    await h.event('shotStored', { id: 'during' });
    assert.equal(h.status().shotsSkippedWhilePaused.count >= 1, true, 'the shot is reported as skipped, not evaluated');
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    const posted = h.posts.length;
    assert.equal(posted, 0, 'the startup fingerprint write sends no calibration command');
    // A delayed delivery of the same shot after readiness must not teach Auto.
    await h.event('shotStored', { id: 'during' });
    await h.settle();
    assert.equal(h.posts.length, posted, 'a pre-readiness shot is never learned as new');
    assert.equal(h.status().decisions[0].reason, 'old_or_duplicate_shot');
    // A genuinely new eligible shot after readiness still learns normally: record it on the same clock, after advancing
    // it, rather than stamping it into the future of a frozen clock.
    h.clock.tick(3000); // past readiness and past the fenced history entry (12:00:02)
    const fresh = shot('fresh', 1.45, 5);
    fresh.timestamp = new Date(h.clock.now).toISOString();
    h.shots.push(fresh);
    await h.event('shotStored', { id: 'fresh' });
    await h.settle();
    assert.equal(h.posts.length, 1, 'a new eligible shot still calibrates');
  } finally { h.plugin.onUnload(); }
});

test('a shot that was active while the instance was not ready cannot teach, even when its history entry never appears', async () => {
  // The host records the shot while the replacement is waiting and delivers it only afterwards, and its history page
  // never shows it (a delayed history update). Readiness is still the fence: the shot was taken before it.
  const clock = controlledClock(Date.parse('2026-11-26T12:00:02.000Z'));
  const active = shot('active-at-update', 1.45, 1);
  const h = harness({ clock, shots: [active] });
  try {
    h.state = 'espresso';
    await h.start();
    clock.tick(20000);
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    const posted = h.posts.length;
    assert.equal(posted, 0, 'the startup write sends no calibration command');
    await h.event('shotStored', { id: 'active-at-update' });
    await h.settle();
    assert.equal(h.posts.length, posted, 'ACTIVE_AT_UPDATE_LEARNED: a not-yet-in-history shot from before readiness taught Auto');
    assert.equal(h.status().decisions[0].reason, 'old_or_duplicate_shot');
    // A genuinely new shot recorded after readiness still learns: the fence excludes the past, not the future, and the
    // shot is recorded on the same clock after advancing it (no future stamp ahead of the clock).
    clock.tick(1000);
    const fresh = shot('fresh', 1.45, 30);
    fresh.timestamp = new Date(clock.now).toISOString();
    h.shots.push(fresh);
    await h.event('shotStored', { id: 'fresh' });
    await h.settle();
    assert.equal(h.posts.length, posted + 1, 'a genuinely new post-readiness shot still calibrates');
  } finally { h.plugin.onUnload(); }
});

test('a shot reported while the replacement is still unready is excluded even when the host clock skips ahead', async () => {
  // The initial arming pass is not covered by `startup` or `held`; a shot delivered inside that window (here during the
  // startup write acknowledgement) must still be reported and excluded, not silently dropped and later learned.
  const clock = controlledClock(Date.parse('2026-11-26T12:00:02.000Z'));
  const during = shot('during-arming', 1.45, 9); // the host's shot clock runs ahead of the plugin clock
  const h = harness({ clock, shots: [during] });
  try {
    let delivered = null;
    h.ackHook = () => { h.ackHook = null; delivered = h.event('shotStored', { id: 'during-arming' }); };
    await h.start();
    await delivered;
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().shotsSkippedWhilePaused.count >= 1, true, 'an unready delivery is reported as skipped');
    const posted = h.posts.length;
    await h.event('shotStored', { id: 'during-arming' });
    await h.settle();
    assert.equal(h.posts.length, posted, 'UNREADY_SHOT_LEARNED: the unready shot is fenced by its reported id');
  } finally { h.plugin.onUnload(); }
});

test('a burst of machine events cannot run one full startup observation each', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  try {
    h.state = 'espresso';
    await h.start();
    const before = { calls: h.calls.length, attempts: h.status().startup.attempts };
    for (let i = 0; i < 20; i++) await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().startup.attempts - before.attempts <= 1, true,
      'UNATTENDED_STARTUP_EVENTS_NOT_THROTTLED: a same-clock event burst caused ' +
      (h.status().startup.attempts - before.attempts) + ' rechecks');
    const reads = h.calls.slice(before.calls).filter(c => c.url && c.method !== 'POST').length;
    assert.equal(reads <= 8, true, 'at most one bounded observation for the burst, got ' + reads);
    // The first idle event after a quiet period still resumes immediately: the throttle coalesces bursts, it does not
    // delay a genuine transition.
    h.state = 'idle';
    clock.tick(60000);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true, 'the idle transition still resumes the startup');
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
  // And the immediate busy -> idle case: the very next event after the wait begins is never throttled.
  const quick = harness({ clock: controlledClock() });
  quick.state = 'espresso';
  try {
    await quick.start();
    quick.state = 'idle';
    await quick.event('stateUpdate', {});
    await quick.settle();
    assert.equal(quick.status().ready, true, 'the first idle event resumes immediately');
  } finally { quick.plugin.onUnload(); }
});

test('a stable already-applied reload keeps Manual and Auto records and sends nothing', async () => {
  const seed = harness();
  await seed.start();
  await seed.mode('manual', 1.4);
  assert.equal(seed.current, 1.4);
  const saved = seed.stored();
  seed.plugin.onUnload();
  const next = harness({ saved });
  next.current = 1.4;
  try {
    await next.start({ Enabled: true });
    const s = next.status();
    assert.equal(s.ready, true); assert.equal(s.held, null);
    assert.equal(s.profile.mode, 'manual');
    assert.equal(s.profile.manualValue, 1.4);
    assert.equal(s.profile.rememberedManual, 1.4);
    assert.equal(next.posts.length, 0, 'a stable, already-applied reload sends no command');
    assert.equal(next.stored().machines['s:' + serial].bindings[s.profile.hash].value, 1.4);
  } finally { next.plugin.onUnload(); }
});

test('an old name-only host reloads without an operator and keeps its exact-name ownership', async () => {
  const seed = harness();
  seed.noProfileHash = true;
  await seed.start();
  await seed.mode('manual', 1.4);
  const saved = seed.stored();
  seed.plugin.onUnload();
  const next = harness({ saved });
  next.noProfileHash = true;
  next.current = 1.4;
  try {
    await next.start({ Enabled: true });
    const s = next.status();
    assert.equal(s.ready, true, 'a name-only host is not a second-class upgrade');
    assert.equal(s.profile.compatibility, 'name');
    assert.equal(s.profile.mode, 'manual');
    assert.equal(s.profile.manualValue, 1.4);
    assert.equal(next.posts.length, 0, 'the guarded recall sees the machine already at the stored value');
    assert.equal(next.stored().machines['s:' + serial].overrides['t:Trial'], 1.4);
  } finally { next.plugin.onUnload(); }
  // Hash-owned values are never applied by name either: the same ledger on a hash-reporting host adopts the live value.
  const hash = harness({ saved: next.stored() });
  hash.current = 1.4;
  try {
    await hash.start({ Enabled: true });
    assert.equal(hash.status().ready, true);
    assert.equal(hash.status().profile.compatibility, null);
    assert.equal(hash.posts.length, 0);
  } finally { hash.plugin.onUnload(); }
});

test('non-startup safety pauses are never auto-resumed by the deferred startup path', async () => {
  // Storage uncertainty, an outside calibration conflict, malformed identity and malformed saved state each keep their
  // own explicit recovery: an unattended update does not silently clear them.
  const storage = harness(); await storage.start(); storage.failStorage = true; await storage.store();
  try {
    assert.equal(storage.status().held, 'storage_write_failed');
    assert.equal(storage.status().startup, null);
    await storage.event('stateUpdate', {});
    await storage.settle();
    assert.equal(storage.status().held, 'storage_write_failed', 'storage uncertainty is not startup availability');
  } finally { storage.plugin.onUnload(); }

  const seed = harness(); await seed.start(); await seed.mode('manual', 1.13);
  const saved = seed.stored(); seed.plugin.onUnload();
  const conflict = harness({ saved }); conflict.current = 1.3;
  try {
    await conflict.start({ Enabled: true });
    assert.equal(conflict.status().held, 'external_change_detected', 'an outside calibration change still pauses');
    assert.equal(conflict.status().startup, null);
    assert.equal(conflict.posts.length, 0);
    await conflict.event('stateUpdate', {});
    await conflict.settle();
    assert.equal(conflict.status().held, 'external_change_detected');
  } finally { conflict.plugin.onUnload(); }

  const badIdentity = harness(); badIdentity.machine = { model: 'DE1Pro', serialNumber: '0' };
  try {
    await badIdentity.start();
    assert.equal(badIdentity.status().held, 'invalid_machine_identity');
    assert.equal(badIdentity.status().startup, null);
  } finally { badIdentity.plugin.onUnload(); }

  const ambiguous = harness(); ambiguous.devices = [{ name: 'DE1', id: 'usb-a', type: 'machine', state: 'connected', available: true },
    { name: 'DE1', id: 'usb-b', type: 'machine', state: 'connected', available: true }];
  try {
    await ambiguous.start();
    assert.equal(ambiguous.status().held, 'ambiguous_current_machine');
    assert.equal(ambiguous.status().startup, null);
  } finally { ambiguous.plugin.onUnload(); }

  const corrupt = harness({ saved: { version: 1, machines: {} } }); await corrupt.start();
  try {
    assert.equal(corrupt.status().held, 'invalid_saved_state');
    assert.equal(corrupt.status().startup, null);
    await corrupt.event('stateUpdate', {});
    await corrupt.settle();
    assert.equal(corrupt.status().held, 'invalid_saved_state');
  } finally { corrupt.plugin.onUnload(); }
});

test('the master setting still governs every write of a replacement instance', async () => {
  const seed = harness(); await seed.start(); const saved = seed.stored(); seed.plugin.onUnload();
  const h = harness({ saved }); h.state = 'espresso';
  try {
    await h.start({ Enabled: true });
    assert.equal(h.status().startup.reason, 'enable_only_while_idle');
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().calibrationWritesAllowed, true);
    // A disabled instance of the same ledger never writes, even when every event arrives.
    h.plugin.onUnload();
    const off = harness({ saved: h.stored() });
    await off.start({ Enabled: false });
    await off.event('stateUpdate', {});
    await off.event('shotStored', { id: 'late' });
    await off.settle();
    assert.equal(off.posts.length, 0);
    off.plugin.onUnload();
  } finally { h.plugin.onUnload(); }
});

// ---------------------------------------------------------------------------------------------------------------
// Shared-host lifecycle: the real automatic replacement path, derived from the pinned Decaid source
// (.lane/unattended-host-evidence/{plugin_manager,plugin_loader_service,plugin_source_service}.dart) and not from a
// saved-object shortcut:
//
//   * PluginLoaderService._loadPlugin reads the installed plugin.js, then _pluginSettingsForLoad = the *stored ordinary
//     settings* reconciled with the installed manifest (defaults only fill gaps), then manager.loadPlugin.
//   * PluginManager.loadPlugin awaits _unloadPlugin(id), takes generation+1, evaluates the new bundle in a fresh JS
//     scope and calls plugin.onLoad(settings).
//   * _unloadPlugin calls onUnload, drops the retiring generation's timers/resources and drains that generation's
//     outstanding pluginStorage writes before the new load proceeds.
//   * _handlePluginStorage: read -> await kv.get then dispatch storageRead only while that generation is current;
//     write -> await kv.set (durable commit) then dispatch storageWrite (the ACK) only while that generation is current.
//
// The host owns the persisted settings, the single KV store, the generations and the callback routing, so a test never
// supplies Enabled or a saved snapshot: it installs a package and uses the plugin like the tablet does. Durable commit
// and ACK can be delayed/failed independently, which is what lets a replacement land exactly at a write boundary.
const PACKAGE_ID = 'auto-flow-cal.reaplugin';
const STORAGE_KEY = 'calibration-v2';
const legacyManifestJson = JSON.parse(legacyManifest);
const currentPackage = buildPlugin();
assert.equal(currentPackage.manifest.id, PACKAGE_ID);
const legacyPackage = { manifest: legacyManifestJson, bundle: legacySource };
const currentInstall = { manifest: currentPackage.manifest, bundle: currentPackage.plugin };

// The complete, public-safe host workflow observations supplied by the host lane (the same artifact embedded in
// test/host-oracle.test.js): a workflow UUID, the demo profile and settings, and the two host-computed content hashes.
// Those hashes are opaque host values here and are never recomputed; no host-version, hardware or current-host
// guarantee is claimed. They are copied literally so this suite needs nothing from .lane at run time.
const HOST_OBSERVATIONS =   {
    "initial": {
      "id": "d535f8ac-87de-4f85-9850-f111e997b6d6",
      "name": "Workflow",
      "description": "Description",
      "profileHash": "profile:d6a3434eb5d67442b678",
      "profile": {
        "version": "1.0",
        "title": "Default",
        "notes": "Default notes",
        "author": "Decent",
        "beverage_type": "espresso",
        "steps": [
          {
            "name": "Free flow",
            "pump": "pressure",
            "transition": "fast",
            "exit": null,
            "volume": 0,
            "seconds": 120,
            "weight": null,
            "temperature": 90,
            "sensor": "coffee",
            "pressure": 7.5,
            "limiter": null
          }
        ],
        "target_volume": null,
        "target_weight": null,
        "target_volume_count_start": 0,
        "tank_temperature": 0
      },
      "context": {
        "targetDoseWeight": 18,
        "targetYield": 36
      },
      "steamSettings": {
        "targetTemperature": 150,
        "duration": 50,
        "flow": 0.8,
        "stopAtTemperature": 0
      },
      "hotWaterData": {
        "targetTemperature": 75,
        "duration": 30,
        "volume": 50,
        "flow": 10
      },
      "rinseData": {
        "targetTemperature": 90,
        "duration": 10,
        "flow": 6
      }
    },
    "metadataOnly": {
      "id": "d535f8ac-87de-4f85-9850-f111e997b6d6",
      "name": "Workflow",
      "description": "Description",
      "profileHash": "profile:d6a3434eb5d67442b678",
      "profile": {
        "version": "1.0",
        "title": "Unsaved smoke rename",
        "notes": "Smoke notes",
        "author": "Smoke author",
        "beverage_type": "espresso",
        "steps": [
          {
            "name": "Free flow",
            "pump": "pressure",
            "transition": "fast",
            "exit": null,
            "volume": 0,
            "seconds": 120,
            "weight": null,
            "temperature": 90,
            "sensor": "coffee",
            "pressure": 7.5,
            "limiter": null
          }
        ],
        "target_volume": null,
        "target_weight": null,
        "target_volume_count_start": 0,
        "tank_temperature": 0
      },
      "context": {
        "targetDoseWeight": 18,
        "targetYield": 36
      },
      "steamSettings": {
        "targetTemperature": 150,
        "duration": 50,
        "flow": 0.8,
        "stopAtTemperature": 0
      },
      "hotWaterData": {
        "targetTemperature": 75,
        "duration": 30,
        "volume": 50,
        "flow": 10
      },
      "rinseData": {
        "targetTemperature": 90,
        "duration": 10,
        "flow": 6
      }
    },
    "unsavedContentEdit": {
      "id": "d535f8ac-87de-4f85-9850-f111e997b6d6",
      "name": "Workflow",
      "description": "Description",
      "profileHash": "profile:9c5727792a33f3004725",
      "profile": {
        "version": "1.0",
        "title": "Unsaved smoke rename",
        "notes": "Smoke notes",
        "author": "Smoke author",
        "beverage_type": "espresso",
        "steps": [
          {
            "name": "Free flow",
            "pump": "pressure",
            "transition": "fast",
            "exit": null,
            "volume": 0,
            "seconds": 120,
            "weight": null,
            "temperature": 90,
            "sensor": "coffee",
            "pressure": 7.5,
            "limiter": null
          }
        ],
        "target_volume": null,
        "target_weight": 47,
        "target_volume_count_start": 0,
        "tank_temperature": 0
      },
      "context": {
        "targetDoseWeight": 18,
        "targetYield": 36
      },
      "steamSettings": {
        "targetTemperature": 150,
        "duration": 50,
        "flow": 0.8,
        "stopAtTemperature": 0
      },
      "hotWaterData": {
        "targetTemperature": 75,
        "duration": 30,
        "volume": 50,
        "flow": 10
      },
      "rinseData": {
        "targetTemperature": 90,
        "duration": 10,
        "flow": 6
      }
    }
  };

function sharedHost(options = {}) {
  // One clock (and, when a test needs to fire deadlines deterministically, one timer queue) is shared by every
  // generation this host loads, so a replacement never rewinds or re-bases time between handoffs.
  const clock = options.clock || controlledClock();
  const schedule = options.timers ? options.timers.setTimeout : (fn, delay) => setTimeout(fn, delay >= 5000 ? 10 : delay);
  const unschedule = options.timers ? options.timers.clearTimeout : clearTimeout;
  const prefs = new Map();                    // persisted ordinary settings, keyed like plugin.settings.<id>
  const kv = new Map();                       // namespace -> Map(key -> deep-cloned value): durable commits only
  const posts = [], writes = [], errors = [], dropped = [], acks = [], calls = [];
  let generation = 0, current = null, installed = currentInstall, timerSeq = 0;
  const retired = [];
  const gates = { read: null, commit: null, ack: null, commitWhen: null, ackWhen: null, failCommitWhen: null, hook: null };
  const storeOps = new Map();                 // generation -> Set<Promise> of pluginStorage operations (drained)
  const work = new Map();                     // generation -> Set<Promise> of event chains (never drained)
  const facts = { machine: { model: 'DE1Pro', serialNumber: serial }, state: 'idle', current: 1.13,
    workflow: { profile: structuredClone(profile) }, connection: 'connected', noProfileHash: options.noProfileHash === true,
    history: [{ timestamp: '2026-11-26T12:00:00.000000' }], shots: options.shots || [] };

  function clone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
  function setFor(map, g) { if (!map.has(g)) map.set(g, new Set()); return map.get(g); }
  function track(set, promise) {
    set.add(promise);
    promise.then(() => set.delete(promise), () => set.delete(promise));
    return promise;
  }
  // Only the pluginStorage operations are tracked for the replacement drain (source: _trackPluginStorageOperation /
  // _drainPluginStorageOperations). An event chain is not cancelled or awaited by the unload: its timers are dropped with
  // the generation, but a promise that never settles is simply abandoned, exactly like the host's JS scope being gone.
  function trackStore(g, promise) { return track(setFor(storeOps, g), promise); }
  function trackWork(g, promise) { return track(setFor(work, g), promise); }
  async function drainStores(g) {
    for (let i = 0; i < 500; i++) {
      const set = storeOps.get(g);
      if (!set || !set.size) return;
      await Promise.all(Array.from(set).map(p => p.catch(() => {})));
    }
    throw new Error('shared host: generation ' + g + ' storage operations never drained');
  }
  const isCurrent = g => g === generation && current !== null && current.generation === g && !current.stopping;

  function settingsKey() { return 'plugin.settings.' + installed.manifest.id; }
  // _pluginSettingsForLoad: stored ordinary values win, the manifest default fills a gap, another manifest's keys drop.
  function settingsForLoad() {
    const stored = prefs.get(settingsKey()) || {};
    const schema = installed.manifest.settings || {};
    const out = {};
    Object.keys(schema).forEach(key => { out[key] = Object.prototype.hasOwnProperty.call(stored, key) ? stored[key] : schema[key].default; });
    return out;
  }
  function persistSettings(values) { prefs.set('plugin.settings.' + PACKAGE_ID, { ...(prefs.get('plugin.settings.' + PACKAGE_ID) || {}), ...values }); }

  function kvGet(namespace, key) { const bucket = kv.get(namespace); return clone(bucket ? bucket.get(key) : undefined); }
  function kvSet(namespace, key, value) {
    if (!kv.has(namespace)) kv.set(namespace, new Map());
    kv.get(namespace).set(key, clone(value));
  }

  function dispatch(g, event) {
    if (!isCurrent(g)) { dropped.push({ generation: g, name: event.name, reason: 'retired_generation' }); return null; }
    const instance = current;
    try {
      const result = instance.plugin.onEvent(event);
      return trackWork(g, Promise.resolve(result).catch(error => { errors.push({ generation: g, error: String(error && error.message || error) }); }));
    } catch (error) { errors.push({ generation: g, error: String(error && error.message || error) }); return null; }
  }

  function response(body, status = 200) { return { ok: status < 400, status, json: async () => clone(body) }; }
  async function fetchFor(g, url, init = {}) {
    calls.push({ generation: g, url, method: init.method || 'GET' });
    if (gates.hook) { const answer = await gates.hook({ generation: g, url, init, facts, posts }); if (answer) return answer; }
    if (!isCurrent(g)) { dropped.push({ generation: g, url, reason: 'retired_generation_fetch' }); return response({}, 503); }
    const parsed = new URL(url), route = parsed.pathname;
    if (route === '/api/v1/machine/info') return response(facts.machine);
    if (route === '/api/v1/devices') {
      return response([{ name: 'DE1 machine', id: 'usb-' + facts.machine.serialNumber, type: 'machine',
        state: facts.connection, available: facts.connection !== 'disconnected' }]);
    }
    if (route === '/api/v1/workflow') {
      const workflow = clone(facts.workflow);
      if (!facts.noProfileHash && workflow.profileHash === undefined) workflow.profileHash = profileHashOf(workflow.profile);
      return response(workflow);
    }
    if (route === '/api/v1/machine/state') return response({ state: { state: facts.state } });
    if (route === '/api/v1/machine/calibration') {
      if (init.method === 'POST') {
        posts.push({ generation: g, ...JSON.parse(init.body) });
        if (facts.failPost) return response({}, 503);
        if (!facts.wrongReadback) facts.current = JSON.parse(init.body).flowMultiplier;
      }
      return response({ flowMultiplier: facts.current });
    }
    if (route === '/api/v1/shots') {
      return response(parsed.searchParams.has('ids')
        ? facts.shots.filter(s => s.id === parsed.searchParams.get('ids')) : { items: facts.history });
    }
    throw new Error('shared host: unexpected route ' + url);
  }

  function createInstance(g, settings) {
    const instance = { generation: g, stopping: false, timers: new Map(), plugin: null };
    const hostObject = {
      log() {},
      emit() {},
      storage(command) {
        assert.equal(command.namespace, PACKAGE_ID);
        assert.equal(command.key, STORAGE_KEY);
        trackStore(g, (async () => {
          if (command.type === 'read') {
            if (gates.read) await gates.read;
            const value = kvGet(command.namespace, command.key);
            if (!isCurrent(g)) { dropped.push({ generation: g, name: 'storageRead', reason: 'retired_generation' }); return; }
            dispatch(g, { name: 'storageRead', payload: { key: command.key, value } });
            return;
          }
          const data = clone(command.data);
          writes.push({ generation: g, data });
          if (gates.commitWhen && gates.commitWhen(data)) await gates.commitWhen(data);
          else if (gates.commit) await gates.commit;
          if (gates.failCommitWhen && gates.failCommitWhen(data)) throw new Error('shared host: storage write refused');
          kvSet(command.namespace, command.key, data);
          if (!isCurrent(g)) { dropped.push({ generation: g, name: 'storageWrite', reason: 'retired_generation' }); return; }
          // The ACK is a notification, not part of the durable commit: it may arrive later, and it is dropped for a
          // retired generation. It never blocks the replacement drain.
          // Deliberately not tracked in the drain: the durable commit is what the next instance must see, and the
          // acknowledgement is only a notification that is dropped once this generation is retired.
          (async () => {
            if (gates.ackWhen && gates.ackWhen(data)) await gates.ackWhen(data);
            else if (gates.ack) await gates.ack;
            if (!isCurrent(g)) { dropped.push({ generation: g, name: 'storageWrite', reason: 'retired_generation' }); return; }
            acks.push({ generation: g, writeToken: data.writeToken, pending: !!data.pending });
            dispatch(g, { name: 'storageWrite', payload: data });
          })();
        })());
      },
    };
    instance.plugin = vm.runInNewContext(installed.bundle + '\ncreatePlugin', {
      Date: clock.Date,
      setTimeout: (fn, delay) => { const id = ++timerSeq;
        instance.timers.set(id, schedule(() => { instance.timers.delete(id); if (isCurrent(g)) fn(); }, delay)); return id; },
      clearTimeout: id => { const timer = instance.timers.get(id); if (timer !== undefined) { unschedule(timer); instance.timers.delete(id); } },
      fetch: (url, init) => fetchFor(g, url, init),
    })(hostObject);
    instance.settings = settings;
    return instance;
  }

  // Source order (PluginManager._unloadPlugin + loadPlugin): mark the runtime stopping, record the retiring generation
  // and invalidate the current one BEFORE onUnload, so anything onUnload still sends is a retiring-generation message:
  // its storage writes are still committed and then drained, while its events and acknowledgements are dropped because
  // the generation is no longer current. The new instance is only created after that drain finishes (loadPlugin awaits
  // _unloadPlugin), so it always reads the committed bytes. Timers are dropped here, but no in-flight promise is
  // cancelled: a machine command that was already sent stays sent, and nothing about the replacement undoes it.
  async function unload() {
    if (!current) return;
    const instance = current;
    instance.stopping = true;
    const retiring = instance.generation;
    generation = retiring + 1;              // _pluginGenerations[id] = retiring + 1, before onUnload and the drain
    current = null;
    try { if (typeof instance.plugin.onUnload === 'function') instance.plugin.onUnload(); }
    catch (error) { errors.push({ generation: retiring, error: String(error && error.message || error) }); }
    instance.timers.forEach(timer => clearTimeout(timer));
    instance.timers.clear();
    await drainStores(retiring);             // _drainPluginStorageOperations(id, retiringGeneration)
    retired.push({ generation: retiring, plugin: instance.plugin });
  }

  async function load() {
    await unload();
    generation += 1;                         // loadPlugin: generation = (_pluginGenerations[id] ?? 0) + 1
    const instance = createInstance(generation, settingsForLoad());
    // The host registers the instance before onLoad runs, so its own storage read/events are current, not fenced.
    current = instance;
    instance.plugin.onLoad(instance.settings);
    return current;
  }

  const host = {
    clock, gates, facts, posts, writes, errors, dropped, acks, calls, retired,
    get generation() { return generation; },
    get current() { return current; },
    settingsForLoad,
    configure: persistSettings,
    install(pkg) { installed = pkg; },
    load,
    async replace(pkg) { installed = pkg; await load(); },
    deliver(name, payload) { return dispatch(generation, { name, payload }); },
    deliverTo(g, name, payload) { return dispatch(g, { name, payload }); },
    // Lets the current instance's storage dispatch and event chains make progress without ever waiting for a promise
    // the host would have abandoned (retired generations are not drained beyond their storage operations).
    async settle(rounds = 120) {
      for (let i = 0; i < rounds; i++) {
        const g = generation;
        await new Promise(resolve => setImmediate(resolve));
        if (storeOps.has(g)) await drainStores(g);
      }
    },
    status() { return current ? JSON.parse(current.plugin.__httpRequestHandler({ endpoint: 'status' }).body) : null; },
    async call(endpoint, method, body) {
      const answer = await current.plugin.__httpRequestHandler({ endpoint, method, body });
      return { status: answer.status, data: JSON.parse(answer.body) };
    },
    kv(namespace = PACKAGE_ID, key = STORAGE_KEY) { return kvGet(namespace, key); },
    bytes() { const value = kvGet(PACKAGE_ID, STORAGE_KEY); return JSON.stringify(value); },
    setMachine(patch) { Object.assign(facts, patch); },
  };
  return host;
}

// ---------------------------------------------------------------- lifecycle: the real replacement path -----------------
const legacyGenerationOne = async (host, settings) => {
  if (settings) host.configure(settings);
  host.install(legacyPackage);
  await host.load();
  await host.settle();
  assert.equal(host.generation, 1, 'the first install is generation 1');
  return host;
};

// The two update pairs every write-boundary case runs: the update replaces the same 2.1.0 runtime, or it replaces a real
// 2.0.4 instance. Both go through the host's own configure/install/load/replace path, so no test supplies Enabled or a
// saved snapshot; only the persisted settings and the installed package differ.
const UPDATE_PAIRS = [
  { label: 'current to current', install: currentInstall, settings: { Enabled: true } },
  { label: '2.0.4 to current', install: legacyPackage, settings: { Enabled: true, ExpectedSerial: serial } },
];
async function startPair(pair, hostOptions = {}) {
  const host = sharedHost(hostOptions);
  host.configure(pair.settings);
  host.install(pair.install);
  await host.load();
  await host.settle();
  assert.equal(host.status().ready, true);
  assert.deepEqual(host.settingsForLoad(), pair.settings, 'the installed manifest decides what onLoad receives');
  return host;
}

test('shared host: a real 2.0.4 instance is replaced by the new one with the persisted Enabled value and its ledger', async () => {
  const host = sharedHost();
  await legacyGenerationOne(host, { Enabled: true, ExpectedSerial: serial });
  assert.deepEqual(host.settingsForLoad(), { Enabled: true, ExpectedSerial: serial },
    'the legacy manifest reconciles both stored keys, so its onLoad really received the serial it requires');
  assert.equal(host.status().enabled, true);
  assert.equal(host.status().ready, true);
  host.facts.shots.push(shot('seed', 1.45, 1));
  await host.deliver('shotStored', { id: 'seed' });
  await host.settle();
  assert.equal(host.posts.length, 1, 'the old instance learned and applied through the host');
  const applied = host.posts[0].flowMultiplier;
  const before = host.kv();
  assert.ok(before.machines['s:' + serial].consumed.includes('seed'));
  const oldGeneration = host.generation;
  await host.replace(currentInstall);
  await host.settle();
  assert.equal(host.generation > oldGeneration, true, 'the update is a new generation, not a reused scope');
  assert.deepEqual(host.settingsForLoad(), { Enabled: true }, 'only the new manifest key survives the reconcile');
  const replaced = host.status();
  assert.equal(replaced.enabled, true, 'the persisted Enabled:true is carried without any load argument');
  assert.equal(replaced.ready, true);
  assert.equal(replaced.held, null);
  assert.equal(host.posts.length, 1, 'the update itself sends no calibration command');
  assert.equal(host.facts.current, applied, 'the live machine value is never reset');
  const after = host.kv();
  assert.equal(after.version, 2);
  assert.ok(after.machines['s:' + serial].consumed.includes('seed'), 'the per-machine ledger survives');
  // A late event addressed to the retired generation never reaches it.
  await host.deliverTo(oldGeneration, 'stateUpdate', {});
  assert.equal(host.dropped.some(d => d.generation === oldGeneration && d.name === 'stateUpdate'), true);
  assert.equal(host.status().ready, true);
});

test('shared host: an update that lands during espresso waits unarmed and finishes its own startup', async () => {
  const host = sharedHost();
  await legacyGenerationOne(host, { Enabled: true, ExpectedSerial: serial });
  host.facts.state = 'espresso';
  await host.replace(currentInstall);
  await host.settle();
  const waiting = host.status();
  assert.equal(waiting.enabled, true);
  assert.equal(waiting.ready, false);
  assert.equal(waiting.held, null, 'a busy replacement is not a recovery pause');
  assert.equal(waiting.startup.reason, 'enable_only_while_idle');
  assert.equal(host.posts.length, 0);
  host.facts.state = 'idle';
  host.clock.tick(600);
  await host.deliver('stateUpdate', {});
  await host.settle();
  assert.equal(host.status().ready, true);
  assert.equal(host.status().startup, null);
  assert.equal(host.posts.length, 0);
});

test('shared host: a stored Enabled:false replacement stays inert through the whole lifecycle', async () => {
  const host = sharedHost();
  await legacyGenerationOne(host, { Enabled: false, ExpectedSerial: serial });
  assert.equal(host.status().enabled, false);
  await host.replace(currentInstall);
  await host.settle();
  assert.equal(host.status().enabled, false, 'the stored Enabled:false is carried, never turned on by an update');
  assert.equal(host.status().ready, false);
  const writes = host.writes.length, bytes = host.bytes();
  await host.deliver('stateUpdate', {});
  await host.deliver('shotStored', { id: 'late' });
  await host.settle();
  assert.equal(host.posts.length, 0);
  assert.equal(host.writes.length, writes, 'a disabled replacement writes no calibration state');
  assert.equal(host.bytes(), bytes);
});

test('shared host: name-only and hash-reporting hosts keep their own namespace across the replacement', async () => {
  // A host that never reports profileHash: the legacy title-keyed Manual choice is the exact-name identity.
  const named = sharedHost({ noProfileHash: true });
  await legacyGenerationOne(named, { Enabled: true, ExpectedSerial: serial });
  const namedBefore = named.status();
  const manual = await named.call('mode', 'POST',
    { mode: 'manual', value: 1.4, profileKey: namedBefore.profile.key, context: namedBefore.context });
  assert.equal(manual.status, 200);
  assert.equal(named.facts.current, 1.4);
  const namedPosted = named.posts.length;
  await named.replace(currentInstall);
  await named.settle();
  const namedAfter = named.status();
  assert.equal(namedAfter.ready, true);
  assert.equal(namedAfter.profile.compatibility, 'name');
  assert.equal(namedAfter.profile.mode, 'manual', 'the exact-name Manual choice is still the authority');
  assert.equal(namedAfter.profile.manualValue, 1.4);
  assert.equal(named.posts.length, namedPosted, 'no command for the value the machine already has');
  assert.equal(named.posts.length, 1, 'the only command was the legacy Manual application before the update');
  assert.equal(named.kv().machines['s:' + serial].overrides['t:Trial'], 1.4);

  // A hash-reporting host: the same legacy title-keyed value is preserved but never promoted.
  const hashed = sharedHost();
  await legacyGenerationOne(hashed, { Enabled: true, ExpectedSerial: serial });
  const old = hashed.status();
  await hashed.call('mode', 'POST', { mode: 'manual', value: 1.4, profileKey: old.profile.key, context: old.context });
  const posted = hashed.posts.length;
  await hashed.replace(currentInstall);
  await hashed.settle();
  const hashedAfter = hashed.status();
  assert.equal(hashedAfter.ready, true);
  assert.equal(hashedAfter.profile.hash, profileHashOf(profile));
  assert.equal(hashedAfter.profile.mode, 'auto', 'an unseen content hash stays Automatic');
  assert.equal(hashed.posts.length, posted, 'the old name choice is never applied as a hash-owned command');
  assert.equal(hashed.kv().machines['s:' + serial].overrides['t:Trial'], 1.4, 'the old record is left as stored');
  assert.deepEqual(hashed.kv().machines['s:' + serial].bindings, {}, 'nothing is promoted into the hash namespace');
  assert.equal(hashedAfter.identity.available, true, 'the optional rebinding stays offered, storage-only');
});

for (const pair of UPDATE_PAIRS) test(`shared host: a lost acknowledgement before dispatch (${pair.label}) leaves the durable intent as the only authority`, async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const host = await startPair(pair, { clock, timers });
  // The write that first carries a pending intent is committed, but its acknowledgement never arrives before the
  // replacement: the plugin stays paused on an unknown outcome and nothing is dispatched.
  let releaseAck;
  host.gates.ackWhen = data => (data.pending ? new Promise(resolve => { releaseAck = resolve; }) : null);
  host.facts.shots.push(shot('dispatch', 1.45, 1));
  const storing = host.deliver('shotStored', { id: 'dispatch' });
  await host.settle();
  // The acknowledgement deadline is the only pending deadline; firing it is the deterministic "ACK was lost".
  assert.equal(timers.size >= 1, true, 'the acknowledgement deadline is pending');
  for (let i = 0; i < 3 && timers.size && host.status().held === null; i++) await timers.next();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  const intentBytes = JSON.stringify(host.kv().pending);
  assert.ok(host.kv().pending, 'the intent is durably committed');
  assert.equal(host.posts.length, 0, 'no command is dispatched without the acknowledgement');
  assert.equal(host.status().held, 'storage_ack_timeout');
  await host.replace(currentInstall);
  await host.settle();
  assert.deepEqual(host.settingsForLoad(), { Enabled: true }, 'the new manifest drops the legacy serial key');
  const replaced = host.status();
  assert.equal(replaced.held, 'unresolved_write_intent', 'the replacement pauses on the retained intent');
  assert.equal(replaced.ready, false);
  assert.equal(host.posts.length, 0, 'an update is never proof the earlier write finished');
  assert.equal(JSON.stringify(host.kv().pending), intentBytes, 'the intent bytes are preserved exactly');
  if (releaseAck) releaseAck();
  await storing;
  await host.settle();
  assert.equal(host.status().held, 'unresolved_write_intent', 'the late acknowledgement resumes nothing');
  assert.equal(host.posts.length, 0);
  assert.equal(host.acks.some(a => a.pending), false, 'the old generation never saw the intent acknowledgement');
});

for (const pair of UPDATE_PAIRS) test(`shared host: a command dispatched before the verification failure (${pair.label}) still pauses the replacement`, async () => {
  const host = await startPair(pair);
  host.facts.wrongReadback = true; // the POST succeeds, the value does not verify
  host.facts.shots.push(shot('dispatch', 1.45, 1));
  await host.deliver('shotStored', { id: 'dispatch' });
  await host.settle();
  assert.equal(host.status().held, 'write_verification_failed');
  assert.equal(host.posts.length, 1, 'the earlier command was dispatched by the old instance');
  const intentBytes = JSON.stringify(host.kv().pending);
  assert.ok(host.kv().pending);
  await host.replace(currentInstall);
  await host.settle();
  // The installed manifest decides the settings across the handoff: the legacy serial key is not in the new manifest.
  assert.deepEqual(host.settingsForLoad(), { Enabled: true }, 'the new manifest drops the legacy serial key');
  assert.equal(host.status().held, 'unresolved_write_intent');
  assert.equal(host.status().ready, false);
  assert.equal(host.posts.length, 1, 'the replacement never repeats the uncertain command');
  assert.equal(JSON.stringify(host.kv().pending), intentBytes, 'the intent bytes are preserved exactly');
  const review = (await host.call('view', 'GET')).data.recovery;
  assert.equal(review.action, 'reload_current');
  assert.equal(review.requiresSettledConfirmation, true);
});

test('shared host: a prepared recovery audit survives the replacement byte for byte', async () => {
  const host = sharedHost();
  host.install(currentInstall);
  host.configure({ Enabled: true });
  await host.load();
  await host.settle();
  host.facts.wrongReadback = true;
  host.facts.shots.push(shot('dispatch', 1.45, 1));
  await host.deliver('shotStored', { id: 'dispatch' });
  await host.settle();
  const review = (await host.call('view', 'GET')).data.recovery;
  // The completion write is refused, so the plugin restores the prepared attempt it acknowledged.
  host.gates.failCommitWhen = data => !!(data.lastRecovery && data.lastRecovery.status === 'completed');
  const recovered = await host.call('recover', 'POST', { action: 'reload_current', confirmSettled: true,
    context: review.context, profileKey: review.profileKey, value: review.value });
  assert.equal(recovered.status >= 500, true, 'the refused completion is reported as uncertain');
  host.gates.failCommitWhen = null;
  const prepared = host.kv();
  assert.equal(prepared.lastRecovery.status, 'prepared', 'the prepared attempt is the durable state');
  const auditBytes = JSON.stringify(prepared.lastRecovery);
  assert.ok(prepared.pending, 'its intent is retained with it');
  await host.replace(currentInstall);
  await host.settle();
  assert.equal(host.status().held, 'unresolved_write_intent');
  assert.equal(JSON.stringify(host.kv().lastRecovery), auditBytes, 'the prepared audit bytes are untouched');
  assert.equal(host.posts.length, 1, 'no command is replayed by the replacement');
});

test('shared host: a shot from before the replacement was ready cannot teach, a new one can', async () => {
  const clock = controlledClock(Date.parse('2026-11-26T12:00:02.000Z'));
  const host = sharedHost({ clock });
  await legacyGenerationOne(host, { Enabled: true, ExpectedSerial: serial });
  host.facts.state = 'espresso';
  const active = shot('active-at-update', 1.45, 1); // taken at 12:00:01, before the replacement was ready
  host.facts.shots.push(active);
  await host.replace(currentInstall);
  await host.settle();
  assert.equal(host.status().ready, false);
  clock.tick(20000); // the shot finished while the replacement waited
  host.facts.state = 'idle';
  await host.deliver('stateUpdate', {});
  await host.settle();
  assert.equal(host.status().ready, true);
  const posted = host.posts.length;
  await host.deliver('shotStored', { id: 'active-at-update' }); // delivered late, never in the history page
  await host.settle();
  assert.equal(host.posts.length, posted, 'ACTIVE_AT_UPDATE_LEARNED: a pre-readiness shot taught Auto');
  assert.equal(host.status().decisions[0].reason, 'old_or_duplicate_shot');
  clock.tick(1000); // the same clock, advanced: the new shot is genuinely after readiness
  const fresh = shot('fresh', 1.45, 30);
  fresh.timestamp = new Date(clock.now).toISOString();
  host.facts.shots.push(fresh);
  await host.deliver('shotStored', { id: 'fresh' });
  await host.settle();
  assert.equal(host.posts.length, posted + 1, 'a genuinely new post-readiness shot still calibrates');
  assert.equal(host.posts.at(-1).generation, host.generation);
});


test('shared host: a genuine observed host hash is carried unchanged from a real 2.0.4 instance into the new one', async () => {
  const OBSERVED = 'profile:d6a3434eb5d67442b678';
  const EDITED = 'profile:9c5727792a33f3004725';
  const host = sharedHost();
  host.facts.workflow = structuredClone(HOST_OBSERVATIONS.initial);
  await legacyGenerationOne(host, { Enabled: true, ExpectedSerial: serial });
  assert.equal(host.status().ready, true);
  // The operator's legacy Manual choice for the exact name, applied through the old instance.
  const legacy = host.status();
  const applied = await host.call('mode', 'POST',
    { mode: 'manual', value: 1.4, profileKey: legacy.profile.key, context: legacy.context });
  assert.equal(applied.status, 200);
  assert.equal(host.facts.current, 1.4);
  const posted = host.posts.length;
  assert.equal(posted, 1, 'the legacy Manual choice was the only command');
  await host.replace(currentInstall);
  await host.settle();
  assert.deepEqual(host.settingsForLoad(), { Enabled: true }, 'the new manifest drops the legacy serial key');
  const s = host.status();
  assert.equal(s.ready, true);
  // The observed host hash is pinned exactly as the host reported it; this plugin never computes or rewrites it.
  assert.equal(s.profile.hash, OBSERVED);
  assert.notEqual(OBSERVED, profileHashOf(host.facts.workflow.profile), 'the fixture hash is an opaque host value');
  assert.notEqual(EDITED, profileHashOf(HOST_OBSERVATIONS.unsavedContentEdit.profile));
  assert.equal(s.profile.mode, 'auto', 'an unseen content hash defaults to Automatic, exactly as accepted');
  assert.equal(host.posts.length, posted, 'the update sends no additional calibration command');
  assert.equal(host.facts.current, 1.4, 'the live machine value is not reset');
  assert.equal(host.kv().machines['s:' + serial].overrides['t:Default'], 1.4, 'the legacy title-keyed value is preserved');
  assert.deepEqual(host.kv().machines['s:' + serial].bindings, {}, 'nothing is promoted into the hash namespace');
  assert.equal(s.identity.available, true, 'the optional rebinding is still offered, storage-only');
  assert.equal(host.kv().machines['s:' + serial].identityResolved[OBSERVED].mode, 'auto');
  // A metadata-only rename keeps the very same host hash and the same Automatic identity, with no command.
  host.facts.workflow = structuredClone(HOST_OBSERVATIONS.metadataOnly);
  await host.deliver('workflowUpdated', {});
  await host.settle();
  assert.equal(host.status().profile.hash, OBSERVED, 'a metadata-only rename keeps the observed hash unchanged');
  assert.equal(host.status().profile.mode, 'auto');
  assert.equal(host.posts.length, posted, 'a renamed programme is not a reason to send a command');
  // A recipe edit is a genuinely unseen hash: Automatic from the live value again, and still no command.
  host.facts.workflow = structuredClone(HOST_OBSERVATIONS.unsavedContentEdit);
  await host.deliver('workflowUpdated', {});
  await host.settle();
  const edited = host.status();
  assert.equal(edited.profile.hash, EDITED, 'the edited content version is the host-reported hash');
  assert.equal(edited.profile.mode, 'auto');
  assert.equal(host.posts.length, posted, 'an unseen-hash adoption sends no calibration command');
  assert.equal(host.kv().machines['s:' + serial].identityResolved[EDITED].mode, 'auto');
  assert.equal(host.kv().machines['s:' + serial].overrides['t:Default'], 1.4, 'the legacy record is untouched');
});

test('shared host: the retiring generation is drained before the new instance reads storage', async () => {
  const host = await startPair(UPDATE_PAIRS[0]);
  let releaseCommit = null;
  host.gates.commitWhen = data => (data.pending ? new Promise(resolve => { releaseCommit = resolve; }) : null);
  host.facts.shots.push(shot('dispatch', 1.45, 1));
  host.deliver('shotStored', { id: 'dispatch' });
  for (let i = 0; i < 200 && !releaseCommit; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseCommit, 'function', 'the intent write is held before its durable commit');
  assert.equal(host.kv().pending, null, 'nothing is committed yet');
  const replacing = host.replace(currentInstall);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.generation > 0, true);
  assert.equal(host.current, null, 'the new instance is not registered while the retiring write is undrained');
  assert.equal(host.status(), null, 'the new instance has not been created yet');
  releaseCommit();
  await replacing;
  await host.settle();
  assert.ok(host.kv().pending, 'the retiring write committed before the new instance read storage');
  assert.equal(host.status().held, 'unresolved_write_intent');
  assert.equal(host.acks.some(a => a.pending), false, 'the acknowledgement was dropped for the retired generation');
  assert.equal(host.dropped.some(d => d.generation === 1 && d.name === 'storageWrite'), true);
});

test('shared host: a machine command already sent is applied and never canceled or repeated by the replacement', async () => {
  const host = await startPair(UPDATE_PAIRS[0]);
  let releaseResponse = null;
  host.gates.hook = async ({ generation, url, init, facts, posts }) => {
    if (!(init.method === 'POST' && url.endsWith('/machine/calibration'))) return null;
    const command = JSON.parse(init.body).flowMultiplier;
    posts.push({ generation, flowMultiplier: command });
    facts.current = command; // the machine executes the command; the plugin never sees the response before retirement
    await new Promise(resolve => { releaseResponse = resolve; });
    return { ok: true, status: 200, json: async () => ({ flowMultiplier: command }) };
  };
  host.facts.shots.push(shot('dispatch', 1.45, 1));
  host.deliver('shotStored', { id: 'dispatch' });
  for (let i = 0; i < 200 && !releaseResponse; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof releaseResponse, 'function', 'the command reached the machine');
  const command = host.facts.current;
  assert.notEqual(command, 1.13);
  assert.equal(host.posts.length, 1);
  const replacing = host.replace(currentInstall);
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  // The replacement only drains retiring *storage* operations, so it completes while the machine response is still
  // outstanding: the host has no way to un-send the command and never claims the opposite.
  assert.equal(host.current !== null, true, 'the replacement finished without waiting for the machine response');
  assert.equal(host.posts.length, 1, 'a sent machine command is never withdrawn by the host');
  assert.equal(host.facts.current, command, 'the applied machine value is not rolled back');
  releaseResponse();
  await replacing;
  await host.settle();
  assert.equal(host.posts.length, 1, 'the replacement never repeats the uncertain command');
  assert.equal(host.facts.current, command, 'the command that was sent stays applied on the machine');
  assert.equal(host.status().held, 'unresolved_write_intent', 'the plugin stays paused on the retained intent');
  assert.equal(host.kv().pending !== undefined, true, 'the retained intent is durable for its explicit review');
  const review = (await host.call('view', 'GET')).data.recovery;
  assert.equal(review.action, 'reload_current');
  assert.equal(review.requiresSettledConfirmation, true);
});

test('shared host: current-to-current reload control follows the same path with the same guarantees', async () => {
  const host = sharedHost();
  host.install(currentInstall);
  host.configure({ Enabled: true });
  await host.load();
  await host.settle();
  host.facts.shots.push(shot('seed', 1.45, 1));
  await host.deliver('shotStored', { id: 'seed' });
  await host.settle();
  assert.equal(host.posts.length, 1);
  const applied = host.posts[0].flowMultiplier, oldGeneration = host.generation;
  await host.replace(currentInstall);
  await host.settle();
  assert.equal(host.generation > oldGeneration, true);
  assert.equal(host.status().enabled, true);
  assert.equal(host.status().ready, true);
  assert.equal(host.status().held, null);
  assert.equal(host.posts.length, 1, 'a stable already-applied reload sends nothing');
  assert.equal(host.facts.current, applied);
  assert.ok(host.kv().machines['s:' + serial].consumed.includes('seed'));
});

test('a machine that becomes busy inside the startup skip acknowledgement is never reported ready', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  let fired = false;
  h.holdAckAt = 2; // the startup write that carries the skip exclusion is held
  h.ackHook = () => {
    if (fired) return;
    fired = true;
    h.plugin.onEvent({ name: 'shotStored', payload: { id: 'unready-ack-window' } });
  };
  try {
    const start = h.start();
    await h.waitAck();
    h.state = 'espresso'; // the machine moves on while that acknowledgement is still held
    h.releaseAck();
    await start;
    await h.settle();
    const s = h.status();
    assert.equal(fired, true, 'the skip arrived inside the acknowledgement window');
    assert.equal(s.ready, false,
      'UNATTENDED_SECOND_ACK_STALE_READINESS: readiness came from a reading taken before the last write');
    assert.equal(s.held, null, 'the startup stays deferred, not paused');
    assert.equal(s.startup !== null, true);
    // It finishes by itself once the machine is idle again, with no operator action and no calibration command.
    h.state = 'idle';
    clock.tick(600);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a stream of skipped arrivals inside the startup acknowledgement stays bounded and fails closed', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  let skips = 0;
  // Every acknowledgement during startup reports one more new skip, so the acknowledgement loop can never converge.
  h.ackHook = () => {
    if (h.status().ready || skips >= 5) return;
    skips++;
    h.plugin.onEvent({ name: 'shotStored', payload: { id: 'skip-' + skips } });
  };
  try {
    await h.start();
    await h.settle();
    const s = h.status();
    assert.equal(s.ready, false, 'UNATTENDED_SKIP_STREAM_READY: a never-converging acknowledgement armed the instance');
    assert.equal(s.held, null);
    assert.equal(s.startup !== null, true, 'the startup is deferred, not paused');
    assert.equal(h.writes.length <= 3, true, 'the acknowledgement loop is bounded, saw ' + h.writes.length + ' writes');
    assert.equal(h.posts.length, 0);
    // Once the stream stops, the deferred startup finishes by itself.
    h.ackHook = null;
    clock.tick(600);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a burst of workflow events during a deferred startup does not read the workflow once per event', async () => {
  const clock = controlledClock();
  const h = harness({ clock });
  const workflowReads = () => h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
  h.state = 'espresso';
  try {
    await h.start();
    const before = workflowReads();
    for (let i = 0; i < 10; i++) await h.event('workflowUpdated', h.workflow);
    await h.settle();
    const reads = workflowReads() - before;
    assert.equal(reads <= 2, true,
      'UNATTENDED_STARTUP_WORKFLOW_BURST: ' + reads + ' workflow reads for 10 events during one startup wait');
    assert.equal(h.status().startup !== null, true);
    // A later workflow event still drives the same throttled recheck and finishes the startup.
    h.state = 'idle';
    clock.tick(600);
    await h.event('workflowUpdated', h.workflow);
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }
});

test('a burst of workflow events before the first startup wait is admitted by the serialized gate, not one read per event', async () => {
  // The initial arming window is the one before any deferred-startup state exists: the first arming pass is still held
  // inside its own machine/info read. The arming pass reads the workflow itself, so host events delivered there are
  // admitted by the existing startup gate: no standalone /workflow GET, one bounded job set, and exactly one coalesced
  // observation once the pass has made the instance ready.
  const workflowReads = h => h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
  const heldInitialPass = () => {
    const clock = controlledClock(), timers = controlledTimers(clock);
    const h = harness({ clock, timers });
    let releaseInfo = null, holding = false, active = 0, peak = 0;
    h.hook = async u => {
      if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseInfo = resolve; }); }
      if (!u.pathname.endsWith('/workflow')) return;
      active++; peak = Math.max(peak, active); active--;
    };
    return { h, timers, peak: () => peak, release: () => { if (releaseInfo) { releaseInfo(); releaseInfo = null; } } };
  };
  // Control: the same holds with no events, so the arm's own reads are the baseline the burst is measured against.
  const control = heldInitialPass();
  const controlStart = control.h.start();
  await control.h.settle();
  control.release();
  await controlStart;
  await control.h.settle();
  const baseline = workflowReads(control.h);
  assert.equal(control.h.status().ready, true);
  control.h.plugin.onUnload();

  const run = heldInitialPass();
  const h = run.h;
  let start = null, events = [];
  try {
    start = h.start();
    await h.settle();
    assert.equal(h.status().startup, null, 'this is the initial window: no startup wait exists yet');
    assert.equal(h.status().ready, false);
    for (let i = 0; i < 20; i++) events.push(h.event('workflowUpdated', {})); // the burst
    await h.settle();
    assert.equal(workflowReads(h), 0,
      'UNATTENDED_INITIAL_WORKFLOW_BURST_NOT_SERIALIZED: ' + workflowReads(h) + ' workflow reads for 20 events before readiness');
    assert.equal(run.peak() <= 1, true, 'workflow reads must never overlap, peak=' + run.peak());
    assert.equal(run.timers.size <= 2, true, 'the burst adds no per-event job, jobs=' + run.timers.size);
    assert.equal(h.posts.length, 0);
    // The same startup finishes by itself, and the whole burst costs exactly one observation after readiness.
    run.release();
    await start; start = null;
    await Promise.all(events);
    await h.settle();
    assert.equal(h.status().ready, true, 'the same startup finishes without an operator');
    assert.equal(h.status().held, null);
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
    assert.equal(h.calls.filter(c => c.method === 'POST').length, 0, 'no calibration or operator write was needed');
    assert.equal(workflowReads(h), baseline + 1,
      'the admitted burst costs exactly one observation, saw ' + workflowReads(h) + ' against a baseline of ' + baseline);
    assert.equal(run.peak() <= 1, true, 'no workflow read ever overlapped another, peak=' + run.peak());
  } finally {
    run.release(); h.plugin.onUnload();
    if (start) await start.catch(() => {});
    await Promise.all(events.map(event => event.catch(() => {})));
  }
});

test('a workflow change delivered inside the initial arming window is applied by the same startup, never stranded', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  const dflow = { title: 'D-Flow', version: '2', steps: [{ name: 'dflow pour', pressure: 6 }] };
  let releaseInfo = null, holding = false;
  h.hook = async u => { if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseInfo = resolve; }); } };
  let start = null, events = [];
  try {
    start = h.start();
    await h.settle();
    for (let i = 0; i < 3; i++) events.push(h.event('workflowUpdated', {}));
    await h.settle();
    // The host switches profile while the admitted events are still suppressed by the running pass.
    h.workflow = { profile: structuredClone(dflow) };
    if (releaseInfo) { releaseInfo(); releaseInfo = null; }
    await start; start = null;
    await Promise.all(events);
    for (let i = 0; i < 8 && !h.status().ready && timers.size; i++) { await timers.next(); await h.settle(); }
    await h.settle();
    assert.equal(h.status().ready, true, 'the startup finishes by itself after the profile changed in its own window');
    assert.equal(h.status().held, null);
    assert.equal(h.status().profile.title, dflow.title, 'the profile the host reports now owns the controller');
    assert.equal(h.posts.length, 0, 'discovery and readiness send no calibration command');
    assert.equal(h.calls.filter(c => c.method === 'POST').length, 0);
    assert.equal(h.status().shotsSkippedWhilePaused.active, false);
  } finally {
    if (releaseInfo) releaseInfo(); h.plugin.onUnload();
    if (start) await start.catch(() => {});
    await Promise.all(events.map(event => event.catch(() => {})));
  }
});

test('an initial-window workflow burst is throttled, and its final state is never lost to suppression', async () => {
  // Requirement (2) with the deterministic clock: a sequence of events delivered at the same instant, each one awaited
  // (an immediate round trip), stays inside one 500 ms gate window. The gate runs at most one startup pass there, keeps
  // exactly one trailing observation, and that observation applies the LATEST host state -- suppression never strands a
  // final transition.
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  const dflow = { title: 'D-Flow', version: '2', steps: [{ name: 'dflow pour', pressure: 6 }] };
  const startupPasses = () => h.status().startup ? h.status().startup.attempts : 0;
  h.state = 'espresso'; // a busy machine: the arming pass defers into a startup wait, the gate's own window
  try {
    await h.start();
    assert.equal(h.status().startup !== null, true, 'the busy arm deferred into a startup wait');
    const attemptsBefore = startupPasses();
    const before = h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
    for (let i = 0; i < 10; i++) await h.event('workflowUpdated', {}); // same clock instant, each awaited
    await h.settle();
    const reads = h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length - before;
    assert.equal(reads <= 1, true, 'UNATTENDED_STARTUP_WORKFLOW_BURST: ' + reads + ' workflow reads for 10 events in one window');
    assert.equal(timers.size <= 2, true, 'one bounded pass plus at most one trailing observation, jobs=' + timers.size);
    // The host moves on inside the closed window: idle, and a different profile. The trailing observation must apply it.
    h.state = 'idle';
    h.workflow = { profile: structuredClone(dflow) };
    for (let i = 0; i < 8 && !h.status().ready && timers.size; i++) { await timers.next(); await h.settle(); }
    await h.settle();
    assert.equal(h.status().ready, true, 'the suppressed final transition still finishes the startup');
    assert.equal(h.status().startup, null);
    assert.equal(h.status().profile.title, dflow.title, 'the latest host state was applied, not the state of the first event');
    assert.equal(h.posts.length, 0);
    assert.equal(startupPasses() - attemptsBefore <= 3, true,
      'the window is rate limited instead of one pass per event, passes=' + (startupPasses() - attemptsBefore));
    assert.equal(timers.size, 0, 'nothing is left pending');
  } finally { h.plugin.onUnload(); }
});

test('an initial-window workflow burst is dropped by unload, disable and a safety hold', async () => {
  const workflowReads = h => h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
  // Unload while the initial arming pass is still held: the admitted burst dies with the instance.
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  let releaseInfo = null, holding = false;
  h.hook = async u => { if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseInfo = resolve; }); } };
  let start = null, events = [];
  try {
    start = h.start();
    await h.settle();
    for (let i = 0; i < 5; i++) events.push(h.event('workflowUpdated', {}));
    await h.settle();
    h.plugin.onUnload();
    const calls = h.calls.length;
    if (releaseInfo) { releaseInfo(); releaseInfo = null; }
    await start.catch(() => {}); start = null;
    await Promise.all(events.map(event => event.catch(() => {})));
    await h.settle();
    assert.equal(h.calls.length, calls, 'an unloaded instance runs nothing the burst retained');
    assert.equal(h.status().ready, false);
    assert.equal(h.posts.length, 0);
  } finally {
    if (releaseInfo) releaseInfo(); h.plugin.onUnload();
    if (start) await start.catch(() => {});
    await Promise.all(events.map(event => event.catch(() => {})));
  }
  // A disabled replacement admits nothing at all, whatever the host emits during its startup.
  const off = harness({ clock: controlledClock() });
  try {
    await off.start({ Enabled: false });
    const before = workflowReads(off);
    for (let i = 0; i < 5; i++) await off.event('workflowUpdated', {});
    await off.settle();
    assert.equal(workflowReads(off), before, 'a disabled instance starts no workflow read from an event');
    assert.equal(off.status().ready, false);
    assert.equal(off.posts.length, 0);
  } finally { off.plugin.onUnload(); }
  // A storage pause that owns the instance is never replayed over by the admitted burst.
  const paused = harness({ clock: controlledClock(), timers: controlledTimers(clock) });
  let releasePausedInfo = null, holdingPaused = false;
  paused.hook = async u => { if (!holdingPaused && u.pathname.endsWith('/machine/info')) { holdingPaused = true; await new Promise(resolve => { releasePausedInfo = resolve; }); } };
  let pausedStart = null, pausedEvents = [];
  try {
    pausedStart = paused.start();
    await paused.settle();
    for (let i = 0; i < 5; i++) pausedEvents.push(paused.event('workflowUpdated', {}));
    await paused.settle();
    // The startup write is refused: a storage safety pause owns the instance from here on.
    paused.failStorage = true;
    if (releasePausedInfo) { releasePausedInfo(); releasePausedInfo = null; }
    await pausedStart; pausedStart = null;
    await Promise.all(pausedEvents.map(event => event.catch(() => {})));
    await paused.settle();
    for (let i = 0; i < 8 && !paused.status().held && paused.timers.size; i++) await paused.timers.next();
    assert.equal(paused.status().held, 'storage_write_failed', 'the refused write owns the instance');
    const afterHold = workflowReads(paused);
    const calls = paused.calls.length;
    await paused.event('stateUpdate', {});
    await paused.event('workflowUpdated', {});
    await paused.settle();
    assert.equal(paused.status().held, 'storage_write_failed', 'a routine event never resumes the pause');
    assert.equal(paused.calls.length, calls, 'nothing behind the pause is replayed');
    assert.equal(paused.status().ready, false);
    assert.equal(paused.posts.length, 0);
    assert.equal(afterHold >= 0, true);
  } finally {
    if (releasePausedInfo) releasePausedInfo(); paused.plugin.onUnload();
    if (pausedStart) await pausedStart.catch(() => {});
    await Promise.all(pausedEvents.map(event => event.catch(() => {})));
  }
});

test('an exhausted periodic budget still finishes a busy-to-idle transition from one trailing observation', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  h.state = 'espresso';
  try {
    await h.start();
    for (let i = 0; i < 6; i++) await timers.next();
    assert.equal(timers.size, 0, 'the periodic retry budget is exhausted');
    assert.equal(h.status().ready, false);
    await h.event('stateUpdate', {}); // a busy machine event, inside the throttle window of the last attempt
    clock.tick(100);
    h.state = 'idle';
    await h.event('stateUpdate', {}); // the final idle transition, still inside the window: it must not be dropped
    await h.settle();
    assert.equal(h.status().ready, false, 'the transition is not applied from inside the throttle window');
    assert.equal(timers.size, 1, 'UNATTENDED_THROTTLED_FINAL_IDLE_HAS_NO_RECHECK: no trailing observation was kept');
    await timers.next();
    await h.settle();
    assert.equal(h.status().ready, true, 'the trailing observation finishes the same startup');
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
    assert.equal(timers.size, 0);
  } finally { h.plugin.onUnload(); }
});

test('the trailing observation is one coalesced, non-sliding check for machine and workflow events', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  h.state = 'espresso';
  try {
    await h.start();
    for (let i = 0; i < 6; i++) await timers.next();
    assert.equal(timers.size, 0, 'the periodic retry budget is exhausted');
    await h.event('stateUpdate', {}); // runs at once and opens the throttle window
    const deadline = clock.now + 500;
    clock.tick(100);
    h.state = 'idle';
    for (let i = 0; i < 10; i++) {
      await h.event('stateUpdate', {});
      await h.event('workflowUpdated', h.workflow);
    }
    await h.settle();
    assert.equal(timers.size, 1, 'the burst is coalesced into exactly one trailing observation');
    await timers.next();
    assert.equal(clock.now, deadline, 'the trailing observation fires at the first window deadline, never postponed');
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
  } finally { h.plugin.onUnload(); }

  // A workflow event alone drives the same trailing observation after the budget is exhausted.
  const clock2 = controlledClock(), timers2 = controlledTimers(clock2);
  const w = harness({ clock: clock2, timers: timers2 });
  w.state = 'espresso';
  try {
    await w.start();
    for (let i = 0; i < 6; i++) await timers2.next();
    assert.equal(timers2.size, 0, 'its periodic budget is exhausted too');
    await w.event('workflowUpdated', w.workflow); // busy: runs at once, opens the window
    clock2.tick(100);
    w.state = 'idle';
    await w.event('workflowUpdated', w.workflow); // throttled: the trailing observation must keep it
    await w.settle();
    assert.equal(w.status().ready, false);
    assert.equal(timers2.size, 1, 'a throttled workflow event keeps a trailing observation');
    await timers2.next();
    await w.settle();
    assert.equal(w.status().ready, true);
    assert.equal(w.posts.length, 0);
  } finally { w.plugin.onUnload(); }
});

test('the trailing observation is canceled by unload and never runs after it', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  h.state = 'espresso';
  try {
    await h.start();
    for (let i = 0; i < 6; i++) await timers.next();
    await h.event('stateUpdate', {});
    clock.tick(100);
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(timers.size, 1, 'the trailing observation is pending');
    h.plugin.onUnload();
    assert.equal(timers.size, 0, 'unload cancels the trailing observation');
    const calls = h.calls.length;
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.calls.length, calls, 'an unloaded controller never runs the trailing check');
  } finally { h.plugin.onUnload(); }
});

test('a shot reported during the first startup snapshot is never learned, after readiness or after a restart', async () => {
  const clock = controlledClock();
  // The replay is stamped ahead of the plugin clock on purpose: only the reported id can exclude it, not the time fence.
  const during = shot('initial-unready', 1.45, 30);
  const h = harness({ clock, shots: [during] });
  let delivered = false;
  h.hook = async u => {
    if (!delivered && u.pathname.endsWith('/machine/state')) {
      delivered = true;
      await h.event('shotStored', { id: 'initial-unready' });
    }
  };
  h.state = 'espresso';
  try {
    await h.start();
    assert.equal(delivered, true, 'the shot was reported inside the initial startup snapshot');
    assert.equal(h.status().startup.reason, 'enable_only_while_idle');
    // The first failure must not delete the id that was already reported.
    assert.equal(h.status().shotsSkippedWhilePaused.count >= 1, true,
      'UNATTENDED_INITIAL_SKIP_ID_RESET: the first startup failure dropped the reported skip');
    assert.equal(h.status().shotsSkippedWhilePaused.lastShotId, 'initial-unready');
    clock.tick(1000);
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().ready, true);
    assert.equal(h.stored().machines['s:' + serial].consumed.includes('initial-unready'), true,
      'the acknowledged startup write persists the initial exclusion');
    const posted = h.posts.length;
    assert.equal(posted, 0, 'the startup write sends no calibration command');
    await h.event('shotStored', { id: 'initial-unready' }); // the late replay
    await h.settle();
    assert.equal(h.posts.length, posted, 'UNATTENDED_INITIAL_SKIP_ID_RESET: the replayed shot was learned');
    assert.equal(h.status().decisions[0].reason, 'old_or_duplicate_shot');
    // A genuinely fresh shot, recorded after readiness on the same clock, still learns.
    clock.tick(2000);
    const fresh = shot('fresh', 1.45, 1);
    fresh.timestamp = new Date(clock.now).toISOString();
    h.shots.push(fresh);
    await h.event('shotStored', { id: 'fresh' });
    await h.settle();
    assert.equal(h.posts.length, posted + 1, 'a genuinely new post-readiness shot still calibrates');
    // The exclusion is durable: a restart cannot replay the pre-readiness shot either.
    const saved = h.stored();
    h.plugin.onUnload();
    // The restart runs on the SAME clock as the instance it replaced (never a newly based one).
    const restart = harness({ saved, shots: [structuredClone(during)], clock: h.clock });
    await restart.start();
    try {
      await restart.event('shotStored', { id: 'initial-unready' });
      await restart.settle();
      assert.equal(restart.posts.length, 0, 'a restart never replays the pre-readiness shot');
      assert.equal(restart.status().decisions[0].reason, 'old_or_duplicate_shot');
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

// A replacement that reports a shot while it is still unready does not stop protecting that shot at the first safety
// hold it reaches afterwards. The id is part of the snapshot that ends the pause, so an explicit reload cannot be
// outrun by a replay whose own timestamp is ahead of the history fence and the recovery cutoff alike.
async function retainedPreDispatch() {
  const seed = harness({ ackAt: 3 });
  await seed.start();
  await seed.store(); // the intent write is stored, its acknowledgement is lost before any command is dispatched
  const saved = seed.stored();
  assert.equal(seed.posts.length, 0, 'no command was dispatched before the replacement');
  assert.ok(saved.pending, 'the pre-dispatch intent is retained');
  seed.plugin.onUnload();
  return saved;
}

for (const transition of ['initial', 'deferred']) test(`${transition} startup skip survives the first safety hold and the explicit reload never replays it`, async () => {
  const saved = await retainedPreDispatch(), intent = structuredClone(saved.pending), machine = 's:' + serial;
  const clock = controlledClock();
  // 12:00:30Z is ahead of the empty history fence, of the startup fence and of the recovery cutoff below, so only the
  // reported id can exclude this shot.
  const future = shot('held-future', 1.45, 30);
  const h = harness({ saved, clock, shots: [future] });
  h.history = []; // withheld from history: no timestamp fence can protect it
  // Deferred: the first pass cannot even read a current machine, so it waits for availability; the shot is reported
  // inside that wait and the released read then reaches the retained intent. Initial: the shot is reported inside the
  // very first startup snapshot.
  if (transition === 'deferred') h.connection = 'disconnected';
  let delivered = false;
  h.hook = async u => {
    if (delivered || transition !== 'initial' || !u.pathname.endsWith('/machine/state')) return;
    delivered = true;
    await h.event('shotStored', { id: 'held-future' });
  };
  try {
    await h.start();
    if (transition === 'deferred') {
      assert.equal(h.status().startup.reason, 'no_current_machine');
      assert.equal(h.status().held, null, 'ordinary startup availability is not a safety hold');
      await h.event('shotStored', { id: 'held-future' });
      delivered = true;
      clock.tick(1000);
      h.connection = 'connected';
      await h.event('stateUpdate', {});
    }
    await h.settle();
    // 1./2. The reported skip is followed by a genuine retained-intent hold that leaves every byte of the intent alone.
    const paused = h.status();
    assert.equal(delivered, true, 'the shot was reported while the instance was still unready');
    assert.equal(paused.held, 'unresolved_write_intent', 'the retained intent owns the first genuine safety hold');
    assert.equal(paused.startup, null);
    assert.equal(paused.ready, false);
    assert.equal(paused.decisions.some(d => d.reason === 'shot_skipped_while_paused' && d.shotId === 'held-future'), true,
      'SKIP_NOT_REPORTED: the unready shot was not reported as skipped');
    assert.deepEqual(h.stored().pending, intent, 'the retained intent, its hash and its machine binding are untouched');
    assert.equal(h.posts.length, 0, 'no command is sent on the way into the hold');
    // Nothing resumes implicitly: an ordinary machine event leaves the pause and the intent exactly where they were.
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().held, 'unresolved_write_intent', 'SKIP_IMPLICIT_RESUME: a routine event resumed the hold');
    assert.deepEqual(h.stored().pending, intent);
    assert.equal(h.posts.length, 0);
    // 3. Only an explicit, settled review of that exact pause is accepted.
    const review = (await h.view()).recovery;
    assert.equal(review.available, true);
    assert.equal(review.action, 'reload_current');
    assert.equal(review.requiresSettledConfirmation, true);
    assert.equal(review.mode, 'auto');
    const body = { action: 'reload_current', context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true };
    const before = h.stored(), writes = h.writes.length, attempts = h.storageAttempts;
    assert.equal((await h.recover({ context: review.context, profileKey: review.profileKey, value: review.value })).status, 400,
      'SKIP_UNCONFIRMED_RECOVERY: a request without the explicit settled confirmation was not refused');
    assert.equal((await h.recover({ ...body, context: 'another:session:context' })).status, 409);
    assert.equal((await h.recover({ ...body, profileKey: 'p:another-program' })).status, 409);
    assert.equal((await h.recover({ ...body, value: 1.99 })).status, 409);
    assert.deepEqual(h.stored(), before, 'an unconfirmed or stale recovery request changes nothing');
    assert.equal(h.writes.length, writes); assert.equal(h.storageAttempts, attempts);
    assert.equal(h.status().held, 'unresolved_write_intent'); assert.equal(h.posts.length, 0);
    // The pause-ending snapshot already carries the exclusion when it is acknowledged, and readiness is declared only
    // after that acknowledgement: the completion is held here to prove readiness cannot outrun the exclusion.
    h.holdAckWhere = payload => payload.pending === null && !!(payload.lastRecovery && payload.lastRecovery.status === 'completed');
    let responded = false;
    const settling = h.recover(body).then(result => { responded = true; return result; });
    await h.waitAck();
    const inflight = { excluded: h.stored().machines[machine].consumed.includes('held-future'),
      ready: h.status().ready, held: h.status().held, posts: h.posts.length };
    assert.equal(responded, false, 'SKIP_READY_BEFORE_ACK: recovery responded while completion ACK was outstanding');
    assert.deepEqual(h.acked().pending, intent, 'the last acknowledged record still retains the intent');
    let completionAckBeforeReady = null;
    h.ackHook = () => {
      completionAckBeforeReady = { snapshot: h.acked(), ready: h.status().ready, responded };
    };
    h.holdAckWhere = null; // only the pause-ending write is held; the replay below must meet ordinary storage
    h.releaseAck();
    const done = await settling;
    h.ackHook = null;
    assert.equal(done.status, 200, 'the explicit reload completes: ' + done.body);
    assert.equal(inflight.ready, false, 'SKIP_READY_BEFORE_ACK: readiness was declared while the pause-ending write was unacknowledged');
    assert.equal(inflight.held, 'unresolved_write_intent', 'SKIP_READY_BEFORE_ACK: the pause ended before its write was acknowledged');
    assert.equal(inflight.posts, 0, 'SKIP_READY_BEFORE_ACK: a command was sent before the pause ended');
    assert.equal(inflight.excluded, true,
      'SKIP_EXCLUSION_NOT_IN_ACKED_RESUME: the pause-ending snapshot did not carry the reported skip');
    assert.equal(JSON.parse(done.body).saved, true);
    assert.equal(JSON.parse(done.body).mode, 'auto');
    assert.equal(JSON.parse(done.body).calibrationCommandSent, false);
    const acknowledged = h.acked();
    assert.deepEqual(completionAckBeforeReady, { snapshot: acknowledged, ready: false, responded: false });
    assert.deepEqual(acknowledged, h.stored());
    assert.equal(acknowledged.pending, null);
    assert.equal(acknowledged.lastRecovery.status, 'completed');
    assert.deepEqual(acknowledged.lastRecovery.previousIntent, intent, 'the audited intent is exactly the retained one');
    assert.equal(acknowledged.lastRecovery.serial, serial);
    assert.equal(acknowledged.lastRecovery.profileHash, profileHashOf(profile));
    assert.equal(acknowledged.lastRecovery.mode, 'auto');
    assert.equal(acknowledged.machines[machine].consumed.includes('held-future'), true);
    const futureStamp = Date.parse(future.timestamp + 'Z');
    assert.ok(futureStamp > Math.max(acknowledged.machines[machine].highWater, acknowledged.machines[machine].recoveryCutoff));
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
    assert.equal(h.posts.length, 0, 'the explicit reload never resends the retained command');
    // 4. The replayed skip teaches nothing and changes nothing, in this process and after a reload of the record.
    const durable = h.stored(), programKey = h.status().profile.key;
    await h.event('shotStored', { id: 'held-future' });
    await h.settle();
    assert.equal(h.posts.length, 0, 'SKIP_REPLAY_LEARNED: the reported skip was learned and applied after the explicit reload');
    assert.deepEqual(h.stored(), durable, 'SKIP_REPLAY_CHANGED_STATE: a replayed skip changed learning, program or target');
    assert.equal(h.status().decisions[0].reason, 'old_or_duplicate_shot');
    assert.equal(h.status().decisions[0].shotId, 'held-future');
    h.plugin.onUnload();
    const restart = harness({ saved: acknowledged, clock, shots: [structuredClone(future)] });
    restart.history = [];
    await restart.start();
    try {
      assert.equal(restart.status().held, null); assert.equal(restart.status().ready, true);
      const reloaded = restart.acked();
      assert.ok(futureStamp > Math.max(reloaded.machines[machine].highWater, reloaded.machines[machine].recoveryCutoff));
      await restart.event('shotStored', { id: 'held-future' });
      await restart.settle();
      assert.equal(restart.posts.length, 0, 'SKIP_RESTART_REPLAY: a reloaded instance learned from the excluded shot');
      assert.deepEqual(restart.stored(), reloaded, 'SKIP_RESTART_REPLAY: the replay changed the reloaded record');
      assert.equal(restart.status().decisions[0].reason, 'old_or_duplicate_shot');
      assert.equal(restart.stored().machines[machine].consumed.includes('held-future'), true);
      // 5. The rejected future stamp never became the history fence, so a genuinely new, accurately stamped shot teaches.
      assert.equal(restart.stored().machines[machine].highWater < futureStamp, true,
        'SKIP_HIGHWATER_POISONED: the excluded future shot moved the history fence');
      clock.tick(3000);
      const fresh = shot('held-future-fresh', 1.45, 1);
      fresh.timestamp = new Date(clock.now).toISOString();
      restart.shots.push(fresh);
      await restart.event('shotStored', { id: 'held-future-fresh' });
      await restart.settle();
      assert.deepEqual(restart.posts, [{ flowMultiplier: 1.45 }], 'a genuinely new shot after the reload still teaches');
      assert.equal(restart.current, 1.45, 'the guarded result is applied and verified');
      const taught = restart.stored().machines[machine];
      assert.equal(taught.programs[programKey].applied, restart.posts[0].flowMultiplier);
      assert.equal(taught.expected, restart.posts[0].flowMultiplier);
      assert.equal(restart.status().held, null);
      assert.equal(taught.consumed.includes('held-future'), true, 'the excluded id stays consumed and durable');
    } finally { restart.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});

test('an exclusion write or pause-ending acknowledgement that fails never reports a completed recovery', async () => {
  // The same reported skip, with the only way on being the explicit reload: a write that carries the exclusion fails
  // before it is stored, or the pause-ending write is stored without ever being acknowledged. Neither may report
  // success, resume calibration or open a replay, and the durable record keeps the exclusion either way.
  for (const failure of ['exclusion-write', 'pause-ending-ack']) {
    const saved = await retainedPreDispatch(), intent = structuredClone(saved.pending), machine = 's:' + serial;
    const clock = controlledClock(), timers = controlledTimers(clock);
    const future = shot('held-future', 1.45, 30);
    const h = harness({ saved, clock, timers, shots: [future] });
    h.history = [];
    let delivered = false;
    h.hook = async u => {
      if (delivered || !u.pathname.endsWith('/machine/state')) return;
      delivered = true;
      await h.event('shotStored', { id: 'held-future' });
    };
    try {
      await h.start();
      await h.settle();
      assert.equal(h.status().held, 'unresolved_write_intent');
      const review = (await h.view()).recovery;
      const body = { action: 'reload_current', context: review.context, profileKey: review.profileKey, value: review.value, confirmSettled: true };
      const armed = h.storageAttempts;
      if (failure === 'exclusion-write') {
        // The preparation is acknowledged, then the write that adds the exclusion is refused before it is stored.
        h.failStorageAt = armed + 2;
      } else {
        // The host persists the pause-ending write but withholds its ACK: the deadline is the only pending job.
        h.holdAckWhere = payload => payload.pending === null && !!(payload.lastRecovery && payload.lastRecovery.status === 'completed');
      }
      const settling = h.recover(body);
      if (failure === 'pause-ending-ack') {
        await h.waitAck();
        assert.equal(await timers.next(), true, 'the acknowledgement deadline is the only pending job');
      }
      const failed = await settling;
      assert.equal(failed.status, 503, failure + ': SKIP_RECOVERY_FAILURE_REPORTED: a failed recovery reported success');
      assert.equal(JSON.parse(failed.body).uncertain, true, failure + ': the outcome is reported as unknown');
      assert.equal(h.status().ready, false, failure + ': SKIP_RECOVERY_FAILURE_REPORTED: readiness was declared anyway');
      assert.equal(h.status().held, failure === 'exclusion-write' ? 'storage_write_failed' : 'storage_ack_timeout',
        failure + ': STORAGE_UNCERTAINTY_PRECEDENCE: the unknown storage outcome is not the reported pause');
      assert.equal(h.status().canRetryRead, false, failure + ': an unknown storage outcome offers no read retry');
      assert.equal(h.posts.length, 0, failure + ': no command is sent');
      if (failure === 'exclusion-write') {
        assert.deepEqual(h.stored().pending, intent, failure + ': the retained intent is restored, not dropped');
      }
      const durable = h.stored();
      assert.equal(durable.machines[machine].consumed.includes('held-future'), true,
        failure + ': the exclusion reached the durable record one way or another');
      h.plugin.onUnload();
      const restart = harness({ saved: durable, clock, shots: [structuredClone(future)] });
      await restart.start();
      try {
        assert.equal(restart.stored().machines[machine].consumed.includes('held-future'), true,
          failure + ': the reloaded record lost the reported skip');
        const posted = restart.posts.length;
        await restart.event('shotStored', { id: 'held-future' });
        await restart.settle();
        assert.equal(restart.posts.length, posted, failure + ': SKIP_FAILED_RECOVERY_REPLAY: a reload learned from the report');
      } finally { restart.plugin.onUnload(); }
    } finally { h.plugin.onUnload(); }
  }
});

test('an ordinary ready-runtime hold still starts a new skip episode and keeps reported ids durable', async () => {
  const clock = controlledClock(), h = harness({ clock });
  const machine = 's:' + serial;
  async function loseConnection() {
    clock.tick(2500);
    h.connection = 'disconnected';
    await h.event('stateUpdate', { state: { state: 'sleeping' } });
    await h.event('stateUpdate', { state: { state: 'idle' } });
    await h.settle();
    assert.equal(h.status().held, 'no_current_machine', 'a lost machine still pauses the runtime');
    assert.equal(h.status().ready, false);
  }
  async function reconnect() {
    clock.tick(2500);
    h.connection = 'connected';
    const before = h.status(), writes = h.writes.length;
    // An ordinary pause still needs its own explicit retry, and that retry carries the reported skips.
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.status().held, 'no_current_machine', 'a routine event never clears an ordinary pause');
    assert.equal(h.writes.length, writes);
    assert.equal((await h.recover({ action: 'retry_read', context: before.context, profileKey: before.profile.key })).status, 200);
    assert.equal(h.status().held, null); assert.equal(h.status().ready, true);
    assert.equal(h.posts.length, 0, 'resuming reads never sends a calibration command');
  }
  try {
    await h.start();
    assert.equal(h.status().ready, true);
    await loseConnection();
    const usable = shot('runtime-skip', 1.45, 5);
    h.shots.push(usable);
    await h.event('shotStored', { id: 'runtime-skip' });
    assert.equal(h.posts.length, 0, 'a paused runtime never evaluates or applies a shot');
    assert.equal(h.status().shotsSkippedWhilePaused.count, 1);
    await reconnect();
    assert.equal(h.stored().machines[machine].consumed.includes('runtime-skip'), true, 'the acknowledged resume excludes it');
    await h.event('shotStored', { id: 'runtime-skip' });
    await h.settle();
    assert.equal(h.posts.length, 0, 'the reported skip cannot replay into learning after the resume');
    // A second ordinary pause still begins a fresh episode for the displayed counters, and the id reported in the first
    // one stays excluded: entering an ordinary hold never deletes an id that only a durable write may retire.
    await loseConnection();
    assert.equal(h.status().shotsSkippedWhilePaused.count, 0, 'a new ordinary hold episode resets the displayed counters');
    assert.equal(h.status().shotsSkippedWhilePaused.lastShotId, null);
    await h.event('shotStored', { id: 'runtime-skip' });
    assert.equal(h.status().shotsSkippedWhilePaused.count, 1, 'the new episode reports its own skip');
    await reconnect();
    assert.equal(h.stored().machines[machine].consumed.includes('runtime-skip'), true);
    await h.event('shotStored', { id: 'runtime-skip' });
    await h.settle();
    assert.equal(h.posts.length, 0, 'STALE_SKIP_REPLAY: a replayed skip taught after the second resume');
  } finally { h.plugin.onUnload(); }
});

test('an event that arrives while a startup pass is in flight still finishes the startup', async () => {
  // Machine and workflow transitions both arrive while the in-flight pass has already captured a busy reading. Neither
  // may be dropped: one coalesced recheck follows the serialized pass, and nothing runs while it is still in flight.
  for (const kind of ['machine', 'workflow']) {
    const clock = controlledClock(), timers = controlledTimers(clock);
    const h = harness({ clock, timers });
    h.state = 'espresso';
    let sent = 0;
    try {
      await h.start();
      for (let i = 0; i < 6; i++) await timers.next();
      assert.equal(timers.size, 0, kind + ': the periodic budget is exhausted');
      h.hook = async u => {
        if (sent || !u.pathname.endsWith('/machine/calibration')) return;
        sent++;
        h.state = 'idle';
        for (let i = 0; i < 5; i++) await h.event(kind === 'workflow' ? 'workflowUpdated' : 'stateUpdate', {}); // burst
      };
      const before = h.status().startup.attempts;
      await h.event(kind === 'workflow' ? 'workflowUpdated' : 'stateUpdate', {});
      await h.settle();
      assert.equal(sent, 1, kind + ': the final transition was emitted while the pass was in flight');
      assert.equal(h.status().ready, false, kind + ': the captured reading was still busy');
      assert.equal(h.status().startup.attempts - before, 1, kind + ': the in-flight events started no second pass');
      assert.equal(timers.size, 1,
        'UNATTENDED_INFLIGHT_FINAL_IDLE_HAS_NO_RECHECK: ' + kind + ' events during an in-flight pass kept no recheck');
      const calls = h.calls.length;
      await timers.next();
      await h.settle();
      assert.equal(h.status().ready, true, kind + ': the coalesced recheck finishes the same startup');
      assert.equal(h.status().startup, null);
      assert.equal(h.posts.length, 0);
      assert.equal(timers.size, 0, kind + ': no further recheck is left behind');
      assert.equal(h.calls.length > calls, true, kind + ': the recheck really ran');
      assert.equal(h.status().startup, null);
    } finally { h.plugin.onUnload(); }
  }
});

test('an in-flight recheck is cancelled by unload and never replayed over a safety hold', async () => {
  // Unload: the coalesced recheck is dropped with the instance.
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  h.state = 'espresso';
  let sent = false;
  try {
    await h.start();
    for (let i = 0; i < 6; i++) await timers.next();
    h.hook = async u => {
      if (sent || !u.pathname.endsWith('/machine/calibration')) return;
      sent = true;
      h.state = 'idle';
      await h.event('stateUpdate', {});
    };
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(sent, true);
    assert.equal(timers.size, 1, 'the coalesced recheck is pending');
    h.plugin.onUnload();
    assert.equal(timers.size, 0, 'unload cancels the pending recheck');
    const calls = h.calls.length;
    h.state = 'idle';
    await h.event('stateUpdate', {});
    await h.settle();
    assert.equal(h.calls.length, calls, 'an unloaded controller never runs it');
  } finally { h.plugin.onUnload(); }

  // The coalesced recheck runs once and then obeys what it finds: an ambiguous target is a hard failure, so the wait
  // becomes an ordinary pause and no further automatic startup recheck is replayed over it.
  const clock2 = controlledClock(), timers2 = controlledTimers(clock2);
  const held = harness({ clock: clock2, timers: timers2 });
  held.state = 'espresso';
  let changed = false;
  try {
    await held.start();
    for (let i = 0; i < 6; i++) await timers2.next();
    held.hook = async u => {
      if (changed || !u.pathname.endsWith('/machine/calibration')) return;
      changed = true;
      held.state = 'idle';
      // The in-flight pass never writes (it observes a busy machine); the follow-up pass arms and its write is refused,
      // which is a storage safety pause rather than availability.
      held.failStorage = true;
      await held.event('stateUpdate', {});
    };
    await held.event('stateUpdate', {});
    await held.settle();
    assert.equal(changed, true);
    assert.equal(timers2.size, 1, 'the in-flight event still kept its one coalesced recheck');
    await timers2.next();
    await held.settle();
    assert.equal(held.status().held, 'storage_write_failed', 'the refused write owns the instance');
    assert.equal(held.status().startup, null);
    assert.equal(timers2.size, 0, 'no startup recheck survives the pause');
    const writes = held.writes.length;
    await held.event('stateUpdate', {});
    await held.settle();
    assert.equal(held.status().held, 'storage_write_failed', 'a routine event never resumes the pause');
    assert.equal(held.writes.length, writes);
    assert.equal(held.status().startup, null);
  } finally { held.plugin.onUnload(); }
});

test('a workflow event inside the initial arming pass is admitted by the serialized gate, never read or polled standalone', async () => {
  // Before the fix every event there started its own `/workflow` GET (20 events -> 20 parallel reads). The initial arming
  // pass on the serialized chain is the only work that can make the instance ready, so the admitted event waits on that
  // pass itself: no standalone read, one bounded job set, no 1 ms polling, then one current observation after readiness.
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  const workflowReads = () => h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
  let releaseInfo = null, holding = false;
  h.hook = async u => { if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseInfo = resolve; }); } };
  let start = null, events = [];
  try {
    start = h.start();
    await h.settle();
    const before = workflowReads();
    for (let i = 0; i < 5; i++) events.push(h.event('workflowUpdated', {}));
    await h.settle();
    assert.equal(workflowReads() - before, 0, 'UNATTENDED_WORKFLOW_WAIT_SPIN_1MS: an event started its own workflow read');
    // One bounded job only (the held read's own deadline); no polling timer is added by the admitted events.
    assert.equal(timers.size === 1, true,
      'UNATTENDED_WORKFLOW_WAIT_SPIN_1MS: the admitted events added a job, jobs=' + timers.size);
    assert.equal(h.status().ready, false);
    assert.equal(h.status().startup, null, 'the initial pass is still the only work in flight');
    // Releasing the pass finishes the startup; the admitted event is served by exactly one current observation.
    if (releaseInfo) releaseInfo(); releaseInfo = null;
    await start; start = null;
    await Promise.all(events);
    await h.settle();
    assert.equal(h.status().ready, true, 'the startup finishes once the pass settles');
    assert.equal(h.status().startup, null);
    assert.equal(h.posts.length, 0);
    assert.equal(timers.size, 0, 'no recheck is left pending');
  } finally {
    if (releaseInfo) releaseInfo();
    h.plugin.onUnload();
    if (start) await start.catch(() => {});
    await Promise.all(events.map(event => event.catch(() => {})));
  }
});

test('an initial-window workflow admission is abandoned by unload', async () => {
  const clock = controlledClock(), timers = controlledTimers(clock);
  const h = harness({ clock, timers });
  const workflowReads = () => h.calls.filter(c => c.url && new URL(c.url).pathname.endsWith('/workflow')).length;
  let releaseInfo = null, holding = false;
  h.hook = async u => { if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseInfo = resolve; }); } };
  let start = null, events = [];
  try {
    start = h.start();
    await h.settle();
    for (let i = 0; i < 5; i++) events.push(h.event('workflowUpdated', {}));
    await h.settle();
    assert.equal(timers.size <= 1, true, 'only the held read boundary is pending, saw ' + timers.size);
    h.plugin.onUnload();
    assert.equal(timers.size, 0, 'unload cancels the pending retry');
    const calls = h.calls.length;
    if (releaseInfo) releaseInfo(); releaseInfo = null;
    await start.catch(() => {}); start = null;
    await Promise.all(events.map(event => event.catch(() => {})));
    await h.settle();
    assert.equal(h.calls.length, calls, 'nothing runs after unload, even when the held pass settles');
    assert.equal(h.status().ready, false);
  } finally {
    if (releaseInfo) releaseInfo();
    h.plugin.onUnload();
    if (start) await start.catch(() => {});
    await Promise.all(events.map(event => event.catch(() => {})));
  }
});

test('initial-window failures keep their authority: malformed identity, retained intent and unload', async () => {
  // The initial window is the shared path now: no event starts a read of its own, so the failures that must NOT be
  // treated as availability are raised by the arming pass itself, in the same window, and keep their authority.
  const clock = controlledClock(), timers = controlledTimers(clock);
  const malformed = harness({ clock, timers });
  let releaseMalformed = null, holding = false;
  malformed.workflow.profileHash = 'profile:not-a-hash'; // a malformed identity is not availability
  malformed.hook = async u => { if (!holding && u.pathname.endsWith('/machine/info')) { holding = true; await new Promise(resolve => { releaseMalformed = resolve; }); } };
  let start = null, update = null;
  try {
    start = malformed.start();
    update = malformed.event('workflowUpdated', {}); // admitted: the initial window starts no read of its own
    await malformed.settle();
    assert.equal(malformed.status().startup, null, 'still the initial arming window');
    if (releaseMalformed) { releaseMalformed(); releaseMalformed = null; }
    await start; start = null;
    await update; update = null;
    await malformed.settle();
    assert.equal(malformed.status().held, 'profile_identity_unavailable', 'a malformed identity stays a hold');
    assert.equal(malformed.status().startup, null);
    assert.equal(malformed.posts.length, 0);
  } finally {
    if (releaseMalformed) releaseMalformed();
    malformed.plugin.onUnload();
    if (start) await start.catch(() => {});
    if (update) await update.catch(() => {});
  }

  // A retained intent keeps its pause: the initial window neither clears nor replaces it.
  const seed = harness();
  await seed.start();
  const saved = seed.stored(), filterKey = seed.status().profile.key;
  saved.pending = { serial, model: 'DE1Pro', key: filterKey, shotId: null, expected: 1.13, command: 1.45, kind: 'learning' };
  seed.plugin.onUnload();
  const clock2 = controlledClock(), timers2 = controlledTimers(clock2);
  const retained = harness({ saved, clock: clock2, timers: timers2 });
  let releaseRetained = null, holdingRetained = false;
  retained.hook = async u => { if (!holdingRetained && u.pathname.endsWith('/machine/info')) { holdingRetained = true; await new Promise(resolve => { releaseRetained = resolve; }); } };
  let retainedStart = null, retainedUpdate = null;
  try {
    retainedStart = retained.start();
    retainedUpdate = retained.event('workflowUpdated', {});
    await retained.settle();
    if (releaseRetained) { releaseRetained(); releaseRetained = null; }
    await retainedStart; retainedStart = null;
    await retainedUpdate; retainedUpdate = null;
    await retained.settle();
    assert.equal(retained.status().held, 'unresolved_write_intent', 'the retained intent still owns the pause');
    assert.equal(retained.status().startup, null);
    assert.equal(retained.posts.length, 0, 'nothing is replayed');
  } finally {
    if (releaseRetained) releaseRetained();
    retained.plugin.onUnload();
    if (retainedStart) await retainedStart.catch(() => {});
    if (retainedUpdate) await retainedUpdate.catch(() => {});
  }

  // Unload while the initial window is still pending resurrects nothing.
  const clock3 = controlledClock(), timers3 = controlledTimers(clock3);
  const abandoned = harness({ clock: clock3, timers: timers3 });
  let releaseAbandoned = null, holdingAbandoned = false;
  abandoned.hook = async u => { if (!holdingAbandoned && u.pathname.endsWith('/machine/info')) { holdingAbandoned = true; await new Promise(resolve => { releaseAbandoned = resolve; }); } };
  let abandonedStart = null, abandonedUpdate = null;
  try {
    abandonedStart = abandoned.start();
    abandonedUpdate = abandoned.event('workflowUpdated', {});
    await abandoned.settle();
    abandoned.plugin.onUnload();
    const calls = abandoned.calls.length;
    if (releaseAbandoned) { releaseAbandoned(); releaseAbandoned = null; }
    await abandonedStart.catch(() => {}); abandonedStart = null;
    if (abandonedUpdate) { await abandonedUpdate.catch(() => {}); abandonedUpdate = null; }
    abandoned.state = 'idle';
    await abandoned.event('stateUpdate', {});
    await abandoned.settle();
    assert.equal(abandoned.calls.length, calls, 'an unloaded instance never resumes the initial startup');
    assert.equal(abandoned.status().ready, false);
  } finally {
    if (releaseAbandoned) releaseAbandoned();
    abandoned.plugin.onUnload();
    if (abandonedStart) await abandonedStart.catch(() => {});
    if (abandonedUpdate) await abandonedUpdate.catch(() => {});
  }
});
