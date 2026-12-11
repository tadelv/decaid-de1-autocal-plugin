function createPlugin(host) {
  'use strict';
  var ID = FLOW_CAL_METADATA.id, VERSION = FLOW_CAL_METADATA.version, STORAGE_KEY = 'calibration-v2';
  var canonicalize = createMeasurementHelpers().canonicalize;
  var models = ['DE1', 'DE1Plus', 'DE1Pro', 'DE1XL', 'DE1Cafe', 'DE1XXL', 'DE1XXXL'];
  // The target is the automatically discovered connected DE1; there is no typed serial setting to read, block or
  // authorize it. The active profile identity is keyed by the host content hash for Manual ownership.
  var enabled = false, target = null, stopped = true, ready = false, hydrated = false, held = null;
  var startup = null, startupTimer = null, startupTrailing = null, startupBusy = false, startupDirty = false, startupWaiter = null;
  var generation = 0, activeKey = null, activeTitle = null, activeHash = null, pending = null, waiting = null, retryQueued = false, lastRetry = 0, controlBusy = false;
  var identityState = null, hashCapable = false;
  var chain = Promise.resolve(), decisions = [], db = empty(), readStops = [];
  var skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: [] };
  var workflowCheck = null, workflowRevision = 0, recovering = false, recovery = null;
  var consentEpoch = 0, observed = null, consentedMode = null;
  var lastSnapshot = 0, observing = false, observeCooldown = 2000;
  var sleeping = false;
  // Minimum spacing between event-driven startup rechecks: a machine can emit many events per second while a
  // replacement waits, and each recheck is a complete observation.
  var STARTUP_EVENT_INTERVAL = 500;
  var session = Date.now().toString(36) + '-' + Math.random().toString(36), revision = 0;
  var ui = createFlowCalibrationUI(host, get, status, models, uiObserved);

  // Fresh versioned storage leaves the legacy 1.x state untouched; no migration is attempted.
  function empty() { return { version: 2, machines: {}, pending: null }; }
  function context() { return session + ':' + generation + ':' + revision; }
  function intentId(p) {
    return !p ? 'none' : [p.serial, p.model === undefined ? '' : p.model, p.key,
      p.shotId === null || p.shotId === undefined ? '' : String(p.shotId), p.expected, p.command, p.kind].join('|') +
      (validHash(p.hash) ? '|' + p.hash : '');
  }
  // A reviewed value may only be confirmed while nothing meaningful changed, even if a value comes back later.
  // Storage revisions are excluded so the plugin's own staged write cannot invalidate its pending confirmation.
  function reviewContext() { return session + ':' + generation + '#' + consentEpoch; }
  // Identity reviews are storage-only: the exact profile/hash and generation bind them, so a failed write or an
  // observation inside the same hold does not force the operator to re-read the panel before retrying.
  function identityContext() { return session + ':' + generation; }
  function observeReview(s) {
    var next = [s.serial, s.model, s.value, s.state, s.key, s.hash, held === null ? '' : held, intentId(db.pending)].join('|');
    if (next === observed) return;
    observed = next; consentEpoch++;
  }
  function canSetMode() { return alive(generation) && !!activeTitle && !!activeTitle.trim() && !waiting && !db.pending && !controlBusy && !workflowCheck; }
  // Legacy 2.0.x data is keyed by the exact title. Those entries stay readable and are never rewritten; new Manual
  // ownership is keyed by the host-computed content hash instead.
  function manualKey(title) { return 't:' + title; }
  var PROFILE_HASH = /^profile:[0-9a-f]{20}$/;
  function validHash(value) { return typeof value === 'string' && PROFILE_HASH.test(value); }
  function entry(map, hash) { var e = map && hash ? map[hash] : null; return e && typeof e.value === 'number' ? e.value : undefined; }
  function bind(m, hash) { return entry(m && m.bindings, hash); }
  function remembered(m, hash) { return entry(m && m.remembered, hash); }
  // A host that predates the additive `workflow.profileHash` genuinely omits the field. Its identity is the old exact
  // title namespace, kept exactly as 2.0.x stored it: the active override is the latest saved choice and the manual map
  // keeps the remembered (or older) value. Those maps are never mixed with the hash-owned ones, nothing is translated
  // between them, and a profile is only ever matched by its exact name -- no folding, trimming or other normalization.
  function activeName(m, title) {
    var value = m && m.overrides && typeof title === 'string' ? m.overrides[manualKey(title)] : undefined;
    return grid(value) ? value : undefined;
  }
  function keptName(m, title) {
    var value = m && m.manual && typeof title === 'string' ? m.manual[manualKey(title)] : undefined;
    return grid(value) ? value : undefined;
  }
  // The active and remembered Manual value of exactly the profile a snapshot identifies, in whichever namespace owns it.
  // `activeManual` is the value authorized to be applied; `ownedManual` is what the profile reports as its Manual
  // choice, which includes a storage-only (staged) hash value that only an explicit Manual selection may apply.
  function activeManual(m, s) { return validHash(s.hash) ? activeBinding(m, s.hash) : activeName(m, s.title); }
  function ownedManual(m, s) { return validHash(s.hash) ? bind(m, s.hash) : activeName(m, s.title); }
  function rememberedManual(m, s) { return validHash(s.hash) ? remembered(m, s.hash) : keptName(m, s.title); }
  // Manual ownership is written into the namespace its identity lives in. The hash maps are never fed a name and the
  // name maps are never fed a hash, so a host upgrade or downgrade can neither promote nor lose either choice.
  function storeManual(m, s, value, at) {
    if (validHash(s.hash)) {
      m.bindings[s.hash] = { value: value, title: s.title, at: at };
      m.remembered[s.hash] = { value: value, title: s.title, at: at };
    } else {
      // The old title namespace is written the way 2.0.x wrote it: the active override plus the remembered copy.
      m.overrides[manualKey(s.title)] = value;
      m.manual[manualKey(s.title)] = value;
    }
  }
  // The optional rebinding offer only exists for a hash-owned identity: on a host without the field the exact name is
  // the identity itself, so its record is never also reported as an older unresolved source.
  function legacySourceFor(m, s) { return validHash(s.hash) ? legacySource(m, s.title) : null; }
  // The host's additive content hash is the identity authority whenever it is reported. Only a field that is genuinely
  // absent selects the old name-based identity, and only on a host that has not already reported a valid hash in this
  // live session: a value that is present but unusable (null, empty, another type, a malformed string) is never an
  // absence, and a field that disappears after one valid read keeps the existing pause instead of silently downgrading
  // that host. This is one in-memory observation, not a capability registry: nothing about it is stored or sniffed.
  function workflowIdentity(workflow) {
    var hash = workflow && typeof workflow === 'object' ? workflow.profileHash : undefined;
    if (hash === undefined) {
      if (hashCapable) throw new Error('profile_identity_unavailable');
      return null;
    }
    if (!validHash(hash)) throw new Error('profile_identity_unavailable');
    hashCapable = true;
    return hash;
  }
  // A name-based identity needs a usable exact name, because that name is the whole identity in that namespace.
  function exactName(title) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('profile_name_unavailable');
  }
  // A storage-only identity choice records the value and mode without authorization to send it. Only a separate explicit
  // Manual selection clears the staged marker, so a restart or a profile event can never apply (or silently drop) it.
  function activeBinding(m, hash) {
    var e = m && m.bindings && hash ? m.bindings[hash] : null;
    return e && typeof e.value === 'number' && e.staged !== true ? e.value : undefined;
  }
  // An active legacy title entry has no proven content version. It stays stored, inactive, and is never applied by
  // title; remembering it only as a value lets the operator optionally rebind that one named source to the exact
  // content version shown now. The overrides map is the latest saved choice, so it is the value offered first.
  function legacySource(m, title) {
    var key = manualKey(title);
    if (m && m.overrides && grid(m.overrides[key])) return { key: key, value: m.overrides[key] };
    if (m && m.manual && grid(m.manual[key])) return { key: key, value: m.manual[key] };
    return null;
  }
  // Operator policy: the mode is a straight per-machine lookup by the identity the host reports. A version with an
  // active Manual choice keeps it; every other version, including a new or edited content hash, is Automatic by default
  // and needs no confirmation. Only a hash-owned identity with unresolved title data offers the optional rebinding, and
  // a host that omits the field entirely is already resolved by the exact name. Unresolved legacy title data is an
  // optional, storage-only rebinding offer, never a machine-wide blocker.
  function identityIssue(s) {
    // A name-based identity is already resolved by the exact name, so there is nothing to rebind and nothing to pause.
    if (!validHash(s.hash)) return null;
    var m = db.machines['s:' + s.serial];
    if (!m || bind(m, s.hash) !== undefined) return null;
    var legacy = legacySource(m, s.title);
    if (!legacy || (m.legacyResolved && m.legacyResolved[legacy.key])) return null;
    return { reason: 'legacy_manual_rebinding_available', available: true, optional: true, hash: s.hash,
      title: s.title, key: s.key, serial: s.serial, source: legacy.key, value: legacy.value };
  }
  // The discovered target is the only machine identity the plugin reports; it is never read from settings or history.
  function targetSerial() { return target ? target.serial : null; }
  function holdIdentity(issue) { if (hold(issue.reason)) identityState = issue; }
  function identityHeld() { return held === 'profile_identity_unavailable' || held === 'profile_name_unavailable'; }
  function identityView() {
    if (identityHeld()) {
      var unavailable = identityState && identityState.reason === held ? identityState
        : { reason: held, available: false, hash: null, title: activeTitle, key: activeKey,
          serial: targetSerial(), source: null, value: null };
      return Object.assign({}, unavailable, { context: identityContext(), profileKey: activeKey, profileHash: null });
    }
    var issue = identityIssue({ serial: targetSerial(), hash: activeHash, key: activeKey, title: activeTitle });
    if (!issue) return null;
    return Object.assign({}, issue, { context: identityContext(), profileKey: activeKey, profileHash: activeHash });
  }
  // A content version the machine has not started yet begins Automatic from the value it reads now: discovering an
  // identity never sends a command and never recalls another content version's target or baseline. New shots can then
  // teach it. The same starting point is written by an explicit Automatic choice for that version.
  function autoStart(m, s, source) {
    // A content version is a hash-namespace concept; a name-based identity keeps its own {title,version,steps} record.
    if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', source: source || null, at: new Date().toISOString() };
    m.expected = s.value;
    m.programs[s.key] = { target: s.value, applied: s.value };
  }
  function machineRecord(s) {
    return { baseline: s.value, expected: s.value, highWater: -1, consumed: [], programs: {}, overrides: {}, manual: {},
      bindings: {}, remembered: {}, legacyResolved: {}, identityResolved: {} };
  }
  function range(n) { return typeof n === 'number' && isFinite(n) && n >= 0.35 && n <= 2; }
  function grid(n) { return range(n) && Math.abs(n - Math.round(n * 1000) / 1000) < 1e-9; }
  function safe(s) { return ['idle', 'heating', 'preheating'].indexOf(s && s.state) >= 0; }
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
  // Storage uncertainty outranks every diagnostic reason. Neither a matching acknowledgement nor a later read proves
  // what the host actually stored, so a weaker observation (a missing hash, an exhausted read, a bad machine) may not
  // replace it: that would re-open a retry which saves this process's stale memory over the possibly persisted record
  // and resume learning nobody authorized. A stronger storage failure still replaces it, and the ordinary pauses keep
  // their own explicit recovery. Only a new instance that re-reads durable storage ends this one.
  function outranks(reason) {
    if (!held || !storageUncertain(held)) return true;
    return storageUncertain(reason);
  }
  function hold(reason) {
    if (!outranks(reason)) return false;
    // The display starts a new pause episode, but unready skips still need an acknowledged exclusion to reach readiness.
    if (!held) skippedShots = { count: 0, lastShotId: null, lastAt: null, ids: skippedShots.ids };
    // A real pause owns this instance from here on: an availability wait must not keep a recheck pending behind it.
    if (startup) { clearTimeout(startupTimer); startupTimer = null; clearTimeout(startupTrailing); startupTrailing = null; startupDirty = false; startupWaiter = null; startup = null; }
    held = reason; pending = null; note(reason); return true;
  }
  // A replacement instance that cannot finish its own startup yet -- the machine is busy, still connecting or one read
  // failed -- is unavailable, not unconsented. Parking those reasons in the recovery pause is what made an update that
  // landed during espresso wait for an operator forever. Only genuine availability reasons qualify: a retained intent,
  // an outside calibration change, storage uncertainty and a malformed identity or saved state are never retried here.
  function startupAvailability(reason) {
    var r = String(reason || '');
    return r === 'enable_only_while_idle' || r === 'startup_context_changed' ||
      ['machine_connection_uncertain', 'no_current_machine', 'machine_inventory_unavailable',
        'machine_inventory_invalid', 'machine_changed'].indexOf(r) >= 0 || r.indexOf('read_failed:') === 0;
  }
  function clearStartup() {
    clearTimeout(startupTimer); startupTimer = null;
    clearTimeout(startupTrailing); startupTrailing = null;
    var resumed = startup;
    if (!resumed) return;
    startup = null;
    // A workflow event admitted while this pass was still running is NOT dropped here: the waiter attached to it sees the
    // instance ready and makes one current workflow observation, so a transition that arrived too late for the reading
    // readiness was declared on is never stranded. A safety pause or an unload clears it instead (hold/stop).
    note('startup_resumed', { startupReason: resumed.reason, attempts: resumed.attempts, automaticResume: true,
      calibrationCommandSent: false });
  }
  // The instance stays unarmed and unready with every safety pause untouched; only this availability wait is replaced.
  function waitStartup(reason) {
    if (!enabled || stopped || held) return;
    ready = false; pending = null;
    // Skips reported while this instance was unready are kept across the first failure and every retry: they are the
    // explicit evidence that those shots must not be learned later, and the acknowledged startup write persists them.
    var attempts = (startup ? startup.attempts : 0) + 1, changed = !startup || startup.reason !== String(reason);
    startup = { reason: String(reason), attempts: attempts, ticks: startup ? startup.ticks : 0,
      eventAt: startup ? startup.eventAt : 0, at: new Date().toISOString() };
    if (changed) note('startup_waiting', { startupReason: startup.reason, attempt: attempts, automaticResume: true,
      calibrationCommandSent: false });
    scheduleStartup();
  }
  // One bounded, throttled recheck at a time: the serialized chain already orders it with every write. The timer chain
  // covers the first minute of a delayed update; after that the host's own machine and workflow events request the same
  // single check, so a machine left off or busy for hours cannot produce an endless poll.
  function scheduleStartup() {
    clearTimeout(startupTimer); startupTimer = null;
    if (!enabled || stopped || held || ready || !startup || startup.ticks >= 6) return;
    var delay = Math.min(30000, 1000 * Math.pow(2, startup.ticks));
    startup.ticks++;
    startupTimer = setTimeout(function () { startupTimer = null; startupCheck(); }, delay);
  }
  function startupCheck(trigger) {
    if (!enabled || stopped || held || ready || !hydrated) return null;
    if (startupBusy || controlBusy || waiting || recovering || workflowCheck || !startup) {
      // An event that arrives while startup-relevant work is in flight cannot be observed by that work: remember it and
      // attach exactly one continuation to the promise that is ACTUALLY blocking this check -- the standalone workflow
      // read when that is the blocker, otherwise the serialized chain. A burst adds no second continuation and nothing
      // polls the blocker with a timer. `!startup` is the initial arming window, before any deferred-startup state
      // exists: the arming pass on that chain is the only thing that can make this instance ready, so a host workflow
      // event there is admitted by the same single continuation instead of starting its own read or a second pass.
      rememberStartupEvent(trigger);
      return null;
    }
    var now = Date.now();
    // Serializing alone is not throttling: a burst of machine events (substates, temperatures) would otherwise run one
    // complete observation per event. Only one event-driven recheck is allowed per throttle window; the events inside
    // it are covered by the recheck the wait already scheduled, and a genuine transition after a quiet period (the
    // first event of a new window) still runs at once.
    if (trigger === 'event' && startup.eventAt && now - startup.eventAt < STARTUP_EVENT_INTERVAL) {
      // A throttled event is not dropped: one bounded trailing observation is kept for the end of the window, on its
      // own timer and independent of the periodic retry budget, so the final idle transition still completes a startup
      // whose periodic attempts are exhausted. It is coalesced (a burst keeps exactly one) and never slides: later
      // events cannot postpone it.
      scheduleTrailing();
      return null;
    }
    if (trigger === 'event' || trigger === 'trailing') startup.eventAt = now;
    startupDirty = false;
    startupBusy = true;
    return serialized(arm).then(function () { startupBusy = false; }, function () { startupBusy = false; });
  }
  // One coalesced continuation on the work that actually blocks the startup recheck. It consumes the remembered event
  // only when that work has settled, attaches at most once per blocking promise, and then runs the ordinary throttled
  // startup check itself (serialized, single-flight) instead of polling with a timer.
  function rememberStartupEvent(trigger) {
    if (trigger !== 'event' && trigger !== 'trailing') return;
    startupDirty = true;
    var blocker = workflowCheck || chain;
    if (startupWaiter && startupWaiter.on === blocker) return;
    var waiter = { on: blocker };
    startupWaiter = waiter;
    function settled() {
      if (startupWaiter === waiter) startupWaiter = null;
      if (!startupDirty) return;
      startupDirty = false;
      if (!enabled || stopped || held) return;
      // The pass that was in flight made this instance ready: one current workflow observation applies whatever arrived
      // too late for the reading that readiness was declared on, so a final transition is never stranded by suppression.
      if (ready) return workflowUpdated();
      if (!startup) return;
      // Something else is still in flight: remember the event again and wait on that work instead of polling for it.
      if (startupBusy || controlBusy || waiting || recovering || workflowCheck) { rememberStartupEvent('event'); return; }
      startupCheck('event');
    }
    Promise.resolve(blocker).then(settled, settled);
  }
  function scheduleTrailing() {
    if (startupTrailing || !enabled || stopped || held || ready || !startup) return;
    var wait = Math.max(1, STARTUP_EVENT_INTERVAL - (Date.now() - (startup.eventAt || 0)));
    startupTrailing = setTimeout(function () {
      startupTrailing = null;
      if (!enabled || stopped || held || ready || !startup) return;
      startupCheck('trailing');
    }, wait);
  }
  // Startup availability is lifecycle, not machinery: while this instance is not ready and no safety pause owns it --
  // the initial arming pass included, before any deferred-startup state exists -- a transient availability failure is a
  // deferral, whichever path raised it. Once the instance is ready, the same failure keeps its existing explicit
  // recovery, and every non-availability failure (retained intent, outside change, storage uncertainty, malformed
  // identity or state) is a hold in both states.
  function startupDeferral(reason) { return !held && !ready && startupAvailability(reason); }
  function serialized(work) {
    chain = chain.then(work).catch(function (error) {
      if (error.cancelledRead) return;
      var reason = String(error.message || error);
      if (startupDeferral(reason)) { waitStartup(reason); return; }
      hold(reason);
    });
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
      (value.hash === undefined || validHash(value.hash)) &&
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
      a.key === b.key && (a.hash === undefined ? '' : a.hash) === (b.hash === undefined ? '' : b.hash) &&
      shot(a.shotId) === shot(b.shotId) && a.expected === b.expected && a.command === b.command && a.kind === b.kind;
  }
  // A prepared audit is written with the serial of the machine it was prepared on, exactly like its profile. An
  // envelope whose serial is missing, unreadable or names another DE1 is therefore not this attempt: it is never
  // history, and its provenance is never rewritten with the machine that is connected now. Recognized history carries
  // no such binding of its own, so this never decides whether a saved record is history.
  function auditSerial(audit) {
    return audit && typeof audit.serial === 'string' && audit.serial !== '' && audit.serial !== '0' ? audit.serial : null;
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
      // round trip, so the map can be present without that entry, or with an older value. Both maps are validated, then
      // left exactly as stored: the accepted migration is non-destructive, so the raw remembered bytes are never
      // overwritten from the active override (the latest choice is still what the UI offers for a rebinding).
      // Content-hash ownership is additive to the same record. A malformed map fails closed exactly like the legacy ones.
      ['bindings', 'remembered'].forEach(function (name) {
        m[name] = m[name] === undefined ? {} : m[name];
        if (!m[name] || typeof m[name] !== 'object' || Array.isArray(m[name]) ||
            Object.keys(m[name]).some(function (p) { var e = m[name][p];
              return !validHash(p) || !e || typeof e !== 'object' || Array.isArray(e) || !grid(e.value) ||
                (e.staged !== undefined && typeof e.staged !== 'boolean') ||
                typeof e.title !== 'string' || !e.title.trim(); })) throw new Error('invalid_saved_state');
      });
      // An active binding is the latest saved choice, so it is what the profile remembers; a preserved map written by
      // an older start may be missing the entry or carry an older value. It is never used for the automatic mode.
      Object.keys(m.bindings).forEach(function (p) { m.remembered[p] = m.bindings[p]; });
      m.legacyResolved = m.legacyResolved === undefined ? {} : m.legacyResolved;
      if (!m.legacyResolved || typeof m.legacyResolved !== 'object' || Array.isArray(m.legacyResolved) ||
          Object.keys(m.legacyResolved).some(function (p) { var e = m.legacyResolved[p];
            return p.indexOf('t:') !== 0 || !p.slice(2).trim() || !e || typeof e !== 'object' || Array.isArray(e) ||
              !validHash(e.hash) || ['manual', 'auto'].indexOf(e.mode) < 0 || (e.value !== undefined && !grid(e.value)); })) throw new Error('invalid_saved_state');
      m.identityResolved = m.identityResolved === undefined ? {} : m.identityResolved;
      if (!m.identityResolved || typeof m.identityResolved !== 'object' || Array.isArray(m.identityResolved) ||
          Object.keys(m.identityResolved).some(function (p) { var e = m.identityResolved[p];
            return !validHash(p) || !e || typeof e !== 'object' || Array.isArray(e) || ['manual', 'auto'].indexOf(e.mode) < 0; })) throw new Error('invalid_saved_state');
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
    if (!held && enabled && !stopped) serialized(arm);
  }
  // Routine telemetry checks only identity/inventory, under the existing cooldown and single-flight gate.
  // A changed target queues normal arming; waking checks calibration on the same serialized chain.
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
  function observeNow(wake) {
    if (!wake && (!canObserve() || Date.now() - lastSnapshot < observeCooldown)) return null;
    observing = true;
    return serialized(async function () {
      await settleWorkflow();
      if (wake && !alive(generation)) return;
      var s = await (wake ? snapshot(true) : readWithRetry(readTarget)).catch(function (error) {
        if (error.cancelledRead || stopped) return;
        var reason = String(error.message || error);
        // A host that stops reporting a usable profile identity is an unsupported host, not a lost machine: the target
        // stays bound and only the identity guidance is reported. A name-based identity is unaffected, because the
        // exact name is still read normally. Every other failure is the lost-connection path.
        if (reason === 'profile_identity_unavailable' || reason === 'profile_name_unavailable') {
          holdIdentity({ reason: reason, available: false, hash: null, title: activeTitle, key: activeKey,
            serial: targetSerial(), source: null, value: null });
          return;
        }
        lost(reason);
      });
      if (!wake || !s || !alive(generation)) return;
      if (pending) return apply({ pending: pending, snapshot: s });
      return activate(generation, s);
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
  async function readTarget() {
    lastSnapshot = Date.now();
    var device = await inventory();
    var seen = identity(await get('/machine/info'));
    var closing = identity(await get('/machine/info'));
    if (await inventory() !== device || !same(seen, closing)) throw new Error('machine_changed');
    observeTarget(seen);
  }
  function snapshot(awakeOnly) { return readWithRetry(function () { return readSnapshot(awakeOnly); }); }
  async function readSnapshot(awakeOnly) {
    lastSnapshot = Date.now();
    var device = await inventory();
    var info = await get('/machine/info');
    var seen = identity(info);
    var workflow = await get('/workflow');
    // The host-computed content hash is the only content identity authority; it is never derived here. A host that
    // genuinely omits the field is identified by the exact profile name instead. The profile itself is validated the
    // same way in both modes, so an unreadable profile is never mistaken for an identity limitation.
    var hash = workflowIdentity(workflow);
    var programKey = key(workflow && workflow.profile);
    if (hash === null) exactName(workflow.profile.title);
    var machineState = await get('/machine/state');
    // Background work waits for wake. Dispatch/read-back safety checks still take complete fresh snapshots.
    if (awakeOnly && machineState.state && machineState.state.state === 'sleeping') { sleeping = true; return null; }
    var calibration = await get('/machine/calibration');
    var closing = identity(await get('/machine/info'));
    // An identity or inventory id that moved inside one observation is discarded: neither machine is trusted from a
    // read that cannot say which one answered.
    if (await inventory() !== device) throw new Error('machine_changed');
    if (!same(seen, closing)) throw new Error('machine_changed');
    if (!grid(calibration.flowMultiplier)) throw new Error('unsupported_live_multiplier');
    var observed = { serial: seen.serial, model: seen.model, device: device, key: programKey, title: workflow.profile.title,
      hash: hash,
      state: machineState.state && machineState.state.state,
      safe: safe(machineState.state), value: Math.round(calibration.flowMultiplier * 1000) / 1000 };
    observeTarget(observed);
    ui.observe(info, calibration.flowMultiplier);
    observeReview(observed);
    return observed;
  }
  function record(s) { return db.machines['s:' + s.serial]; }
  function syncProfile(s) {
    // A content edit is a profile change even when the automatic key {title, version, steps} is unchanged (temperature
    // or profile-target edits): no in-memory write authorization may survive it. Durable intents are never resent.
    if (s.key === activeKey && s.hash === activeHash) return false;
    generation++; activeKey = s.key; activeTitle = s.title; activeHash = s.hash; pending = null; recovery = null;
    ui.changed('profile_changed'); return true;
  }
  async function settleWorkflow() {
    while (workflowCheck) { var current = workflowCheck; await current; if (workflowCheck === current) break; }
  }
  // One workflow read at a time only while this instance is not ready. An event that arrives with a startup wait pending
  // is the same event-driven recheck as a machine event and is admitted by the serialized startup gate above (throttled,
  // coalesced, one trailing observation). An already running instance keeps its own workflow sync untouched.
  function workflowUpdated() {
    // Events invalidate cached knowledge; only the current REST workflow selects the profile.
    var rev = ++workflowRevision, authorize = ready && !held && !recovering;
    var check = (async function () {
      var w = await readWithRetry(function () { return get('/workflow'); });
      if (stopped || rev !== workflowRevision) return null;
      var hash = workflowIdentity(w);
      var programKey = key(w && w.profile);
      if (hash === null) exactName(w.profile.title);
      var next = { key: programKey, title: w.profile.title, hash: hash };
      return { changed: syncProfile(next), token: generation };
    })().catch(function (error) {
      if (!stopped && rev === workflowRevision) {
        var reason = String(error.message || error);
        if (reason === 'profile_identity_unavailable' || reason === 'profile_name_unavailable') holdIdentity({ reason: reason, available: false, hash: null,
          title: activeTitle, key: activeKey, serial: targetSerial(), source: null, value: null });
        else if (startupDeferral(reason)) waitStartup(reason);
        else hold(reason);
      }
      return null;
    });
    workflowCheck = check;
    check.then(function () { if (workflowCheck === check) { workflowCheck = null; ui.changed(); } });
    return check.then(function (result) {
      if (!result || !authorize || !alive(result.token)) {
        // A workflow event is the second host event that may resume a deferred startup, on the same single check.
        if (!held && startup && !stopped) return startupCheck('event');
        return;
      }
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
    var token = generation, s = await snapshot(true);
    if (!s) throw new Error('enable_only_while_idle');
    // A retained write intent owns the pause. It is reported rather than cleared, moved or resent, and the read above
    // is what keeps the detected target visible while it is held.
    if (db.pending !== null) throw new Error('unresolved_write_intent');
    if (stopped || !enabled || held) return;
    // The first valid observation may follow the initial workflow event; later changes still invalidate setup.
    if (token !== generation && (activeKey !== s.key || activeHash !== s.hash)) throw new Error('startup_context_changed');
    token = generation;
    if (!s.safe) throw new Error('enable_only_while_idle');
    activeKey = s.key; activeTitle = s.title; activeHash = s.hash;
    var m = record(s);
    if (!m) m = db.machines['s:' + s.serial] = machineRecord(s);
    if (m.expected !== s.value && activeManual(m, s) !== undefined) throw new Error('external_change_detected');
    if (m.expected !== s.value) m.baseline = s.value;
    m.expected = s.value;
    // Record which mode this exact content version is used in on this machine. An unseen version is adopted as
    // Automatic (operator default) without a command; a Manual choice for it is restored by the activation below.
    if (validHash(s.hash) && !m.identityResolved[s.hash]) {
      // Being first seen across a restart is still a first sight. A version without a Manual choice always persists
      // its own live starting point -- whether or not an automatic record already exists under its {title, version,
      // steps} key -- so neither another content version's record nor the machine baseline can ever be recalled for
      // it. Known versions keep their records unchanged.
      if (bind(m, s.hash) !== undefined) m.identityResolved[s.hash] = { mode: 'manual', at: new Date().toISOString() };
      else autoStart(m, s, null);
    }
    await fenceHistory(m);
    // A shot recorded before this instance was ready cannot teach, even when its event or its history entry arrives
    // late: the host stamps shots with the same clock the plugin reads, so this instance's start is a durable lower
    // bound (the existing monotonic history cutoff) and readiness closes the remaining window below.
    m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
    // Shots the host reported while this instance was still unready are excluded by the acknowledgement that makes it
    // ready, so a delayed delivery of one of them cannot later teach from it.
    mergeSkipped(db);
    await save();
    // Readiness is declared only on a reading taken AFTER the last write this instance made. A skip that arrives inside
    // an acknowledgement is excluded by another write, and the machine may move on while that write is unacknowledged,
    // so the context is re-read after it. The loop is bounded: a host that keeps reporting new skips cannot keep this
    // instance writing or arm it on a stale reading -- it fails closed into the deferred startup instead.
    var final = null;
    for (var attempt = 0; ; attempt++) {
      final = await snapshot();
      if (stopped || token !== generation || final.key !== s.key || final.hash !== s.hash || final.value !== s.value || !final.safe) {
        throw new Error('startup_context_changed');
      }
      var extra = mergeSkipped(db);
      if (!extra) break;
      if (attempt >= 2) throw new Error('startup_context_changed');
      await save();
    }
    // The readiness instant itself. It is kept in memory rather than written again: a later instance's arm fence is
    // after it, so a restart cannot reopen the window it closes.
    m.recoveryCutoff = Math.max(m.recoveryCutoff, Date.now());
    skippedShots.ids = []; // The current machine's last acknowledged snapshot carries every reported skip.
    ready = true;
    clearStartup();
    note('armed_for_new_shots', { serial: s.serial, model: s.model, current: s.value, profileHash: s.hash, queuedWriteProtection: 'best_effort_only' });
    // Only an active Manual choice for this exact identity is ever applied here; a staged or legacy value never is.
    if (activeManual(m, s) !== undefined) await activate(token);
  }
  async function fenceHistory(m) {
    var history = await readWithRetry(function () { return get('/shots?limit=1&offset=0&order=desc'); });
    var items = Array.isArray(history) ? history : history.items;
    if (!Array.isArray(items)) throw new Error('history_unavailable');
    if (items.length) m.highWater = Math.max(m.highWater, order(items[0].timestamp));
  }
  async function check(s, token, p) {
    if (!alive(token) || s.key !== p.key || s.serial !== p.serial || (p.hash !== undefined && s.hash !== p.hash)) {
      // Only the authorization this check was handed may be dropped: losing it must not erase a newer one.
      if (pending === p) pending = null;
      note('stale_context'); return false;
    }
    var m = record(s);
    if (m.expected !== s.value) {
      // An outside edit is only adopted when nothing is owned for this identity. A Manual choice -- hash-owned or
      // name-owned -- keeps its saved baseline and expectation so the operator's value is never replaced by a value
      // changed outside this plugin. `ownedManual` is the namespace-aware form of the hash binding test this branch
      // has always used (it still counts a storage-only staged choice, exactly like `bind`).
      if (ownedManual(m, s) === undefined) { m.baseline = s.value; m.expected = s.value; }
      hold('external_change_detected'); await save(); return false;
    }
    return true;
  }
  // The only reason a reading is left alone: a learning target closer than 0.010 to the value, or an exact target
  // that already matches. Every other decision writes that target.
  function noWrite(p, s) {
    return p.kind === 'learning' ? Math.abs(Math.round(p.target * 1000) - Math.round(s.value * 1000)) < 10 : p.target === s.value;
  }
  // `initial` is a fresh reading from an immediate activation or wake check, paired with its authorization.
  // It is never a cached reading; other retries, shots and learning pass nothing and read fresh.
  async function apply(initial) {
    var p = pending;
    if (!p || !alive(p.token)) return;
    if (initial && initial.pending !== p) initial = null;
    var s = initial ? initial.snapshot : await snapshot(true);
    if (!s) { note('deferred_busy', { shotId: p.shotId }); return; }
    if (!await check(s, p.token, p)) return;
    // The check awaited: only the authorization captured here may exit early, stage an intent or be consumed.
    if (!alive(p.token) || pending !== p) return;
    if (!s.safe) { note('deferred_busy', { shotId: p.shotId }); return; }
    if (noWrite(p, s)) {
      pending = null; note('no_write_needed', { target: p.target, current: s.value, kind: p.kind }); return;
    }
    var command = Math.round(p.target * 1000) / 1000;
    if (!grid(command)) throw new Error('invalid_command');
    // The durable intent may omit the hash, but this authorization is bound to the identity it was planned under:
    // `null` is an explicit name identity, so a hash that appears in a fresh reading invalidates it here, at a deferred
    // dispatch and on the post-dispatch verification alike.
    db.pending = { serial: p.serial, model: s.model, key: p.key, hash: validHash(p.hash) ? p.hash : undefined, shotId: p.shotId, expected: s.value, command: command, kind: p.kind };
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
    if (p.hash !== undefined && verified.hash !== p.hash) reasons.push('content_changed');
    if (verified.serial !== p.serial) reasons.push('machine_changed');
    if (verified.value !== command) reasons.push('value_mismatch');
    if (!verified.safe) reasons.push('machine_busy');
    if (reasons.length) {
      db.pending.verification = { reasons: reasons, expected: { profileKey: p.key, profileHash: p.hash || null, value: command, serial: p.serial },
        observed: { profileKey: verified.key, profileHash: verified.hash, profileTitle: verified.title, value: verified.value, serial: verified.serial, state: verified.state } };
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
    var shotHash = shot.workflow.profileHash;
    var m = db.machines['s:' + bound.serial];
    if (m.consumed.indexOf(id) >= 0 || stamp <= m.highWater || (typeof m.recoveryCutoff === 'number' && stamp <= m.recoveryCutoff)) {
      note('old_or_duplicate_shot', { shotId: id }); return;
    }
    // shortcut: trial IDs grow monotonically; retain replay protection when compacting for long-term use.
    m.highWater = stamp; m.consumed.push(id);
    // Historical shots may predate the host hash. They are never attributed to Manual by title. Three different things
    // are set aside here: a known content version with an active Manual binding (that hash is the authority for this
    // shot, but only while this operation is hash-capable -- a stored hash binding is inactive on a host that omits the
    // field, so a hash carried by the historical shot can neither define that capability nor own Manual there), an
    // unidentifiable shot while the active profile is Manual (an exclusion that protects that current choice from
    // evidence nobody can attribute), and -- on a host whose live workflow never reports a hash -- the old exact-title
    // rule, where a shot for a profile that is Manual by name is excluded exactly as it was before the field existed.
    // A hash embedded in that historical shot is history, never proof that the current workflow reports one, so it
    // cannot cancel the name exclusion; the hash-capable-host exclusions stay exactly as they were.
    var knownManualHash = validHash(activeHash) && validHash(shotHash) && bind(m, shotHash) !== undefined;
    var unidentifiableForCurrentManual = !validHash(shotHash) && programKey === activeKey && validHash(activeHash) && bind(m, activeHash) !== undefined;
    var unidentifiableForCurrentName = !validHash(activeHash) && activeName(m, shot.workflow.profile.title) !== undefined;
    if (knownManualHash || unidentifiableForCurrentManual || unidentifiableForCurrentName) {
      await save(); note('manual_shot_ignored', { shotId: id, profileKey: programKey,
        profileHash: knownManualHash ? shotHash : null,
        basis: knownManualHash ? 'known_manual_hash' : unidentifiableForCurrentManual ? 'unidentifiable_current_manual_exclusion' : 'unidentifiable_current_name_exclusion' }); return;
    }
    var fit = experimentalFitFlow(shot);
    if (!alive(token)) return;
    if (fit.fitted) m.programs[programKey] = { target: fit.multiplier,
      applied: m.programs[programKey] ? m.programs[programKey].applied : null };
    await save();
    note(fit.fitted ? 'new_target' : 'no_fit', { shotId: id, shotTimestamp: shot.timestamp,
      historicalMultiplier: machine.flowCalibration, fit: fit });
    if (!fit.fitted || !alive(token) || activeKey !== programKey) return;
    pending = { token: token, serial: bound.serial, key: programKey, hash: validHash(activeHash) ? (validHash(shotHash) ? shotHash : activeHash) : null,
      target: fit.multiplier, shotId: id, kind: 'learning' };
    await apply();
  }
  async function activate(token, initial) {
    if (!alive(token)) return;
    var original = activeKey, owned = pending;
    var s = initial || await snapshot(true);
    if (!s) return;
    if (!await check(s, token, { key: activeKey, serial: s.serial, hash: activeHash })) return;
    // The check awaited: a controller or profile change since that reading must not install an authorization, and
    // neither may a continuation whose authorization slot has since been taken by a newer one.
    if (!alive(token) || activeKey !== original || s.key !== activeKey || pending !== owned) return;
    // A storage-only (staged) binding deliberately has no authorization to apply: even the first start after a restart
    // keeps the machine value until a separate explicit Manual selection. A profile event never upgrades it either.
    var m = record(s), saved = m.programs[s.key], manual = activeManual(m, s);
    if (validHash(s.hash) && bind(m, s.hash) !== undefined && manual === undefined) return;
    // Automatic uses the automatic key it already knows. A content version this machine has not started yet is adopted
    // from the value it reads now: discovering a new hash never recalls another version's target or baseline, and it
    // never sends a command. Only genuinely new shots can then teach it.
    // A known content version can still have no record under its own {title, version, steps} key: a metadata-only rename
    // keeps the host hash but not that key. Automatic has nothing to recall there either, so the live value is adopted
    // for that key -- the machine baseline and another key's record are never sent, and the other records stay as they are.
    var identity = validHash(s.hash) ? m.identityResolved && m.identityResolved[s.hash] : undefined;
    // Adoption is storage-only and covers only an identity the machine has no Automatic record for. A content version
    // is known through its resolution marker even when a metadata rename left no record under its current key; a
    // name-compatible identity is its own group (the exact name is the identity), so a known group keeps its guarded
    // recall and only a genuinely missing one is adopted from the live value. Neither the machine baseline nor another
    // identity's record is ever sent for it.
    var unseen = validHash(s.hash) ? (!identity || !saved) : !saved;
    if (manual === undefined && unseen) return adoptAuto(token, s);
    var planned = { token: token, serial: s.serial, key: s.key, hash: s.hash,
      target: manual !== undefined ? manual : saved && saved.applied !== null ? saved.applied : m.baseline,
      shotId: null, kind: manual !== undefined ? 'manual' : saved && saved.applied !== null ? 'recall' : 'baseline' };
    pending = planned;
    // This reading is handed on only when it already plans a safe write. A busy or already-satisfied reading is
    // read again and checked again before deciding, so a machine that moved on is still observed.
    await apply(s.safe && !noWrite(planned, s) ? { pending: planned, snapshot: s } : undefined);
  }
  // The current machine multiplier becomes the Automatic starting point of a newly discovered content version. It is
  // a storage-only adoption: no calibration command is sent and another content version's value is never applied.
  async function adoptAuto(token, s) {
    var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
    if (!m) return;
    if (!alive(token) || activeKey !== s.key || activeHash !== s.hash) return;
    autoStart(m, s, null);
    await save(prepared);
    db = prepared;
    note('auto_adopted_current', { profile: s.title, profileKey: s.key, profileHash: s.hash, value: s.value,
      calibrationCommandSent: false });
  }
  function json(request, code, body) {
    return { requestId: request.requestId, status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
  }
  function modeRequest(request) {
    if (request.method !== 'POST') return json(request, 405, { error: 'post_required' });
    var body;
    try { body = typeof request.body === 'string' ? JSON.parse(request.body) : request.body; } catch (error) { return json(request, 400, { error: 'invalid_request' }); }
    if (!body || ['auto', 'manual'].indexOf(body.mode) < 0 || (body.mode === 'manual' && !grid(body.value))) return json(request, 400, { error: 'invalid_mode_or_multiplier' });
    if (body.binding === true) return bindingRequest(request, body);
    if (!canSetMode()) return json(request, 409, { error: 'controls_unavailable' });
    if (body.context !== context() || body.profileKey !== activeKey) return json(request, 409, { error: 'stale_context' });
    controlBusy = true;
    var result = { saved: false }, code = 200;
    return serialized(async function () {
      var token = generation, s = await snapshot();
      if (!alive(token) || body.context !== context() || body.profileKey !== activeKey || s.key !== activeKey || s.hash !== activeHash) {
        code = 409; result = { error: 'stale_context' }; return;
      }
      if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
      var m = record(s), manual = body.mode === 'manual' ? Math.round(body.value * 1000) / 1000 : undefined;
      if (manual !== undefined) {
        // A Manual choice may still not overwrite a value the machine changed outside this plugin.
        if (!await check(s, token, { key: activeKey, serial: s.serial, hash: s.hash })) return;
        if (ownedManual(m, s) === manual) {
          // Choosing the same saved value again is still an explicit application: the guarded activation decides
          // whether the machine already matches (no write) or must receive the stored value once. Only the hash
          // namespace has a storage-only (staged) choice, and it becomes applicable only here, never by a restart or a
          // profile event.
          if (validHash(s.hash) && activeBinding(m, s.hash) === undefined) { m.bindings[s.hash].staged = false; await save(); }
          await activate(token);
          code = pending ? 202 : 200; result = { saved: true, profile: s.title, mode: body.mode, waiting: code === 202 }; return;
        }
      } else {
        // Starting Automatic is the operator's fresh choice to use the live reading, so queued workflow checks are
        // settled first and the starting value is read again; nothing is recalled and nothing is sent.
        await settleWorkflow();
        s = await snapshot();
        if (!alive(token) || body.context !== context() || s.key !== activeKey || s.hash !== activeHash ||
            s.serial !== (target ? target.serial : '')) {
          code = 409; result = { error: 'stale_context' }; return;
        }
        if (!s.safe) { code = 409; result = { error: 'machine_busy' }; return; }
        m = record(s);
      }
      // Only shots newer than this explicit mode change may teach Auto again.
      var previousWater = m.highWater;
      await fenceHistory(m);
      if (!alive(token) || body.context !== context() || s.key !== activeKey || s.hash !== activeHash) {
        m.highWater = previousWater; code = 409; result = { error: 'stale_context' }; return;
      }
      generation++; token = generation; pending = null;
      var at = new Date().toISOString(), legacy = legacySourceFor(m, s);
      if (manual === undefined) {
        // Rebase only this profile's automatic record and the expected machine value to the live multiplier. An older
        // automatic value, the machine baseline and the remembered Manual value are never used as the starting point;
        // the remembered Manual value is kept for an explicit later choice.
        if (validHash(s.hash)) delete m.bindings[s.hash];
        // The old title namespace keeps its own rule: Automatic clears the active override only.
        else delete m.overrides[manualKey(s.title)];
        if (legacy) m.legacyResolved[legacy.key] = { hash: s.hash, mode: 'auto', at: at };
        autoStart(m, s, legacy ? legacy.key : null);
        // Reuse the existing monotonic exclusion fence: a shot recorded before this explicit start must not teach it,
        // even when the history was empty and the latest history entry is older than that delayed shot.
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
      } else {
        storeManual(m, s, manual, at);
        if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', source: legacy ? legacy.key : null, at: at };
        if (legacy) m.legacyResolved[legacy.key] = { hash: s.hash, mode: 'manual', value: manual, at: at };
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
        if (!after || !alive(token) || after.key !== activeKey || after.key !== s.key || after.hash !== s.hash) unconfirmed = 'stale_context';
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
      ['enable_only_while_idle', 'startup_context_changed', 'profile_identity_unavailable', 'profile_name_unavailable'].indexOf(held) >= 0) &&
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
          var m = record(seen), mode = m && ownedManual(m, seen) !== undefined ? 'manual' : 'auto';
          return enabled && !stopped && hydrated && generation === token && held === paused && db.pending === null &&
            seen.safe && seen.serial === (target ? target.serial : '') && seen.key === s.key && seen.hash === s.hash && seen.value === s.value &&
            (selected === null || activeKey === selected && seen.key === selected) &&
            (!accept || body.context === reviewContext() && seen.value === reviewed.value && mode === reviewed.mode);
        }
        if (!matches(s)) return;
        var current = record(s), manual = current && ownedManual(current, s);
        if (!accept && current && (current.expected !== s.value || manual !== undefined && manual !== s.value)) {
          syncProfile(s); hold('calibration_value_review_required');
          result = { error: 'calibration_value_review_required' }; return;
        }
        var prepared = JSON.parse(JSON.stringify(db)), m = prepared.machines['s:' + s.serial];
        if (!m) m = prepared.machines['s:' + s.serial] = machineRecord(s);
        await fenceHistory(m);
        m.recoveryCutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now());
        if (!matches(await snapshot())) return;
        if (accept) {
          prepared.lastRecovery = { authority: 'operator_accepted_current', serial: s.serial, profileKey: s.key, profileHash: validHash(s.hash) ? s.hash : undefined,
            mode: reviewed.mode, value: s.value, previousExpected: m.expected, calibrationCommandSent: false, at: new Date().toISOString() };
          m.expected = s.value;
          var at = new Date().toISOString(), acceptedLegacy = legacySourceFor(m, s);
          if (reviewed.mode === 'manual') {
            storeManual(m, s, s.value, at);
            if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
          } else {
            if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', at: at };
            m.programs[s.key] = { target: s.value, applied: s.value };
          }
          if (acceptedLegacy) m.legacyResolved[acceptedLegacy.key] = { hash: s.hash, mode: reviewed.mode, at: at };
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
        pending = null; recovery = null; activeKey = s.key; activeTitle = s.title; activeHash = s.hash; ready = true; generation++;
        // A retry after a host upgrade still fails closed when the hash is not reported: that alone is unresolvable.
        var issue = identityIssue({ serial: s.serial, hash: s.hash, key: s.key, title: s.title });
        if (issue && !issue.available) { holdIdentity(issue); }
        else { skippedShots.ids = []; held = null; }
        note(accept ? 'recovered_' + reviewed.mode : 'reads_resumed', { profile: s.title, value: s.value,
          profileHash: s.hash, identity: issue ? issue.reason : null, calibrationCommandSent: false });
        code = 200; result = { saved: true, profile: s.title, mode: accept ? reviewed.mode : manual === undefined ? 'auto' : 'manual',
          value: s.value, calibrationCommandSent: false };
        if (issue && !issue.available) result.identity = issue.reason;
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
        var s = await snapshot(true);
        if (!s) throw new Error('machine_sleeping');
        syncProfile(s);
        var intent = db.pending, m = record(s), manual = m ? ownedManual(m, s) : undefined;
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
        if (!reason && bound && (bound.profileKey !== s.key || bound.profileTitle !== s.title ||
            (bound.profileHash !== undefined && bound.profileHash !== s.hash))) reason = 'prepared_profile_mismatch';
        // The machine is bound the same way: a prepared attempt always names the DE1 it was prepared on, so a record
        // that names another one, or none at all, is that attempt with a damaged binding and is not reviewed here.
        if (!reason && bound && auditSerial(bound) !== s.serial) reason = 'invalid_recovery_audit';
        // A review is mode-bound: a profile mode change ends the earlier confirmation, even when nothing
        // else in the observed machine state moved and even if the change came from a partial recovery.
        if (consentedMode !== null && consentedMode !== mode) consentEpoch++;
        consentedMode = mode;
        recovery = { available: !reason, reason: reason, action: intent ? 'reload_current' : 'accept_current', context: reviewContext(), profileKey: s.key, profileTitle: s.title,
          profileHash: s.hash, serial: s.serial, model: s.model, value: s.value, command: intent ? intent.command : null, intent: intent ? intentId(intent) : null,
          mode: mode, profileChanged: !!intent && (intent.key !== s.key || intent.hash !== undefined && intent.hash !== s.hash), intentProfileKey: intent ? intent.key : null,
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
        // The old matching-only authority requires the read-back to equal the paused command on the profile AND the exact
        // content version that owns the intent: a profile-level target edit keeps the automatic key, so the key alone is
        // not that identity. An intent that never recorded a hash (a genuinely legacy one) keeps its own authority. The
        // explicit reload accepts the reviewed profile that is active now, whatever it is: the paused intent is only
        // audited there, never replayed or attributed to it.
        return !stopped && enabled && generation === token && body.context === reviewContext() && s.safe && s.serial === originalIntent.serial &&
          (!originalIntent.model || s.model === originalIntent.model) && s.key === body.profileKey && s.key === reviewed.profileKey &&
          (reload || s.key === originalIntent.key) && (reload || !validHash(originalIntent.hash) || s.hash === originalIntent.hash) &&
          s.value === body.value && (reload || s.value === originalIntent.command);
      }
      await settleWorkflow();
      var s = await snapshot();
      if (!matches(s)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      var current = record(s), manualNow = current ? ownedManual(current, s) : undefined;
      var mode = manualNow === undefined ? 'auto' : 'manual';
      if (reload && mode !== reviewed.mode) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      if (!reload) mode = 'manual';
      // A retained reload attempt is recognized the same way in the review and here, and it is validated in full for
      // every request: the profile it was prepared for, a readable reload authority and status, the same intent and its
      // provenance. A damaged discriminator never hides the attempt, and identity never decides whether validation
      // applies. Only a genuinely completed reload is history.
      var prior = retainedAudit(), attemptProblem = !prior ? null
        : prior.profileKey !== s.key || prior.profileTitle !== s.title ? 'profile'
        // A prepared attempt is bound to the exact content version it audited, not only the automatic key: a
        // temperature or profile-target edit keeps {title,version,steps} while changing the host hash. Audits written
        // before this field existed have no hash and keep the PR9 compatibility they were prepared under.
        : prior.profileHash !== undefined && prior.profileHash !== s.hash ? 'profileHash'
        // The machine binding is validated here too, never only from the review: a record whose envelope no longer
        // names this DE1 is a damaged attempt, so it is rejected instead of being rewritten with this machine.
        : auditSerial(prior) !== s.serial ? 'serial'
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
        override: ownedManual(m, s) === undefined ? null : ownedManual(m, s) };
      await fenceHistory(m);
      // Keep an earlier cutoff: a rewound host clock must not widen the pre-recovery shot exclusion.
      var cutoff = Math.max(typeof m.recoveryCutoff === 'number' ? m.recoveryCutoff : -Infinity, Date.now()), at = new Date().toISOString();
      var final = await snapshot();
      if (!matches(final)) { code = 409; result = { error: 'recovery_context_changed' }; return; }
      // The operator accepts ONLY the freshly read value; the old command is never treated as verified.
      m.expected = s.value;
      var recoveredLegacy = legacySourceFor(m, s);
      if (reload) {
        // Delayed pre-recovery shots must not teach Auto, even when history is otherwise empty.
        m.recoveryCutoff = cutoff;
        if (mode === 'manual') {
          storeManual(m, s, s.value, at);
          if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
        } else {
          if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'auto', at: at };
          m.programs[s.key] = { target: s.value, applied: s.value };
        }
      } else {
        storeManual(m, s, s.value, at);
        if (validHash(s.hash)) m.identityResolved[s.hash] = { mode: 'manual', at: at };
      }
      if (recoveredLegacy) m.legacyResolved[recoveredLegacy.key] = mode === 'manual'
        ? { hash: s.hash, mode: mode, value: s.value, at: at } : { hash: s.hash, mode: mode, at: at };
      prepared.lastRecovery = reload ? { previousIntent: prior ? prior.previousIntent : JSON.parse(JSON.stringify(originalIntent)),
        authority: 'operator_confirmed_reload_current', status: 'prepared', intent: intent, attempts: prior ? prior.attempts + 1 : 1,
        firstAt: prior ? prior.firstAt : at,
        mode: mode, serial: s.serial, profileKey: s.key, profileTitle: s.title, profileHash: validHash(s.hash) ? s.hash : undefined, value: s.value, command: originalIntent.command,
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
      pending = null; recovery = null; activeKey = s.key; activeTitle = s.title; activeHash = s.hash;
      skippedShots.ids = [];
      ready = true; held = null; generation++;
      note(reload ? 'recovered_' + mode : 'recovered_manual', { profile: s.title, value: s.value, mode: mode,
        command: originalIntent.command, calibrationCommandSent: false });
      result = { saved: true, profile: s.title, mode: mode, value: s.value, command: originalIntent.command, calibrationCommandSent: false };
    }).then(function () { return json(request, code === 200 && held ? 503 : code, code === 200 && held ? { error: held, uncertain: true } : result); })
      .finally(function () { controlBusy = false; recovering = false; ui.changed(); });
  }
  // The saved record itself is not trustworthy after a failed or unconfirmed storage write or an unreadable state, so a
  // storage-only choice is never rewritten from that memory. An unrelated pause (for example an outside value change)
  // still leaves the optional panel usable, and a storage-only choice never clears that pause.
  function storageUncertain(reason) {
    return String(reason || '').indexOf('storage_') === 0 || reason === 'invalid_saved_state';
  }
  // The only identity action left is the optional, explicit rebinding of one legacy title-keyed source to the exact
  // content version shown now. It is storage-only: it never sends a calibration command, never applies that value by
  // title, and never rewrites or deletes the legacy entries themselves. Routed through the already-declared `mode`
  // endpoint so the installable manifest is unchanged.
  function bindingRequest(request, body) {
    if (!body || ['manual', 'auto'].indexOf(body.mode) < 0) return json(request, 400, { error: 'unsupported_identity_action' });
    var issue = identityView();
    if (!issue || !issue.available || typeof issue.source !== 'string') return json(request, 409, { error: 'identity_unavailable' });
    if (!enabled || stopped || !hydrated || storageUncertain(held) || db.pending !== null || controlBusy || waiting || recovering || workflowCheck) {
      return json(request, 409, { error: 'identity_unavailable' });
    }
    if (body.context !== identityContext() || body.profileKey !== activeKey || body.profileHash !== activeHash ||
        body.source !== issue.source) return json(request, 409, { error: 'stale_context' });
    if (body.mode === 'manual' && !grid(body.value)) return json(request, 400, { error: 'invalid_mode_or_multiplier' });
    // A source rebinding keeps only that source's own value: another entry's value is never guessed or transferred.
    if (body.mode === 'manual' && Math.round(body.value * 1000) / 1000 !== issue.value) {
      return json(request, 409, { error: 'source_value_mismatch' });
    }
    var code = 409, result = { error: 'stale_context' }, token = generation;
    controlBusy = true;
    return serialized(async function () {
      // Admission only sees the pause and the durable intent of the moment it ran. The serialized chain can hand this
      // request a predecessor that has since paused the plugin with an unknown storage outcome, or retained a command
      // intent, and neither is visible here: this process's memory may no longer describe the stored record, and a
      // retained command already owns the machine. Both are rechecked before any work, before every write and on the
      // confirmation read, so a storage-only choice is never saved over an unknown store or a retained command.
      function available() {
        return enabled && !stopped && hydrated && generation === token && db.pending === null && !storageUncertain(held);
      }
      function unavailable() { code = 409; result = { error: 'identity_unavailable' }; }
      // The review, its generation, the exact content version and the machine identity must all still be the ones the
      // operator saw. The legacy source must still be unresolved unless this exact resolution already landed.
      function reviewed(seen) {
        return available() && !!seen && seen.serial === targetSerial() &&
          seen.hash === body.profileHash && seen.key === body.profileKey;
      }
      if (!available()) { unavailable(); return; }
      function unresolved(seen) {
        var fresh = identityIssue(seen);
        return !!fresh && fresh.available && fresh.reason === issue.reason && fresh.source === issue.source &&
          fresh.value === issue.value && fresh.hash === issue.hash;
      }
      var s = await snapshot(), mode = body.mode;
      var value = mode === 'manual' ? Math.round(body.value * 1000) / 1000 : null;
      var m = record(s);
      var storedEntry = m && m.identityResolved ? m.identityResolved[s.hash] : undefined;
      var storedBinding = m && m.bindings ? m.bindings[s.hash] : undefined;
      var storedLegacy = m && m.legacyResolved ? m.legacyResolved[issue.source] : undefined;
      // A resolution whose acknowledgement landed before its confirmation read failed is reported once, without a
      // second write, but only for exactly this reviewed source, mode and value.
      var already = !!storedEntry && storedEntry.mode === mode && storedEntry.source === issue.source &&
        !!storedLegacy && storedLegacy.hash === s.hash && storedLegacy.mode === mode &&
        (mode !== 'manual' || (!!storedBinding && storedBinding.value === value && storedBinding.staged === true));
      if (!reviewed(s) || (!already && !unresolved(s))) return;
      var prepared = JSON.parse(JSON.stringify(db));
      if (!already) {
        // Named for what it is: the module-level `target` is the discovered machine, not this saved record.
        var machine = prepared.machines['s:' + s.serial];
        if (!machine) return;
        // Automatic starts from the machine reading now; a shot recorded before that point must not teach it.
        if (mode === 'auto') {
          await fenceHistory(machine);
          var settled = await snapshot();
          if (!reviewed(settled) || settled.value !== s.value) return;
        }
        var at = new Date().toISOString();
        machine.identityResolved[s.hash] = { mode: mode, source: issue.source, at: at };
        machine.legacyResolved[issue.source] = mode === 'manual'
          ? { hash: s.hash, mode: mode, value: value, at: at } : { hash: s.hash, mode: mode, at: at };
        if (mode === 'manual') {
          // Staged: kept for this exact content version on this machine, but not authorized to send until the operator
          // separately selects Manual. A restart or a profile event must not apply it, and it is never silently Auto.
          machine.bindings[s.hash] = { value: value, title: s.title, at: at, staged: true };
          machine.remembered[s.hash] = { value: value, title: s.title, at: at };
        } else {
          // Automatic never keeps a Manual authorization for this version; the remembered Manual value stays.
          delete machine.bindings[s.hash];
          autoStart(machine, s, issue.source);
          // An explicit start fences the shots recorded before it; discovering a hash automatically does not.
          machine.recoveryCutoff = Math.max(typeof machine.recoveryCutoff === 'number' ? machine.recoveryCutoff : -Infinity, Date.now());
        }
      }
      // This is a pause-ending acknowledged write: it carries every shot reported as skipped during the pause, and a
      // skip that arrives inside an acknowledgement or the confirming read is written before success is reported. A
      // write that cannot be acknowledged reports no success and clears nothing; the acknowledged snapshot keeps the
      // exclusions it already carries.
      try {
        if (!already) {
          if (!available()) { unavailable(); return; }
          await save(prepared); db = prepared;
        }
        for (;;) {
          if (mergeSkipped(prepared) > 0) {
            if (!available()) { unavailable(); return; }
            await save(prepared); db = prepared; continue;
          }
          var after = await snapshot();
          if (!reviewed(after) || after.value !== s.value) {
            code = 409; result = { error: 'stale_context' };
            note('profile_identity_not_confirmed', { profile: s.title, profileHash: s.hash, mode: mode,
              observedHash: after ? after.hash : null, observedValue: after ? after.value : null, calibrationCommandSent: false });
            // The content version changed inside the acknowledgement window without a workflow event: the active
            // profile must be the one the host reports now, so the panel names the exact hash and context it reviews.
            // A workflow event that moved on already advanced the generation, and this request then touches nothing.
            if (after && generation === token && (after.key !== activeKey || after.hash !== activeHash)) syncProfile(after);
            return;
          }
          if (mergeSkipped(prepared, true) === 0) break;
        }
      } catch (error) {
        // Every failure here leaves the durable outcome unknown: host.storage returns void, so neither a synchronous
        // refusal (the host may have enqueued or stored the choice before it threw) nor a lost acknowledgement nor a
        // confirming read that fails afterwards proves the choice was not persisted. The shared pause path therefore
        // keeps calibration closed over the operator's unknown choice: no shot is learned from or applied, no later
        // write uses the possibly stale saved record, a late acknowledgement resumes nothing, Check again offers no
        // resume, and only a restart re-reads whatever the host actually stored.
        if (error.cancelledRead) return;
        code = 503; result = { error: String(error.message || error), uncertain: true };
        throw error;
      }
      generation++;
      note('profile_identity_resolved', { profile: s.title, profileHash: s.hash, mode: mode, value: value, calibrationCommandSent: false });
      code = 200; result = { saved: true, resolved: true, profile: s.title, profileHash: s.hash, mode: mode, value: value, calibrationCommandSent: false };
    }).catch(function (error) {
      if (!error.cancelledRead) { code = 503; result = { error: String(error.message || error), uncertain: true }; }
    }).then(function () { return json(request, code, result); })
      .finally(function () { controlBusy = false; ui.changed(); });
  }
  function status() {
      // The detected DE1 is reported as an identity, never as a write authority; Manual ownership is per machine and
      // per identity namespace: the exact host content hash, or the exact profile name on a host that omits it.
      var m = target ? db.machines['s:' + target.serial] : null;
      var present = { hash: activeHash, title: activeTitle };
      var manual = m && activeTitle ? ownedManual(m, present) : undefined;
      var memory = m && activeTitle ? rememberedManual(m, present) : undefined;
      var identity = identityView();
      var owner = null;
      if (manual !== undefined) owner = { hash: activeHash, title: activeTitle, value: manual, machine: target.serial, remembered: false,
        awaitingApply: validHash(activeHash) && activeBinding(m, activeHash) === undefined };
      else if (memory !== undefined) owner = { hash: activeHash, title: activeTitle, value: memory, machine: target.serial, remembered: true };
      else if (identity && typeof identity.value === 'number') owner = { hash: identity.source || identity.hash, title: identity.title,
        value: identity.value, machine: target.serial, remembered: false, unresolved: true };
      var legacy = null;
      if (m && activeTitle && validHash(activeHash)) {
        var source = manualKey(activeTitle), active = m.overrides && grid(m.overrides[source]) ? m.overrides[source] : undefined;
        var kept = m.manual && grid(m.manual[source]) ? m.manual[source] : undefined;
        if (active !== undefined || kept !== undefined) legacy = { source: source, active: active === undefined ? null : active,
          remembered: kept === undefined ? null : kept, resolved: !!(m.legacyResolved && m.legacyResolved[source]) };
      }
      var unavailable = !!identity && identity.available === false;
    return { plugin: { id: ID, version: VERSION }, enabled: enabled, ready: ready, stopped: stopped,
      canSetMode: canSetMode(), canRetryRead: canRetryRead(), context: context(),
      profile: activeKey ? { key: activeKey, hash: unavailable ? null : activeHash, title: activeTitle,
        mode: unavailable ? 'unresolved' : manual === undefined ? 'auto' : 'manual',
        compatibility: !unavailable && !validHash(activeHash) ? 'name' : null,
        manualValue: manual === undefined ? null : manual, rememberedManual: memory === undefined ? null : memory,
        awaitingApply: manual !== undefined && validHash(activeHash) && activeBinding(m, activeHash) === undefined,
        owner: owner, legacy: legacy } : null,
      identity: identity,
      calibrationWritesAllowed: enabled && ready && !stopped && !held,
      target: target ? { model: target.model, serial: target.serial } : null,
      fitMethod: 'fixed_zero_lag_v2', gain: 1, perShotCap: null, bounds: [0.35, 2], deadband: 0.01,
      queuedWriteProtection: 'best_effort_only', persistentManualOverride: true,
      held: held, startup: startup ? { reason: startup.reason, attempts: startup.attempts, automatic: true,
        at: startup.at } : null, pending: pending, unresolvedIntent: db.pending, recovery: recovery,
      verificationFailure: db.pending && db.pending.verification || null, machines: db.machines, decisions: decisions,
      shotsSkippedWhilePaused: { active: !!(held || startup), count: skippedShots.count,
        lastShotId: skippedShots.lastShotId, lastAt: skippedShots.lastAt } };
  }
  function stop() {
    ui.stop();
    stopped = true; ready = false; generation++; pending = null;
    clearTimeout(startupTimer); startupTimer = null; clearTimeout(startupTrailing); startupTrailing = null;
    startup = null; startupBusy = false; startupDirty = false; startupWaiter = null;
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
      var state = event.name === 'stateUpdate' && event.payload && event.payload.state && event.payload.state.state;
      var woke = state === 'idle' && sleeping;
      if (state === 'sleeping') sleeping = true;
      else if (state === 'idle') sleeping = false;
      if (event.name === 'storageWrite') {
        if (waiting && event.payload && event.payload.writeToken === waiting.token) {
          clearTimeout(waiting.timer); var resolve = waiting.resolve; waiting = null; resolve();
        }
        return;
      }
      if (event.name === 'storageRead' && event.payload && event.payload.key === STORAGE_KEY && !hydrated) {
        hydrated = true;
        // The initial arming pass is startup work like any other: a host workflow event that arrives inside it is admitted
        // by the same coalesced startup gate (below) instead of starting its own workflow read.
        startupBusy = true;
        return serialized(async function () {
          db = event.payload.value == null ? empty() : validate(event.payload.value);
          await arm();
        }).then(function () { startupBusy = false; });
      }
      if (event.name === 'shutdown') { stop(); return; }
      // A workflow event before this instance is ready is the same event-driven recheck as a machine event: the startup
      // pass reads the workflow itself, so routing it through the throttled startup check keeps a burst from running one
      // standalone workflow read per event or overlapping the serialized startup -- in the initial arming window too,
      // before any deferred-startup state exists. An instance that is already running keeps its own workflow sync.
      if (event.name === 'workflowUpdated' && enabled && hydrated && !stopped) {
        if (!ready) return startupCheck('event');
        return workflowUpdated();
      }
      if (!enabled || !ready || held || startup) {
        // A paused plugin never evaluates, learns from or applies a shot, and says so instead of silently dropping
        // the event. The shot is reported as skipped and its exclusion travels with the snapshot that ends the pause,
        // so after an acknowledged recovery a replay -- in this process or after a restart -- cannot teach Auto from a
        // reported skip. A shot that arrives before this instance is ready is reported for the same reason: the
        // acknowledged startup write carries its id.
        if (enabled && event.name === 'shotStored' && event.payload && event.payload.id != null) {
          var skipped = String(event.payload.id);
          if (skippedShots.ids.indexOf(skipped) < 0) skippedShots.ids.push(skipped);
          skippedShots.count++; skippedShots.lastShotId = skipped; skippedShots.lastAt = new Date().toISOString();
          note('shot_skipped_while_paused', { shotId: skipped, held: held || (startup ? startup.reason : 'startup_incomplete') });
        }
        // A routine state event is the automatic way a deferred startup resumes. It never touches a recovery pause:
        // an explicit unresolved command, outside change or storage uncertainty still needs its own settled review.
        if (!held && startup && event.name === 'stateUpdate') return startupCheck('event');
        return;
      }
      if (event.name === 'shotStored' && event.payload && event.payload.id != null) {
        var id = String(event.payload.id), epoch = generation;
        return serialized(function () { return inspect(id, epoch); });
      }
      if (woke) return observeNow(true);
      if (event.name === 'stateUpdate' && (!state || safe({ state: state })) && !sleeping && pending && !retryQueued && Date.now() - lastRetry >= 500) {
        retryQueued = true; lastRetry = Date.now();
        // An explicit wrapper: serialized work is handed its predecessor's fulfillment value, which is never a reading.
        return serialized(function () { return apply(); }).finally(function () { retryQueued = false; });
      }
      if (event.name === 'stateUpdate') return observeNow();
    },
    __httpRequestHandler: function (request) {
      if (request.endpoint === 'mode') return modeRequest(request);
      if (request.endpoint === 'recover') return recoverRequest(request);
      if (request.endpoint === 'view' && (!request.method || request.method === 'GET') &&
          !(request.query && request.query.cached === 'true') && held && (db.pending || canReviewCurrent())) return reviewRecovery(request);
      var display = ui.handle(request);
      if (display) return display;
      return { requestId: request.requestId, status: request.endpoint === 'status' ? 200 : 404,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        body: JSON.stringify(request.endpoint === 'status' ? status() : { error: 'not_found' }) };
    }
  };
}
