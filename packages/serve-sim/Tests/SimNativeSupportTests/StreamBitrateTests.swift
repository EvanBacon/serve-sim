import XCTest
@testable import SimNativeSupport

final class StreamBitrateTests: XCTestCase {
    func testIPhoneProScreenGetsEnoughBitsForFullScreenMotion() {
        // 1206x2622 @ 60fps: 6 Mbps starved heavy motion down to ~15 fps with
        // 700+ ms p95 latency; ~19 Mbps sustained 54+ fps in the benchmark.
        XCTAssertEqual(StreamBitrate.average(width: 1206, height: 2622, fps: 60), 18_972_792)
    }

    func testSmallScreensKeepTheFloor() {
        XCTAssertEqual(StreamBitrate.average(width: 396, height: 484, fps: 60), StreamBitrate.minimum)
    }

    func testLargeScreensAreCapped() {
        XCTAssertEqual(StreamBitrate.average(width: 2752, height: 2064, fps: 60), StreamBitrate.maximum)
    }

    func testDegenerateSizesFallBackToTheFloor() {
        XCTAssertEqual(StreamBitrate.average(width: 0, height: 0, fps: 60), StreamBitrate.minimum)
    }

    func testCapClampsTheScaledBitrate() {
        XCTAssertEqual(StreamBitrate.average(width: 1206, height: 2622, fps: 60, cap: 8_000_000), 8_000_000)
    }

    func testCapMayGoBelowTheFloor() {
        XCTAssertEqual(StreamBitrate.average(width: 396, height: 484, fps: 60, cap: 2_000_000), 2_000_000)
    }

    func testCapAboveTheScaledBitrateChangesNothing() {
        XCTAssertEqual(StreamBitrate.average(width: 1206, height: 2622, fps: 60, cap: 50_000_000), 18_972_792)
    }

    func testNonPositiveCapIsIgnored() {
        XCTAssertEqual(StreamBitrate.average(width: 1206, height: 2622, fps: 60, cap: 0), 18_972_792)
        XCTAssertEqual(StreamBitrate.average(width: 1206, height: 2622, fps: 60, cap: nil), 18_972_792)
    }

    func testASlowLinkLowersTheBitrateButNotBelowReadable() {
        XCTAssertEqual(StreamBitrate.scaled(5_000_000, by: 1), 5_000_000)
        XCTAssertEqual(StreamBitrate.scaled(5_000_000, by: 0.5), 2_500_000)
        XCTAssertEqual(StreamBitrate.scaled(5_000_000, by: 0.01), 1_000_000)
        // A cap already under the floor is never raised to it.
        XCTAssertEqual(StreamBitrate.scaled(200_000, by: 0.5), 200_000)
    }

    func testACongestedLinkGetsAQuarterOfThePixelsUntilItRecovers() {
        XCTAssertEqual(StreamBitrate.downscale(from: 1, at: 0.5), 1)
        XCTAssertEqual(StreamBitrate.downscale(from: 1, at: 0.3), 2)
        XCTAssertEqual(StreamBitrate.downscale(from: 2, at: 0.9), 2)
        XCTAssertEqual(StreamBitrate.downscale(from: 2, at: 1), 1)
    }
}
