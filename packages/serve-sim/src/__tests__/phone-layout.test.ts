import { describe, expect, test } from "bun:test";
import { IMMERSIVE_EXIT_SPACE, PHONE_CHROME_HEIGHT, immersiveLayout, phoneFrameWidth } from "../client/utils/phone-layout";

const IPHONE = 1206 / 2622;

describe("phone layout", () => {
  test("the device fills a phone down to its actions", () => {
    const width = phoneFrameWidth(390, 844, IPHONE);
    expect(width).toBeGreaterThan(340);
    expect(width).toBeLessThanOrEqual(366);
    expect(width / IPHONE).toBeLessThanOrEqual(844 - PHONE_CHROME_HEIGHT);
  });

  test("fullscreen is larger and keeps the exit button off the device", () => {
    const { width, exit } = immersiveLayout(390, 844, IPHONE);
    expect(width).toBeGreaterThan(phoneFrameWidth(390, 844, IPHONE));
    expect(exit).toBe("below");
    expect(width / IPHONE).toBeLessThanOrEqual(844 - IMMERSIVE_EXIT_SPACE);
  });

  test("the exit moves to the side margin when there is one", () => {
    // Landscape phone, portrait device.
    expect(immersiveLayout(844, 390, IPHONE)).toEqual({ width: Math.floor(390 * IPHONE), exit: "side" });
  });

  test("a landscape device is limited by width", () => {
    expect(immersiveLayout(390, 844, 1 / IPHONE)).toEqual({ width: 390, exit: "below" });
  });
});
