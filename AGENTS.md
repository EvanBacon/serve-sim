For driving a simulator with the serve-sim CLI (attach, accessibility refs, the persistent control process, `repair-input`, recording and the rolling buffer, delivery failures), see [skills/serve-sim/references/agent-guide.md](skills/serve-sim/references/agent-guide.md). The notes below are for contributing to this repo.

- Test-driven development where possible.
- Prefer kebab-case for all TS/JS files.
- Avoid low-opacity for icons.
- Only support maintained Node.js LTS releases (currently Node 20+). Don't add
  workarounds for end-of-life Node versions; rely on `ws` (a dependency) rather
  than a global `WebSocket` so the middleware works across supported runtimes.

## Native build notes

- Build native changes with `bun run packages/serve-sim/build.ts`. This rebuilds
  the bundled JS, compiled CLI, camera dylib/helper, AX settings helper, and the
  N-API addon at `packages/serve-sim/dist/native/serve-sim-native.node`.
- After changing Swift/ObjC++ native code, restart any running `serve-sim`
  process. The `.node` addon is loaded once per process, so rebuilding alone
  does not update an already-running server.
- When validating local native changes, run the rebuilt local CLI
  (`node packages/serve-sim/dist/serve-sim.js ...` or the compiled binary in
  `packages/serve-sim/dist/`) rather than `npx serve-sim` or a globally
  installed binary.

## E2E testing with agent-browser

If you are codex, run in the in-app Codex browser instead of using agent-browser. Only use agent-browser when developing from TUIs like Claude Code.

The serve-sim web UI streams the iOS Simulator and forwards clicks, so end-to-end
behavior can be driven from a browser with the `agent-browser` CLI:

1. Build: `bun run packages/serve-sim/build.ts`.
2. Boot a simulator and start the server: `node packages/serve-sim/dist/serve-sim.js --port 3399`.
3. Drive the UI: `agent-browser open http://localhost:3399`, then `snapshot`,
   `click @eN`, `upload input[type=file] <path>`, `screenshot <path>`, etc.
4. Tap inside the simulator with `agent-browser mouse move <x> <y> && mouse down && mouse up`
   — the canvas isn't in the AX tree, so use pixel coordinates from a screenshot.

## E2E testing via the serve-sim CLI

For headless flows that don't need the browser, drive the simulator entirely
through `serve-sim` subcommands against a running server:

- `serve-sim tap <x> <y> [-d udid]` — single-shot tap at normalized (0..1)
  screen coords. Prefer this over `serve-sim gesture` for simple taps.
- `serve-sim gesture '<json>' [-d udid]` — for drags, swipes, or multi-step
  gestures. Pass the whole touch sequence (`begin` → `move` × N → `end`) as one
  JSON array in a single call; the CLI sends every step in order, waiting each
  step's `delayMs` (default 16ms) before the next step; the last step's
  `delayMs` adds no wait before the CLI returns. A legacy single `{...}` object is still
  accepted. Don't split a touch across calls — the finger stays down between
  them and the held `begin` registers as a long-press. See
  [skills/serve-sim/references/gestures.md](skills/serve-sim/references/gestures.md).
- `serve-sim button [home|lock|…] [-d udid]` — hardware button.
- `serve-sim camera …` — inject the dylib, hot-swap source, toggle mirror.
- `serve-sim ui <option> [value] [-d udid]` — simulator-wide UI options
  (appearance, liquid-glass, color-filter, text-size, reduce-motion,
  increase-contrast, show-borders, reduce-transparency, voiceover); `ui status
--json` dumps all. Verify sets via `simctl ui <udid> <option>` readback or
  `simctl spawn <udid> defaults read` on com.apple.Accessibility /
  com.apple.mediaaccessibility / com.apple.UIKit.
- `xcrun simctl openurl booted <url>` — deep-link into apps (faster than
  tapping through Expo Go's recent-projects list).

Typical camera e2e flow: rebuild, `camera --stop-webcam`, `simctl terminate`
the app, `camera <bundleId> --file <img> --mirror on` to re-inject, `openurl`
to load the project, `tap 0.5 0.9` for the shutter, then read the saved JPEG
off disk to verify (see the path under "agent-browser" above).

## Duo regression contract

- For changes to Duo rendering, input, controls, or capture, consult
  [the expected-behavior checklist](.agents/skills/serve-sim-duo-verification/references/expected-behavior.md).
  Update it when intended behavior changes and validate the relevant checks.
