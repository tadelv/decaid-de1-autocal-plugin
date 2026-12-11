const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { buildPlugin } = require('../tools/build-plugin');

// Combined integration regression: the actual host workflow observations supplied by the host lane (copied read-only
// into `.lane/host-workflow-oracle.json` of this integration worktree) are fed to the COMPILED combined plugin. The
// observations are public-safe: a workflow UUID, the demo profile content, the demo context/steam/hot-water/rinse
// settings and two host-computed content hashes. Those hashes are opaque host values here, never recomputed, and no
// host-version or hardware claim is made.
//
// The embedded copy below is the complete artifact, not a reconstruction; `HOST_ORACLE_PATH` is an optional seam that
// runs these same assertions against the supplied file itself (resolved from the working directory) and first proves
// the embedded copy is that file. Without the variable the test is self-contained, so `npm test` needs nothing from
// `.lane/`.
const EMBEDDED_ORACLE_JSON = String.raw`{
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
          "volume": 0.0,
          "seconds": 120.0,
          "weight": null,
          "temperature": 90.0,
          "sensor": "coffee",
          "pressure": 7.5,
          "limiter": null
        }
      ],
      "target_volume": null,
      "target_weight": null,
      "target_volume_count_start": 0,
      "tank_temperature": 0.0
    },
    "context": {
      "targetDoseWeight": 18.0,
      "targetYield": 36.0
    },
    "steamSettings": {
      "targetTemperature": 150,
      "duration": 50,
      "flow": 0.8,
      "stopAtTemperature": 0.0
    },
    "hotWaterData": {
      "targetTemperature": 75,
      "duration": 30,
      "volume": 50,
      "flow": 10.0
    },
    "rinseData": {
      "targetTemperature": 90,
      "duration": 10,
      "flow": 6.0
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
          "volume": 0.0,
          "seconds": 120.0,
          "weight": null,
          "temperature": 90.0,
          "sensor": "coffee",
          "pressure": 7.5,
          "limiter": null
        }
      ],
      "target_volume": null,
      "target_weight": null,
      "target_volume_count_start": 0,
      "tank_temperature": 0.0
    },
    "context": {
      "targetDoseWeight": 18.0,
      "targetYield": 36.0
    },
    "steamSettings": {
      "targetTemperature": 150,
      "duration": 50,
      "flow": 0.8,
      "stopAtTemperature": 0.0
    },
    "hotWaterData": {
      "targetTemperature": 75,
      "duration": 30,
      "volume": 50,
      "flow": 10.0
    },
    "rinseData": {
      "targetTemperature": 90,
      "duration": 10,
      "flow": 6.0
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
          "volume": 0.0,
          "seconds": 120.0,
          "weight": null,
          "temperature": 90.0,
          "sensor": "coffee",
          "pressure": 7.5,
          "limiter": null
        }
      ],
      "target_volume": null,
      "target_weight": 47.0,
      "target_volume_count_start": 0,
      "tank_temperature": 0.0
    },
    "context": {
      "targetDoseWeight": 18.0,
      "targetYield": 36.0
    },
    "steamSettings": {
      "targetTemperature": 150,
      "duration": 50,
      "flow": 0.8,
      "stopAtTemperature": 0.0
    },
    "hotWaterData": {
      "targetTemperature": 75,
      "duration": 30,
      "volume": 50,
      "flow": 10.0
    },
    "rinseData": {
      "targetTemperature": 90,
      "duration": 10,
      "flow": 6.0
    }
  },
  "pluginEvents": [
    {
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
    {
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
    {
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
    {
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
  ]
}`;

