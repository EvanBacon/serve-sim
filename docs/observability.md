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
`ack`), then performance timing spans as additive keys on the same entries
(`input.send_ms`, `stream.ttff_ms`, `stream.reconnect_ms`,
`stream.producer_frame_age_ms`, `camera.helper_shutdown_ms`,
`helper.uptime_ms`). Clipboard path for #174 follows the same pattern
(`payload_bytes`, `method`, `verified_readback`, `clipboard.send_ms`).

**Maintenance (2026-12-01):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-30):** #103 remains the highest-priority silent failure (infinite Connecting on 0.1.40+). No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-29):** #103 remains the highest-priority silent failure. No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).

**Maintenance (2026-11-28):** #103 remains the highest-priority silent failure. No new repros since last pass. Proposed `stream.stall` + `producer_live` (from existing `streamHealth`) plus omit-on-no-frame for `stream.ttff_ms` continues to be the minimal additive change that makes the hang recordable without new client ingest. Error-repro fields for input (#153, #136) and performance timing spans remain prioritized next. Design-only; no implementation this pass. CI on #162 still green (lint + typecheck).
