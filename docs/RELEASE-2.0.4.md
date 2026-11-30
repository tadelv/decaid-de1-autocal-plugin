# Easier recovery, without throwing away your calibration

**Auto Flow Calibration 2.0.4** distinguishes a failed read from an uncertain machine write.

- **A temporary connection problem gets another chance.** The controller retries reads instead of staying paused after one failed request, including when machine identity is not available yet during startup.
- **Check again can resume after the connection returns.** No reinstall or deleted calibration data is needed. Interrupted or busy startup also has a retry path once the machine is idle.
- **Outside calibration changes can be accepted directly.** Review the current value and choose **Use ×… and resume**. Auto stays Auto; Manual stays Manual. No calibration command is sent by recovery.
- **Installation and setup now come first in the README.** The guide covers installing from Git, finding the reported serial, enabling changes, Auto versus Manual, and checking readiness.

In Auto, accepting the current value preserves your remembered Manual value. In Manual, it replaces the saved Manual choice with the current reading, as the review panel explains. Other profiles' choices and shot records are retained. Recovery excludes old shots so that only new usable evidence teaches Auto afterward.

**An actual unresolved machine command still needs confirmation that the earlier operation finished.** Read retries cannot bypass that check or resend the command. Keep use supervised; do not start a shot, switch profiles or edit calibration while a change is pending.

<details>
<summary>Technical details — retry boundaries, recovery authority and verification</summary>

## Bounded read attempts

Each GET has a five-second deadline, including response-body decoding. The controller makes at most three attempts at a complete machine snapshot, waiting 500 ms and 1000 ms between attempts. Each retry restarts identity, workflow, machine state and calibration reads rather than mixing earlier endpoint values with a later observation. Independent workflow, history-fence and shot-detail reads use the same bounded retry policy. These limits are per read or observation, not a five-second limit for an entire multi-read operation.

Empty or initially missing machine identity is retryable; a positively different serial/model or unsupported machine remains blocked. Startup can accept its first valid observation after the initial workflow event when that observation agrees with the selected profile; subsequent setup changes still invalidate it. Unload cancels outstanding read waits/deadlines and discards late results. Physical transport cancellation is not claimed.

**Calibration POSTs are not retried.** A temporary failure during post-command verification may retry the reads, but never sends the command again. Exhausted verification keeps the durable request and requires the existing operator-confirmed recovery. The existing immediate-activation read optimization and stable-path request counts are unchanged.

## Explicit recovery without a write intent

The original `recover` HTTP endpoint adds two actions; no endpoint or permission is added:

- `retry_read`: explicitly rechecks an exhausted read or interrupted startup. Context, selected profile and safe machine state must still match. If the live value conflicts with the expected or active Manual value, it offers a review instead of silently adopting or applying anything.
- `accept_current`: requires a fresh review and `confirmCurrent: true`, not a pretend confirmation of an earlier write. It is available only for the supported outside-change/current-value-review holds with no unresolved machine intent.

Both clone and save the existing ledger, keep its baseline and other profile choices, advance the monotonic history fence, require a matching storage acknowledgement and check the context again afterward. Accepting in Auto rebases the selected profile and expected value; accepting in Manual updates its active and remembered Manual value. The optional `lastRecovery` record identifies `operator_accepted_current` and does not fabricate an old machine request or verify one. No calibration command is sent.

A stale review, changed machine/profile/value/state, unload or storage failure cannot claim success. A value that moves during the acknowledgement window requires another review. A missing acknowledgement may follow a durable save; a restarted plugin reads the stored state rather than claiming that an unconfirmed operation succeeded. Read-only status/view polling never rearms calibration or commits recovery; the explicit button action does.

The old `reload_current` path and legacy matching-only recovery keep their existing authorization and provenance checks for real unresolved requests. New actions cannot clear such a request. Clearing a record cannot cancel a command already submitted to the host.

## Compatibility and scope

Same original plugin ID `auto-flow-cal.reaplugin`, storage key `calibration-v2`, schema version 2, serial pin, permissions, supported traditional DE1 models, estimator, calibration bounds and Manual/profile matching. No calibration reset button, automatic serial discovery, firmware, host queue changes, dependency changes or destructive migration.

## Validation and limits

Tests use the compiled plugin and actual generated page client with simulated transport, storage, clocks and DOM. New regressions cover early HTTP failures, temporarily empty info, startup/workflow ordering, transient workflow/history/shot reads, never-resolving reads, explicit retries, both Auto/Manual outside-change acceptance, preserved choices and restart, delayed-shot rejection and resumed learning, pre/post-command read failures with exactly one dispatch, stale consent, busy/wrong-machine/model/profile/unload changes, persistence/ACK failures, changed values during acknowledgement, and refusal to bypass a genuine unresolved request. Earlier delayed-profile, differing read-back, Auto-start/Manual-memory and read-count regressions remain in the suite.

**Automated validation only.** No physical DE1, tablet, emulator, scale, BLE, firmware, real browser layout or native Android-storage durability validation is claimed. There is no proof that the host queue is empty or that execution is atomic. Clock alignment still affects shot eligibility, and timeout/GET cancellation does not cancel a previously submitted machine command. Request latency savings are not measured.

</details>
