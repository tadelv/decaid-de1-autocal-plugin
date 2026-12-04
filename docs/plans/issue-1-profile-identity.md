# #1 — Per-DE1 Manual ownership by host profile content hash (accepted)

**Status: accepted implementation plan.** The operator approved exact-content Manual ownership per
machine, a small read-only Decaid workflow-hash addition and explicit legacy rebinding, and then
resolved the previously pending unknown-content checkpoint. This document replaces the earlier draft
proposal (title-and-lineage research, option ranking, unanswered Q1–Q3, "decision: hold") and the
interim content-hold policy. No runtime behavior here is conditional on those drafts.

Scope of this change: plugin `src/plugin.js` / `src/ui.js` and their focused tests, generated bundle,
README/UI docs. The host lane adds the API field separately; nothing here claims a released Decaid
version, publication or hardware validation.

## Operator policy (current authority)

The operator answered the pending unknown-content checkpoint with:

> "Auto should be the default when an unseen profile hash is encountered, provided auto-cal is
> enabled in plugin settings."

and specified the resulting model: a straight per-machine exact-hash mode lookup — known active
Manual remains for the exact hash; an unseen or new hash is Automatic without a mode confirmation or
hold because another hash has Manual; a content edit changing the hash becomes Automatic while the
old hash keeps its Manual value; returning to the old hash restores Manual; a metadata rename keeps
the same hash and stays Manual. There is **no** lineage, title-owner or machine-wide blocker. The
master switch still prevents all writes; missing/invalid hash, stale context, storage, pending-intent
and safety guards still fail closed; discovering or migrating identity never sends a calibration
command; the existing Automatic-start/new-shot guards and the original PR9 recovery consent are
retained. Legacy title data stays stored for an optional explicit safe rebinding: its mere presence
must not block Automatic for unrelated or new hashes. Storage-only choices stay staged until the
separate explicit Manual action.

This resolves the checkpoint recorded in `.lane/implementation-pending-policy.md`. The interim
`manual_ownership_unresolved` / `legacy_manual_binding_required` content holds are removed, not
merely disabled.

## Contract used by the plugin

The host reports one additive top-level field on the current workflow JSON:

```
{
  "id": "...",
  "profile": { ...embedded Profile... },
  "profileHash": "profile:<20 lowercase hex>",
  ...
}
```

`profileHash` is the existing Decaid `ProfileHash.calculateProfileHash` result for that workflow's
actual embedded profile (the same `profile:` form already used as record id). It covers version,
beverage type, steps, tank/step temperature and profile-level weight/volume/count-start targets.
Title, author and notes are metadata and do not change it. The plugin never computes or trusts a
second hash: it accepts only the host field, validates the exact shape and fails closed otherwise.
REST `/workflow` and the `workflowUpdated` observation carry the same value. Shot history may
predate the field; old shots are never rewritten and are not attributed by title.

## Ownership model

- Manual ownership is per DE1 (`machines['s:'+serial]`) and per exact `profileHash`. Equal content on
  one machine shares the value; another machine never does.
- Mode lookup is exact: `bindings[hash]` present means Manual for that content version; otherwise the
  version is Automatic. No title, parent, workflow-UUID or candidate inference is applied.
- Rename or title/author/notes-only edit keeps the same hash, therefore keeps Manual.
- A content edit (steps, version, temperatures, profile targets, or an equal-title different-content
  profile) is a different hash. It is Automatic by default and never inherits a value. The previous
  value stays stored and Manual for its own version; returning to that version restores it.