function suppliedOracle() {
  const path = process.env.HOST_ORACLE_PATH;
  return path ? JSON.parse(readFileSync(resolve(process.cwd(), path), 'utf8')) : null;
}
const SUPPLIED = suppliedOracle();
const OBSERVED = SUPPLIED || JSON.parse(EMBEDDED_ORACLE_JSON);
const initial = OBSERVED.initial, metadataOnly = OBSERVED.metadataOnly, unsavedContentEdit = OBSERVED.unsavedContentEdit;
const A = 'oracle-de1-a', B = 'oracle-de1-b';
// Two host-computed content hashes of the same demo workflow. The only difference between the content that produced them
// is `profile.target_weight` (null vs 47.0), which the host hashes and the automatic {title, version, steps} key ignores.
const HASH_NULL_TARGET = initial.profileHash;
const HASH_TARGET_WEIGHT_47 = unsavedContentEdit.profileHash;

test('the observations under test are the complete supplied host artifact', () => {
  if (SUPPLIED) assert.deepEqual(SUPPLIED, JSON.parse(EMBEDDED_ORACLE_JSON),
    'the embedded public-safe copy is the supplied host artifact, not a trimmed reconstruction');
  assert.deepEqual(Object.keys(OBSERVED), ['initial', 'metadataOnly', 'unsavedContentEdit', 'pluginEvents']);
  for (const name of ['initial', 'metadataOnly', 'unsavedContentEdit']) {
    const observation = OBSERVED[name];
    assert.equal(typeof observation.id, 'string', name + ' carries the host workflow UUID');
    for (const field of ['context', 'steamSettings', 'hotWaterData', 'rinseData']) {
      assert.ok(observation[field] && typeof observation[field] === 'object', name + ' carries the host ' + field);
    }
  }
  // The host delivered its own workflow events, and its initial workflow event twice.
  assert.equal(OBSERVED.pluginEvents.length, 4);
  assert.deepEqual(OBSERVED.pluginEvents[0], initial);
  assert.deepEqual(OBSERVED.pluginEvents[1], initial);
  assert.deepEqual(OBSERVED.pluginEvents[2], metadataOnly);
  assert.deepEqual(OBSERVED.pluginEvents[3], unsavedContentEdit);
  // A metadata-only (title/author/notes) edit keeps the host content hash; the unsaved `target_weight` edit changes it.
  assert.equal(metadataOnly.profileHash, HASH_NULL_TARGET);
  assert.notEqual(unsavedContentEdit.profileHash, HASH_NULL_TARGET);
  assert.equal(initial.profile.target_weight, null);
  assert.equal(unsavedContentEdit.profile.target_weight, 47.0);
  assert.equal(metadataOnly.profile.steps.length, unsavedContentEdit.profile.steps.length);
});

