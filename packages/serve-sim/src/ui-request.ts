import type { UiRequestHandler } from "./exec-ws";
import { HARDWARE_KEYBOARD_OPTION, UI_OPTIONS, normalizeToggleValue, normalizeUiValue } from "./ui-settings";

/** The slice of a DeviceSession the hardware-keyboard setting needs. */
export interface HardwareKeyboardSession {
  hardwareKeyboardEstimate(): Promise<boolean>;
  setHardwareKeyboard(enabled: boolean): Promise<boolean>;
}

export interface UiRequestDependencies {
  getUiStatus(udid: string): Promise<Record<string, string>>;
  setUiOption(udid: string, option: string, value: string): Promise<void>;
  /**
   * The device's live session, or undefined. Lookup only: a settings read or
   * write must never open capture (it could revive a session that shutdown
   * just closed).
   */
  keyboardSession(udid: string): HardwareKeyboardSession | undefined;
  /** Diagnostic; a throw must not fail the request. */
  recordUiSetting(udid: string, option: string, value: string): void;
}

/**
 * The preview's simulator-settings request: the simctl / ax-tool catalogue,
 * plus the hardware keyboard, which lives on the device session (CoreSimulator
 * HID) rather than in the catalogue.
 */
export function createUiRequestHandler(deps: UiRequestDependencies): UiRequestHandler {
  return async (payload) => {
    const p = (payload ?? {}) as { device?: string; option?: string; value?: string };
    if (typeof p.device !== "string" || !/^[0-9A-Za-z-]+$/.test(p.device)) {
      throw new Error("missing or invalid device udid");
    }
    const udid = p.device;
    if (p.option === undefined) {
      // The estimate is time-boxed by the session, so it never holds up the
      // rest of the panel behind an AX check or a toggle in flight.
      const [status, hardwareKeyboard] = await Promise.all([
        deps.getUiStatus(udid),
        deps.keyboardSession(udid)?.hardwareKeyboardEstimate().catch(() => null) ?? null,
      ]);
      if (hardwareKeyboard != null) status[HARDWARE_KEYBOARD_OPTION] = hardwareKeyboard ? "on" : "off";
      return { status };
    }
    if (p.option === HARDWARE_KEYBOARD_OPTION) {
      const value = typeof p.value === "string" ? normalizeToggleValue(p.value) : null;
      if (value === null) throw new Error(`invalid value for ${p.option}: ${p.value}`);
      const session = deps.keyboardSession(udid);
      if (!session || !await session.setHardwareKeyboard(value === "on")) {
        throw new Error(`Failed to ${value === "on" ? "connect" : "disconnect"} the hardware keyboard`);
      }
      return { ok: true };
    }
    if (!UI_OPTIONS[p.option]) throw new Error(`unknown option: ${p.option}`);
    const value = typeof p.value === "string" ? normalizeUiValue(p.option, p.value) : null;
    if (value === null) throw new Error(`invalid value for ${p.option}: ${p.value}`);
    await deps.setUiOption(udid, p.option, value);
    try {
      deps.recordUiSetting(udid, p.option, value);
    } catch {
      // Event-log recording is diagnostic; it must not fail the UI request.
    }
    return { ok: true };
  };
}
