import XCTest
@testable import SimNativeSupport

final class HIDDeliveryGateTests: XCTestCase {
    // SimDeviceState raw values from CoreSimulator.
    private let shutdown = 1, booting = 2, booted = 3, shuttingDown = 4

    func testDeliversWhileBooted() {
        let gate = HIDDeliveryGate { 3 }
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testDeliversWhenStateIsUnreadable() {
        // A CoreSimulator without a readable `state` keeps the old behaviour.
        let gate = HIDDeliveryGate { nil }
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testDropsOnceTheDeviceStartsShuttingDown() {
        // `simctl shutdown` flips SimDevice.state to Shutting Down within
        // ~100ms, while SimDeviceLegacyHIDClient keeps accepting sends.
        var state = booted
        let gate = HIDDeliveryGate { state }
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
        state = shuttingDown
        XCTAssertEqual(gate.admit(), .drop(log: "[hid] Dropping input: simulator is Shutting Down (state 4), not Booted"))
        state = shutdown
        XCTAssertEqual(gate.admit(), .drop(log: "[hid] Dropping input: simulator is Shutdown (state 1), not Booted"))
    }

    func testLogsOnlyTheFirstDropPerState() {
        let gate = HIDDeliveryGate { 1 }
        guard case .drop(let first) = gate.admit() else { return XCTFail("expected drop") }
        XCTAssertNotNil(first)
        XCTAssertEqual(gate.admit(), .drop(log: nil))
        XCTAssertEqual(gate.admit(), .drop(log: nil))
    }

    func testLogsAgainAfterTheDeviceRecovers() {
        var state = shutdown
        let gate = HIDDeliveryGate { state }
        _ = gate.admit()
        state = booted
        XCTAssertEqual(gate.admit(), .deliver(reconnect: true))
        state = shutdown
        guard case .drop(let log) = gate.admit() else { return XCTFail("expected drop") }
        XCTAssertNotNil(log)
    }

    func testBootingAndUnknownStatesAreNotBooted() {
        let booting = self.booting
        XCTAssertNotEqual(HIDDeliveryGate { booting }.admit(), .deliver(reconnect: false))
        guard case .drop(let log) = HIDDeliveryGate(readState: { 99 }).admit() else { return XCTFail("expected drop") }
        XCTAssertEqual(log, "[hid] Dropping input: simulator is state 99, not Booted")
    }

    // MARK: - Reconnect after the device comes back

    func testReturnToBootedAfterADropAsksForOneReconnect() {
        // The cached SimDeviceLegacyHIDClient's port died with the old boot;
        // it keeps failing with HIDError 3 even once the device reads Booted.
        var state = booted
        let gate = HIDDeliveryGate { state }
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
        state = shuttingDown
        _ = gate.admit()
        state = shutdown
        _ = gate.admit()
        state = booting
        _ = gate.admit()
        state = booted
        XCTAssertEqual(gate.admit(), .deliver(reconnect: true))
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testStateNotificationWithoutAnyInputStillAsksForReconnect() {
        // Shutdown + boot with no input in between: admit() only ever sees
        // Booted, so the device_state notification is the signal.
        let gate = HIDDeliveryGate { 3 }
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
        gate.noteNotification(["notification": "device_state", "new_state": NSNumber(value: shuttingDown), "prev_state": NSNumber(value: booted)])
        gate.noteNotification(["notification": "device_state", "new_state": NSNumber(value: booted), "prev_state": NSNumber(value: booting)])
        XCTAssertEqual(gate.admit(), .deliver(reconnect: true))
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testUnrelatedNotificationsDoNotReconnect() {
        let gate = HIDDeliveryGate { 3 }
        gate.noteNotification(["notification": "availableDevices_changed"])
        gate.noteNotification(["notification": "device_state", "new_state": NSNumber(value: booted)])
        gate.noteNotification(["notification": "SimDeviceNotificationType_BootStatus", "new_state": NSNumber(value: shutdown)])
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testClientDisconnectAsksForReconnectEvenWithUnreadableState() {
        let gate = HIDDeliveryGate { nil }
        gate.noteClientDisconnected()
        XCTAssertEqual(gate.admit(), .deliver(reconnect: true))
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false))
    }

    func testReconnectIsHeldUntilTheDeviceIsBooted() {
        var state = shutdown
        let gate = HIDDeliveryGate { state }
        gate.noteClientDisconnected()
        guard case .drop = gate.admit() else { return XCTFail("expected drop") }
        state = booted
        XCTAssertEqual(gate.admit(), .deliver(reconnect: true))
    }

    func testOnlyHIDError3CountsAsDisconnected() {
        let domain = "SimulatorKit.SimDeviceLegacyHIDClient.HIDError"
        XCTAssertTrue(HIDDeliveryGate.isClientDisconnected(domain: domain, code: 3))
        // HIDError 2 shows up for a fresh client while the guest is still
        // finishing boot; the same client works seconds later.
        XCTAssertFalse(HIDDeliveryGate.isClientDisconnected(domain: domain, code: 2))
        XCTAssertFalse(HIDDeliveryGate.isClientDisconnected(domain: NSPOSIXErrorDomain, code: 3))
    }


    func testTimedOutStateReadDropsInput() {
        let hold = NSCondition()
        var stuck = true
        let gate = HIDDeliveryGate(readState: {
            hold.lock()
            while stuck { hold.wait() }
            hold.unlock()
            return 3
        }, timeout: 0.05)
        let t0 = Date()
        guard case .drop(let log) = gate.admit() else { return XCTFail("expected drop") }
        XCTAssertEqual(log, "[hid] Dropping input: simulator state could not be read in time")
        XCTAssertLessThan(Date().timeIntervalSince(t0), 0.2)
        // Same in-flight read: no second log, still a drop, still fast.
        XCTAssertEqual(gate.admit(), .drop(log: nil))
        hold.lock(); stuck = false; hold.broadcast(); hold.unlock()
        // After the stuck read finishes (Booted) the next admit delivers
        // without a reconnect: a slow read is not a trip out of Booted.
        let deadline = Date().addingTimeInterval(1)
        var last: HIDDeliveryGate.Decision?
        while Date() < deadline {
            last = gate.admit()
            if case .deliver = last { break }
            Thread.sleep(forTimeInterval: 0.01)
        }
        XCTAssertEqual(last, .deliver(reconnect: false))
    }

    /// First tap after a fresh boot: the begin's state read finished, the
    /// end's stalled past the timeout. Dropping only the end left the finger
    /// down (a long-press, then SpringBoard edit mode; 4/80 trials).
    func testTimedOutStateReadStillDeliversATouchUp() {
        let hold = NSCondition()
        var stuck = false
        let gate = HIDDeliveryGate(readState: {
            hold.lock()
            while stuck { hold.wait() }
            hold.unlock()
            return 3
        }, timeout: 0.05)
        XCTAssertEqual(gate.admit(), .deliver(reconnect: false)) // begin
        hold.lock(); stuck = true; hold.unlock()
        let t0 = Date()
        XCTAssertEqual(gate.admit(release: true), .deliver(reconnect: false)) // end
        XCTAssertLessThan(Date().timeIntervalSince(t0), 0.2)
        // New input is still dropped while the read is stuck.
        XCTAssertEqual(gate.admit(), .drop(log: "[hid] Dropping input: simulator state could not be read in time"))
        XCTAssertEqual(gate.admit(release: true), .deliver(reconnect: false))
        hold.lock(); stuck = false; hold.broadcast(); hold.unlock()
    }

    func testATouchUpIsStillDroppedWhenTheDeviceIsNotBootedOrNeedsAReconnect() {
        var state = 4
        let hold = NSCondition()
        var stuck = false
        let gate = HIDDeliveryGate(readState: {
            hold.lock()
            while stuck { hold.wait() }
            hold.unlock()
            return state
        }, timeout: 0.05)
        // A completed non-Booted read drops a touch-up like any input.
        guard case .drop = gate.admit(release: true) else { return XCTFail("expected drop while Shutting Down") }
        // A stalled read after that must not send the up to the dead client.
        state = 3
        hold.lock(); stuck = true; hold.unlock()
        guard case .drop = gate.admit(release: true) else { return XCTFail("expected drop pending reconnect") }
        hold.lock(); stuck = false; hold.broadcast(); hold.unlock()
    }

    func testIsClientNotReadyIsHIDError2() {
        let domain = "SimulatorKit.SimDeviceLegacyHIDClient.HIDError"
        XCTAssertTrue(HIDDeliveryGate.isClientNotReady(domain: domain, code: 2))
        XCTAssertFalse(HIDDeliveryGate.isClientNotReady(domain: domain, code: 3))
        XCTAssertFalse(HIDDeliveryGate.isClientNotReady(domain: NSPOSIXErrorDomain, code: 2))
    }
}