function harness() {
  const posts = [], writes = [], calls = [], served = [], events = [], logs = [];
  let plugin, stored = null, acknowledged = null, enabled = true;
  // The observation throttle reads Date.now(), so a controlled clock makes an idle A -> B switch deterministic.
  let now = Date.parse('2026-11-26T12:00:00.000Z');
  class Clock extends Date { constructor(...args) { if (args.length) super(...args); else super(now); } static now() { return now; } }
  const h = { current: 1.13, state: 'idle', workflow: initial, serial: A, shots: [], history: [],
    posts, writes, calls, served, events, logs, stored: () => structuredClone(stored), acked: () => structuredClone(acknowledged),
    tick(ms = 3000) { now += ms; },
    status: () => JSON.parse(plugin.__httpRequestHandler({ endpoint: 'status' }).body),
    async start(settings = { Enabled: true }) {
      enabled = settings.Enabled === true;
      plugin.onLoad(settings);
      await plugin.onEvent({ name: 'storageRead', payload: { key: 'calibration-v2', value: stored } });
    },
    async restart() { plugin.onUnload(); return h.start({ Enabled: enabled }); },
    // The host hands the plugin its own workflow event payload; the identity itself still comes from the plugin's REST
    // read, so both deliveries must carry the very same observation and the very same opaque hash.
    async emit(payload) {
      h.workflow = structuredClone(payload);
      events.push(structuredClone(payload));
      await plugin.onEvent({ name: 'workflowUpdated', payload: structuredClone(payload) });
    },
    async select(workflow) { await h.emit(workflow); },
    // A wake transition requests a fresh check; repeated idle telemetry does not.
    async observe() {
      h.tick();
      await plugin.onEvent({ name: 'stateUpdate', payload: { state: { state: 'sleeping' } } });
      await plugin.onEvent({ name: 'stateUpdate', payload: { state: { state: 'idle' } } });
    },
    async settle(ticks = 60) { for (let i = 0; i < ticks; i++) await new Promise(resolve => setImmediate(resolve)); },
  };
  const host = { log(message) { logs.push(String(message)); }, storage(command) {
    calls.push({ storage: command.type });
    if (command.type !== 'write') return;
    stored = structuredClone(command.data); writes.push(stored);
    const fire = () => { acknowledged = structuredClone(stored); plugin.onEvent({ name: 'storageWrite', payload: structuredClone(stored) }); };
    queueMicrotask(fire);
  } };
  plugin = vm.runInNewContext(buildPlugin().plugin + '\ncreatePlugin', {
    Date: Clock,
    setTimeout: (fn, delay) => setTimeout(fn, Math.min(delay, 5)), clearTimeout,
    fetch: async (url, init = {}) => {
      calls.push({ url, method: init.method });
      const u = new URL(url);
      let body;
      if (u.pathname === '/api/v1/machine/info') body = { model: 'DE1Pro', serialNumber: h.serial };
      else if (u.pathname === '/api/v1/devices') body = [{ name: 'DE1 machine', id: 'usb-' + h.serial, type: 'machine',
        state: 'connected', available: true }];
      else if (u.pathname === '/api/v1/workflow') { body = h.workflow; served.push(structuredClone(body)); }
      else if (u.pathname === '/api/v1/machine/state') body = { state: { state: h.state } };
      else if (u.pathname === '/api/v1/machine/calibration') {
        if (init.method === 'POST') {
          posts.push(JSON.parse(init.body));
          assert.ok(h.stored().pending, 'a durably acknowledged intent precedes every calibration command');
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

test('the host observation is adopted read-only: Manual for that exact content, no calibration command', async () => {
  const h = harness();
  try {
    await h.start();
    const s = h.status();
    assert.equal(s.ready, true); assert.equal(s.held, null);
    assert.deepEqual(s.target, { model: 'DE1Pro', serial: A }, 'the connected DE1 is discovered, never typed');
    assert.equal(s.profile.hash, HASH_NULL_TARGET, 'the host hash is used as the opaque identity it reports');
    assert.match(s.profile.hash, /^profile:[0-9a-f]{20}$/, 'the supplied host hash is not recomputed here');
    assert.equal(s.profile.mode, 'auto', 'a version with no Manual choice on this machine is Automatic');
    assert.equal(h.posts.length, 0, 'discovery and adoption never send a calibration command');
    assert.equal(h.stored().machines['s:' + A].expected, 1.13, 'the live value is the starting point');
    // The plugin is fed the whole observation, not a reconstruction: the host's context and steam/hot-water/rinse
    // settings travel with every read exactly as the host reported them.
    assert.deepEqual(h.served[0], initial, 'the complete supplied observation is what the host serves');
  } finally { h.plugin.onUnload(); }
});

test('a Manual choice survives the host metadata-only rename, because the host hash did not change', async () => {
  const h = harness();
  try {
    await h.start();
    await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { mode: 'manual', value: 2, profileKey: h.status().profile.key, context: h.status().context } });
    assert.equal(h.posts.length, 1, 'the explicit Manual choice applies its own value once');
    assert.equal(h.current, 2);
    const posted = h.posts.length, writes = h.writes.length;
    // The observed unsaved rename: same content hash, different title/author/notes.
    await h.select(metadataOnly);
    await h.settle();
    const s = h.status();
    assert.equal(s.held, null);
    assert.equal(s.profile.hash, HASH_NULL_TARGET, 'the metadata edit keeps the reported content hash');
    assert.equal(s.profile.mode, 'manual', 'Manual ownership is the exact content version, not the title');
    assert.equal(s.profile.manualValue, 2);
    assert.equal(s.profile.awaitingApply, false);
    assert.equal(h.stored().machines['s:' + A].bindings[HASH_NULL_TARGET].value, 2);
    assert.equal(h.posts.length, posted, 'the renamed version already matches its own Manual value, so nothing is sent');
    assert.equal(h.writes.length, writes, 'a settled rename needs no further storage write');
  } finally { h.plugin.onUnload(); }
});

test('the observed target_weight edit is a new host hash that runs Automatic with no calibration command', async () => {
  const h = harness();
  try {
    await h.start();
    await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { mode: 'manual', value: 2, profileKey: h.status().profile.key, context: h.status().context } });
    assert.equal(h.current, 2);
    const posted = h.posts.length, baseline = h.stored().machines['s:' + A].baseline;
    assert.equal(baseline, 1.13, 'the machine baseline is the first adopted value, not the Manual choice');
    // The host reported the metadata rename before the content edit, so the edit arrives under the same automatic
    // {title, version, steps} key as that rename: only the host content hash differs.
    await h.select(metadataOnly);
    await h.settle();
    const renamedKey = h.status().profile.key;
    assert.equal(h.status().profile.mode, 'manual', 'the rename keeps the same-hash Manual choice');
    assert.equal(h.posts.length, posted);
    // The actual unsaved target_weight edit the host reported: a new host content hash under exactly that content.
    await h.select(unsavedContentEdit);
    await h.settle();
    const s = h.status();
    assert.equal(s.held, null, 'an unseen content hash is Automatic by default, not a pause');
    assert.equal(s.profile.hash, HASH_TARGET_WEIGHT_47);
    assert.equal(s.profile.key, renamedKey, 'the target-only edit leaves the automatic grouping key unchanged');
    assert.equal(s.profile.mode, 'auto', 'the edited content version never inherits the Manual value');
    assert.equal(s.profile.manualValue, null);
    assert.equal(h.posts.length, posted, 'the content edit sends no calibration command of its own');
    const record = h.stored().machines['s:' + A];
    assert.equal(record.bindings[HASH_NULL_TARGET].value, 2, 'the original content version keeps its Manual value');
    assert.equal(record.bindings[HASH_TARGET_WEIGHT_47], undefined);
    assert.equal(record.identityResolved[HASH_TARGET_WEIGHT_47].mode, 'auto');
    // Automatic adopts the value the machine reads now for this version's own {title, version, steps} key: it never
    // recalls the machine baseline or another content version's target, and it sends nothing.
    assert.equal(record.programs[s.profile.key].target, 2);
    assert.equal(record.programs[s.profile.key].applied, 2);
    assert.notEqual(record.programs[s.profile.key].target, record.baseline, 'the baseline is never the starting value');
    // Returning to the original content restores its Manual choice without a new command: the machine already reads it.
    await h.select(initial);
    await h.settle();
    assert.equal(h.status().profile.mode, 'manual'); assert.equal(h.status().profile.manualValue, 2);
    assert.equal(h.status().profile.hash, HASH_NULL_TARGET);
    assert.equal(h.posts.length, posted);
  } finally { h.plugin.onUnload(); }
});

test('the supplied event stream keeps the Automatic grouping key across the rename and changes only the hash for the target edit', async () => {
  const h = harness();
  try {
    await h.start();
    const [first, duplicate, renamed, targeted] = OBSERVED.pluginEvents;
    // The host sent its initial workflow event twice; the repeat is idempotent and resends nothing.
    await h.emit(first); await h.settle();
    const initialKey = h.status().profile.key;
    assert.equal(h.status().profile.hash, HASH_NULL_TARGET);
    await h.emit(duplicate); await h.settle();
    assert.equal(h.status().profile.key, initialKey, 'a repeated host event changes no identity');
    assert.equal(h.posts.length, 0, 'profile identity observations never send a calibration command on their own');
    // The metadata-only rename keeps the host content hash but not the {title, version, steps} Automatic key, so the
    // new key has no automatic record: Automatic adopts the value the machine reads now and sends nothing.
    await h.emit(renamed); await h.settle();
    const renamedKey = h.status().profile.key;
    assert.equal(h.status().profile.hash, HASH_NULL_TARGET, 'the rename keeps the reported content hash');
    assert.notEqual(renamedKey, initialKey, 'the rename changes the automatic grouping key');
    assert.equal(h.posts.length, 0, 'a same-hash Automatic rename never sends a command');
    const afterRename = h.stored().machines['s:' + A];
    assert.deepEqual(afterRename.programs[renamedKey], { target: 1.13, applied: 1.13 }, 'the new key starts from the live value');
    assert.ok(h.logs.some(line => line.includes('auto_adopted_current')), 'the live-value adoption actually ran');
    // The target-only edit differs from the metadata observation by `profile.target_weight` alone: same automatic
    // grouping key, new host content hash.
    await h.emit(targeted); await h.settle();
    const s = h.status();
    assert.equal(s.profile.key, renamedKey, 'a target-only edit leaves the automatic grouping key unchanged');
    assert.equal(s.profile.hash, HASH_TARGET_WEIGHT_47, 'only the host content hash changed');
    assert.equal(s.profile.mode, 'auto');
    assert.equal(s.held, null);
    assert.equal(h.posts.length, 0, 'the target edit sends no command of its own');
    const record = h.stored().machines['s:' + A];
    assert.deepEqual(record.programs[renamedKey], { target: 1.13, applied: 1.13 }, 'the edited version starts from the live value');
    assert.equal(record.bindings[HASH_TARGET_WEIGHT_47], undefined);
    assert.equal(record.identityResolved[HASH_TARGET_WEIGHT_47].mode, 'auto');
    assert.equal(record.bindings[HASH_NULL_TARGET], undefined, 'nothing inherited Manual ownership from the rename');
  } finally { h.plugin.onUnload(); }

  // With the operator's explicit Automatic start at a value the machine reads then (2, after a real Manual application),
  // the same hash rename must adopt that live value -- never the 1.13 machine baseline -- and still send nothing.
  const live = harness();
  try {
    await live.start();
    const [, , renamed, targeted] = OBSERVED.pluginEvents;
    await live.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { mode: 'manual', value: 2, profileKey: live.status().profile.key, context: live.status().context } });
    assert.equal(live.posts.length, 1, 'the explicit Manual choice applies its own value once');
    await live.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { mode: 'auto', profileKey: live.status().profile.key, context: live.status().context } });
    assert.equal(live.status().profile.mode, 'auto');
    assert.equal(live.status().profile.manualValue, null);
    const posted = live.posts.length, baseline = live.stored().machines['s:' + A].baseline;
    assert.equal(posted, 1, 'an explicit Automatic start reads the live value instead of sending one');
    assert.equal(baseline, 1.13, 'the machine baseline is the first adopted value, not the later choice');
    await live.emit(renamed); await live.settle();
    const renamedKey = live.status().profile.key;
    assert.equal(live.status().profile.hash, HASH_NULL_TARGET);
    assert.equal(live.status().profile.mode, 'auto', 'a rename never inherits Manual ownership');
    assert.equal(live.posts.length, posted, 'a same-hash Automatic rename never sends the baseline');
    const adopted = live.stored().machines['s:' + A];
    assert.deepEqual(adopted.programs[renamedKey], { target: 2, applied: 2 }, 'the rename adopts the value read now');
    assert.equal(adopted.baseline, 1.13);
    assert.notEqual(adopted.programs[renamedKey].target, adopted.baseline, 'the baseline is never the starting value');
    await live.emit(targeted); await live.settle();
    assert.equal(live.status().profile.key, renamedKey, 'the target edit keeps that grouping key');
    assert.equal(live.status().profile.hash, HASH_TARGET_WEIGHT_47);
    assert.equal(live.posts.length, posted, 'the target edit sends no command either');
    assert.deepEqual(live.stored().machines['s:' + A].programs[renamedKey], { target: 2, applied: 2 });
    assert.equal(live.stored().machines['s:' + A].baseline, 1.13, 'no baseline was ever commanded');
  } finally { live.plugin.onUnload(); }
});

