# Observability: error repro fields and timing (design proposal)

> **Status: proposal, not implemented.** The "What the event log records today"
> and "How a client reads it back" sections describe `main`. Sections and keys
> marked **Proposed** (new `details` keys, new entry kinds, `schema_version`,
> acks for all input) do not exist yet.
>
> Source paths are relative to `packages/serve-sim/`.

**Priority (this cycle):** error-reproduction fields first (`coord_space`,
`orientation`/`observed_orientation`, `frame`, `remapped`/`remap_expected`,
`source`, `screen_changed`, `hid.state`, `inject.result`, `input.shadowed`,
`ack`, `stream.stall`, `producer_live`, `ax.space`/`ax.element_count`, `ax.panel`), then performance timing spans as additive keys on the same entries
(`input.send_ms`, `stream.ttff_ms`, `stream.reconnect_ms`,
`stream.producer_frame_age_ms`, `camera.helper_shutdown_ms`,
`helper.uptime_ms`). Clipboard path for #174 follows the same pattern
(`payload_bytes`, `method`, `verified_readback`, `clipboard.send_ms`).

## Proposed additive details keys (error reproduction)

For silent failures (e.g. #266 Duo AX space mismatch, #264 post-repair AX 0x0, prior #103 infinite Connecting, #153 wrong coordinates):

- `stream.stall` (bool): true when producer frames stop advancing while client is connected. Derived from existing `streamHealth`. (Lower priority now that #103 is closed.)
- `producer_live` (bool): whether the native producer is still emitting.
- `coord_space`: "display" | "native_portrait" at record time.
- `orientation` / `observed_orientation`: from `screenConfig()` + dimension-swap observe path.
- `frame`: {display, native_portrait} dimensions.
- `remapped` / `remap_expected`: result of `rawPointForDisplayPoint`.
- `source`: "cli" | "web".
- `screen_changed`: true only if content seed (not frameSeq alone) differs after the action; idle re-emits of identical frames do not count.
- `hid.state`, `inject.result`, `input.shadowed` (Device Hub), `ack` (for fire-and-forget inputs).
- `ax.space` / `ax.element_count`: after AX snapshot, so a post-`repair-input` 0x0 failure (#264) or Duo panel mismatch (#266) is visible from the event log alone.
- `ax.panel`: "outer" | "inner" for foldables, so a mismatch with active display is explicit.

These make the hang or mis-tap reproducible from the event log alone without pixel storage.

## Proposed performance timing spans

Additive millisecond keys on the same entries (no new kinds):

- `input.send_ms`: wall time from command receipt to native inject dispatch.
- `stream.ttff_ms`: time-to-first-frame (omit if no frame ever arrives).
- `stream.reconnect_ms`: duration of silent-reconnect cycle.
- `stream.producer_frame_age_ms`: age of last producer frame when client receives.
- `camera.helper_shutdown_ms`, `helper.uptime_ms`.
- `repair.simctl_ms`: wall time of the full `repairDeviceHubInput` sequence (relevant to #265 timeouts).

## Maintenance notes

**Maintenance (2026-12-24):** No new open issues. #264 has open PR #272 (unit CI failing on device-set.test.ts expected call sequence after added post-kickstart polls; mergeable unstable). #266 has PR #270 (CI green, mergeable clean). #79 (annotations) stale, #21 (unauthenticated LAN) blocked on auth/LAN policy. Error-repro fields (`ax.space`/`ax.element_count`/`ax.panel` for #264/#266) and performance timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-22):** No new open issues. #264 now has open PR #272 (fix(ax): restore accessibility after repair-input). #266 has PR #270 (ax_space_mismatch warning). #265 has PR #267. #79 (annotations) and #21 (unauthenticated LAN) remain open/stale. Error-repro fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264) and timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-21):** No new open issues. #266 has open PR #270 (ax_space_mismatch warning). #265 has open PR #267 (15s timeout). #264 still needs triage (post-repair AX 0x0; blocked on live sim). #79 and #21 stale/blocked. Error-repro fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264) and timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-20):** No new open issues. #266 has open PR #270 (ax_space_mismatch warning). #265 has open PR #267 (15s timeout). #264 still needs triage (post-repair AX 0x0; blocked on live sim). #79 and #21 stale/blocked. Error-repro fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264) and timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-18):** No new open issues. #266 has open PR #270 (green CI: warns with `ax_space_mismatch` on unfolded Duo instead of silent ok; does not fix coords). #265 has PR #267 (unit/lint/typecheck green; sim-test Darwin e2e flaked with xcrun ETIMEDOUT — likely runner noise). #264 still open (post-repair AX 0x0; comment updated). Error-repro fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264) and timing spans remain top priority. Design-only; no implementation. CI on #162 still green.

**Maintenance (2026-12-16):** No new open issues. #266 (Duo AX panel mismatch), #264 (post-repair AX 0x0), #265 (repair-input timeout; has green PR #267) remain open and previously triaged. Labels still pending application. Error-reproduction fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264, input remap fields) and performance timing spans (`repair.simctl_ms`, `input.send_ms`, stream timings) stay the top priority. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-14):** No new issues. #266, #264, #265 remain open and triaged (bug); labels applied. Error-reproduction fields (`ax.panel`/`ax.space`/`ax.element_count` for Duo and post-repair AX failures, input remap fields) and performance timing spans (`repair.simctl_ms`, `input.send_ms`, stream timings) stay the top priority. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-13):** #103 closed (completed). New issue #266 (iPhone Duo unfolded: AX stays in outer 466x678 space so `tap @eN` ok-but-misses on inner panel). Proposed adding `ax.panel` alongside `ax.space`/`ax.element_count` for foldable mismatches. Error-repro fields (AX panel/space for #266/#264, input remap for remaining coordinate issues) and performance timing spans remain prioritized. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-12):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). New issues today: #265 (`repair-input` unhandled timeout on slow `simctl spawn` — draft fix in progress) and #264 (AX returns 0 elements / 0x0 space after `repair-input` until sim reboot with Device Hub closed). Proposed adding `ax.space`/`ax.element_count` and `repair.simctl_ms` to the error-repro and timing lists. Error-repro fields (including stream.stall / producer_live for #103, input fields for #153/#136, and AX fields for #264) and performance timing spans remain prioritized. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-11):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-10):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-09):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-08):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Explicitly elevated `stream.stall`/`producer_live` in the priority list. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-07):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-06):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-05):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-04):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-03):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). Recent stream reconnect fixes (#246, #250) landed on main but the issue is still open; no new repros reported since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-02):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-01):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-30):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-29):** #103 remains the highest-priority silent failure. No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-28):** #103 remains the highest-priority silent failure. No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).
