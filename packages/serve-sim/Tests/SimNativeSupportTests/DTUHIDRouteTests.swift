import XCTest
@testable import SimNativeSupport

final class DTUHIDRouteTests: XCTestCase {
    func testDefaultAndUnsupportedDevicesKeepExistingTransport() {
        XCTAssertEqual(DTUHIDRoute(setting: nil, runtimeName: "iOS 27.2", isDuo: false), .legacy)
        XCTAssertEqual(DTUHIDRoute(setting: "0", runtimeName: "iOS 27.2", isDuo: false), .legacy)
        XCTAssertEqual(DTUHIDRoute(setting: "1", runtimeName: "iOS 27.2", isDuo: true), .legacy)
        XCTAssertEqual(DTUHIDRoute(setting: "1", runtimeName: "watchOS 27.2", isDuo: false), .legacy)
    }

    func testFailedInitialProbeSelectsLegacyForSession() {
        var route = DTUHIDRoute(setting: "1", runtimeName: "iOS 27.2", isDuo: false)
        XCTAssertEqual(route, .pending)
        route.completeProbe(available: false)
        XCTAssertEqual(route, .legacy)
        route.completeProbe(available: true)
        XCTAssertEqual(route, .legacy)
    }

    func testEstablishedDirectRouteNeverSwitchesDuringInput() {
        var route = DTUHIDRoute(setting: "1", runtimeName: "iOS 27.2", isDuo: false)
        route.completeProbe(available: true)
        XCTAssertEqual(route, .direct)
        route.completeProbe(available: false)
        XCTAssertEqual(route, .direct)
    }
}
