import XCTest
@testable import SimNativeSupport

final class DeviceHubKeyboardRoutingTests: XCTestCase {
    private let pid: Int32 = 42
    private let deviceHubPath = "/Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/MacOS/DeviceHub"

    private func resolve(
        reported: Int32,
        executablePath: String? = nil,
        matches: [Int32]
    ) -> DeviceHubProcessIdentity? {
        DeviceHubProcessResolver.resolve(
            reportedProcessIdentifier: reported,
            executablePath: executablePath ?? deviceHubPath,
            userIdentifier: 501
        ) { _, _ in matches }
    }

    private func scanned(_ processIdentifier: Int32) -> DeviceHubProcessIdentity {
        DeviceHubProcessIdentity(
            processIdentifier: processIdentifier,
            source: .executableMatch(executablePath: deviceHubPath, userIdentifier: 501)
        )
    }

    func testUsesReportedDeviceHubProcessIdentifierWithoutScanning() {
        var scanned = false
        let resolved = DeviceHubProcessResolver.resolve(
            reportedProcessIdentifier: 501,
            executablePath: deviceHubPath,
            userIdentifier: 501
        ) { _, _ in
            scanned = true
            return [777]
        }

        XCTAssertEqual(resolved, DeviceHubProcessIdentity(processIdentifier: 501, source: .reported))
        XCTAssertFalse(scanned)
    }

    func testReportedProcessIdentifierDoesNotNeedAnExecutablePath() {
        let resolved = DeviceHubProcessResolver.resolve(
            reportedProcessIdentifier: 501,
            executablePath: nil,
            userIdentifier: 501
        ) { _, _ in
            XCTFail("a valid reported pid must not scan")
            return []
        }

        XCTAssertEqual(resolved, DeviceHubProcessIdentity(processIdentifier: 501, source: .reported))
    }

    func testReportedProcessStaysRunningWithoutAnExecutablePathMatch() {
        let process = DeviceHubProcessIdentity(processIdentifier: 501, source: .reported)

        // The process at the pid is never inspected: an unreadable or differently
        // spelled executable path must not push a working setup onto Indigo.
        XCTAssertTrue(process.isRunning(reportedProcessIdentifiers: { [501] }) { _ in
            XCTFail("a reported pid must not be checked by path")
            return nil
        })
        XCTAssertFalse(process.isRunning(reportedProcessIdentifiers: { [] }) { _ in (self.deviceHubPath, 501) })
        XCTAssertFalse(process.isRunning(reportedProcessIdentifiers: { [502] }) { _ in (self.deviceHubPath, 501) })
    }

    func testFallsBackToTheExecutableMatchWhenReportedProcessIdentifierIsInvalid() {
        // NSRunningApplication reports -1 for Device Hub on macOS 27.0.1 + Xcode 27.0.
        XCTAssertEqual(resolve(reported: -1, matches: [68045]), scanned(68045))
        XCTAssertEqual(resolve(reported: 0, matches: [68045, 68045]), scanned(68045))
    }

    func testRefusesMissingOrAmbiguousExecutableMatches() {
        XCTAssertNil(resolve(reported: -1, matches: []))
        XCTAssertNil(resolve(reported: -1, matches: [-1, 0]))
        XCTAssertNil(resolve(reported: -1, matches: [68045, 68046]))
        XCTAssertNil(DeviceHubProcessResolver.resolve(
            reportedProcessIdentifier: -1,
            executablePath: nil,
            userIdentifier: 501
        ) { _, _ in [68045] })
    }

    func testScannedDeviceHubProcessStaysRunningWhileUnchanged() {
        XCTAssertTrue(scanned(68045).isRunning(reportedProcessIdentifiers: { [] }) { pid in
            pid == 68045 ? (self.deviceHubPath, 501) : nil
        })
    }

    func testScannedDeviceHubProcessRejectsExitedOrRecycledPid() {
        let process = scanned(68045)

        // Device Hub exited: nothing runs as that pid any more.
        XCTAssertFalse(process.isRunning(reportedProcessIdentifiers: { [] }) { _ in nil })
        // The pid was recycled by an unrelated executable or another user.
        XCTAssertFalse(process.isRunning(reportedProcessIdentifiers: { [] }) { _ in ("/usr/bin/login", 501) })
        XCTAssertFalse(process.isRunning(reportedProcessIdentifiers: { [] }) { _ in (self.deviceHubPath, 0) })
    }

    func testLatchReusesTheProcessAcrossSequencesWhileItIsRunning() {
        var latch = DeviceHubProcessLatch()
        var resolveCount = 0
        var runningChecks = 0
        let resolve = { () -> DeviceHubProcessIdentity? in
            resolveCount += 1
            return self.scanned(68045)
        }

        // Three sequences (e.g. typing "abc"): one scan, then liveness checks only.
        for _ in 0..<3 {
            let process = latch.acquire(isRunning: { _ in runningChecks += 1; return true }, resolve: resolve)
            XCTAssertEqual(process, scanned(68045))
        }

        XCTAssertEqual(resolveCount, 1)
        XCTAssertEqual(runningChecks, 2)
    }

