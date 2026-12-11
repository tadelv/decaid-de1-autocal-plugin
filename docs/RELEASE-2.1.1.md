# Auto Flow Calibration 2.1.1 — quieter calibration checks

Patch release for [PR #12](https://github.com/tadelv/decaid-de1-autocal-plugin/pull/12), based on 2.1.0.

## What changes

- **No recurring calibration polling from machine telemetry.** Routine calibration checks happen when a different profile is loaded or the DE1 wakes from sleeping to idle. Startup, explicit controls, shot-driven changes and their safety verification still read as needed.
- **Sleep defers background calibration reads.** Startup and profile activation wait while sleeping; pending changes are not dispatched to a sleeping machine. Read-only recovery reviews also wait, without clearing the pause or changing a persisted intent. Wake the DE1, then choose **Check again** to review a safety hold; waking is not recovery consent.
- **Automatic machine discovery is preserved.** Ordinary telemetry checks only identity and connection, using the existing two-second cooldown and one check in flight. Switching to another already-awake supported DE1 with the same profile is still detected. A new target uses the existing guarded startup, and records stay separate per machine. Historical shot identity never selects the live target.
- **The panel refreshes its display without polling calibration.** Periodic refreshes show the last checked value. Opening the panel or choosing **Check again** requests a fresh reading unless the machine is sleeping. Outside changes are detected at the next relevant calibration check or explicit action, not through continuous calibration polling.

## Updating

Use Decaid's normal plugin update mechanism. The plugin ID (`auto-flow-cal.reaplugin`), saved `Enabled` setting, `calibration-v2` storage key and schema version 2 are unchanged. No reset, reinstallation or Manual-mode re-entry is required. Existing Automatic/Manual choices and unresolved write intents remain subject to the same storage and recovery guards.

The estimator, multiplier bounds, per-machine ownership and fresh dispatch/read-back verification are unchanged. A genuine safety hold still requires its existing explicit recovery; the update does not clear or resend an uncertain calibration command. Checks remain best effort, not host-side atomic protection against a command already queued by Decaid.

## Validation and limits

The release record includes exact-commit build, test and package checks. Regression coverage includes awake-machine switching and disconnection without synthetic wake events, identity-only telemetry with cooldown/single-flight bounds, calibration deferral while sleeping, cached and fresh recovery views, rejection of stale recovery consent, and explicit review after waking. The generated installable bundle is checked against source.

Native installation/update, browser layout and physical-machine or emulator behavior have not been tested for 2.1.1. The real Streamline parser integration is optional and is skipped when its separate checkout is absent. This patch makes no new firmware, BLE, physical-calibration or downgrade-safety claim. Do not clear storage or downgrade to bypass an unresolved write.

See [published releases](https://github.com/tadelv/decaid-de1-autocal-plugin/releases/latest) for availability and the attached ZIP/checksum. Git installation uses a published release, not this source branch.
