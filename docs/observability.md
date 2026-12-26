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
- `screen_changed`: monotonic frame seq + content seed written back via `updateEventLogEvent` after the tap. Cheap, no pixels stored.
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

Record durations (ms) on the event log or a lightweight span tree. Omitted when not measured.

- `ttff_ms`: time-to-first-frame from helper start.
- `inject.send_ms` / `inject.roundtrip_ms`: from CLI/web command to native injector ack (where acks exist).
- `camera.frame_interval_ms`: observed interval on camera injection path.
- `helper.start_ms` / `helper.stop_ms`.
- `reconnect_ms`: from disconnect to next healthy stream.

## Readback

- HTTP, SSE, CLI. Envelope gains optional `schema_version`.
- Local event log on by default. Remote OTLP export is opt-in only via a serve-sim-specific variable (never inherits stray `OTEL_EXPORTER_OTLP_ENDPOINT`).
- Debug: `DEBUG=serve-sim:*`, `SERVE_SIM_DEBUG_HID`. No `SERVE_SIM_DEBUG`.

## Privacy / security prerequisite

Auth that makes `GET /api/event-log` and CLI safe off-loopback comes from the serve-sim auth/exec security fix. Merge that first before relying on remote readback.

## Test plan

Against existing `event-log`, `device-hub-input`, and `helper-lifecycle` tests. Add cases for Duo AX space mismatch and screen_changed seed.

Design-only. Field additions are small, additive, and pinned to named hooks (`recordTouchEvent`, `onSharedMjpegFrame`, `updateEventLogEvent`, etc.).