test('the same host hash on another DE1 is Automatic there, and returning to the first restores its Manual value', async () => {
  const h = harness();
  try {
    await h.start();
    await h.plugin.__httpRequestHandler({ endpoint: 'mode', method: 'POST',
      body: { mode: 'manual', value: 2, profileKey: h.status().profile.key, context: h.status().context } });
    assert.equal(h.posts.length, 1);
    const posted = h.posts.length;
    h.serial = B; h.current = 1.2;                      // a second DE1 running the very same host content
    await h.select(initial);
    await h.observe(); await h.settle();
    let s = h.status();
    assert.deepEqual(s.target, { model: 'DE1Pro', serial: B });
    assert.equal(s.held, null); assert.equal(s.profile.mode, 'auto', 'another machine never shares this Manual value');
    assert.equal(s.profile.manualValue, null);
    assert.equal(h.posts.length, posted, 'the second machine receives no inherited Manual command');
    const second = h.stored().machines['s:' + B];
    assert.equal(second.bindings[HASH_NULL_TARGET], undefined);
    assert.equal(second.expected, 1.2);
    assert.equal(h.stored().machines['s:' + A].bindings[HASH_NULL_TARGET].value, 2, "the first machine's choice is untouched");
    h.serial = A; h.current = 2;                        // back to the first DE1, which already reads its Manual value
    await h.select(initial);
    await h.observe(); await h.settle();
    s = h.status();
    assert.deepEqual(s.target, { model: 'DE1Pro', serial: A });
    assert.equal(s.profile.mode, 'manual'); assert.equal(s.profile.manualValue, 2);
    assert.equal(h.posts.length, posted, 'returning to the first machine applies nothing new');
  } finally { h.plugin.onUnload(); }
});

