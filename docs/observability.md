# Observability design

Design for additive diagnostics on the existing event log (`src/event-log.ts`, `GET /api/event-log`, SSE `/api/event-log/events`, `serve-sim event-log --json`). No runtime behavior change until implemented separately. All new fields are optional, non-fatal, and preserve existing privacy/remote-access gates.

## Priority 1: Error-reproduction fields

These make silent failures (taps that return ok but do nothing, #153 / #172 / #266 Duo AX space mismatch, #128 stream watchdog, #143 helper exit) reproducible from the log alone.

### Touch / input (#153, #266)
- `coord_space`: "display" | "ax" | "native_portrait" — space of the recorded point.
- `orientation`: from `screenConfig()` at record time; kept current on rotation via `onSharedMjpegFrame` dimension-swap or Duo orientation poll.
- `frame`: {display, native_portrait} dimensions.
- `remapped`: true if `rawPointForDisplayPoint` adjusted the point.
- `source`: "cli" | "web".
- `ax.space` / `ax.panel`: for foldables, the AX space actually queried (outer vs inner). On unfolded Duo mismatch, log `ax_space_mismatch` warning instead of silent ok.
- `screen_changed`: boolean derived from a cheap content seed (e.g. perceptual hash or frame fingerprint) of the MJPEG frame at tap start vs. after settle/timeout. Written back via `updateEventLogEvent`. Does **not** rely on frameSeq advancement alone, because the native capture re-emits identical frames on idle (~200 ms). No pixels stored.
- `inject.ack`: "received" | "dispatched" | "none" (fire-and-forget for most opcodes). Proves server received the frame, not that guest UI reacted.
- `inject.guest_effect`: opt-in local-only "changed" | "unchanged" (never remote by default).

### HID health + Device Hub
- `hid.state`: "ok" | "shadowed" | "stale". From `isDeviceHubInputShadowed` / `com.apple.coredevice.dtuhidd.active`.
- Surface in `--list` even when full telemetry is off.

### Helper / stream lifecycle (#128, #143, #102)
- `helper.exit_code`, `helper.signal`, `classifyStaleState`.
- Stream watchdog is on the `fetch()` reader (not `<img>`).
- Supervising parent captures exit; SIGPIPE already ignored.

## Priority 2: Performance timing spans

Record durations (ms) on the event log or a lightweight span tree. Omitted when not measured. Prefer wall-clock around named hooks so agents can spot regressions without full OTEL.

- `ttff_ms`: time-to-first-frame from helper start (from `startSimulator` to first `onSharedMjpegFrame`).
- `inject.send_ms` / `inject.roundtrip_ms`: from CLI/web command receipt to native injector call / ack (where acks exist; most opcodes are fire-and-forget).
- `camera.frame_interval_ms`: observed interval on camera injection path.
- `helper.start_ms` / `helper.stop_ms`: process spawn to ready / shutdown duration.
- `reconnect_ms`: from stream disconnect (watchdog or network) to next healthy frame.
- `ax.snapshot_ms`: time for AX tree query (useful for Duo panel selection latency).
- Optional lightweight span parent/child for a single command (e.g. `tap` → inject → settle) when debug logging is on.

## Readback

- HTTP, SSE, CLI. Envelope gains optional `schema_version`.
- Local event log on by default. Remote OTLP export is opt-in only via a serve-sim-specific variable (never inherits stray `OTEL_EXPORTER_OTLP_ENDPOINT`).
- Debug: `DEBUG=serve-sim:*`, `SERVE_SIM_DEBUG_HID`. No `SERVE_SIM_DEBUG`.

## Privacy / security prerequisite

Auth that makes `GET /api/event-log` and CLI safe off-loopback comes from the serve-sim auth/exec security fix. Merge that first before relying on remote readback.

## Test plan

Against existing `event-log`, `device-hub-input`, and `helper-lifecycle` tests. Add cases for Duo AX space mismatch and screen_changed content-seed (identical frames must not set true).

Design-only. Field additions are small, additive, and pinned to named hooks (`recordTouchEvent`, `onSharedMjpegFrame`, `updateEventLogEvent`, etc.).