    func testLatchRescansOnlyAfterTheLivenessCheckFails() {
        var latch = DeviceHubProcessLatch()
        var resolved: [DeviceHubProcessIdentity?] = [scanned(68045), scanned(70001)]
        var resolveCount = 0
        let resolve = { () -> DeviceHubProcessIdentity? in
            resolveCount += 1
            return resolved.removeFirst()
        }

        XCTAssertEqual(latch.acquire(isRunning: { _ in true }, resolve: resolve), scanned(68045))
        // Device Hub relaunched: the latched pid no longer checks out.
        XCTAssertEqual(latch.acquire(isRunning: { $0.processIdentifier != 68045 }, resolve: resolve), scanned(70001))
        XCTAssertEqual(resolveCount, 2)
        XCTAssertEqual(latch.acquire(isRunning: { _ in true }, resolve: resolve), scanned(70001))
        XCTAssertEqual(resolveCount, 2)
    }

    func testLatchHoldsNothingWhenResolutionFailsOrIsInvalidated() {
        var latch = DeviceHubProcessLatch()
        XCTAssertNil(latch.acquire(isRunning: { _ in true }, resolve: { nil }))
        XCTAssertNil(latch.process)

        _ = latch.acquire(isRunning: { _ in true }, resolve: { self.scanned(68045) })
        latch.invalidate()
        var resolveCount = 0
        _ = latch.acquire(isRunning: { _ in true }, resolve: { resolveCount += 1; return self.scanned(68045) })
        XCTAssertEqual(resolveCount, 1)
    }

    func testKeyboardOptOutRequiresDocumentedValue() {
        XCTAssertTrue(DeviceHubKeyboardConfiguration.isDisabled(environmentValue: "1"))
        for value: String? in [nil, "", "0", "false", "true"] {
            XCTAssertFalse(DeviceHubKeyboardConfiguration.isDisabled(environmentValue: value))
        }
    }

    func testRoutesOnlyVisibleTargetWindow() throws {
        let target = window(number: 10, name: "iPhone 17 Pro – iOS 27.0")
        let routed = try DeviceHubWindowRouter.route(
            windows: [target],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro – iOS 27.0"
        ).get()

        XCTAssertEqual(routed, target)
    }

    func testRoutesFocusedTargetAmongMultipleSimulatorWindows() throws {
        let target = window(number: 10, name: "iPhone 17 Pro – iOS 27.0")
        let other = window(number: 11, name: "iPad Air – iOS 27.0")
        let routed = try DeviceHubWindowRouter.route(
            windows: [target, other],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro – iOS 27.0"
        ).get()

        XCTAssertEqual(routed, target)
    }

    func testRejectsNonCanonicalAndLongerDeviceTitles() {
        let result = DeviceHubWindowRouter.route(
            windows: [
                window(number: 10, name: "iPhone 17 Pro"),
                window(number: 11, name: "iPhone 17 Pro Max – iOS 27.0"),
            ],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro – iOS 27.0"
        )

        XCTAssertEqual(result.failure, .targetNotFound)
    }

    func testRejectsTargetThatDoesNotHaveDeviceHubFocus() {
        let result = DeviceHubWindowRouter.route(
            windows: [
                window(number: 11, name: "iPad Air"),
                window(number: 10, name: "iPhone 17 Pro – iOS 27.0"),
            ],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro – iOS 27.0"
        )

        XCTAssertEqual(result.failure, .targetNotFocused(focusedName: "iPad Air"))
    }

    func testRejectsDuplicateDeviceNames() {
        let result = DeviceHubWindowRouter.route(
            windows: [
                window(number: 10, name: "iPhone 17 Pro"),
                window(number: 11, name: "iPhone 17 Pro"),
            ],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro"
        )

        XCTAssertEqual(result.failure, .ambiguousTarget(count: 2))
    }

    func testIgnoresHiddenUtilityAndOtherProcessWindows() {
        let result = DeviceHubWindowRouter.route(
            windows: [
                window(number: 1, name: "iPhone 17 Pro", layer: 1),
                window(number: 2, name: "iPhone 17 Pro", isOnScreen: false),
                DeviceHubWindow(
                    processIdentifier: 99,
                    windowNumber: 3,
                    name: "iPhone 17 Pro"
                ),
            ],
            processIdentifier: pid,
            targetWindowTitle: "iPhone 17 Pro – iOS 27.0"
        )

        XCTAssertEqual(result.failure, .noEligibleWindows)
    }

    func testKeyboardUsageMappingIncludesModifiersAndRejectsUnknownUsage() {
        XCTAssertEqual(HIDKeyboardMapping.macVirtualKeyCode(for: 0x04), 0)
        XCTAssertEqual(HIDKeyboardMapping.macVirtualKeyCode(for: 0x2A), 51)
        XCTAssertEqual(HIDKeyboardMapping.modifier(for: 0xE1), .shift)
        XCTAssertNil(HIDKeyboardMapping.macVirtualKeyCode(for: 0xFFFF))
        XCTAssertNil(HIDKeyboardMapping.modifier(for: 0x04))
    }

    private func window(
        number: UInt32,
        name: String,
        layer: Int = 0,
        isOnScreen: Bool = true
    ) -> DeviceHubWindow {
        DeviceHubWindow(
            processIdentifier: pid,
            windowNumber: number,
            name: name,
            layer: layer,
            isOnScreen: isOnScreen
        )
    }
}

private extension Result {
    var failure: Failure? {
        guard case .failure(let error) = self else { return nil }
        return error
    }
}
