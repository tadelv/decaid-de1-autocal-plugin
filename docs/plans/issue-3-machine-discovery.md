# #3 — automatic DE1 discovery, settings copy and target binding

**Implementation rationale for the approved lane.** This document replaces the earlier
draft that asked for first-use and different-machine confirmation. The operator
explicitly reversed that policy: discovery and switching are automatic, with no
machine-confirmation prompt, no persisted consent record and no hidden serial pin.
It is a source-grounded plan for the implementation in this branch — not a release,
hardware or tracker authorization, and not a claim of atomic host safety.

## 1. Accepted scope

- Remove the editable serial setting, the obsolete temporary-plugin warning and every
  active instruction that asks the operator to type a serial number.
- Detect the currently connected, supported traditional DE1 automatically and show its
  model and serial read-only.
- Bind calibration writes to that detected machine instead of a typed value, while
  keeping the existing per-DE1 ledger, estimator, Manual/Auto choices, storage
  acknowledgement, stale-context, outside-edit and unresolved-intent guards.
- **Superseded:** the issue's 2026-11-27 confirmation text (first-use prompt,
  A → B prompt, persisted approval, "a further switch cannot bypass confirmation") does
  not apply. Discovery and switching need no operator confirmation. The separate
  uncertain-write recovery confirmation in the recovery panel is unchanged and is not
  a discovery prompt.
