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

**Maintenance (2026-12-25):** No new open issues (3 total). #266 has PR #270 (ax_space_mismatch warning; CI green, mergeable clean). #264 closed via merged #272. #79 (annotations) stale, #21 (unauthenticated LAN) blocked on auth/LAN policy. Error-repro fields (`ax.space`/`ax.element_count`/`ax.panel` for #266) and performance timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-24):** No new open issues. #264 has open PR #272 (unit CI failing on device-set.test.ts expected call sequence after added post-kickstart polls; mergeable unstable). #266 has PR #270 (CI green, mergeable clean). #79 (annotations) stale, #21 (unauthenticated LAN) blocked on auth/LAN policy. Error-repro fields (`ax.space`/`ax.element_count`/`ax.panel` for #264/#266) and performance timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).

**Maintenance (2026-12-22):** No new open issues. #264 now has open PR #272 (fix(ax): restore accessibility after repair-input). #266 has PR #270 (ax_space_mismatch warning). #265 has PR #267. #79 (annotations) and #21 (unauthenticated LAN) remain open/stale. Error-repro fields (`ax.panel`/`ax.space`/`ax.element_count` for #266/#264) and timing spans remain top priority. Design-only; no implementation. CI on #162 still green (lint + typecheck).
