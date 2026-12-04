function createPlugin(host) {
  'use strict';
  var ID = FLOW_CAL_METADATA.id, VERSION = FLOW_CAL_METADATA.version, STORAGE_KEY = 'calibration-v2';
  var canonicalize = createMeasurementHelpers().canonicalize;
  var models = ['DE1', 'DE1Plus', 'DE1Pro', 'DE1XL', 'DE1Cafe', 'DE1XXL', 'DE1XXXL'];
  var enabled = false, target = null, stopped = true, ready = false, hydrated = false, held = null;
  var generation = 0, activeKey = null, activeTitle = null, pending = null, waiting = null, retryQueued = false, lastRetry = 0, controlBusy = false;
  var chain = Promise.resolve(), decisions = [], db = empty(), readStops = [];
  var skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: [] };
  var workflowCheck = null, workflowRevision = 0, recovering = false, recovery = null;
  var consentEpoch = 0, observed = null, consentedMode = null;
  var lastSnapshot = 0, observing = false, observeCooldown = 2000;
  var session = Date.now().toString(36) + '-' + Math.random().toString(36), revision = 0;
  var ui = createFlowCalibrationUI(host, get, status, models, uiObserved);

  // Fresh versioned storage leaves the legacy 1.x state untouched; no migration is attempted.
  function empty() { return { version: 2, machines: {}, pending: null }; }
  function context() { return session + ':' + generation + ':' + revision; }
  function intentId(p) {
    return !p ? 'none' : [p.serial, p.model === undefined ? '' : p.model, p.key,
      p.shotId === null || p.shotId === undefined ? '' : String(p.shotId), p.expected, p.command, p.kind].join('|');
  }
  // A reviewed value may only be confirmed while nothing meaningful changed, even if a value comes back later.
  // Storage revisions are excluded so the plugin's own staged write cannot invalidate its pending confirmation.
  function reviewContext() { return session + ':' + generation + '#' + consentEpoch; }
  function observeReview(s) {
    var next = [s.serial, s.model, s.value, s.state, s.key, held === null ? '' : held, intentId(db.pending)].join('|');
    if (next === observed) return;
    observed = next; consentEpoch++;
  }
  function canSetMode() { return alive(generation) && !!activeTitle && !!activeTitle.trim() && !waiting && !db.pending && !controlBusy && !workflowCheck; }
  // Manual is a choice for the named profile; editing its recipe must not silently turn Auto back on.
  function manualKey(title) { return 't:' + title; }
  function range(n) { return typeof n === 'number' && isFinite(n) && n >= 0.35 && n <= 2; }
  function grid(n) { return range(n) && Math.abs(n - Math.round(n * 1000) / 1000) < 1e-9; }
  function safe(s) { return ['idle', 'heating', 'preheating', 'sleeping'].indexOf(s && s.state) >= 0; }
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
  function hold(reason) { if (!held) skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: [] }; held = reason; pending = null; note(reason); }
  function serialized(work) {
    chain = chain.then(work).catch(function (error) { if (!error.cancelledRead) hold(String(error.message || error)); });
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
      a.key === b.key && shot(a.shotId) === shot(b.shotId) && a.expected === b.expected && a.command === b.command && a.kind === b.kind;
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
      // round trip, so the map can be present without that entry, or with an older one. A valid active override is the
      // latest saved choice, so it is what the profile remembers; the map is validated first, so malformed data still
      // fails closed. Entries without an active override are inactive memories and are left exactly as they are.
      Object.keys(m.overrides).forEach(function (p) { m.manual[p] = m.overrides[p]; });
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
    if (!held && enabled && !stopped) serialized(function () { return arm(); });
  }
  // A new target is observed by more than the next write: an idle machine event or the panel's own read may ask the
  // controller to look again, so a healthy A -> B switch is followed without a mode action. Both triggers share one
  // cooldown and never overlap, so a chatty host or a polling panel cannot start a snapshot storm, and the
  // observation runs on the same serialized chain as every write and acknowledgement.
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
  function observeNow() {
    if (!canObserve() || Date.now() - lastSnapshot < observeCooldown) return null;
    observing = true;
    return serialized(function () {
      return snapshot().catch(function (error) {
        if (error.cancelledRead || stopped) return;
        lost(String(error.message || error));
      });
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
  function snapshot() { return readWithRetry(readSnapshot); }
  async function readSnapshot() {
    lastSnapshot = Date.now();
    var device = await inventory();
    var info = await get('/machine/info');
    var seen = identity(info);
    var workflow = await get('/workflow');
    var machineState = await get('/machine/state');
    var calibration = await get('/machine/calibration');
    var closing = identity(await get('/machine/info'));
    // An identity or inventory id that moved inside one observation is discarded: neither machine is trusted from a
    // read that cannot say which one answered.
    if (await inventory() !== device) throw new Error('machine_changed');
    if (!same(seen, closing)) throw new Error('machine_changed');
    if (!grid(calibration.flowMultiplier)) throw new Error('unsupported_live_multiplier');
    var observed = { serial: seen.serial, model: seen.model, device: device, key: key(workflow.profile), title: workflow.profile.title,
      state: machineState.state && machineState.state.state,
      safe: safe(machineState.state), value: Math.round(calibration.flowMultiplier * 1000) / 1000 };
    observeTarget(observed);
    ui.observe(info, calibration.flowMultiplier);
    observeReview(observed);
    return observed;
  }
  function record(s) { return db.machines['s:' + s.serial]; }
  function syncProfile(s) {
    if (s.key === activeKey) return false;
    generation++; activeKey = s.key; activeTitle = s.title; pending = null; recovery = null;
    ui.changed('profile_changed'); return true;
  }
  async function settleWorkflow() {
    while (workflowCheck) { var current = workflowCheck; await current; if (workflowCheck === current) break; }
  }
  function workflowUpdated() {
    // Events invalidate cached knowledge; only the current REST workflow selects the profile.
    var rev = ++workflowRevision, authorize = ready && !held && !recovering;
    var check = (async function () {
      var w = await readWithRetry(function () { return get('/workflow'); });
      if (stopped || rev !== workflowRevision) return null;
      return { changed: syncProfile({ key: key(w.profile), title: w.profile.title }), token: generation };
    })().catch(function (error) { if (!stopped && rev === workflowRevision) hold(String(error.message || error)); return null; });
    workflowCheck = check;
    check.then(function () { if (workflowCheck === check) { workflowCheck = null; ui.changed(); } });
    return check.then(function (result) {
      if (!result || !authorize || !alive(result.token)) return;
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
    var token = generation, s = await snapshot();
    // A retained write intent owns the pause. It is reported rather than cleared, moved or resent, and the read above
    // is what keeps the detected target visible while it is held.
    if (db.pending !== null) throw new Error('unresolved_write_intent');
    if (stopped || !enabled || held) return;
    // The first valid observation may follow the initial workflow event; later changes still invalidate setup.
    if (token !== generation && activeKey !== s.key) throw new Error('startup_context_changed');
    token = generation;
    if (!s.safe) throw new Error('enable_only_while_idle');
    activeKey = s.key; activeTitle = s.title;
    var m = record(s);
    if (!m) m = db.machines['s:' + s.serial] = { baseline: s.value, expected: s.value, highWater: -1, consumed: [], programs: {}, overrides: {}, manual: {} };
    if (m.expected !== s.value && m.overrides[manualKey(s.title)] !== undefined) throw new Error('external_change_detected');
    if (m.expected !== s.value) m.baseline = s.value;
    m.expected = s.value;
    await fenceHistory(m);
    await save();
    var final = await snapshot();
    if (stopped || token !== generation || final.key !== s.key || final.value !== s.value || !final.safe) throw new Error('startup_context_changed');
    ready = true;
    note('armed_for_new_shots', { serial: s.serial, model: s.model, current: s.value, queuedWriteProtection: 'best_effort_only' });
    if (m.overrides[manualKey(s.title)] !== undefined) await activate(token);
  }
  async function fenceHistory(m) {
    var history = await readWithRetry(function () { return get('/shots?limit=1&offset=0&order=desc'); });
    var items = Array.isArray(history) ? history : history.items;
    if (!Array.isArray(items)) throw new Error('history_unavailable');
    if (items.length) m.highWater = Math.max(m.highWater, order(items[0].timestamp));
  }
  async function check(s, token, p) {
    if (!alive(token) || s.key !== p.key || s.serial !== p.serial) {
      // Only the authorization this check was handed may be dropped: losing it must not erase a newer one.
      if (pending === p) pending = null;
      note('stale_context'); return false;
    }
    var m = record(s);
    if (m.expected !== s.value) {
      if (m.overrides[manualKey(s.title)] === undefined) { m.baseline = s.value; m.expected = s.value; }
      hold('external_change_detected'); await save(); return false;
    }
    return true;
  }
  // The only reason a reading is left alone: a learning target closer than 0.010 to the value, or an exact target
  // that already matches. Every other decision writes that target.
  function noWrite(p, s) {
    return p.kind === 'learning' ? Math.abs(Math.round(p.target * 1000) - Math.round(s.value * 1000)) < 10 : p.target === s.value;
  }
  // `initial` is only ever the reading an immediate activation planned a write from, paired with the authorization
  // that activation installed. It is a per-invocation value; retries, shots and learning pass nothing and read fresh.
  async function apply(initial) {
    var p = pending;
    if (!p || !alive(p.token)) return;
    if (initial && initial.pending !== p) initial = null;
    var s = initial ? initial.snapshot : await snapshot();
    if (!await check(s, p.token, p)) return;
    // The check awaited: only the authorization captured here may exit early, stage an intent or be consumed.
    if (!alive(p.token) || pending !== p) return;
    if (!s.safe) { note('deferred_busy', { shotId: p.shotId }); return; }
    if (noWrite(p, s)) {
      pending = null; note('no_write_needed', { target: p.target, current: s.value, kind: p.kind }); return;
    }
    var command = Math.round(p.target * 1000) / 1000;
    if (!grid(command)) throw new Error('invalid_command');
    db.pending = { serial: p.serial, model: s.model, key: p.key, shotId: p.shotId, expected: s.value, command: command, kind: p.kind };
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
    if (verified.serial !== p.serial) reasons.push('machine_changed');
    if (verified.value !== command) reasons.push('value_mismatch');
    if (!verified.safe) reasons.push('machine_busy');
    if (reasons.length) {
      db.pending.verification = { reasons: reasons, expected: { profileKey: p.key, value: command, serial: p.serial },
        observed: { profileKey: verified.key, profileTitle: verified.title, value: verified.value, serial: verified.serial, state: verified.state } };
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
    var m = db.machines['s:' + bound.serial];
    if (m.consumed.indexOf(id) >= 0 || stamp <= m.highWater || (typeof m.recoveryCutoff === 'number' && stamp <= m.recoveryCutoff)) {
      note('old_or_duplicate_shot', { shotId: id }); return;
    }
    // shortcut: trial IDs grow monotonically; retain replay protection when compacting for long-term use.
    m.highWater = stamp; m.consumed.push(id);
    if (m.overrides[manualKey(shot.workflow.profile.title)] !== undefined) {
      await save(); note('manual_shot_ignored', { shotId: id, profileKey: programKey }); return;
    }
    var fit = experimentalFitFlow(shot);
    if (!alive(token)) return;
    if (fit.fitted) m.programs[programKey] = { target: fit.multiplier,
      applied: m.programs[programKey] ? m.programs[programKey].applied : null };
    await save();
    note(fit.fitted ? 'new_target' : 'no_fit', { shotId: id, shotTimestamp: shot.timestamp,
      historicalMultiplier: machine.flowCalibration, fit: fit });
    if (!fit.fitted || !alive(token) || activeKey !== programKey) return;
    pending = { token: token, serial: bound.serial, key: programKey, target: fit.multiplier, shotId: id, kind: 'learning' };
    await apply();
  }
  async function activate(token) {
    if (!alive(token)) return;
    var original = activeKey, owned = pending;
    var s = await snapshot();
    if (!await check(s, token, { key: activeKey, serial: s.serial })) return;
    // The check awaited: a controller or profile change since that reading must not install an authorization, and
    // neither may a continuation whose authorization slot has since been taken by a newer one.
    if (!alive(token) || activeKey !== original || s.key !== activeKey || pending !== owned) return;
    var m = record(s), saved = m.programs[s.key], manual = m.overrides[manualKey(s.title)];
    var planned = { token: token, serial: s.serial, key: s.key,
      target: manual !== undefined ? manual : saved && saved.applied !== null ? saved.applied : m.baseline,
      shotId: null, kind: manual !== undefined ? 'manual' : saved && saved.applied !== null ? 'recall' : 'baseline' };
    pending = planned;
    // This reading is handed on only when it already plans a safe write. A busy or already-satisfied reading is
    // read again and checked again before deciding, so a machine that moved on is still observed.
    await apply(s.safe && !noWrite(planned, s) ? { pending: planned, snapshot: s } : undefined);
  }
  function json(request, code, body) {
    return { requestId: request.requestId, status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
  }
  function modeRequest(request) {
    if (request.method !== 'POST') return json(request, 405, { error: 'post_required' });
    var body;
    try { body = typeof request.body === 'string' ? JSON.parse(request.body) : request.body; } catch (error) { return json(request, 400, { error: 'invalid_request' }); }
    if (!body || ['auto', 'manual'].indexOf(body.mode) < 0 || (body.mode === 'manual' && !grid(body.value))) return json(request, 400, { error: 'invalid_mode_or_multiplier' });
    if (!canSetMode()) return json(request, 409, { error: 'controls_unavailable' });
    if (body.context !== context() || body.profileKey !== activeKey) return json(request, 409, { error: 'stale_context' });
    controlBusy = true;
    var result = { saved: false }, code = 200;
    return serialized(async function () {
      var token = generation, s = await snapshot();
      if (!alive(token) || body.context !== context() || body.profileKey !== activeKey || s.key !== activeKey) {
        code = 409; result = { error: 'stale_context' }; return;
      }
      if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
      var m = record(s), manual = body.mode === 'manual' ? Math.round(body.value * 1000) / 1000 : undefined;
      if (manual !== undefined) {
        // A Manual choice may still not overwrite a value the machine changed outside this plugin.
        if (!await check(s, token, { key: activeKey, serial: s.serial })) return;
        if (m.overrides[manualKey(s.title)] === manual) {
          if (pending) await activate(token);
          code = pending ? 202 : 200; result = { saved: true, profile: s.title, mode: body.mode, waiting: code === 202 }; return;
        }
      } else {
        // Starting Automatic is the operator's fresh choice to use the live reading, so queued workflow checks are
        // settled first and the starting value is read again; nothing is recalled and nothing is sent.
        await settleWorkflow();
        s = await snapshot();
        if (!alive(token) || body.context !== context() || s.key !== activeKey) {
          code = 409; result = { error: 'stale_context' }; return;
        }
        if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
        m = record(s);
      }
      // Only shots newer than this explicit mode change may teach Auto again.
      var previousWater = m.highWater;
      await fenceHistory(m);
      if (!alive(token) || body.context !== context() || s.key !== activeKey) {
        m.highWater = previousWater; code = 409; result = { error: 'stale_context' }; return;
      }
      generation++; token = generation; pending = null;
      if (manual === undefined) {
        // Rebase only this profile's automatic record and the expected machine value to the live multiplier. An older
        // automatic value, the machine baseline and the remembered Manual value are never used as the starting point;
        // the remembered Manual value is kept for an explicit later choice.
        delete m.overrides[manualKey(s.title)];
        m.expected = s.value;
        m.programs[s.key] = { target: s.value, applied: s.value };
        // Reuse the existing monotonic exclusion fence: a shot recorded before this explicit start must not teach it,
        // even when the history was empty and the latest history entry is older than that delayed shot.
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
      } else {
        m.overrides[manualKey(s.title)] = manual; m.manual[manualKey(s.title)] = manual;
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
        if (!after || !alive(token) || after.key !== activeKey || after.key !== s.key) unconfirmed = 'stale_context';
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
      ['enable_only_while_idle', 'startup_context_changed'].indexOf(held) >= 0) &&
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
          var m = record(seen), mode = m && m.overrides[manualKey(seen.title)] !== undefined ? 'manual' : 'auto';
          return enabled && !stopped && hydrated && generation === token && held === paused && db.pending === null &&
            seen.safe && seen.serial === (target ? target.serial : '') && seen.key === s.key && seen.value === s.value &&
            (selected === null || activeKey === selected && seen.key === selected) &&
            (!accept || body.context === reviewContext() && seen.value === reviewed.value && mode === reviewed.mode);
        }
        if (!matches(s)) return;
        var current = record(s), manual = current && current.overrides[manualKey(s.title)];
        if (!accept && current && (current.expected !== s.value || manual !== undefined && manual !== s.value)) {
          syncProfile(s); hold('calibration_value_review_required');
          result = { error: 'calibration_value_review_required' }; return;
        }
        var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
        if (!m) m = prepared.machines['s:' + s.serial] = { baseline: s.value, expected: s.value, highWater: -1,
          consumed: [], programs: {}, overrides: {}, manual: {} };
        await fenceHistory(m);
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
        if (!matches(await snapshot())) return;
        if (accept) {
          prepared.lastRecovery = { authority: 'operator_accepted_current', serial: s.serial, profileKey: s.key,
            mode: reviewed.mode, value: s.value, previousExpected: m.expected, calibrationCommandSent: false, at: new Date().toISOString() };
          m.expected = s.value;
          if (reviewed.mode === 'manual') { m.overrides[manualKey(s.title)] = s.value; m.manual[manualKey(s.title)] = s.value; }
          else m.programs[s.key] = { target: s.value, applied: s.value };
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
        pending = null; recovery = null; activeKey = s.key; activeTitle = s.title; ready = true; held = null; generation++;
        note(accept ? 'recovered_' + reviewed.mode : 'reads_resumed', { profile: s.title, value: s.value, calibrationCommandSent: false });
        code = 200; result = { saved: true, profile: s.title, mode: accept ? reviewed.mode : manual === undefined ? 'auto' : 'manual',
          value: s.value, calibrationCommandSent: false };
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
        var s = await snapshot(); syncProfile(s);
        var intent = db.pending, m = record(s), manual = m && m.overrides ? m.overrides[manualKey(s.title)] : undefined;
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
        if (!reason && bound && (bound.profileKey !== s.key || bound.profileTitle !== s.title)) reason = 'prepared_profile_mismatch';
        // A review is mode-bound: a profile mode change ends the earlier confirmation, even when nothing
        // else in the observed machine state moved and even if the change came from a partial recovery.
        if (consentedMode !== null && consentedMode !== mode) consentEpoch++;
        consentedMode = mode;
        recovery = { available: !reason, reason: reason, action: intent ? 'reload_current' : 'accept_current', context: reviewContext(), profileKey: s.key, profileTitle: s.title,
          serial: s.serial, model: s.model, value: s.value, command: intent ? intent.command : null, intent: intent ? intentId(intent) : null,
          mode: mode, profileChanged: !!intent && intent.key !== s.key, intentProfileKey: intent ? intent.key : null,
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
        // The old matching-only authority still requires the read-back to equal the paused command on the profile
        // that owns the intent. The explicit reload accepts the reviewed profile that is active now, whatever it
        // is: the paused intent is only audited there, never replayed or attributed to it.
        return !stopped && enabled && generation === token && body.context === reviewContext() && s.safe && s.serial === originalIntent.serial &&
          (!originalIntent.model || s.model === originalIntent.model) && s.key === body.profileKey && s.key === reviewed.profileKey &&
          (reload || s.key === originalIntent.key) && s.value === body.value && (reload || s.value === originalIntent.command);
      }
      await settleWorkflow();
      var s = await snapshot();
      if (!matches(s)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      var current = record(s), manualNow = current && current.overrides ? current.overrides[manualKey(s.title)] : undefined;
      var mode = manualNow === undefined ? 'auto' : 'manual';
      if (reload && mode !== reviewed.mode) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      if (!reload) mode = 'manual';
      // A retained reload attempt is recognized the same way in the review and here, and it is validated in full for
      // every request: the profile it was prepared for, a readable reload authority and status, the same intent and its
      // provenance. A damaged discriminator never hides the attempt, and identity never decides whether validation
      // applies. Only a genuinely completed reload is history.
      var prior = retainedAudit(), attemptProblem = !prior ? null
        : prior.profileKey !== s.key || prior.profileTitle !== s.title ? 'profile'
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
        override: m.overrides[manualKey(s.title)] === undefined ? null : m.overrides[manualKey(s.title)] };
      await fenceHistory(m);
      // Keep an earlier cutoff: a rewound host clock must not widen the pre-recovery shot exclusion.
      var cutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now()), at = new Date().toISOString();
      var final = await snapshot();
      if (!matches(final)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      // The operator accepts ONLY the freshly read value; the old command is never treated as verified.
      m.expected = s.value;
      if (reload) {
        // Delayed pre-recovery shots must not teach Auto, even when history is otherwise empty.
        m.recoveryCutoff = cutoff;
        if (mode === 'manual') { m.overrides[manualKey(s.title)] = s.value; m.manual[manualKey(s.title)] = s.value; }
        else m.programs[s.key] = { target: s.value, applied: s.value };
      } else { m.overrides[manualKey(s.title)] = s.value; m.manual[manualKey(s.title)] = s.value; }
      prepared.lastRecovery = reload ? { previousIntent: prior ? prior.previousIntent : JSON.parse(JSON.stringify(originalIntent)),
        authority: 'operator_confirmed_reload_current', status: 'prepared', intent: intent, attempts: prior ? prior.attempts + 1 : 1,
        firstAt: prior ? prior.firstAt : at,
        mode: mode, serial: s.serial, profileKey: s.key, profileTitle: s.title, value: s.value, command: originalIntent.command,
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
      pending = null; recovery = null; activeKey = s.key; activeTitle = s.title;
      ready = true; held = null; generation++;
      note(reload ? 'recovered_' + mode : 'recovered_manual', { profile: s.title, value: s.value, mode: mode,
        command: originalIntent.command, calibrationCommandSent: false });
      result = { saved: true, profile: s.title, mode: mode, value: s.value, command: originalIntent.command, calibrationCommandSent: false };
    }).then(function () { return json(request, code === 200 && held ? 503 : code, code === 200 && held ? { error: held, uncertain: true } : result); })
      .finally(function () { controlBusy = false; recovering = false; ui.changed(); });
  }
  function status() {
    var m = target && db.machines['s:' + target.serial], manual = m && m.overrides ? m.overrides[manualKey(activeTitle)] : undefined;
    var remembered = m && m.manual ? m.manual[manualKey(activeTitle)] : undefined;
    return { plugin: { id: ID, version: VERSION }, enabled: enabled, ready: ready, stopped: stopped,
      canSetMode: canSetMode(), canRetryRead: canRetryRead(), context: context(),
      profile: activeKey ? { key: activeKey, title: activeTitle, mode: manual === undefined ? 'auto' : 'manual',
        manualValue: manual === undefined ? null : manual, rememberedManual: remembered === undefined ? null : remembered } : null,
      calibrationWritesAllowed: enabled && ready && !stopped && !held, target: target ? { model: target.model, serial: target.serial } : null,
      fitMethod: 'fixed_zero_lag_v2', gain: 1, perShotCap: null, bounds: [0.35, 2], deadband: 0.01,
      queuedWriteProtection: 'best_effort_only', persistentManualOverride: true,
      held: held, pending: pending, unresolvedIntent: db.pending, recovery: recovery,
      verificationFailure: db.pending && db.pending.verification || null, machines: db.machines, decisions: decisions,
      shotsSkippedWhilePaused: { active: !!held, count: skippedShots.count,
        lastShotId: skippedShots.lastShotId, lastAt: skippedShots.lastAt } };
  }
  function stop() {
    ui.stop();
    stopped = true; ready = false; generation++; pending = null;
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
      if (event.name === 'storageWrite') {
        if (waiting && event.payload && event.payload.writeToken === waiting.token) {
          clearTimeout(waiting.timer); var resolve = waiting.resolve; waiting = null; resolve();
        }
        return;
      }
      if (event.name === 'storageRead' && event.payload && event.payload.key === STORAGE_KEY && !hydrated) {
        hydrated = true;
        return serialized(async function () {
          db = event.payload.value == null ? empty() : validate(event.payload.value);
          await arm();
        });
      }
      if (event.name === 'shutdown') { stop(); return; }
      if (event.name === 'workflowUpdated' && enabled && hydrated && !stopped) return workflowUpdated();
      if (!enabled || !ready || held) {
        // A paused plugin never evaluates, learns from or applies a shot, and says so instead of silently dropping
        // the event. The shot is reported as skipped and its exclusion travels with the snapshot that ends the pause,
        // so after an acknowledged recovery a replay -- in this process or after a restart -- cannot teach Auto from a
        // reported skip.
        if (held && event.name === 'shotStored' && event.payload && event.payload.id != null) {
          var skipped = String(event.payload.id);
          if (skippedShots.ids.indexOf(skipped) < 0) skippedShots.ids.push(skipped);
          skippedShots.count++; skippedShots.lastShotId = skipped; skippedShots.lastAt = new Date().toISOString();
          note('shot_skipped_while_paused', { shotId: skipped, held: held });
        }
        return;
      }
      if (event.name === 'shotStored' && event.payload && event.payload.id != null) {
        var id = String(event.payload.id), epoch = generation;
        return serialized(function () { return inspect(id, epoch); });
      }
      if (event.name === 'stateUpdate' && pending && !retryQueued && Date.now() - lastRetry >= 500) {
        retryQueued = true; lastRetry = Date.now();
        // An explicit wrapper: serialized work is handed its predecessor's fulfillment value, which is never a reading.
        return serialized(function () { return apply(); }).finally(function () { retryQueued = false; });
      }
      // An idle machine with no authorization to run is still a chance to notice a different connected DE1.
      if (event.name === 'stateUpdate') return observeNow();
    },
    __httpRequestHandler: function (request) {
      if (request.endpoint === 'mode') return modeRequest(request);
      if (request.endpoint === 'recover') return recoverRequest(request);
      if (request.endpoint === 'view' && (!request.method || request.method === 'GET') && held && (db.pending || canReviewCurrent())) return reviewRecovery(request);
      var display = ui.handle(request);
      if (display) return display;
      return { requestId: request.requestId, status: request.endpoint === 'status' ? 200 : 404,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(request.endpoint === 'status' ? status() : { error: 'not_found' }) };
    }
  };
}
