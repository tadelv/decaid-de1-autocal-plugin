# Auto Flow Calibration — Decaid plugin

A [Decaid](https://decentespresso.com/docs/how_to_install_skins_or_plugins_on_decaid) plugin for a Decent DE1. It brings the displayed scale weight-flow and machine water-flow lines closer by adjusting the machine's **flow-estimate multiplier** between shots, and it can keep one multiplier per profile that you choose by hand.

**It changes the machine's calibration, which can affect flow-controlled extraction — not only the chart.** Use it between shots with the machine idle, and wait for each change to finish before starting the next shot. Its checks cannot cancel a change already queued by Decaid. Source/package version: **2.1.1**.

**Source is not a published release.** This README describes 2.1.1. Check [published releases](https://github.com/tadelv/decaid-de1-autocal-plugin/releases/latest) and that version's release notes before installing; Git installation fetches the latest published release, not this source branch.

New here? Start at [Installation and setup](#installation-and-setup). Updating from 2.1.0? Read the [2.1.1 release notes](docs/RELEASE-2.1.1.md) for quieter calibration checks and sleep-aware recovery. Updating from 2.0.x? Read the [2.1.0 release notes](docs/RELEASE-2.1.0.md) for the automatic update contract and the machine/Manual identity changes; installing or reloading needs no operator procedure. The [2.0.4 release record](docs/RELEASE-2.0.4.md) is historical; current source setup is governed by this README and the [UI details](docs/UI.md).

## Installation and setup

### What you need

- Decaid running on your tablet, with the DE1 connected and idle.
- A traditional DE1 model: DE1, DE1+, DE1 Pro, DE1XL, DE1 Café, DE1XXL or DE1XXXL. **Bengle is not supported.**
- A **connected scale**, if you want **Auto** to learn. Manual works without a scale; Auto cannot compare weight flow without one.

### 1. Install the plugin from Git

1. On the Decaid **Dashboard**, go to the **Plugins** section.
2. Tap **+** (on some Decaid builds this is the cog wheel → **Install plugin**), and choose the Git/GitHub option.
3. Enter `tadelv/decaid-de1-autocal-plugin` — just username/projectname, with no `https://` and no trailing path.
4. Install it. Decaid fetches the latest published release and installs it under its original ID, **`auto-flow-cal.reaplugin`**. Keep that ID: it is what lets later releases update this installation instead of adding a second plugin.

The [Decaid documentation for installing plugins](https://decentespresso.com/docs/how_to_install_skins_or_plugins_on_decaid) shows the same screen. A ZIP alternative is described [below](#other-ways-to-install-and-to-update).

### 2. Allow changes on the connected machine

Open the plugin's settings (same Plugins section → Auto Flow Calibration settings). There is one setting:

| Setting | Default | What to do |
|---|---|---|
| **Enable flow calibration** | **off** | Turn it **on**. While it is off, nothing is written. |

There is no serial number to type. The plugin reads the machine Decaid currently has connected and shows it read-only in the calibration panel as **Detected DE1: model · serial**. If no supported DE1 can be identified, the panel says **No current DE1 detected** and calibration stays inactive; connect the DE1, then tap **Check again**.

Turn this on while the machine is idle and no shot is running.

### 3. Open the calibration panel

Either:

- tap the multiplier on the **Brew** screen — a small `×0.835`-style line, or `Cal —` if no value has been read yet; it may show `M×` while the profile is in Manual, or
- open **Settings → Extensions** and use the plugin's **Open** action.

### 4. Choose Auto or Manual

Select a mode, review the profile and detected DE1, then tap **Apply**. **Cancel** discards your draft. The large multiplier shows the last machine reading while you edit.

- **Auto** is the usual choice. It starts from the **current supported multiplier the machine shows** — for example ×1.000 or ×2.000; no default is assumed — and it sends **no** calibration command for the start itself. From then on it may adjust the value after usable shots on that profile.
- **Manual** pins a value (0.350–2.000) for this profile version on this DE1. Type it or choose **From shot** to compare recorded machine and scale flow. Manual shots do not teach Auto anything.

In Auto the Manual field and **From shot** stay visible and disabled. Auto ignores the field and preserves your saved Manual value. Applying Auto again restarts learning from the current machine reading.

#### Calculate a Manual value from a shot

1. Select **Manual → From shot**. Choose a shot with scale measurements. Turn off **This profile only** to browse all profiles.
2. Check **Recorded** and **Current**. Move the blue handles to a steady interval or tap a time for half-second adjustments. **Auto range** restores the detected interval.
3. **Preview** copies **Suggested** to the slider. Fine-tune the green machine curve against the orange scale curve with the slider or ± buttons. **Reset** returns to the current reading.
4. **Use ×…** copies the selected value to the Manual field. The back arrow returns without changing the draft. Check any warnings and confirm the active profile and machine before tapping **Apply**.

The graph uses historical data. A close match cannot predict the next shot. See [shot selection and calculation](docs/UI.md#calculate-from-shot) for missing original values and suggestion limits.

Manual ownership follows the profile's host-computed content hash, reported by Decaid as `workflow.profileHash` (the same `profile:<20 lowercase hex>` identity Decaid already uses for profile records). Renaming a profile or editing only its title/author/notes keeps the value. Editing the recipe, temperatures or profile-level targets creates a different content version: it runs **Automatic** by default (the plugin is enabled), the previous value stays stored and Manual for its own version, and returning to that version restores it. Profiles that share a name but not content never share a value, and another DE1 never sees this machine's values. Discovering or switching to a content version never sends a calibration command by itself. An older Decaid build that does not report that field keeps working in **Name-based compatibility mode**, matched by the exact profile name — see [Host identity](#host-identity-content-hash-or-name-based-compatibility-mode).

Earlier plugin versions stored Manual values under the exact profile title. Those entries are preserved exactly as stored. On a host that reports the content hash they are inactive and are never applied by title (they never block the newer content-hash behaviour either), and the panel offers an optional, storage-only rebinding of that one named source to the exact content version shown. **Keep ×… in Manual** records it for this version without sending it; a restart, a rename or any profile change never applies it. Only the ordinary explicit **Manual → Apply** action sends the saved value, through the usual guarded path. The original title-keyed entries are not rewritten or deleted. If saving that choice cannot be confirmed — including a write the host refuses — calibration stays paused until Decaid is restarted so the plugin re-reads what was actually stored; no retry of the choice is offered and no calibration command is sent. On a host that omits the field those same title-keyed entries are the name-based identity, so the entry for the exact current name is the profile's Manual choice.

### 5. Check it is ready before your next shot

Check the panel before you use the machine normally.

- After applying, look for the expected **Auto** or **Manual** selection, a read-only **Detected DE1**, a multiplier reading, and **no connection, pause or pending-change warning**. The selection alone does not prove that the latest read succeeded.
- **Calibration is off** means changes are disabled; **Waiting for a safe startup — resumes automatically** means the plugin is not ready to calibrate yet (for example the machine is busy, still connecting or was briefly unreadable) and will continue by itself; it does not need a mode choice, a setting change or **Check again**. **Connecting to your machine…** means no reading has completed yet.
- **Waiting for the machine to be idle** or **Wait for the current change to finish.** means a change may still be pending. Wait before starting another shot; use the troubleshooting section if it does not clear.

The big number in the panel and the `×…` on Brew are the **last value read from the machine**, not a proposed target or a guarantee of the value right now. **Check again** requests a fresh reading. **More details → Last value set** shows the last value the plugin itself wrote and verified.

Routine calibration checks happen when a different profile is loaded or the DE1 wakes from sleeping to idle—not on repeated state updates. Ordinary telemetry still checks **identity and connection only**, at most once every two seconds with one check in flight, so switching to another already-awake DE1 is detected automatically. A newly detected machine uses the usual guarded startup reads. Profile changes and startup while sleeping wait until wake. The panel's periodic refresh uses the last checked value; opening it or tapping **Check again** requests a fresh reading unless the machine is sleeping. Recovery reviews also wait while sleeping and keep the pause and any unresolved intent; wake the DE1 and explicitly choose **Check again** to review them. Startup, explicit controls, shot-driven changes and their safety verification still read as needed.

Do not start a shot, switch profiles or machines, or edit the calibration on the DE1 while a change is pending.

### What "learning" actually means

Auto is per profile: the plugin records a multiplier for each profile it saw a usable shot on, and only that profile's later shots are used to refine it. One usable shot can produce a full update; there is no fixed small-step limit. It needs usable scale and machine data, checks for a safe machine state before requesting a change, and deliberately leaves differences smaller than 0.010 alone. **Not every shot will be accepted, and a new value will not always appear immediately.** A skipped shot is normal; the panel says so under More details. A connected scale is required for this. Shots recorded on another DE1 are rejected.

### Other ways to install, and to update

- **Updates:** keep using the same Git source. Decaid's plugin update check installs a newer release into the existing `auto-flow-cal.reaplugin` installation — you do not need to remove anything first, and you do not need to turn calibration off, wait for an attended update, or reopen the panel. The replaced plugin keeps your saved `Enabled` value and its per-DE1 records and finishes its own background startup: if the machine is busy, still connecting or briefly unreadable it waits unarmed and continues automatically once a stable idle reading succeeds. Refreshing an open panel is optional — it only reloads that panel's own page, which is cosmetic. A genuinely uncertain earlier machine write still pauses for its explicit confirmation; that is a safety state, not an installation step.
- **ZIP alternative (secondary route):** download the `auto-flow-cal-v<version>.zip` asset from the [published release](https://github.com/tadelv/decaid-de1-autocal-plugin/releases/latest) you want to install, and use Decaid's "install plugin" → ZIP-file option, following the [official Decaid instructions](https://decentespresso.com/docs/how_to_install_skins_or_plugins_on_decaid). No npm, build step or dependencies are needed on the tablet.
- **Reinstalling is not a reset.** Saved calibration records live in the plugin's own storage (`calibration-v2`) and a reinstall does **not** guarantee that they are cleared. Do not reinstall to "fix" a pause.

## Manual and Auto in detail

**Manual** keeps a chosen multiplier for that exact profile content version and DE1, across shots, profile changes and restart. Renaming or metadata-only edits keep it. A recipe or profile-target edit creates a new content version: that version runs Automatic by default and the old version keeps its own Manual value. Manual shots do not train automatic estimates. **Auto** starts from the multiplier the machine shows at that moment and learns from subsequent usable shots: selecting Auto sends no calibration command and recalls neither an older Automatic value, the machine baseline nor the saved Manual value. Auto can be selected again while already in Automatic to start from the current reading. A content version the plugin has not seen before is adopted from the current reading without any calibration command. That live starting point is saved even when the version has never had a record here, so returning to it never recalls the machine baseline or another version's value. A metadata rename or an imported copy keeps the content hash but not the canonical title/version/steps key: Automatic has no record under that key there either, so it adopts the current reading for it in the same storage-only way and the older key's record is left exactly as it was.

A saved Manual value is remembered independently of the current mode, so Manual **2.000** stays visible and offered while Automatic runs at **×1.000**, and **Manual → Apply** applies it again through the guarded path. Unsaved text is never saved, and selecting Auto never overwrites the remembered value. Returning to a profile still recalls its last effective Automatic calibration or its active Manual choice.

Manual choices are keyed by the host-computed content hash per DE1, or by the exact profile name on a host that never reports that hash; the panel's More details shows the exact hash (or the name-based mode), the owning machine and whether the stored value is active, remembered or unresolved. Automatic estimates keep their existing title/version/steps key. [Issue #1](https://github.com/tadelv/decaid-de1-autocal-plugin/issues/1) documents this accepted identity model.

### Host identity: content hash, or name-based compatibility mode

The exact profile content hash (`workflow.profileHash`) is an **enhancement, not a hard install dependency**. When the running Decaid build reports it — the additive top-level field introduced by [Decaid PR #1330](https://github.com/decentespresso/decaid/pull/1330) — Manual ownership follows the exact profile content. That host change has merged; this does not establish a minimum released Decaid version or mean it is installed on your tablet. When an older Decaid build genuinely omits the field, the plugin keeps working in **Name-based compatibility mode**: Automatic, learning, Manual recall and new Manual choices all continue, matched by the DE1 plus the exact profile name, exactly as the pre-hash plugin did. The panel says **Name-based compatibility mode**: the exact profile title it is matching appears on the panel's own profile line, and More details labels the matching as name-based by exact profile name rather than as an exact content version, so the weaker identity is never presented as the exact content version.

Compatibility mode is intentionally weaker, and it is **not** content identity:

- Editing a profile **without renaming it** keeps its Manual value: the exact name is the whole identity there.
- Two different profiles that share the same name on the same DE1 **share** that Manual value.
- Renaming a profile is a **new identity**: the renamed profile starts **Automatic**, and the old name keeps its stored value (inactive until that name comes back). This is the opposite of the hash behaviour above, where a rename keeps the value.

Name and hash records are stored separately and never converted into each other. A name-based choice does not become a hash-owned choice by itself: once Decaid starts reporting the hash, that content version runs Automatic until you choose Manual again, and the optional **Keep … in Manual** rebinding stays the only explicit way to move one named value to the exact content version. Hash-owned values are never applied by name on an old host either. An old host's Automatic learning and its Manual exclusion rule are preserved, not disabled.

Only a genuinely absent field is treated as an older host. A value that is present but unreadable (`null`, empty, another type or a malformed string) still pauses calibration with update guidance, and a field that stops being reported after a valid one was seen in the same Decaid session keeps that pause instead of silently switching identity. A failed read is never taken as evidence that the host lacks the field.

Existing title-keyed Manual data written by earlier plugin versions is preserved exactly as stored. On a host that reports the content hash it is inactive and is never applied by title, and its presence never pauses the profile or blocks Automatic; on a host that omits the field those same entries are the name-based identity described above, so an entry for the exact current name is that profile's Manual choice. The panel offers an optional rebinding of one named legacy source to the exact content version shown on a hash host; choosing **Keep … in Manual** stores the source's own value for that content version and records the per-source decision, while choosing **Automatic** records that the version stays Automatic. Neither action rewrites or deletes the original legacy entry, and neither sends a calibration command. A rebound value is stored but not applied: it stays awaiting the ordinary explicit **Manual → Apply** action and is never sent by a restart or a profile change.

## If something looks wrong

Start with **Check again** in the panel when something is paused: it re-reads the machine and the profile and never sends a calibration command by itself. An ordinary startup wait after an update does not need it — the plugin continues by itself — and pressing it there sends no recovery request. Common messages:

| What you see | What it means |
|---|---|
| **Calibration is off** / *Turn on Enable flow calibration…* | The master switch in the plugin settings is off. |
| **Waiting for a safe startup — resumes automatically** | The plugin is not ready to calibrate yet (busy machine, still connecting or a read that failed) and continues by itself. No setting change, mode choice or **Check again** is needed; nothing was sent to the machine. |
| *No current DE1 could be verified* / **No current DE1 detected** | No single supported DE1 is connected and identifiable. Calibration stays inactive and sends nothing; a plugin that has not finished its startup keeps rechecking by itself, and **Check again** stays available for a pause. |
| *This machine is not supported* | The connected machine is not a traditional DE1 (for example Bengle). Connect a supported DE1 instead. |
| *A different DE1 was detected* | The connected machine changed. Calibration follows the connected DE1 automatically; check the value before changing it. |
| *More than one DE1 is connected* / *The DE1 connection is still changing* | The target is ambiguous, so calibration stays inactive until one DE1 is connected steadily. |
| **Waiting for the machine to be idle** / *Wait for the current change to finish.* | A change is still in progress, or the machine is not idle. Wait. |
| *The value on your machine was changed outside this plugin.* | The DE1's calibration was edited elsewhere. The plugin will not silently overwrite it. |
| **Calibration paused** | Open the panel and tap **Check again**; review any recovery panel before confirming. See below. |

While calibration is paused, shots are **not** evaluated, learned from or applied. The panel says so and counts the shots it skipped; those shots are excluded from later learning.

**Temporary connection failures.** The controller retries a failed machine observation up to three times, with 0.5-second and 1-second waits. Each GET has a 5-second deadline; a complete observation can take longer. An initially unavailable machine identity is retried; a missing, zero, ambiguous or unsupported identity leaves calibration inactive with an actionable message and no command. Availability is judged by state, not by which read failed: while the plugin is not ready and no safety pause owns it — including the very first setup, before any waiting state exists — a failed connection or workflow read, a busy machine or an unclear inventory is retried automatically instead of pausing calibration. If a *startup* runs out of attempts — including the startup of a plugin the host just replaced — the instance keeps waiting unarmed and continues by itself: a machine or profile event, or its own bounded serialized recheck (at most one event-driven observation per 500 ms window, a workflow event folded into that same check, plus a capped cadence over the first minute; it never overlaps and stops on unload), retries the same startup, so a busy, connecting or briefly unreadable machine finishes the update without anyone pressing **Check again**. An event that lands inside that window is not dropped: one coalesced trailing observation is kept for the end of the window, on its own timer and independent of the capped cadence, so a busy→idle transition still completes a startup whose periodic attempts are used up. The same holds when the event arrives while a startup read or its acknowledgement is already in flight: it is remembered and rechecked once after that work settles, never as a second overlapping read and never by polling — when an independent workflow read is what is still pending, the recheck waits on that read itself, so a slow read cannot spin the instance — and a safety pause or an unload cancels it. Readiness is only reported after the last startup write is acknowledged and a fresh reading still shows the same machine, profile, value and a safe state. A connection that is lost while the plugin is already running still pauses calibration and is resumed with **Check again**; polling the panel never rearms a paused controller, and no retained, outside-change or storage pause is ever cleared by the automatic startup retry. While the plugin is waiting for a safe startup, the panel says so even if its own read of the machine is still failing, so it never sends you to **Check again** for an ordinary disconnection.

**Shots recorded while the plugin was not ready.** A shot taken before a plugin instance finished its startup — including one taken during an update and reported only afterwards, even when the host's history page does not show it yet — is not evaluated or learned. The readiness moment is a durable fence, and shots reported during startup keep their ids across the first startup failure, every retry and the acknowledged startup write, so they are excluded in this process and after a restart. A genuinely new shot recorded after startup is learned normally.

**Switching machines.** There is no machine confirmation to accept. When a different DE1 is connected, the plugin re-reads it, uses that DE1's own saved record (or adopts its live value on a first visit) and sends no calibration command for the change. Work prepared for the previous machine is discarded, including a draft in the open panel, and a change that was already sent but not confirmed stays paused for its own machine: it is never cleared, moved or resent by the switch. A healthy switch is followed automatically: machine events and the panel's own reading both ask the controller to look again (at most once every two seconds), so a DE1 connected while the plugin is idle is adopted without a mode action. A pause never resumes that way; tap **Check again** to resume from the detected machine, and the existing recovery confirmation for an unresolved write still applies.

**A value changed outside the plugin.** Tap **Check again**, review the machine and current value, then confirm **Use ×… and resume**. No machine calibration command is sent. Auto starts from that value and keeps its remembered Manual value; Manual saves the current value as its new Manual choice, replacing the previous one. Other profiles' choices are kept. Old shots are excluded; new usable shots can teach Auto again.

**A genuinely unresolved machine write.** This still needs confirmation that the previous operation finished. **Check again** shows the profile's mode, the multiplier that was requested and the value the machine reports now; they may differ. If the DE1 that holds the paused change is idle and connected, you can review the profile that is active now, even when it changed while the plugin was checking its last change. The panel names that case, and the earlier request is kept only in the recovery record — it is never applied to the profile shown or sent again. After independently confirming the previous change has finished, you can keep the current value:

- **An Auto profile stays Auto.** The checked value becomes that profile's new starting point and expected machine value. Recovery itself sends **no** calibration command, does not recall the old requested value and does not mark the old attempt as verified. Only a genuinely new shot after recovery can teach Auto again; a delayed pre-recovery shot is excluded.
- **A Manual profile stays Manual.** Its saved manual value is replaced with the checked value, and its automatic record is kept for a later explicit Auto.

Other profiles, machine values and histories are preserved; the ledger is not reset. A profile change during verification is therefore reviewable instead of a dead end, but nothing resumes automatically: a matching number is never enough, no older command is resent, and a recovery prepared for one profile cannot be completed under another active profile.

**What recovery cannot do.** The confirmation is a supervised decision, not proof that the host queue is empty: a matching number cannot prove an earlier queued command finished, and clearing the paused record cannot cancel a command already sent. Recovery still needs valid saved data and the same DE1; storage failures and wrong-machine checks cannot be dismissed by a connection retry. If retrying does not help, or you cannot establish that an earlier machine command finished, **turn Enable flow calibration off** and report what the panel shows under **More details → Support code**. Do not delete the shared calibration data to clear a pause: that can erase every profile's choices without resolving the cause. Reinstalling is not a reliable recovery procedure.

**A pause about saved settings is stronger than a connection or identity error.** When a save was refused or never acknowledged, or the stored settings could not be safely read, the plugin cannot know whether your choice reached Decaid's storage. That pause is never replaced by a later missing-hash, read-failure, outside-change or machine-switch message, and **Check again** offers no retry for it: no later write, shot or reconnection resumes calibration from memory that may be stale. Only restarting Decaid re-reads what was actually stored, and what that restart does depends on which choice was being saved:

- **A staged legacy rebinding** — the optional, storage-only **Keep … in Manual** on a host that reports the content hash — stays staged: the value appears as Manual awaiting an explicit **Manual → Apply**, and that restart sends no calibration command.
- **An active Manual choice** — an ordinary active Manual value, including an active name-based Manual choice on a host that omits the content hash — is recalled after the restart through the usual guarded path once the stored state has been re-read. That path still re-checks the machine, profile, value and context: when the machine already reads the saved value nothing is sent, and otherwise it may send that saved value once; a value the machine changed outside the plugin still pauses for review instead of being overwritten.
- **A retained unresolved machine command** is never resent blindly: it stays paused for the explicit reviewed recovery above.

The restart never acts on the unconfirmed memory of the paused process itself; only what Decaid actually stored can be read back.

On Android, closing the keyboard can leave the panel too small until you scroll it. That is a known workaround for this version.

## Safety limits

**Queued-write protection is best-effort, not atomic.** A shot start or outside edit can race the final read and execution of a queued command. Host execution-time guards remain deferred. Do not start a shot, switch machines/profiles or edit calibration while an update is pending. Wait for a terminal result before the next shot.

External edits pause application until explicitly reviewed. Ambiguous machine-write outcomes retain an unresolved intent and hold further writes; never clear that intent or blindly resend a command. A read-only failure does not imply that a machine write occurred. Storage failures still block unconfirmed changes. Disable/unload stops new dispatch but cannot cancel an already submitted command and does not restore calibration. The consumed-ID ledger is intended for limited supervised use; long-term compaction remains deferred.

[UI behavior and validation](docs/UI.md). Only traditional DE1 models are supported, never Bengle. The host must acknowledge matching `storageWrite` events and provide `events.machine` / `stateUpdate`. Missing identity, storage acknowledgement, scale evidence or valid measurements fails closed.

<details>
<summary>Technical details — recovery changes, storage, HTTP endpoints, development</summary>

## What changed in 2.1.0

- **Unattended updates complete themselves.** Decaid replaces plugin instances automatically, so a saved `Enabled` value, the per-DE1 ledger and the storage key survive the replacement and the new instance finishes its own startup. A machine that is busy, still connecting or briefly unreadable leaves it unarmed with no calibration command; it waits and continues automatically instead of parking an operator-only pause, with rate-limited rechecks that stop on unload. Nothing here requires turning calibration off, an attended update, reopening the panel or **Check again**. A shot recorded before the new instance was ready — including one whose event or history entry arrives late — is never learned.
- **Recovery is still explicit where it must be.** A retained or uncertain write intent, an outside calibration change, unconfirmed storage and a malformed identity or saved state keep their own pause and confirmation; an update is never proof that an earlier command finished.
- **Machine selection follows the connected DE1** (no serial setting) and **Manual follows the exact profile content** when the host reports `workflow.profileHash`, with labelled name-based compatibility on older hosts.

## What changed in 2.0.4

- Bounded read deadlines and retries for complete machine snapshots, workflow and history reads; no calibration POST retries.
- **Check again** can explicitly retry an exhausted connection or interrupted setup without a reinstall.
- Explicit current-value acceptance for outside edits without an unresolved machine write; no reset, replay or extra calibration command.
- Existing unresolved-write confirmation, detected-target validation, mode preservation, storage acknowledgement and fresh context checks remain.

## What changed in 2.0.3

**2.0.3 upgrades the existing plugin, not a new plugin.** Its ID remains **`auto-flow-cal.reaplugin`**, so Decaid can update the original installation. This [release](docs/RELEASE-2.0.3.md) makes **Auto** always start from the **current machine multiplier** without sending a calibration command, and keeps a saved **Manual** value separately so it no longer seeds Auto. It builds on the [2.0.2 recovery release](docs/RELEASE-2.0.2.md), whose mode-preserving **Check again** panel and the 2.0.1 delayed-profile-event fix are unchanged. Calibration still requires supervised use.

## What changed from 1.4.0

- One usable new shot can supply an absolute multiplier from its final recorded extraction step. The two-shot agreement and simultaneous-flat-pressure/flow requirements are gone; usable changed-dose/grind and short-shot evidence can count.
- Full update gain, no per-shot movement cap. Overall bounds remain **0.350–2.000**, resolution **0.001** and automatic-learning deadband **0.010**. Zero-lag fitting determines the primary result; lag diagnostics cannot veto otherwise usable zero-lag evidence.
- The multiplier appears under **Brew**. Tap it for the light/dark overlay and per-profile **Manual/Auto** controls; Settings → Extensions also has an Open action.
- The original manifest now declares the display/push and machine-state capabilities: `emit`, `events.machine`, HTTP `status/skin/ui/view/mode/recover`, and the `changed` WebSocket.

## Storage, migration and retired updater

**No old-settings migration is provided, as requested by the sole operator.** The v2 ledger uses the new `calibration-v2` key in the original plugin namespace. The old 1.x `state` entry is left untouched; temporary `-updater` state is not imported. Enable the plugin explicitly. Any retained old serial setting is ignored: it neither blocks nor authorizes the detected machine. First arming adopts the current live multiplier and fences existing shot history without a calibration command.

A 2.0.2 ledger loads unchanged: a valid active Manual choice is always what the remembered value reports — even when a memory map written by an earlier 2.0.3 start is preserved across a 2.0.2 round trip without that entry — and is stored additively, with no new key or required schema change. Title-keyed Manual entries from that era are preserved byte-for-byte and are never bulk-migrated. On a host that reports the content hash they stay inactive and are never applied by title; on a host that omits the field they are the name-based identity, so an entry for the exact current name is a Manual choice recalled only through the ordinary guarded path.

**History:** the temporary **`auto-flow-cal-updater.reaplugin`** was only a testing arrangement with a separate identity; it is retired and is not part of the release product. During the supervised replacement it had to be disabled before the original-ID plugin was confirmed ready. Keep state backups; a source-only downgrade is not a safe rollback.

## Read-only inspection

```text
GET /api/v1/plugins/auto-flow-cal.reaplugin/status
GET /api/v1/plugins/auto-flow-cal.reaplugin/skin
GET /api/v1/plugins/auto-flow-cal.reaplugin/ui
GET /api/v1/plugins/auto-flow-cal.reaplugin/view
```

`status` reads memory only and reports the detected target (`target`) as model and serial without any write authority. `view` independently reads the connected machine; while an intent or outside change is held, it also reviews current workflow/state for recovery. `skin` and `ui` render cached data and declarations. These GETs never clear an intent or send calibration commands. Explicit POST `mode` selects Manual/Auto — Automatic rebases only that profile's starting value to the live reading and sends nothing, while Manual keeps its guarded application — POST `mode` with `binding: true`, `mode: 'manual' | 'auto'` and the reviewed `source` optionally rebinds one legacy title-keyed entry to the reviewed content hash (storage-only, zero calibration commands), and POST `recover` offers `retry_read` for read/setup failures, `accept_current` with `confirmCurrent: true` for reviewed outside changes without an intent, and the existing operator-confirmed write recovery. The first two cannot bypass a retained write intent; all resume paths send no calibration command. Current-value acceptance keeps the profile's mode. A differing read-back needs the explicit `action: 'reload_current'` discriminator; an older matching-only request without it keeps the 2.0.1 Manual behavior and fails clearly on a mismatch. Both preserve target, context, idle and persistence guards. A prepared reload is bound to the exact profile content hash it audited; an older prepared record without that field keeps its original compatibility.

## Development

```sh
npm run build                       # refresh checked-in installable plugin from src/
npm test                            # current behavior plus frozen 1.4 characterization
npm run check                       # syntax and exact generated-source consistency
node tools/build-plugin.js .pi/build # separate source.json + installable directory
npm run fit:offline -- --v2          # current zero-lag fitter, offline sanitized fixtures
```

`tools/build-plugin.js` bundles the controller, fitting core, panel and the browser-only editor in `src/graph/`. Run `npm run build` after changing those sources. Runtime ID/version come from the original manifest. No runtime build or npm dependencies are needed on the tablet.

Current controller and UI tests run against the real compiled bundle. Frozen 1.4 code lives under `test/legacy/` only, with explicitly named legacy tests and `tools/legacy-why-skip.js` for historical diagnostics; it is not bundled. Sanitized real-shot fixtures contain no machine identity or personal shot metadata. The separate historical [observer](observer/README.md) remains research tooling, not a second calibration writer.

An operator-authorized release tag must match the manifest version with an optional `v` prefix (`v2.1.0` for this source). Preparing or merging a release PR does not authorize that tag. The workflow prepares **drafts only**; publication requires separate operator approval. [2.0.4 release record and validation limits](docs/RELEASE-2.0.4.md) is the original, pre-discovery record and keeps its serial-pin setup text; the detected-target setup described here and in the UI notes is the current one. The [2.0.3 notes](docs/RELEASE-2.0.3.md), the [2.0.2 recovery notes](docs/RELEASE-2.0.2.md) and the earlier [2.0.1 hotfix notes](docs/RELEASE-2.0.1.md) remain historical. [Recorded supervised-trial evidence](docs/trial-results.md).

The earlier Design and Implementation Plan describe 1.x and remain historical references. The current behavior and limitations are documented here, in the UI notes and regression tests.

</details>

## License

Auto Flow Calibration’s own code is licensed under the GNU General Public License, either version 3 of the License or (at your option) any later version (`GPL-3.0-or-later`). See [LICENSE](LICENSE) for the GPLv3 text.

The graphical editor is adapted from [Graphical Flow Calibrator](https://github.com/snowsnorry/graphical-flow-calibrator) by Oleg Philippov, contributed here under GPL-3.0-or-later. The [original graphical calibrator](https://github.com/Damian-AU/Graphical_Flow_Calibrator) by Damian Brakel inspired that work.
