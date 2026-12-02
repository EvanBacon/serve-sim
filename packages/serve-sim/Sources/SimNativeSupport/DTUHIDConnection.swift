public enum DTUHIDConnectionError: Error, CustomStringConvertible {
    case closed, reconnecting, disconnected

    public var description: String {
        switch self {
        case .closed: "Simulator input is closed"
        case .reconnecting: "Guest digitizer is reconnecting"
        case .disconnected: "Guest digitizer disconnected"
        }
    }
}

/// Owns the transport choice and coalesces guest connection attempts for one simulator.
public actor DTUHIDConnection<Bridge: Sendable> {
    private var route: DTUHIDRoute
    private let connect: @Sendable () async throws -> Bridge
    private let isConnected: @Sendable (Bridge) -> Bool
    private let onFallback: @Sendable () -> Void
    private let clock = ContinuousClock()
    private let retryDelay: Duration
    private var bridge: Bridge?
    private var connecting: Task<Void, Error>?
    private var retryAfter: ContinuousClock.Instant?
    private var closed = false

    public init(
        route: DTUHIDRoute,
        retryDelay: Duration = .seconds(1),
        connect: @escaping @Sendable () async throws -> Bridge,
        isConnected: @escaping @Sendable (Bridge) -> Bool,
        onFallback: @escaping @Sendable () -> Void = {}
    ) {
        self.route = route
        self.retryDelay = retryDelay
        self.connect = connect
        self.isConnected = isConnected
        self.onFallback = onFallback
    }

    public func usesDirectInput() async -> Bool {
        if route == .pending { _ = try? await resolve() }
        return !closed && route == .direct
    }

    /// Returns nil for legacy sessions. Established direct sessions throw when unavailable.
    public func resolve() async throws -> Bridge? {
        while true {
            guard !closed else { throw DTUHIDConnectionError.closed }
            if route == .legacy { return nil }
            if let bridge, isConnected(bridge) { return bridge }

            if let connecting {
                try await connecting.value
                continue
            }
            if let retryAfter, clock.now < retryAfter {
                throw DTUHIDConnectionError.reconnecting
            }

            bridge = nil
            let attempt = Task { try await connectAndPublish() }
            connecting = attempt
            try await attempt.value
        }
    }

    private func connectAndPublish() async throws {
        // Publish and clear the attempt before waking callers so they all re-check current state.
        defer { connecting = nil }
        do {
            let ready = try await connect()
            guard !closed else { throw DTUHIDConnectionError.closed }
            guard isConnected(ready) else { throw DTUHIDConnectionError.disconnected }
            bridge = ready
            retryAfter = nil
            route.completeProbe(available: true)
        } catch {
            guard !closed else { throw DTUHIDConnectionError.closed }
            if route == .pending {
                route.completeProbe(available: false)
                onFallback()
                return
            }
            retryAfter = clock.now + retryDelay
            throw error
        }
    }

    public func close() {
        closed = true
        connecting?.cancel()
        bridge = nil
    }
}
