/*
 Guest XPC connection sequence adapted from Meta idb.

MIT License

Copyright (c) Meta Platforms, Inc. and affiliates.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
import Foundation
import ObjectiveC
import XPC
import Darwin
import SimNativeSupport

/// Xcode 27's guest digitizer transport. Protocol reference: Meta idb's
/// FBSimulatorControl/HID/DTUHIDModels.swift and XPC/SimulatorXPCConnection.swift.
/// Kept opt-in until the supported runtime/device matrix has been exercised.
// The connection handle supports concurrent sends and connection state is guarded by a lock.
final class DTUHIDBridge: @unchecked Sendable {
    private let connection: xpc_connection_t
    private let state = ConnectionState()
    private let queue = DispatchQueue(label: "serve-sim.dtuhid")

    init(device: NSObject) throws {
        typealias Lookup = @convention(c) (AnyObject, Selector, NSString, AutoreleasingUnsafeMutablePointer<NSError?>) -> mach_port_t
        typealias Endpoint = @convention(c) (mach_port_t, UInt64, UInt64) -> Unmanaged<AnyObject>?
        typealias Connect = @convention(c) (xpc_object_t) -> Unmanaged<AnyObject>?
        typealias Enable = @convention(c) (xpc_connection_t) -> Void
        let sel = NSSelectorFromString("lookup:error:")
        guard device.responds(to: sel),
              let lookup = class_getMethodImplementation(object_getClass(device), sel),
              let endpointSymbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "xpc_endpoint_create_mach_port_4sim"),
              let connectSymbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "xpc_connection_create_from_endpoint"),
              let enableSymbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "xpc_connection_enable_sim2host_4sim") else {
            throw Unavailable("Guest XPC symbols unavailable")
        }
        var error: NSError?
        let port = unsafeBitCast(lookup, to: Lookup.self)(device, sel, DTUHIDMessages.service as NSString, &error)
        guard port != MACH_PORT_NULL else { throw error ?? Unavailable("Digitizer service unavailable") }
        // CoreSimulator's _4sim endpoint consumes the lookup's Mach send right.
        guard let endpoint = unsafeBitCast(endpointSymbol, to: Endpoint.self)(port, 0, 0)?.takeRetainedValue() as? xpc_object_t,
              let conn = unsafeBitCast(connectSymbol, to: Connect.self)(endpoint)?.takeRetainedValue() as? xpc_connection_t else {
            throw Unavailable("Cannot connect to guest digitizer")
        }
        connection = conn
        unsafeBitCast(enableSymbol, to: Enable.self)(conn)
        xpc_connection_set_target_queue(conn, queue)
        let state = self.state
        xpc_connection_set_event_handler(conn) { event in
            if xpc_get_type(event) == XPC_TYPE_ERROR { state.disconnect() }
        }
        xpc_connection_resume(conn)
    }

    func probe() async throws {
        // Usage 0 is "no event indicated". The daemon answers the barrier
        // without typing into the guest (same liveness probe as Meta idb).
        let probe = DTUHIDMessages.key(usage: 0, down: false, barrier: true)
        let acknowledged = await withCheckedContinuation { continuation in
            let result = ProbeResult(continuation)
            xpc_connection_send_message_with_reply(connection, probe, queue) { reply in
                result.complete(xpc_get_type(reply) != XPC_TYPE_ERROR)
            }
            queue.asyncAfter(deadline: .now() + 4) { result.complete(false) }
        }
        guard acknowledged, isConnected else {
            throw Unavailable("Guest digitizer did not answer liveness probe")
        }
        print("[hid] DTUHID digitizer connected and acknowledged")
    }

    struct Unavailable: Error, CustomStringConvertible {
        let description: String
        init(_ description: String) { self.description = description }
    }

    private final class ProbeResult: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<Bool, Never>?

        init(_ continuation: CheckedContinuation<Bool, Never>) {
            self.continuation = continuation
        }

        func complete(_ acknowledged: Bool) {
            let pending = lock.withLock {
                let pending = continuation
                continuation = nil
                return pending
            }
            pending?.resume(returning: acknowledged)
        }
    }

    private final class ConnectionState: @unchecked Sendable {
        private let lock = NSLock()
        private var connected = true

        var isConnected: Bool { lock.withLock { connected } }
        func disconnect() { lock.withLock { connected = false } }
    }

    var isConnected: Bool { state.isConnected }

    deinit { xpc_connection_cancel(connection) }

    func send(_ message: xpc_object_t) -> Bool {
        guard isConnected else { return false }
        xpc_connection_send_message(connection, message)
        return true
    }
}
