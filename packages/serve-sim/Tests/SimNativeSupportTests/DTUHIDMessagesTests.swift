import XCTest
import XPC
@testable import SimNativeSupport

final class DTUHIDMessagesTests: XCTestCase {
    func testTouchWireTypesAndPhases() throws {
        for (type, phase): (String, UInt64) in [("begin", 0), ("move", 1), ("end", 2)] {
            let message = try XCTUnwrap(DTUHIDMessages.touch(type: type, x: 0.2, y: 0.8, edge: 3))
            XCTAssertEqual(String(cString: xpc_dictionary_get_string(message, "messageType")!), "IndigoDigitizerEvent")
            let payload = try XCTUnwrap(xpc_dictionary_get_value(message, "payload"))
            XCTAssertTrue(xpc_get_type(xpc_dictionary_get_value(payload, "eventType")!) == XPC_TYPE_UINT64)
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "eventType"), phase)
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "edge"), 3)
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "target"), 0)
            XCTAssertNil(xpc_dictionary_get_value(payload, "pointTwo"))
            let point = try XCTUnwrap(xpc_dictionary_get_value(payload, "pointOne"))
            XCTAssertEqual(xpc_dictionary_get_double(point, "x"), 0.2)
            XCTAssertEqual(xpc_dictionary_get_double(point, "y"), 0.8)
        }
        XCTAssertNil(DTUHIDMessages.touch(type: "invalid", x: 0, y: 0))
    }

    func testKeyboardStateIsOneBasedAndEnvelopeIsNotBarrier() throws {
        for (down, state): (Bool, UInt64) in [(true, 1), (false, 2)] {
            let message = DTUHIDMessages.key(usage: 4, down: down)
            XCTAssertFalse(xpc_dictionary_get_bool(message, "isBarrier"))
            XCTAssertEqual(String(cString: xpc_dictionary_get_string(message, "featureIdentifier")!), DTUHIDMessages.service)
            let payload = try XCTUnwrap(xpc_dictionary_get_value(message, "payload"))
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "state"), state)
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "usageCode"), 4)
        }
    }

    // Wire fixture from Meta idb's SimulatorDTUHIDTransportTests at 0ce1850f.
    // Its XPCEncoder uses doubles for coordinates and UInt64 for edge/target.
    func testTouchMatchesReferenceEncoderFixture() throws {
        let actual = try XCTUnwrap(DTUHIDMessages.touch(type: "begin", x: 0.25, y: 0.75))
        let point = xpc_dictionary_create(nil, nil, 0)
        xpc_dictionary_set_double(point, "x", 0.25)
        xpc_dictionary_set_double(point, "y", 0.75)

        let payload = xpc_dictionary_create(nil, nil, 0)
        xpc_dictionary_set_value(payload, "pointOne", point)
        xpc_dictionary_set_uint64(payload, "eventType", 0)
        xpc_dictionary_set_uint64(payload, "edge", 0)
        xpc_dictionary_set_uint64(payload, "target", 0)

        let fixture = xpc_dictionary_create(nil, nil, 0)
        xpc_dictionary_set_string(fixture, "messageType", "IndigoDigitizerEvent")
        xpc_dictionary_set_string(fixture, "featureIdentifier", "com.apple.coredevice.feature.remote.hid.digitizer")
        xpc_dictionary_set_bool(fixture, "isBarrier", false)
        xpc_dictionary_set_value(fixture, "payload", payload)
        XCTAssertTrue(xpc_equal(actual, fixture))
    }

    func testBrowserEdgesMapToTheReferenceGuestEdgeValues() throws {
        for (browserEdge, guestEdge): (UInt32, UInt64) in [(0, 0), (1, 2), (2, 1), (3, 3), (4, 4)] {
            let event = try XCTUnwrap(DTUHIDMessages.touch(type: "begin", x: 0.5, y: 0.99, edge: browserEdge))
            let payload = try XCTUnwrap(xpc_dictionary_get_value(event, "payload"))
            XCTAssertEqual(xpc_dictionary_get_uint64(payload, "edge"), guestEdge)
        }
    }

    func testSecondContactIsExplicit() throws {
        let message = try XCTUnwrap(DTUHIDMessages.touch(type: "begin", x: 0.1, y: 0.2, second: CGPoint(x: 0.7, y: 0.9)))
        let payload = try XCTUnwrap(xpc_dictionary_get_value(message, "payload"))
        let point = try XCTUnwrap(xpc_dictionary_get_value(payload, "pointTwo"))
        XCTAssertEqual(xpc_dictionary_get_double(point, "x"), 0.7)
        XCTAssertEqual(xpc_dictionary_get_double(point, "y"), 0.9)
    }
}
