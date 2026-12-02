/// Selects the input transport for the lifetime of a simulator session.
public enum DTUHIDRoute: Equatable, Sendable {
    case legacy, pending, direct

    public init(setting: String?, runtimeName: String?, isDuo: Bool) {
        self = setting == "1" && runtimeName?.hasPrefix("iOS ") == true && !isDuo ? .pending : .legacy
    }

    public mutating func completeProbe(available: Bool) {
        guard self == .pending else { return }
        self = available ? .direct : .legacy
    }
}
