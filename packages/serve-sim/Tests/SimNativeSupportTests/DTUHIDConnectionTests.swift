import XCTest
@testable import SimNativeSupport

final class DTUHIDConnectionTests: XCTestCase {
    private final class Bridge: @unchecked Sendable {
        private let lock = NSLock()
        private var connected = true

        var isConnected: Bool { lock.withLock { connected } }
        func disconnect() { lock.withLock { connected = false } }
    }

    private enum ProbeError: Error { case failed, unexpectedAttempt }

    private actor Probe {
        private var results: [Result<Bridge, ProbeError>]
        private var pending: CheckedContinuation<Bridge, Never>?
        private var started: CheckedContinuation<Void, Never>?
        private var didSuspend = false
        private(set) var attempts = 0

        init(_ results: [Result<Bridge, ProbeError>] = []) {
            self.results = results
        }

        func connect() async throws -> Bridge {
            attempts += 1
            if !results.isEmpty { return try results.removeFirst().get() }
            guard !didSuspend else { throw ProbeError.unexpectedAttempt }
            didSuspend = true
            return await withCheckedContinuation { continuation in
                pending = continuation
                started?.resume()
                started = nil
            }
        }

        func waitUntilPending() async {
            if pending == nil {
                await withCheckedContinuation { started = $0 }
            }
        }

        func complete(with bridge: Bridge) {
            let continuation = pending
            pending = nil
            continuation?.resume(returning: bridge)
        }
    }

    private func connection(
        _ probe: Probe, route: DTUHIDRoute = .pending, retryDelay: Duration = .zero
    ) -> DTUHIDConnection<Bridge> {
        DTUHIDConnection(
            route: route, retryDelay: retryDelay,
            connect: { try await probe.connect() },
            isConnected: { $0.isConnected }
        )
    }

    func testLegacyRouteSkipsProbe() async throws {
        let probe = Probe([.success(Bridge())])
        let connection = connection(probe, route: .legacy)
        let bridge = try await connection.resolve()
        let attempts = await probe.attempts
        XCTAssertNil(bridge)
        XCTAssertEqual(attempts, 0)
    }

    func testFailedStartupProbeKeepsLegacyForSession() async throws {
        let probe = Probe([.failure(.failed), .success(Bridge())])
        let connection = connection(probe)
        let first = try await connection.resolve()
        let second = try await connection.resolve()
        let usesDirect = await connection.usesDirectInput()
        let attempts = await probe.attempts
        XCTAssertNil(first)
        XCTAssertNil(second)
        XCTAssertFalse(usesDirect)
        XCTAssertEqual(attempts, 1)
    }

    func testEstablishedDirectRouteRecoversAfterFailedReconnect() async throws {
        let original = Bridge()
        let replacement = Bridge()
        let probe = Probe([.success(original), .failure(.failed), .success(replacement)])
        let connection = connection(probe)
        let first = try await connection.resolve()
        XCTAssertTrue(first === original)
        original.disconnect()
        do {
            _ = try await connection.resolve()
            XCTFail("Expected the reconnect failure")
        } catch ProbeError.failed {}
        let usesDirect = await connection.usesDirectInput()
        let recovered = try await connection.resolve()
        let attempts = await probe.attempts
        XCTAssertTrue(usesDirect)
        XCTAssertTrue(recovered === replacement)
        XCTAssertEqual(attempts, 3)
    }

    func testFailedReconnectBlocksProbesDuringCooldown() async throws {
        let original = Bridge()
        let probe = Probe([.success(original), .failure(.failed), .success(Bridge())])
        let connection = connection(probe, retryDelay: .seconds(60))
        _ = try await connection.resolve()
        original.disconnect()
        do {
            _ = try await connection.resolve()
            XCTFail("Expected the reconnect failure")
        } catch ProbeError.failed {}
        do {
            _ = try await connection.resolve()
            XCTFail("Expected the cooldown to block reconnecting")
        } catch DTUHIDConnectionError.reconnecting {}
        let attempts = await probe.attempts
        XCTAssertEqual(attempts, 2)
    }

    func testConcurrentCallersShareTheReplacementConnection() async throws {
        let original = Bridge()
        let replacement = Bridge()
        let probe = Probe([.success(original)])
        let connection = connection(probe)
        _ = try await connection.resolve()
        original.disconnect()
        async let first = connection.resolve()
        await probe.waitUntilPending()
        async let second = connection.resolve()
        await probe.complete(with: replacement)
        let (firstBridge, secondBridge) = try await (first, second)
        let attempts = await probe.attempts
        XCTAssertTrue(firstBridge === replacement)
        XCTAssertTrue(secondBridge === replacement)
        XCTAssertEqual(attempts, 2)
    }

    func testCloseRejectsAProbeThatFinishesAfterClose() async throws {
        let probe = Probe()
        let connection = connection(probe)
        async let pending = connection.resolve()
        await probe.waitUntilPending()
        await connection.close()
        await probe.complete(with: Bridge())
        do {
            _ = try await pending
            XCTFail("Expected the in-flight request to fail after close")
        } catch DTUHIDConnectionError.closed {}
        do {
            _ = try await connection.resolve()
            XCTFail("Expected subsequent requests to fail after close")
        } catch DTUHIDConnectionError.closed {}
    }
}