- Non-goals, verbatim from the issue: stronger profile/hash/lineage matching (#1),
  estimator changes, firmware changes and the documented host queued-write race. Fresh
  identity checks stay best-effort until the host provides execution-time guards; this
  change does not claim atomic safety.

## 2. Host contract used (current public host, `09c0df69`)

| Observation | Endpoint | Fields the plugin relies on | Limit |
| --- | --- | --- | --- |
| Selected machine identity | `GET /api/v1/machine/info` | `model`, `serialNumber` (both strings) | Cached/effective identity; it is **not** a fresh serial read and it proves nothing about transport liveness on its own. |
| Machine inventory and connection state | `GET /api/v1/devices` | `id`, `type`, `state`, `available` | An inventory entry is not binding authority, and `id` is a transport/remembered identifier, never the machine serial. |

There is no readiness flag, connection epoch or execution-time target predicate in the
current contract. The implementation therefore correlates what exists and stays
explicitly best effort:

1. `GET /devices`: require **one unambiguous** machine entry with `state: 'connected'`
   and `available: true`. No such entry means no current machine; more than one means
   an ambiguous target; any machine entry that is `connecting`/`disconnecting` means the
   connection state is uncertain; a malformed entry means the inventory is invalid.
2. `GET /machine/info`: identity comes from this selected info only — never from the
   inventory `name`, a shot record, saved state or a settings value. `model` and
   `serialNumber` must be non-empty strings, the serial must not be `0`, and the model
   must be in the existing traditional-DE1 allowlist.
3. `GET /workflow`, `GET /machine/state`, `GET /machine/calibration`.
4. `GET /machine/info` again and `GET /devices` again: the identity and the selected
   inventory `id` must be unchanged, otherwise the snapshot is discarded as
   `machine_changed`.

That bracket is the whole freshness argument. It cannot prove that the radio link is
alive between two reads, cannot see a switch that the host has not yet reported, and
cannot cancel a command already queued. The plugin never claims otherwise, and the
documented `queuedWriteProtection: 'best_effort_only'` status is unchanged.

## 3. Target binding and automatic switching

- The plugin target is the identity triple that the bracketed snapshot produced:
  `{ model, serial }`. The inventory `id` is only a correlation token for the bracket;
  the serial is never assumed to equal it, and the inventory name is never used as
  identity.
- **Startup:** with master enable on, the first consistent snapshot *is* the target. A
  machine with no saved record gets its own live baseline, its own history fence and
  **no** calibration command. Deprecated `ExpectedSerial` values are not read, cannot
  block discovery and cannot authorize a target.
- **Switch (A → B, including the same model with a different serial, and the same serial
  with a newly reported model):** the observed identity is adopted without asking. The
  switch immediately increments the controller generation, drops the in-flight
  authorization slot, cancels a pending review object and clears `ready`; stale
  deferred work therefore cannot dispatch at B. When the controller is not paused it
  re-arms for B through the normal serialized chain, so B gets its own record, its own
  baseline, its own history fence and zero discovery commands.
- **Retained unresolved intent:** `db.pending` is never cleared, moved, marked verified
  or resent by a switch, and the plugin does not auto-clear a pause. A paused controller
  keeps its hold (including its skipped-shot accounting) until the operator uses the
  existing **Check again** path, which acknowledges the pause-ending snapshot. Recovery
  still matches the intent's own `serial`/`model`, so an old intent can only be reviewed
  on its own machine.
- **Reconnect to the same identity:** no prompt and no reset; the ordinary guards are
  re-evaluated on the next snapshot.
- **Lifecycle triggers (follow-up):** observing a new target cannot depend on the next
  write. A routine host `stateUpdate` with no authorization waiting, and the panel's own
  read-only correlation from its bracketed reading (`view`), both ask the controller to
  observe again. They share a two-second cooldown keyed on the last snapshot start, an
  in-flight guard prevents overlap, and the observation runs on the same serialized
  chain as every write, so it cannot interleave with a staged intent or its
  acknowledgement. An idle A → B with an unchanged profile is therefore adopted without
  a mode action, and a panel poll that agrees with the bound target costs no controller
  read. A switch observed this way still increments the generation, so an older panel
  draft or deferred authorization is bound to a dead context.
- **Observed loss of the current machine (follow-up):** a routine observation that fails
  its inventory/identity checks clears `ready`, drops the in-flight authorization, moves
  the generation and clears the bound target before entering the existing hold. The last
  bound machine is never reported as the current target afterwards, and nothing resumes
  implicitly; the existing **Check again** (`retry_read`) path owns the hold exactly as
  it owns a failed startup read. A retained unresolved intent is untouched by this path
  because the observation never runs while the controller is paused.
- **Wrong-machine shots:** a stored shot is still accepted only when its recorded
  provenance, serial and model equal the current target, so old shots are rejected and
  never rebind the target.

## 4. Failure reasons and status

| Situation | Hold reason | Result |
| --- | --- | --- |
| No connected machine entry | `no_current_machine` | Inactive, actionable status, zero POSTs. |
| More than one connected machine | `ambiguous_current_machine` | Inactive, no target chosen. |
| `connecting`/`disconnecting` present | `machine_connection_uncertain` | Inactive. |
| Malformed inventory | `machine_inventory_invalid` | Inactive. |
| Inventory read returned no list | `machine_inventory_unavailable` | Inactive. |
| Missing/blank/non-string/`0` serial or model | `invalid_machine_identity` | Inactive; history and settings are never a fallback. |
| Model outside the allowlist | `unsupported_machine` | Inactive. |
| Identity or inventory id changed inside one snapshot | `machine_changed` | Snapshot discarded; no write. |

All of these are retryable with the existing **Check again** (`recover` →
`retry_read`) path, which sends no calibration command. `status` exposes the detected
target (`target: { model, serial }`) instead of the removed `expectedSerial`, plus the
usual `calibrationWritesAllowed`, `held`, `pending`, `unresolvedIntent` and `machines`
fields.

## 5. UI and settings

- Manifest: one human-readable master setting, `Enable flow calibration`, default off,
  description without the temporary/second-plugin warning. No `ExpectedSerial` entry.
- The panel shows **Detected DE1: {model} · {serial}** read-only, or
  **No current DE1 detected**. Identity comes from the panel's own bracketed
  info/inventory/calibration/info/inventory read and is validated the same way as the
  controller's: the selected info is cached/effective, so the inventory entry is required
  before the reading counts as current, and the closing inventory read must still report
  the same single connected, available `id`. A machine that disconnects, becomes
  ambiguous, or is served under another inventory `id` while that bracket is open
  discards the reading before it is displayed or reported as current. The controller's
  last bound target is never used as the detected machine; when no fresh reading is
  current it is labelled **Last detected DE1** in the helper text instead.
- An observed identity change invalidates the cached reading and the draft: the cached
  value and error are replaced, and the served context changes once the controller
  observes the same switch, so the page requires **Check again** before saving. A → B → A
  still lands in a new context, so returning to the original machine cannot revive the
  old draft. The panel's report is read-only correlation: it may tell the controller which
  machine its reading saw, or that its read failed, and the controller then observes for
  itself; the panel never binds, values or authorizes anything. There is no consent or
  confirmation control for discovery.
- Help, notice and pause copy replaces every serial-entry instruction with
  detected/unknown-machine guidance. README and `docs/UI.md` are updated to match.

## 6. Preserved behavior

Master opt-in/default off, plugin ID, version and dependencies; the traditional model
allowlist; bounds 0.350–2.000, 0.001 grid and 0.010 deadband; estimator; per-DE1
`calibration-v2` records, Manual/recalled/verified values and history fences; storage
acknowledgement, stale-context and external-edit protection; and every merged PR #9
recovery, prepared-audit, skipped-shot and unresolved-intent regression. Guards are not
weakened to make new tests pass; only typed-pin setup expectations that the approved
change removes are updated.

## 7. Verification plan

Simulated tests only; no device, firmware or hardware claim.

- `test/plugin.test.js`: absent/failed/invalid/zero/unsupported identity, absent,
  ambiguous, uncertain and malformed inventory, no typed serial needed, deprecated
  `ExpectedSerial` ignored, automatic A → B re-binding with B's own baseline and zero
  POSTs, generation/authorization invalidation across a switch (including while a
  storage acknowledgement is held), retained intent across a switch, wrong-machine shots,
  and the existing estimator/Manual/Auto/persistence/bounds/external-edit suites.
- `test/manifest.test.js`: one setting, default off, no serial entry, no obsolete warning.
- `test/calibration-ui.test.js`: read-only detected target, unknown-machine help copy,
  switch invalidation of a draft/cache, no discovery consent control, inventory evidence
  required before a cached identity/value is current, **Last detected DE1** labelling, the
  read-only report to the controller, and an A → B → A draft that stays invalidated; plus
  a closing inventory read that rejects a mid-read disconnection, ambiguity or transport
  replacement, invalidation of the cached machine and value after a controller
  `read_failed:/devices`, and a failed browser refresh that never keeps the old machine
  labelled as detected or saves its draft.
- `test/plugin.test.js` (follow-up): idle A → B with an unchanged profile is observed,
  bound and then learns from B's shot; an event burst observes once and never overlaps;
  a panel read of B makes the controller bind B; repeated A → B → C → A switches each move
  the context; an observed disconnection clears readiness and the bound target and only
  Check again re-detects; a controller inventory GET failure clears the served target and
  the panel's cached value in `skin`/`view`; the same serial reporting another model moves
  the context.
- `test/recovery-flow.test.js` and `test/auto-mode-flow.test.js`: the same recovery and
  Automatic-start guarantees against the new `/devices` correlation.
- Red first for the new behavior, then green; `npm run build` refreshes the installable
  bundle before the final `npm run check` / `npm test` gates.

## 8. Residual risk and limits

- A switch that the host has not reported, or that happens between the plugin's bracket
  and the host's enqueue, cannot be prevented client-side. No host change is made here.
- Multiple connected machines, or an inventory that reports an unknown state, fail
  closed rather than guessing a target.
- Cached identity is not liveness: a repeated identical serial is not treated as proof
  that the link is alive. A routine observation is throttled to one per two seconds and
  still cannot see a switch the host has not reported, nor cancel a command already
  queued.
- The conditional proof helpers run the positive control under each broken fixture
  (`--mutation=<connection|switch|intent>` for the controller, `--mutation=<closing|cache>`
  for the panel) so a zero-command or unknown-machine counterexample is never an artefact
  of a harness that stopped working; a `MUTATION_NOT_REPRODUCED` line carries no
  counterexample marker, so a marker grep cannot accept it.
- Physical discovery, reconnect timing, real multi-device switching and the Android UI
  are not tested by this lane and are not claimed.