test('every supplied host event replays without a command, and a master-off plugin never writes or sends', async () => {
  const h = harness();
  try {
    await h.start();
    for (const event of OBSERVED.pluginEvents) {
      await h.emit(event); await h.settle();
      // The identity the plugin reports comes from its REST read of the workflow; agreement with the event payload the
      // host also delivered proves both carry the same opaque host hash, unchanged.
      assert.equal(h.status().profile.hash, event.profileHash, 'the REST body and the event payload report the same host hash');
      assert.equal(h.served[h.served.length - 1].profileHash, event.profileHash);
      assert.equal(h.events[h.events.length - 1].profileHash, event.profileHash);
    }
    assert.equal(h.events.length, OBSERVED.pluginEvents.length, 'every supplied event, the repeated initial included, was delivered');
    assert.deepEqual(h.events[OBSERVED.pluginEvents.length - 1], unsavedContentEdit, 'the last event is the supplied observation verbatim');
    assert.equal(h.posts.length, 0, 'profile identity observations never send a calibration command on their own');
    assert.equal(h.status().held, null);
    h.plugin.onUnload();
    const off = harness();
    try {
      await off.start({ Enabled: false });
      for (const event of OBSERVED.pluginEvents) await off.emit(event);
      await off.settle();
      assert.equal(off.writes.length, 0, 'the master switch off means zero storage mutations');
      assert.equal(off.posts.length, 0);
      assert.equal(off.status().ready, false);
    } finally { off.plugin.onUnload(); }
  } finally { h.plugin.onUnload(); }
});
