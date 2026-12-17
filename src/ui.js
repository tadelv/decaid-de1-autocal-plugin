function createFlowCalibrationUI(host, read, state, models, report) {
  'use strict';
  var cache = { value: null, readAt: null, error: null, machine: null }, revision = 0, closed = false, inflight = null, pushed = null;
  var open = { type: 'open', view: 'calibration', presentation: 'overlay', fit: true, closeOnShot: true };
  function number(n) { return typeof n === 'number' && isFinite(n) && n > 0; }
  function fixed(n) { return typeof n === 'number' && isFinite(n) ? '×' + n.toFixed(3) : '—'; }
  // Identity is read from the selected machine's info only. The controller binds to the same source, so a valid
  // supported model with a real serial is all this panel needs; nothing here selects or confirms a machine.
  function identity(info) {
    if (!info || typeof info.model !== 'string' || typeof info.serialNumber !== 'string' ||
        !info.model.trim() || !info.serialNumber.trim()) throw new Error('invalid_machine_identity');
    if (info.serialNumber === '0') throw new Error('invalid_machine_identity');
    if (models.indexOf(info.model) < 0) throw new Error('unsupported_machine');
    return { model: info.model, serial: info.serialNumber };
  }
  function pauseMessage(reason) {
    var messages = {
      wrong_machine: 'Reconnect the DE1 that holds the paused change before continuing.',
      external_change_detected: 'The value was changed outside this plugin. Check it before continuing.',
      calibration_value_review_required: 'The current value differs from the saved calibration. Review it below to resume.',
      unsupported_live_multiplier: 'The machine value is outside the supported range.',
      unresolved_write_intent: 'The last change remains paused. Tap Check again to review recovery; do not resend it.',
      write_outcome_unresolved: 'The last change remains paused. Tap Check again to review recovery; do not resend it.',
      write_verification_failed: 'The last change could not be checked on the machine. Do not retry yet; tap Check again to review recovery.',
      profile_identity_unavailable: 'This Decaid version does not report a usable profile content hash for this profile, so calibration is paused. Update Decaid, then tap Check again. No calibration change was sent.',
      profile_name_unavailable: 'This profile has no usable name for name-based matching, so calibration is paused. Select another profile, then tap Check again. No calibration change was sent.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'The machine could not be read. Check its connection, then tap Check again to resume.';
    if (String(reason).indexOf('storage_') === 0 || reason === 'invalid_saved_state') return 'The saved settings could not be safely loaded, saved or confirmed, so calibration stays paused. Restart Decaid so the plugin re-reads them; no calibration change was sent.';
    return 'Calibration needs attention. Check the support code below before continuing.';
  }
  // A replacement instance that is still waiting for the machine says so as an automatic wait. It never asks the
  // operator to change a setting, reopen the panel or retry: the update already preserved everything it needs.
  function startupMessage(reason) {
    var messages = {
      enable_only_while_idle: 'Calibration starts automatically as soon as the machine is idle. The update kept your settings.',
      startup_context_changed: 'The machine or profile changed while this update was starting. Calibration keeps checking automatically; nothing was sent.',
      machine_connection_uncertain: 'The DE1 connection is still settling. Calibration starts automatically once the machine is ready.',
      no_current_machine: 'No current DE1 can be read yet. Calibration starts automatically once a supported DE1 is connected and idle.',
      machine_inventory_invalid: 'The connected machines could not be read safely yet. Calibration keeps checking automatically.',
      machine_inventory_unavailable: 'The connected machines could not be read yet. Calibration keeps checking automatically.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'The machine could not be read yet. Calibration keeps checking automatically; no action is needed.';
    return 'Calibration is waiting for a safe startup. It continues automatically when the machine is ready.';
  }
  function resultMessage(reason) {
    var messages = {
      read_retry: 'Checking the machine again after a temporary read failure.',
      reads_resumed: 'Connection restored. No calibration change was sent.',
      recovered_manual: 'The checked value was kept in Manual. No new calibration change was sent.',
      recovered_auto: 'The checked value was kept in Automatic as the new starting value. No new calibration change was sent.',
      profile_identity_resolved: 'Your choice for this profile version was saved. No calibration change was sent.',
      auto_started_from_current: 'Automatic starts from the current machine value. No new calibration change was sent.',
      armed_for_new_shots: 'Ready for your next shot.', applied_verified: 'The new value was checked on the machine.',
      no_write_needed: 'The value is close enough; no change was needed.', new_target: 'A new value was estimated from the last shot.',
      no_fit: 'Not enough usable shot data to suggest a new value.', manual_shot_ignored: 'Manual mode kept your chosen value.',
      profile_mode_saved: 'Your choice was saved for this profile.', deferred_busy: 'Waiting until the machine is idle.',
      old_or_duplicate_shot: 'An already processed shot was ignored.', wrong_shot_machine: 'The shot did not identify the selected machine.',
      auto_adopted_current: 'This profile version now uses Automatic from the current value. No calibration change was sent.',
      shot_skipped_while_paused: 'A shot arrived while calibration was paused; it was not evaluated or learned.'
    };
    return typeof messages[reason] === 'string' ? messages[reason] : reason ? 'See the support code for more information.' : 'No recent update.';
  }
  function warningMessage(reason) {
    var messages = {
      lag_diagnostics_unavailable: 'Not enough data to compare flow timing.', timing_sensitive: 'Flow timing may affect the estimate.',
      high_residual: 'The flow measurements do not match closely.', pressure_transitions_dominate: 'Pressure changes may affect the estimate.'
    };
    return typeof messages[reason] === 'string' ? messages[reason] : 'Additional check: ' + String(reason).replace(/_/g, ' ');
  }
  function recoveryMessage(r) {
    if (!r) return '';
    if (r.available) return (r.profileChanged ? 'The paused change was for a different profile; only the profile shown here is kept. ' : '') +
      (r.action === 'accept_current' ? 'The machine now reads ' + fixed(r.value) + '. '
      : 'Paused request ' + fixed(r.command) + '; the machine now reads ' + fixed(r.value) + '. ') +
      (r.mode === 'manual' ? 'This keeps the profile in Manual and saves the current value as its manual value.'
        : 'This keeps the profile in Automatic and uses the current value as its new starting value.') +
      (r.action === 'accept_current' ? ' Confirm this machine and value to resume; no calibration command is sent.'
        : ' Confirm only after checking that the previous change has finished; no calibration command is sent.');
    var messages = { machine_busy: 'Wait until the machine is idle, then tap Check again.', recovery_busy: 'Wait for the current operation to finish, then tap Check again.',
      machine_sleeping: 'Wake the DE1, then tap Check again. The calibration pause stays in place.',
      wrong_machine: 'Reconnect the DE1 that holds the paused change before reviewing recovery.',
      prepared_profile_mismatch: 'A recovery for ' + (r.preparedProfileTitle || 'another profile') + ' is already prepared. Select ' +
        (r.preparedProfileTitle || 'that profile') + ' to finish it; nothing was changed here.' };
    return typeof messages[r.reason] === 'string' ? messages[r.reason] : 'Recovery is not available. Check the machine connection and support code; do not reset saved state.';
  }
  function noticeMessage(reason) {
    var messages = {
      machine_sleeping: 'The DE1 is sleeping. Calibration will be checked when it wakes.',
      machine_changed: 'A different DE1 was detected. Calibration follows the connected machine; check the value before changing it.',
      invalid_machine_identity: 'No current DE1 could be verified. Check its connection, then tap Check again.',
      no_current_machine: 'No current DE1 could be verified. Check its connection, then tap Check again.',
      ambiguous_current_machine: 'More than one DE1 is connected. Leave one connected, then tap Check again.',
      machine_connection_uncertain: 'The DE1 connection is still changing. Wait a moment, then tap Check again.',
      machine_inventory_invalid: 'The connected machines could not be read safely. Tap Check again.',
      machine_inventory_unavailable: 'The connected machines could not be read. Check the connection, then tap Check again.',
      unsupported_machine: 'This machine is not supported. Connect a supported traditional DE1, then tap Check again.'
    };
    if (typeof messages[reason] === 'string') return messages[reason];
    if (String(reason).indexOf('read_failed:') === 0) return 'Cannot read the connected DE1. Check its connection, then tap Check again.';
    return 'Cannot read the selected DE1. Check its connection, then tap Check again.';
  }
  function model() {
    var s = state(), decisions = s.decisions || [];
    var fitted = decisions.find(function (d) { return d.reason === 'new_target' && d.fit && d.fit.fitted; });
    var applied = decisions.find(function (d) { return d.reason === 'applied_verified'; });
    var profile = s.profile || null, manual = profile && profile.mode === 'manual';
    // A host that predates the additive profile hash is matched by the exact profile name. The weaker identity is
    // labelled here, in the panel's own words, and never presented as the exact content version.
    var compatibility = profile && profile.compatibility === 'name' ? 'name' : null;
    var identity = s.identity || null;
    var skipped = s.shotsSkippedWhilePaused || { active: !!s.held, count: 0, lastShotId: null, lastAt: null };
    var startup = s.startup || null;
    var remembered = profile && typeof profile.rememberedManual === 'number' ? profile.rememberedManual : null;
    var modeNotice = !!(s.held || s.stopped || !s.enabled || startup || !s.ready || s.unresolvedIntent || s.pending || (manual && profile.awaitingApply));
    var mode = s.held ? 'Calibration paused' : s.stopped ? 'Calibration stopped' : !s.enabled ? 'Calibration is off'
      : startup ? 'Waiting for a safe startup — resumes automatically'
      : !s.ready ? 'Connecting to your machine…' : s.unresolvedIntent ? 'Checking the last change…'
      : s.pending ? (manual ? 'Manual ×' + profile.manualValue.toFixed(3) + ' saved — not applied yet' : 'Waiting for the machine to be idle')
      : manual && profile.awaitingApply ? 'Manual ×' + profile.manualValue.toFixed(3) + ' saved — not applied yet'
      : manual ? 'Manual — keep ×' + profile.manualValue.toFixed(3) : 'Automatic — adjusts after usable shots';
    var known = s.target || null;
    // Only the panel's own bracketed reading, correlated with a connected inventory machine, is current. The
    // controller's last bound target is never presented as the detected machine; at most it is labelled as last seen.
    var detected = cache.machine || null;
    var lastDetected = !detected && known ? known : null;
    // This panel's own reading belongs to the machine it read. While that is not the machine the controller has
    // bound, the value is withheld instead of being presented as the bound machine's calibration.
    var switched = !!(cache.machine && known && (cache.machine.serial !== known.serial || cache.machine.model !== known.model));
    var unavailable = switched ? 'machine_changed' : cache.error;
    var value = unavailable ? null : cache.value;
    var machine = detected && s.machines ? s.machines['s:' + detected.serial] : null;
    var outside = number(value) && machine && number(machine.expected) ? Math.abs(value - machine.expected) > 0.0015 : false;
    var warnings = fitted && Array.isArray(fitted.fit.warnings) ? fitted.fit.warnings : [];
    var unknown = lastDetected
      ? 'Last detected DE1: ' + (lastDetected.model ? lastDetected.model + ' · ' : '') + lastDetected.serial +
        ' is not verified now. Check its connection, then tap Check again.'
      : 'No current DE1 detected. Connect a supported DE1, then tap Check again.';
    var help = !s.enabled ? 'Turn on Enable flow calibration in the plugin settings to edit values.'
      : startup ? 'Calibration starts automatically once the machine is idle. No setting change is needed.'
      : s.held ? (identity && identity.available === false ? 'Update Decaid, then tap Check again.' : 'Check the pause message before changing calibration.')
      : !s.ready || s.stopped ? (detected ? 'Wait until the detected DE1 is connected and calibration is ready.' : unknown)
      : unavailable || !number(value) ? (detected ? 'Check the machine connection, then tap Check again.'
        : !cache.readAt && !cache.error ? 'Checking the machine…' : unknown)
      : !s.canSetMode ? 'Wait for the current change to finish.'
      : 'Auto starts from the value your machine shows now, then uses new shots.' +
        (compatibility ? ' Name-based compatibility mode matches this profile by its exact name.' : '') +
        (!manual && remembered !== null ? ' Saved Manual ×' + remembered.toFixed(3) + ' is kept for when you choose it.' : '');
    // Guidance precedence: a genuine safety pause owns its own recovery copy; an automatic startup wait explains itself
    // even while this panel's own read keeps failing (an ordinary disconnection, connecting state or read failure is
    // exactly what the wait is for) -- the value stays unavailable either way. Only then does a plain read failure speak
    // for itself.
    var notice = s.held ? pauseMessage(s.held) + (skipped.count
        ? ' Shots are not being evaluated while calibration is paused; ' + skipped.count + ' shot' + (skipped.count === 1 ? ' has' : 's have') + ' been skipped.'
        : ' Shots are not being evaluated while calibration is paused.')
      : startup ? startupMessage(startup.reason) +
        (unavailable ? ' The machine is not readable right now.' : '') + (skipped.count
        ? ' Shots are not evaluated until then; ' + skipped.count + ' shot' + (skipped.count === 1 ? ' has' : 's have') + ' been skipped. Nothing was sent to the machine.'
        : ' Nothing was sent to the machine.')
      : unavailable ? noticeMessage(unavailable)
      : outside ? 'The value on your machine was changed outside this plugin.' : '';
    if (compatibility && !notice) {
      notice = 'Name-based compatibility mode: this Decaid version does not report a profile content hash, so the plugin ' +
        'matches profiles by their exact name on this machine. Editing a profile without renaming it keeps its Manual ' +
        'value, two profiles with the same name share that value, and a renamed profile starts Automatic while the old ' +
        'name keeps its own value. Update Decaid to match the exact profile content instead.';
    }
    return { value: value, readAt: cache.readAt, error: unavailable, mode: mode, modeNotice: modeNotice, controlsHelp: help, notice: notice,
      target: detected ? { model: detected.model, serial: detected.serial } : null,
      lastDetected: lastDetected ? { model: lastDetected.model, serial: lastDetected.serial } : null,
      targetText: detected ? 'Detected DE1: ' + (detected.model ? detected.model + ' · ' : '') + detected.serial : 'No current DE1 detected',
      recovery: s.recovery || null, recoveryText: recoveryMessage(s.recovery), verificationFailure: s.verificationFailure || null,
      identity: identity, profileHash: profile ? profile.hash || null : null, compatibility: compatibility,
      owner: profile ? profile.owner || null : null, legacy: profile ? profile.legacy || null : null,
      shotsSkipped: skipped,
      profile: profile, context: s.context || null, canRetryRead: s.canRetryRead === true,
      canSetMode: s.canSetMode === true && !unavailable && number(value),
      automatic: !!s.enabled && !!s.ready && !s.stopped && !s.held && !manual,
      outsideUpdater: outside,
      lastTarget: fitted ? fitted.fit.multiplier : null, coverage: fitted ? fitted.fit.coverageSeconds : null,
      shotId: fitted ? fitted.shotId : null, warnings: warnings, warningText: warnings.map(warningMessage),
      lastApplied: applied ? applied.applied : null, appliedAt: applied ? applied.at : null,
      latestResult: decisions.length ? decisions[0].reason : null,
      resultText: resultMessage(decisions.length ? decisions[0].reason : null),
      supportCode: s.held || (startup ? startup.reason : null) || unavailable || (decisions.length ? decisions[0].reason : null) };
  }
  function changed(reason) {
    if (closed) return;
    // Any failed read invalidates this panel's own claim, including an inventory GET the controller could not complete:
    // an unread machine is not a current DE1, so the cached identity and value are dropped instead of being re-presented.
    if (reason === 'wrong_machine' || reason === 'unsupported_live_multiplier' || String(reason).indexOf('read_failed:') === 0 ||
        ['machine_changed', 'no_current_machine', 'ambiguous_current_machine', 'machine_connection_uncertain',
          'machine_inventory_invalid', 'machine_inventory_unavailable', 'invalid_machine_identity', 'unsupported_machine'].indexOf(reason) >= 0) {
      cache = { value: null, readAt: cache.readAt, error: reason, machine: null }; revision++;
    }
    try {
      var m = model();
      var signature = JSON.stringify([m.value, m.error, m.mode, m.lastTarget, m.lastApplied, m.profile, m.canSetMode, m.shotsSkipped, m.targetText]);
      if (signature === pushed) return;
      pushed = signature; host.emit('changed', { what: 'skin' });
    } catch (error) { /* A missing display/push capability must never stop calibration. */ }
  }
  function observe(info, value, readAt) {
    if (closed || !number(value)) return;
    var seen;
    try { seen = identity(info); } catch (error) { return; }
    // A fresh reading always replaces the cache, but an observed switch first drops the old reading so an older
    // in-flight completion can never publish another machine's value.
    if (cache.machine && cache.machine.serial !== seen.serial) { cache = { value: null, readAt: cache.readAt, error: null, machine: null }; revision++; }
    cache = { value: value, readAt: readAt || new Date().toISOString(), error: null, machine: seen };
    revision++; changed();
  }
  // The host's selected machine info is cached/effective, so it proves nothing about a connected machine by itself.
  // The inventory is the only current evidence; it is read-only correlation and never selects or names a machine.
  async function inventory() {
    var list = await read('/devices');
    if (!Array.isArray(list)) throw new Error('machine_inventory_unavailable');
    var entries = list.filter(function (entry) { return entry && entry.type === 'machine'; });
    entries.forEach(function (entry) {
      if (typeof entry.id !== 'string' || !entry.id || typeof entry.available !== 'boolean' ||
          ['discovered', 'connecting', 'connected', 'disconnecting', 'disconnected'].indexOf(entry.state) < 0) throw new Error('machine_inventory_invalid');
    });
    var changing = entries.filter(function (entry) { return entry.state === 'connecting' || entry.state === 'disconnecting'; });
    if (changing.length) throw new Error('machine_connection_uncertain');
    var usable = entries.filter(function (entry) { return entry.state === 'connected' && entry.available === true; });
    if (!usable.length) throw new Error('no_current_machine');
    if (usable.length > 1) throw new Error('ambiguous_current_machine');
    // The inventory id names a transport, never the machine, so it is only the correlation token for one bracket.
    return usable[0].id;
  }
  // Read-only correlation: the panel tells the controller what its own observation saw. It never binds anything
  // here, and a controller that cannot observe ignores it.
  async function tell(observation) {
    if (!report) return;
    try { await report(observation); } catch (error) { /* the panel never fails or blocks on a controller answer */ }
  }
  function refresh() {
    if (closed) return Promise.resolve(model());
    if (inflight) return inflight;
    var token = revision;
    inflight = (async function () {
      // Same source and bracket as the controller, plus the inventory evidence a cached identity lacks: this is the
      // read-only display, and it never selects, confirms or writes a machine.
      var before = identity(await read('/machine/info'));
      var device = await inventory();
      var machineState = await read('/machine/state');
      if (machineState.state && machineState.state.state === 'sleeping') throw new Error('machine_sleeping');
      var calibration = await read('/machine/calibration');
      var readAt = new Date().toISOString();
      var after = identity(await read('/machine/info'));
      if (before.model !== after.model || before.serial !== after.serial) throw new Error('machine_changed');
      // A current-machine claim is only as good as this panel's own bracket: the same single connected machine must still
      // be the only usable one, or the reading is discarded before it is displayed or reported as current.
      if (await inventory() !== device) throw new Error('machine_changed');
      if (!number(calibration.flowMultiplier)) throw new Error('invalid_reading');
      if (!closed && token === revision) observe({ model: after.model, serialNumber: after.serial }, calibration.flowMultiplier, readAt);
      await tell({ machine: { model: after.model, serial: after.serial } });
    })().catch(async function (error) {
      // A cached identity is not evidence: an unreadable or replaced machine is reported, never shown as current.
      var reason = String(error.message || error);
      if (reason !== 'machine_sleeping') await tell({ error: reason });
      if (!closed && token === revision) {
        cache = { value: null, readAt: cache.readAt, error: reason, machine: null };
        revision++; changed();
      }
    }).then(function () { return model(); }).finally(function () { inflight = null; });
    return inflight;
  }
  function skin() {
    var m = model();
    return { version: 1, surfaces: [{ id: 'flow-calibration', kind: 'tile-line', tile: 'temperature',
      text: number(m.value) ? (m.profile && m.profile.mode === 'manual' ? 'M×' : '×') + m.value.toFixed(3) : 'Cal —', size: 'medium',
      title: ('Flow calibration. Last checked: ' + (m.readAt ? String(m.readAt).replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : 'not checked yet') + '. Tap for details.').slice(0, 80),
      active: m.automatic && number(m.value), action: open }], live: { endpoint: 'changed' }, settingsOpen: open };
  }
  function json(request, status, data) {
    return { requestId: request.requestId, status: status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(data) };
  }
  function frameAncestors(request) {
    var headers = request.headers || {}, source = '';
    Object.keys(headers).forEach(function (key) {
      if (key.toLowerCase() === 'origin' || (!source && key.toLowerCase() === 'referer')) {
        source = Array.isArray(headers[key]) ? headers[key][0] : headers[key];
      }
    });
    var match = String(source).match(/^(https?:\/\/[A-Za-z0-9.\-\[\]:]+)(?:\/|$)/);
    return match ? "frame-ancestors 'self' " + match[1] : "frame-ancestors 'self'";
  }
  function scriptJson(data) { return JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'); }
  function page(request) {
    var dark = request.query && request.query.theme === 'dark';
    var returnTo = request.query && request.query.returnTo;
    if (typeof returnTo !== 'string' || !/^https?:\/\//i.test(returnTo)) returnTo = '';
    return { requestId: request.requestId, status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': frameAncestors(request) },
      body: '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Flow calibration</title>' +
        '<style>' + FLOW_PANEL_CSS + '</style></head><body>' +
        '<section class="card' + (dark ? ' dark' : '') + '" id="card" aria-labelledby="heading"><h1 id="heading">Flow calibration</h1><p class="muted">Flow multiplier on your machine</p><p class="muted" id="profile-title"></p>' +
        '<div class="value" id="value">—</div><p class="muted" id="target-machine">No current DE1 detected</p><p class="muted" id="read-time">Checking your machine…</p><p id="mode" role="status" aria-live="polite"></p>' +
        '<form id="override-form" aria-label="Calibration mode">' +
        '<label class="choice"><input type="radio" name="mode" id="use-auto" value="auto"><span><strong>Auto</strong><span class="muted">Adjust after each usable shot.</span></span></label>' +
        '<label class="choice"><input type="radio" name="mode" id="use-manual" value="manual"><span><strong>Manual</strong><span class="muted">Enter 0.350–2.000 or calculate from a shot.</span></span></label>' +
        '<div class="controls"><input id="manual-value" type="text" inputmode="decimal" autocomplete="off" maxlength="8" aria-label="Manual value, 0.350 to 2.000">' +
        '<button type="button" id="from-shot"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m3 18 7-9 5 5 6-9"/><circle cx="3" cy="18" r="1.5"/><circle cx="10" cy="9" r="1.5"/><circle cx="15" cy="14" r="1.5"/><circle cx="21" cy="5" r="1.5"/></svg>From shot</button></div></form>' +
        '<p id="graph-warning" role="status"></p>' +
        '<p class="muted" id="control-help">Auto starts from the value your machine shows now, then uses new shots.</p><p class="muted" id="action-message" role="status" aria-live="polite"></p>' +
        '<section id="identity-panel" hidden aria-labelledby="identity-heading"><h2 id="identity-heading">Optional: an old title-keyed value</h2><p id="identity-summary"></p><p id="identity-values"></p><button type="button" id="identity-manual">Keep the saved value in Manual</button><button type="button" id="identity-auto">Use Automatic for this profile version</button><p class="muted">This only saves your choice for this exact profile content on this machine. No calibration command is sent.</p></section>' +
        '<section id="recovery-panel" hidden aria-labelledby="recovery-heading"><h2 id="recovery-heading">Review the paused change</h2><p id="recovery-summary"></p><p id="recovery-values"></p><label><input id="recovery-confirm" type="checkbox"> <span id="recovery-confirm-text">I checked this machine and value, and the previous change has finished.</span></label><button type="button" id="recover" disabled>Keep current value</button></section>' +
        '<button type="button" id="refresh"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 5v6h-6M4 19v-6h6M5 8a8 8 0 0 1 14.8 2M19 16a8 8 0 0 1-14.8-2"/></svg>Check again</button>' +
        '<details id="fit-details"><summary>More details</summary><dl><div><dt>Profile identity</dt><dd id="identity">—</dd></div><div><dt>Manual owner</dt><dd id="owner">—</dd></div><div><dt>Verification checks</dt><dd id="verification">—</dd></div><div><dt>Last suggested value</dt><dd id="target">—</dd></div><div><dt>Last value set</dt><dd id="applied">—</dd></div><div><dt>Shot data used</dt><dd id="coverage">—</dd></div><div><dt>Shot</dt><dd id="shot">—</dd></div><div><dt>Data notes</dt><dd id="warnings">—</dd></div><div><dt>Last update</dt><dd id="result">—</dd></div><div><dt>Support code</dt><dd id="support-code">—</dd></div></dl>' +
        '<footer class="muted">This changes the machine’s flow estimate, not the profile’s flow target. The plugin uses the DE1 that is connected when it reads the machine; there is no serial number to enter. Trial version: wait for a change to finish before starting another shot. A change already sent to the machine cannot be cancelled. Check again can retry connection reads or offer to keep the current value in the profile’s Auto or Manual mode without sending a calibration command. An unresolved write still needs confirmation that the previous change finished. A saved Manual value follows the exact profile content on this DE1: renaming keeps it, editing the recipe runs the new content version as Automatic until you choose otherwise, and profiles with the same name but different content never share it. If Decaid does not report a profile content hash at all, the exact profile name is used instead: editing without renaming keeps the value, the same name shares it, and a rename starts the new name in Automatic while the old name keeps its own value.</footer></details>' +
        '<p class="muted" id="message"></p>' +
        '<nav><button type="button" id="close">Cancel</button><button type="submit" form="override-form" id="apply-mode">Apply</button></nav></section>' +
        FLOW_EDITOR.template + '<script>(' + pageClient.toString() + ')(' + scriptJson(model()) + ',' +
        scriptJson(returnTo) + ',' + FLOW_EDITOR.script + ',' + dark + ');</script></body></html>' };
  }
  function pageClient(initial, returnTo, openEditor, dark) {
    var card = document.getElementById('card'), editor = null, refreshAfterEdit = false;
    var automatic = document.getElementById('use-auto'), manual = document.getElementById('use-manual');
    var input = document.getElementById('manual-value'), fromShot = document.getElementById('from-shot');
    var stopped = false, busy = false, controller = null, interval = null, changing = false, dirty = false, edit = null, latest = null, mustRefresh = false, recoveryConsent = null;
    function text(id, value) { var el = document.getElementById(id); if (el.textContent !== value) el.textContent = value; }
    // The copy of the identity a draft was typed against. The controller can decline this panel's own observation
    // during its cooldown and keep the original context, so the draft is bound to the machine, not just to the context.
    function detectedKey(m) { return m && m.target ? m.target.model + '\u0000' + m.target.serial : null; }
    function multiplier(n) { return typeof n === 'number' && isFinite(n) && n > 0 ? '×' + n.toFixed(3) : '—'; }
    function post(message) { if (window.parent !== window) window.parent.postMessage(message, '*'); }
    function size() {
      if (stopped) return;
      if (editor) return post({ type: 'streamline:size', width: 1100, height: 760 });
      var box = card.getBoundingClientRect();
      post({ type: 'streamline:size', width: Math.ceil(box.width), height: Math.ceil(card.scrollHeight || box.height) });
    }
    function buttons() {
      var allowed = latest && latest.canSetMode && !changing && !mustRefresh;
      document.getElementById('refresh').disabled = changing || busy;
      automatic.disabled = manual.disabled = !allowed;
      input.disabled = !allowed || !manual.checked;
      fromShot.disabled = input.disabled || busy || !latest.target || !latest.profile || !latest.profile.title;
      document.getElementById('apply-mode').disabled = !allowed || busy || !!editor;
      document.getElementById('graph-warning').hidden = !manual.checked;
      var identity = latest && latest.identity;
      document.getElementById('identity-manual').disabled = !identity || !identity.available || typeof identity.value !== 'number' || changing || busy || mustRefresh;
      document.getElementById('identity-auto').disabled = !identity || !identity.available || changing || busy || mustRefresh;
      document.getElementById('recover').disabled = changing || busy || mustRefresh || !recoveryConsent || !latest || !latest.recovery || !latest.recovery.available;
    }
    function paint(m) {
      var previous = latest && latest.recovery, next = m.recovery;
      // Consent belongs to one exact reviewed request: context, profile, mode, value, paused command and pending intent.
      if (!previous || !next || previous.context !== next.context || previous.profileKey !== next.profileKey || previous.value !== next.value ||
          previous.mode !== next.mode || previous.command !== next.command || previous.intent !== next.intent || previous.action !== next.action || !next.available) {
        recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
      }
      latest = m;
      var identity = m.identity || null;
      document.getElementById('identity-panel').hidden = !identity || !identity.available;
      if (identity && identity.available) {
        text('identity-summary', (identity.serial || 'This DE1') + ' · profile ' + (identity.profileHash || identity.hash || 'unknown') +
          (identity.title ? ' · ' + identity.title : '') + ' — an old title-keyed value is stored but is not linked to this profile version.');
        text('identity-values', 'The old title-keyed Manual value ' + multiplier(identity.value) + ' under ' + identity.source +
          ' is inactive on this DE1. This exact profile content is Automatic; you can optionally keep that value in Manual for it. Nothing is applied or sent by this choice.');
        text('identity-manual', 'Keep ' + multiplier(identity.value) + ' in Manual for this version');
        text('identity-auto', 'Keep this profile version Automatic');
      }
      text('identity', m.profileHash ? m.profileHash + ' · ' + (m.identity ? 'needs a choice' : 'exact content version')
        : m.compatibility === 'name' ? 'Name-based compatibility mode · exact profile name' : 'Host profile hash unavailable');
      text('owner', m.owner ? (m.owner.title || '—') + ' · ' + (m.owner.hash || (m.compatibility === 'name' ? 'exact profile name' : '—')) + ' · ' + (m.owner.machine || '—') +
        (m.owner.remembered ? ' · remembered' : '') + (m.owner.unresolved ? ' · inactive until chosen' : '')
        : m.legacy && (m.legacy.active !== null || m.legacy.remembered !== null)
          ? 'Legacy title value ' + multiplier(m.legacy.active !== null ? m.legacy.active : m.legacy.remembered) +
            ' under ' + m.legacy.source + ' is inactive; choose Manual to save it for this profile version'
          : 'No saved Manual value for this profile content version');
      document.getElementById('recovery-panel').hidden = !next;
      document.getElementById('recovery-confirm').disabled = !next || !next.available || changing;
      text('recovery-summary', next ? (next.model || '') + (next.serial ? ' · ' + next.serial : '') +
        (next.profileTitle ? ' · ' + next.profileTitle : '') + ' — ' + (m.recoveryText || 'Review the paused change before continuing.') : '');
      var accept = next && next.action === 'accept_current';
      text('recovery-heading', accept ? 'Review current calibration' : 'Review the paused change');
      text('recovery-confirm-text', accept ? 'I checked this machine and current value.'
        : 'I checked this machine and value, and the previous change has finished.');
      text('recovery-values', next && typeof next.mode === 'string'
        ? 'Mode: ' + (next.mode === 'manual' ? 'Manual' : 'Automatic') +
          (accept ? '' : ' · paused request ' + multiplier(next.command)) + ' · current machine value ' + multiplier(next.value) +
          (next.profileChanged ? ' · paused change was for another profile' : '') : '');
      text('recover', next && typeof next.value === 'number' && typeof next.mode === 'string'
        ? accept ? 'Use ' + multiplier(next.value) + ' and resume'
          : 'Keep ' + multiplier(next.value) + ' in ' + (next.mode === 'manual' ? 'Manual' : 'Automatic') : 'Keep current value');
      text('verification', m.verificationFailure && Array.isArray(m.verificationFailure.reasons) ? m.verificationFailure.reasons.join(', ') : '—');
      text('profile-title', m.profile ? 'Profile: ' + m.profile.title : 'No profile available yet');
      if (dirty && edit && (!m.profile || edit.profileKey !== m.profile.key || edit.context !== m.context ||
          detectedKey(m) === null || edit.machine !== detectedKey(m) ||
          (edit.graphValue !== undefined && edit.graphValue !== m.value))) {
        mustRefresh = true; text('action-message', 'This page is out of date. Tap Check again before saving.');
      }
      if (!dirty) {
        manual.checked = !!(m.profile && m.profile.mode === 'manual');
        automatic.checked = !manual.checked;
        input.value = typeof (m.profile && m.profile.manualValue) === 'number' ? m.profile.manualValue.toFixed(3)
          : typeof (m.profile && m.profile.rememberedManual) === 'number' ? m.profile.rememberedManual.toFixed(3)
          : typeof m.value === 'number' ? m.value.toFixed(3) : '';
      }
      text('control-help', m.controlsHelp || 'Auto starts from the value your machine shows now, then uses new shots.');
      text('target-machine', m.targetText || 'No current DE1 detected');
      buttons();
      text('value', multiplier(m.value));
      text('read-time', m.error ? 'Cannot read the machine' : m.readAt ? 'Checked at ' + new Date(m.readAt).toLocaleTimeString() : 'No value read yet');
      document.getElementById('mode').hidden = !m.modeNotice;
      document.getElementById('control-help').hidden = m.canSetMode && !m.compatibility;
      text('mode', m.mode); text('target', multiplier(m.lastTarget)); text('applied', multiplier(m.lastApplied));
      text('coverage', typeof m.coverage === 'number' ? m.coverage.toFixed(1) + ' seconds' : '—');
      text('shot', m.shotId ? String(m.shotId).slice(0, 8) : '—');
      text('warnings', (m.warningText || []).length ? m.warningText.join(' ') : 'No extra notes.');
      text('result', m.resultText || 'No recent update.');
      text('support-code', m.supportCode || '—');
      text('message', m.notice || '');
      size();
    }
    async function refresh(cached) {
      if (stopped || busy || changing || document.hidden) return;
      busy = true; buttons(); controller = new AbortController();
      var active = controller;
      var timeout = setTimeout(function () { active.abort(); }, 8000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/view'); url.search = cached === true ? '?cached=true' : '';
        var response = await fetch(url.href, { method: 'GET', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('unavailable');
        var next = await response.json(); if (!stopped) paint(next);
      } catch (error) {
        if (!stopped) {
          // A failed refresh invalidates the model this page was acting on: the machine it last showed may no longer be
          // connected, so at most it is labelled as last seen, and every control waits for Check again.
          var stale = latest && latest.lastDetected ? latest.lastDetected : latest && latest.target ? latest.target : null;
          latest = null; recoveryConsent = null; mustRefresh = true;
          document.getElementById('recovery-confirm').checked = false; document.getElementById('recovery-confirm').disabled = true;
          document.getElementById('recovery-panel').hidden = true;
          buttons();
          text('target-machine', stale ? 'Last detected DE1: ' + (stale.model ? stale.model + ' · ' : '') + stale.serial + ' is not verified now'
            : 'No current DE1 detected');
          text('value', '—'); text('read-time', 'Cannot read the machine'); text('message', 'Check the machine connection, then tap Check again.'); text('action-message', 'Tap Check again before changing a value.'); size();
        }
      } finally {
        clearTimeout(timeout); busy = false; controller = null;
        if (refreshAfterEdit) {
          refreshAfterEdit = false;
          await refresh();
        }
        if (!stopped) buttons();
      }
    }
    async function checkAgain() {
      if (stopped || changing || busy) return;
      clearDraft(); recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
      mustRefresh = false; text('action-message', '');
      if (latest && latest.canRetryRead) {
        var bound = { action: 'retry_read', context: latest.context, profileKey: latest.profile ? latest.profile.key : null };
        changing = true; buttons(); text('action-message', 'Reconnecting to the machine…');
        var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
        try {
          var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/recover'); url.search = '';
          var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
            body: JSON.stringify(bound) });
          var result = await response.json();
          if (!stopped) text('action-message', response.ok && result.saved === true && result.calibrationCommandSent === false
            ? 'Connection restored. No calibration change was sent.' : 'Review the connection or current value below before continuing.');
        } catch (error) {
          if (!stopped) { mustRefresh = true; text('action-message', 'Connection retry was not confirmed. Tap Check again to refresh.'); }
        } finally { clearTimeout(timeout); changing = false; if (!stopped) buttons(); }
      }
      await refresh();
    }
    async function resolveIdentity(action) {
      if (stopped || changing || busy || mustRefresh || !latest || !latest.identity || !latest.identity.available) return;
      var identity = latest.identity, value = identity.value;
      if (typeof identity.source !== 'string' || typeof value !== 'number') return;
      changing = true; buttons(); text('action-message', 'Saving your choice…'); size();
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/mode'); url.search = '';
        var body = { binding: true, mode: action === 'bind_manual' ? 'manual' : 'auto', source: identity.source,
          context: identity.context, profileKey: identity.profileKey, profileHash: identity.profileHash };
        if (action === 'bind_manual') body.value = value;
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify(body) });
        var result = await response.json();
        if (!response.ok || result.saved !== true || result.resolved !== true || result.calibrationCommandSent !== false) throw new Error('identity_not_confirmed');
        if (!stopped) {
          clearDraft(); changing = false;
          text('action-message', result.mode === 'manual'
            ? 'Kept ' + multiplier(result.value) + ' in Manual for ' + result.profile + '. No calibration change was sent.'
            : 'Automatic selected for ' + result.profile + '. No calibration change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; text('action-message', 'Your choice was not confirmed. If calibration is paused, restart Decaid so the plugin re-reads the saved state; no calibration command was sent.'); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    async function changeMode(mode) {
      if (stopped || editor || changing || busy || mustRefresh || !latest || !latest.canSetMode) return;
      var value;
      if (mode === 'manual') {
        var raw = input.value.trim();
        value = Number(raw.replace(',', '.'));
        if (!/^(?:\d+(?:[.,]\d{1,3})?|[.,]\d{1,3})$/.test(raw) || !isFinite(value) || value < 0.35 || value > 2) {
          text('action-message', 'Enter a value from 0.350 to 2.000, with no more than three decimal places.'); size(); return;
        }
      }
      var bound = edit || { profileKey: latest.profile.key, context: latest.context };
      changing = true; buttons(); text('action-message', 'Saving your choice…'); size();
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      var failureText = 'The change could not be confirmed. Tap Check again and review any pause message before retrying.';
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/mode'); url.search = '';
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify({ mode: mode, value: value, profileKey: bound.profileKey, context: bound.context }) });
        if (response.status === 409) failureText = 'This page is out of date or the machine is busy. Tap Check again.';
        var result = await response.json();
        if (!response.ok || result.saved !== true || typeof result.profile !== 'string') throw new Error('change_not_confirmed');
        if (!stopped) {
          clearDraft(); changing = false;
          document.getElementById('manual-value').blur(); document.getElementById('card').scrollTop = 0;
          text('action-message', result.waiting ? 'Saved for ' + result.profile + '. Not applied to the machine yet.'
            : mode === 'manual' ? 'Manual ×' + value.toFixed(3) + ' saved for ' + result.profile + '.'
            : 'Automatic selected for ' + result.profile + '. ' +
              (typeof result.value === 'number' ? 'It starts from ' + multiplier(result.value) : 'It starts from the current machine value') +
              '; no change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; text('action-message', failureText); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    async function recoverCurrent() {
      if (stopped || changing || busy || mustRefresh || !recoveryConsent || !latest || !latest.recovery || !latest.recovery.available) return;
      var bound = recoveryConsent; changing = true; buttons(); text('action-message', 'Saving the checked value…');
      var command = new AbortController(), timeout = setTimeout(function () { command.abort(); }, 30000);
      try {
        var url = new URL(window.location.href); url.pathname = url.pathname.replace(/\/ui\/?$/, '/recover'); url.search = '';
        var body = { context: bound.context, profileKey: bound.profileKey, value: bound.value, action: bound.action || 'reload_current' };
        if (body.action === 'accept_current') body.confirmCurrent = true; else body.confirmSettled = true;
        var response = await fetch(url.href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: command.signal,
          body: JSON.stringify(body) });
        var result = await response.json();
        if (!response.ok || result.saved !== true || result.calibrationCommandSent !== false) throw new Error('recovery_not_confirmed');
        if (!stopped) {
          clearDraft(); recoveryConsent = null; changing = false;
          document.getElementById('recovery-confirm').checked = false;
          text('action-message', 'Kept ' + multiplier(result.value) + ' in ' + (result.mode === 'manual' ? 'Manual' : 'Automatic') +
            ' for ' + result.profile + '. No new calibration change was sent.');
          await refresh();
        }
      } catch (error) {
        if (!stopped) { mustRefresh = true; recoveryConsent = null; document.getElementById('recovery-confirm').checked = false;
          text('action-message', 'Recovery was not confirmed. Tap Check again; do not repeat it blindly.'); }
      } finally { clearTimeout(timeout); changing = false; if (!stopped) { buttons(); size(); } }
    }
    function cleanup() { if (stopped) return; stopped = true; clearInterval(interval); if (controller) controller.abort(); window.removeEventListener('resize', size); document.removeEventListener('visibilitychange', visible); document.getElementById('fit-details').removeEventListener('toggle', size); }
    function visible() { if (!document.hidden) refresh(); }
    function clearDraft() {
      dirty = false;
      edit = null;
      text('graph-warning', '');
    }
    function markDraft() {
      if (!dirty && latest && latest.profile) edit = { profileKey: latest.profile.key, context: latest.context, machine: detectedKey(latest) };
      dirty = true;
      if (!mustRefresh) text('action-message', '');
      buttons();
      size();
    }
    automatic.addEventListener('change', markDraft);
    manual.addEventListener('change', markDraft);
    input.addEventListener('input', function () {
      text('graph-warning', '');
      markDraft();
      if (edit) delete edit.graphValue;
    });
    document.getElementById('override-form').addEventListener('submit', function (event) {
      event.preventDefault();
      return changeMode(manual.checked ? 'manual' : 'auto');
    });
    fromShot.addEventListener('click', function () {
      if (stopped || editor || fromShot.disabled || !manual.checked) return;
      var reviewed = latest;
      markDraft();
      editor = document.createElement('div');
      if (!dark) editor.className = 'light';
      var root = editor.attachShadow({ mode: 'open' });
      root.append(document.getElementById('graph-template').content.cloneNode(true));
      card.hidden = true;
      document.body.append(editor);
      size();
      openEditor(root, reviewed, async function (result) {
        editor.remove();
        editor = null;
        card.hidden = false;
        if (stopped) return;
        if (result && !mustRefresh && latest && latest.canSetMode && reviewed.value === latest.value) {
          edit.graphValue = reviewed.value;
          input.value = result.value.toFixed(3);
          text('graph-warning', result.warning);
        } else if (result) {
          mustRefresh = true;
          text('action-message', 'Calibration changed or is unavailable. Tap Check again and review the shot.');
        }
        buttons();
        size();
        // A cached poll may still be in flight. Always read the current target before Apply.
        if (busy) refreshAfterEdit = true;
        else await refresh();
        if (!stopped && !editor) fromShot.focus();
      });
    });
    document.getElementById('recovery-confirm').addEventListener('change', function () {
      var r = latest && latest.recovery;
      recoveryConsent = document.getElementById('recovery-confirm').checked && r && r.available ? { context: r.context, profileKey: r.profileKey, value: r.value, action: r.action } : null;
      buttons();
    });
    document.getElementById('recover').addEventListener('click', recoverCurrent);
    document.getElementById('identity-manual').addEventListener('click', function () { return resolveIdentity('bind_manual'); });
    document.getElementById('identity-auto').addEventListener('click', function () { return resolveIdentity('bind_auto'); });
    document.getElementById('refresh').addEventListener('click', checkAgain);
    document.getElementById('close').addEventListener('click', function () {
      cleanup();
      if (window.parent !== window) post({ type: 'streamline:close' });
      else if (returnTo) window.location.assign(returnTo);
      else window.history.back();
    });
    document.getElementById('fit-details').addEventListener('toggle', size);
    window.addEventListener('resize', size); window.addEventListener('pagehide', cleanup, { once: true });
    document.addEventListener('visibilitychange', visible);
    post({ type: 'streamline:ready' }); paint(initial); refresh(); interval = setInterval(function () { return refresh(true); }, 5000);
  }
  return {
    observe: observe, changed: changed, model: model,
    stop: function () { closed = true; revision++; },
    handle: function (request) {
      if (['skin', 'ui', 'view'].indexOf(request.endpoint) < 0) return null;
      if (request.method && request.method !== 'GET') return json(request, 405, { error: 'read_only' });
      if (request.endpoint === 'skin') return json(request, 200, skin());
      if (request.endpoint === 'ui') return page(request);
      if (request.query && request.query.cached === 'true') return json(request, 200, model());
      return refresh().then(function (m) { return json(request, 200, m); });
    }
  };
}
