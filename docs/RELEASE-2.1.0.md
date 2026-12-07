# Auto Flow Calibration 2.1.0 — connected DE1 and profile identity

**Release preparation, not a publication announcement.** Check [published releases](https://github.com/tadelv/decaid-de1-autocal-plugin/releases/latest) for an installable version. Git installation fetches a published release, not this source branch.

## Before upgrading from 2.0.x

**Machine selection and Manual matching change in this version.** Wait for the machine to be idle and independently check that the earlier machine change has finished. Idle alone does not prove a host queue is empty; updating, disabling or reinstalling cannot cancel a queued command.

If 2.0.4 is stuck with an unresolved write after a profile change, do not delete the record or require the old panel to clear it before installing its fix. Once the actual earlier machine change is known to have finished, preserve that paused intent through the update. Version 2.1.0 still starts paused for a retained intent: use its explicit recovery review and confirm the earlier change is settled only after checking it. The update itself never proves or completes recovery.

1. Turn **Enable flow calibration** off before updating. An existing enabled setting may survive an update; the default-off setting is not a promise that an update turns it off.
2. Install the published update under the same `auto-flow-cal.reaplugin` ID. Do not remove the plugin or clear its storage. Close and reopen the calibration panel afterward.
3. Connect the intended supported DE1 in Decaid and verify which machine is connected before enabling calibration. The old serial-number setting no longer pins the target.
4. Re-enable calibration while idle, then check **Detected DE1**, the mode and any pause warning before another shot. Recheck Manual choices as described below. An existing active Manual or known Automatic value can be recalled through the guarded path; enabling is not a blanket promise of no command.

Do not start a shot or switch profiles or machines while a change is pending. A submitted machine command cannot be cancelled by changing a setting or deleting a record.

## What changes

- **No serial number to enter.** The plugin automatically follows the connected supported DE1, including a different DE1 on reconnect. First use and machine switches do not ask for confirmation. Ambiguous, unsupported or transitional targets remain inactive; calibration records stay separate per DE1.
- **Manual can follow exact profile content.** When the running Decaid reports `workflow.profileHash`, renaming or metadata-only edits keep Manual. Recipe, temperature or profile-target edits create another content version, which defaults **Automatic** when enabled. The old version retains its choice; identical content on the same DE1 shares its choice even under another name.
- **Older Decaid builds keep working.** A genuinely missing hash selects labelled **Name-based compatibility mode**, using the DE1 plus the exact profile name. Editing without renaming retains Manual; different same-name profiles share it. Renaming creates a new name identity/default Automatic, while the old name retains its value.
- **Recovery keeps its explicit authority.** A profile change after an uncertain command can be recovered by reviewing the active profile and confirming that the old change has finished. Recovery does not resend a calibration command. Prepared recovery stays bound to its audited profile and machine; matching-only hash-bound recovery cannot finish under a different or unavailable hash.

### Existing Manual choices: check the mode, not just the value

On a hash-reporting host, old title-keyed Manual entries stay stored but **do not automatically become hash-bound Manual choices**. The current content version runs Automatic unless it has its own Manual choice. This also applies when Decaid starts reporting hashes after the plugin was already running in name mode.

Use the optional **Keep ×… in Manual** offer to bind the named value to the exact content version shown. That saves a staged choice without sending it. The separate ordinary **Use manual** action applies it through the guarded path; a staged choice does not apply on restart or profile change. An already active Manual choice can still be recalled normally.

On an older host without the field, active title-keyed choices remain the exact-name Manual choices. Merely remembered values do not become active. Name and hash records are separate and are not silently converted in either direction.

[Decaid PR #1330](https://github.com/decentespresso/decaid/pull/1330) added the hash field and has merged. A minimum released Decaid version has not been established here; a merge does not mean that build is installed. Hash support is optional, and a failed read or a present-but-invalid hash is not permission to fall back. A hash that disappears after being observed in the live plugin session pauses calibration instead of silently downgrading matching.

<details>
<summary>Technical changes, validation and remaining limits</summary>

## Recovery and namespace fixes since 2.0.4

- Prepared recovery cannot be overwritten by selecting another profile or by omitting the recovery action. Profile/hash and machine-envelope provenance are checked on all relevant paths.
- Shots reported as skipped throughout acknowledged recovery, including acknowledgement windows, remain excluded from replay learning after restart. A failed final machine read after an acknowledged completion restores the prepared intent where storage is available.
- Matching-only recovery requires a retained intent's exact valid hash, not merely the automatic key and command value. Genuinely legacy hashless intents and explicit reviewed `reload_current` retain their existing authority; malformed saved hashes remain invalid.
- A historical shot hash and inactive hash-owned Manual binding cannot suppress Automatic learning on a name-only host. Exact-name Manual and hash-mode Manual still exclude their shots.

These changes retain the estimator, automatic evidence grouping, multiplier bounds, per-machine ownership, storage acknowledgements, explicit uncertain-write confirmation and prepared-audit safeguards. Unseen identities adopt a live starting value without an identity-discovery calibration command; subsequent guarded recall and learning remain distinct operations.

## Storage, stopping and rollback

The plugin ID, `calibration-v2` storage key and schema version 2 stay unchanged. There is no destructive migration or reset, and old title-keyed entries are preserved. Reinstalling is not a reset. Storage uncertainty remains paused until a fresh instance can reread durable state; no arbitrary pre-acknowledgement termination guarantee is added.

To stop further plugin activity, disable the master setting, but do not assume that cancels a submitted command. Downgrading is not a recovery procedure: older code may interpret name/hash records or recovery state differently. No downgrade or real-device data-preservation validation is claimed; do not clear or edit storage to force recovery.

## Validation and release boundary

The release-preparation PR records the exact tested commit, test counts, local ZIP/checksum verification and CI separately. Automated coverage executes the generated plugin and checks exact equality with the installable bundle. It includes the two G4 regressions and adjacent positive controls, recovery/restart/ACK boundaries and actual Decaid payload replay; replay is not a deployed-host test. The external Streamline-parser integration remains optional when its separate checkout is absent.

**Not tested:** native Android installation/update, real settings/data preservation, browser layout, M50Mini/ESP32-S3 emulator upgrade, physical DE1, scale, BLE or firmware behavior. The proposed non-destructive tablet/emulator upgrade check requires separate device authorization and identity verification; it is not performed by preparing this PR.

Target/currentness checks remain best effort rather than host-side atomic execution-time protection. Active cached workflow identity/display convergence after a fresh hash observation without a workflow event is deferred; stale-authorisation checks remain, but eventual convergence is not claimed fixed.

The tag-triggered workflow validates tag/manifest agreement and creates a **draft**, not a published release. Preparing or merging this PR does not authorize a tag, release publication, installation or machine operation. Publication requires a separate maintainer decision and verification of the bytes actually attached to that release.

</details>
