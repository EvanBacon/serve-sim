import { afterEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SimulatorStatusBadge } from "../client/components/simulator-status-badge";
import { PHONE_QUERY } from "../client/utils/phone-layout";

const realWindow = (globalThis as { window?: unknown }).window;
afterEach(() => { (globalThis as { window?: unknown }).window = realWindow; });

function render(phone: boolean) {
  (globalThis as { window?: unknown }).window = {
    matchMedia: (query: string) => ({ matches: query === PHONE_QUERY && phone, addEventListener() {}, removeEventListener() {} }),
  };
  return renderToStaticMarkup(
    <SimulatorStatusBadge
      exec={async () => ({ stdout: "", stderr: "", exitCode: 0 })}
      deviceUdid="UDID"
      deviceName="iPhone 17 Pro"
      live
      error={null}
      sidebarOpen={false}
      onToggleSidebar={() => {}}
    />,
  );
}

describe("SimulatorStatusBadge", () => {
  test("shows the device name and status on desktop", () => {
    const html = render(false);
    expect(html).toContain("iPhone 17 Pro");
    expect(html).toContain(">live</span>");
  });

  test("is not rendered on a phone", () => {
    expect(render(true)).toBe("");
  });
});