- The first sight of a content version on a machine is adopted from the current machine multiplier:
  the plugin records the Automatic starting point, expected value and automatic record without a
  calibration command and without recalling another version's target or baseline. That live starting
  record is always persisted for an unseen Automatic version, including when no record exists under
  its `{title, version, steps}` key at all. New shots then teach it. An explicit Automatic choice
  uses the same starting rule and fences earlier shots. A first sight that happens across a restart
  is no exception: an automatic record left under the same `{title, version, steps}` key by the
  version this one was edited from is replaced by this version's own starting point, never recalled
  for content the machine never started. Without that persisted start, returning to a first-seen
  version would recall the machine baseline instead. A metadata rename or an imported copy keeps the
  host content hash but not the canonical `{title, version, steps}` key, so a known Automatic version
  can have no record under the key the host reports now; Automatic adopts the live value for that key
  in the same storage-only way (no command, no recall of the baseline or of another key's record),
  and the earlier key's records are left exactly as they were. Known Automatic versions keep their
  records and their learning key exactly as they are.
- The existing automatic learning key `{title, version, steps}` is unchanged. Automatic programs,
  baseline/expected, `highWater`/`consumed`, pending intents, recovery audits and cutoffs keep their
  current authority. Known Automatic content keeps its records and learning.
- Per-shot dose/grind context is not part of the hash and cannot create or transfer Manual ownership.

## Storage (same `calibration-v2` key, additive maps)

Each machine record keeps the existing fields and gains optional maps; absence means empty:

- `bindings[hash] = { value, title, at, staged? }` — Manual choice for that exact content version. A
  choice made from the optional legacy panel is written with `staged: true`: it is visible as Manual
  but is not authorized to send. Only a separate explicit Manual selection clears the marker.
- `remembered[hash] = { value, title, at }` — remembered Manual value while the version runs Auto.
- `legacyResolved[titleKey] = { hash, mode, value?, at }` — an explicit decision about one legacy
  title-keyed source. The old `overrides` / `manual` entries themselves are never rewritten, deleted
  or bulk-assigned, and both maps are kept byte-for-byte.
- `identityResolved[hash] = { mode, source?, at }` — the mode this exact content version is used in
  on this machine, written when a version is first adopted or explicitly chosen, so a known
  Automatic version is not mistaken for an unseen one.

Legacy `overrides['t:<title>']` / `manual['t:<title>']` stay readable and are validated as before. An
active legacy entry is inactive: it is never applied by title, never pauses the profile and never
silently becomes Manual. The UI may treat the active override as the latest proposed rebinding value;
the remembered entry keeps its own original bytes. Missing or malformed `profileHash` pauses with
`profile_identity_unavailable` and actionable "update Decaid" guidance; no recovery/accept path can
synthesize a value.

## Optional explicit rebinding

Rebinding is a storage-only variant of the already-declared `mode` endpoint, so the installable
manifest is unchanged; it is offered only while an unresolved legacy source names the active profile
version:

```
POST mode
{ binding: true, mode: 'manual'|'auto', source: 't:<title>', context, profileKey, profileHash, value? }
```

- The request is bound to the reviewed session/generation context, the active profile key and hash,
  the named legacy source and, for Manual, that source's own value. A stale, conflicting, doubled,
  unknown-source or cancelled request changes nothing.
- `mode: 'manual'` records `legacyResolved[source]`, a staged `bindings[hash]` and `remembered[hash]`;
  it never sends a calibration command and never activates the value. `mode: 'auto'` records
  `legacyResolved[source]` and the Automatic starting point (current multiplier, expected value,
  automatic record, shot fence); it likewise sends nothing.
- After the acknowledgement the plugin re-observes the machine: success is reported only while the
  same review, generation, content version, machine value and named source still match. A content
  version change that lands inside the acknowledgement window advances the active profile to the
  version the host reports now (exactly as a workflow event would), so the panel's hash and context
  always describe what it is reviewing; an older request never clears a newer pause.
- The write is a pause-ending acknowledged write: every shot reported as skipped during a pause
  travels with the snapshot that ends it, and a skip arriving in the acknowledgement or the
  confirming read is written before success. A write that cannot be acknowledged reports no success
  and changes nothing else.
- Every failure of that storage-only write — a synchronous refusal, a lost acknowledgement, or a
  confirming read that fails after the write was sent — leaves the durable outcome unknown:
  `host.storage` returns void, and a host can accept, enqueue or persist a write before it throws, so
  no refusal proves that nothing was stored. The plugin therefore pauses (a `storage_*` reason for
  the write itself, the read reason for a confirmation that could not be read) instead of continuing
  Automatic over the operator's unknown choice: no shot is learned from or applied, no later write is
  made from a possibly stale saved record, a late acknowledgement resumes nothing, no retry of the
  same request is accepted, Check again offers no resume while the write's own outcome is unknown,
  and the identity offer stays closed. A restart re-reads whatever the host actually stored: either
  the staged choice, displayed as Manual awaiting the explicit action and never sent, or the original
  state. A confirming read that failed after an acknowledged write is the one case where Check again
  can re-read, because the plugin then holds exactly the record the host acknowledged.
- That unknown durable outcome outranks every diagnostic pause, so it can never be demoted into one
  that has its own retry. A later missing hash, exhausted read, wrong machine, profile switch or
  state event still reports its own support code in the ledger, but the pause stays `storage_*`
  (`invalid_saved_state` counts the same way): Check again offers no retry, no event, late
  acknowledgement, observer read or reconnect resumes anything, and only restarting Decaid re-reads
  the durable record. A stronger storage failure still replaces it, and the ordinary pauses keep
  their own explicit recovery, including a pending-intent PR9 reload the operator confirms.
- Later Manual application remains the existing guarded `mode: manual` dispatch. `mode: manual` /
  `mode: auto` without `binding` also record `identityResolved[hash]` for the chosen version.
- The rebinding request is admitted when the pause and the durable intent are clear, but it runs on
  the serialized chain and may follow another operation. It therefore rechecks the same two guards
  inside its own closure — no unknown storage outcome (`storageUncertain(held)`) and
  `db.pending === null` — before reading, before every write and on the confirming read. A
  predecessor that failed a storage write or retained a command intent makes it answer `409`
  (`identity_unavailable`), write nothing, report no success, send no command and leave the retained
  intent and its audit unchanged.

## Failure and lifecycle rules

- `syncProfile` treats a hash change like a profile change: generation advances and in-memory
  authorization is dropped even when `{title, version, steps}` is unchanged (temperature or
  profile-target edits). Durable intents are never resent; they remain reviewable through the
  existing PR9 recovery/audit path, which keeps its shapes and legacy-intent compatibility.
- New intents carry the same `profileHash` and are invalidated when the observed hash differs; legacy
  intents/audits without the field keep their old identity comparison.
- A prepared reload audit records the exact `profileHash` it was prepared under. A retry under a
  different content version (for example the same automatic key after a temperature edit) fails
  closed instead of adopting the prepared snapshot. Audits written before the field existed keep the
  PR9 compatibility they were prepared under; original intents are never rewritten.
- Discovery, adoption, legacy rebinding and migration issue zero calibration POSTs and do not
  activate a stored value. A staged binding is honored by the first start, later workflow events and
  rename events alike: it is displayed as Manual, awaiting the explicit Manual action, and never sent
  by those paths.
- A Manual reload/recovery of the checked value is an explicit acceptance of a reading that already
  equals the machine, so it is stored active; it still sends no command.
- All existing PR9 safety checks remain: serial/model pinning, safe-state, exact read-back, storage
  ACK, ambiguous-write holds, skipped-shot exclusion, restart/reconnect behavior.

## UI

The overlay keeps the existing Manual/Auto controls. While an unresolved legacy source exists it
shows an optional panel naming the exact content hash and that source, with two explicit
storage-only buttons (keep that value in Manual for this version, or record this version as
Automatic). More details gains rows for the exact profile hash, the owning machine and the identity
state, so the saved value's owner is visible. The panel is not a pause: the profile is Automatic and
usable while it is offered.

## Documented behavior and limits

- Rename/metadata-only edits retain Manual; content edits are Automatic for the new version and never
  transfer the old value.
- Unsupported older hosts, or a downgrade to one, pause with the identity guidance until a Decaid
  build that reports `profileHash` is running. Title fallback is not implemented and no old-title
  writer remains.
- Historical shots without `profileHash` are still learned under the unchanged automatic key and are
  never attributed to Manual by title. Two different rules act on a shot for a Manual profile: a shot
  whose hash matches that profile's active Manual binding is set aside because that known content
  version is the authority, and an unidentifiable shot (no hash) for the profile that is Manual right
  now is excluded so untraceable evidence cannot overwrite the current choice. The second rule is an
  exclusion, not ownership: it proves nothing about which content version the shot used.
- Simultaneous rename *and* content edit is simply a new content version: Automatic by default, with
  no value transferred and no machine-wide blocker. Host lineage is still not used.
- Real-device verification of any of this remains a separate approval; regressions are simulation
  only.
