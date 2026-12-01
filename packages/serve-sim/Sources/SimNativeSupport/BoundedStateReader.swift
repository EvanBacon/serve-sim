import Foundation

/// Runs a `SimDevice.state` probe (or a test double) without stalling the HID
/// input path.
///
/// `-[SimDevice state]` is usually a cheap in-process KVC read, and locally it
/// leaves Booted within ~100ms of `simctl shutdown`. On some hosts the same
/// read blocks for several seconds because shutdown holds a CoreSimulator
/// lock — CI on macos-26 recorded the first post-shutdown `tap` returning
/// only after 6.3s. A synchronous read on the injector's actor queue would
/// hang the ack that long. This reader runs the probe on a private queue,
/// waits up to `timeout` from the read's start, coalesces overlapping probes
/// onto one in-flight read, and reports `.timedOut` so the gate can drop the
/// input instead. On a loaded host the read can also be late for a plainer
/// reason: its queue is not scheduled for 100-400ms. Callers that cannot
/// afford a spurious drop pass a longer per-probe budget.
public final class BoundedStateReader: @unchecked Sendable {
    public enum Probe: Equatable, Sendable {
        case ready(Int?)
        case timedOut
    }

    public static let defaultTimeout: TimeInterval = 0.1

    private let read: () -> Int?
    private let timeout: TimeInterval
    private let queue: DispatchQueue
    private let lock = NSCondition()
    /// Waiters hold the `Flight` they joined, so a later probe starting a
    /// new read cannot reset this flight's completion out from under them.
    private final class Flight {
        let startedAt = Date()
        var finished = false
        var value: Int?
    }
    private var inFlight: Flight?
    /// Callers currently inside `probe()`. Tests read this through the
    /// locked getter so they do not race the probe threads.
    private var waiterCountStorage = 0
    var waiterCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return waiterCountStorage
    }

    public init(timeout: TimeInterval = BoundedStateReader.defaultTimeout, read: @escaping () -> Int?) {
        self.timeout = timeout
        self.read = read
        self.queue = DispatchQueue(label: "hid-delivery-gate.state", qos: .userInteractive)
    }

    /// Waits for the state until `timeout` (default: the reader's) has
    /// passed since the in-flight read started. A caller that joins a read
    /// started earlier only waits out what is left of its own budget, so a
    /// stuck read costs one wait, not one per tap. A caller with a longer
    /// budget still waits for a read that a shorter-budget caller already
    /// gave up on.
    public func probe(timeout: TimeInterval? = nil) -> Probe {
        lock.lock()
        defer { lock.unlock() }
        waiterCountStorage += 1
        defer { waiterCountStorage -= 1 }

        let flight: Flight
        if let current = inFlight {
            flight = current
        } else {
            flight = Flight()
            inFlight = flight
            let read = self.read
            queue.async { [self] in
                let result = read()
                self.lock.lock()
                flight.value = result
                flight.finished = true
                if self.inFlight === flight {
                    self.inFlight = nil
                }
                self.lock.broadcast()
                self.lock.unlock()
            }
        }

        let deadline = flight.startedAt.addingTimeInterval(timeout ?? self.timeout)
        while !flight.finished {
            // Recheck `finished` after an expired wait: on a loaded host the
            // read and this waiter can both be descheduled past the deadline,
            // and a value that is already there is not a timeout.
            if !lock.wait(until: deadline) && !flight.finished {
                return .timedOut
            }
        }
        return .ready(flight.value)
    }
}
