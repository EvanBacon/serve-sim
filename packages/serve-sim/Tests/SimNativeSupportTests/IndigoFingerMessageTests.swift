import XCTest
@testable import SimNativeSupport

final class IndigoFingerMessageTests: XCTestCase {
    typealias Message = IndigoFingerMessage
    typealias Finger = IndigoFingerMessage.Finger

    /// A two-finger message laid out like SimulatorKit's.
    private func template() -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 512)
        bytes.withUnsafeMutableBytes { raw in
            raw.storeBytes(of: UInt32(0xA0), toByteOffset: 0x18, as: UInt32.self)
            raw.storeBytes(of: UInt32(3), toByteOffset: 0x1C, as: UInt32.self)
            for (index, slot) in [UInt32(0x400002), 1, 2].enumerated() {
                raw.storeBytes(of: slot, toByteOffset: 0x20 + index * 0xA0 + 0x10, as: UInt32.self)
                raw.storeBytes(of: UInt32(0x32), toByteOffset: 0x20 + index * 0xA0 + 0x4C, as: UInt32.self)
            }
        }
        return bytes
    }

    private func make(_ fingers: [Finger], down: Bool = true, from bytes: [UInt8]) -> UnsafeMutableRawPointer? {
        bytes.withUnsafeBytes { Message.make(template: $0.baseAddress!, templateSize: bytes.count, fingers: fingers, down: down) }
    }

    private func u32(_ message: UnsafeRawPointer, block: Int, _ offset: Int) -> UInt32 {
        message.loadUnaligned(fromByteOffset: 0x20 + block * 0xA0 + offset, as: UInt32.self)
    }

    func testAFingerKeepsItsSlotWhenAnotherIsLeftOut() throws {
        let message = try XCTUnwrap(make([Finger(slot: 2, x: 0.7, y: 0.8)], from: template()))
        defer { free(message) }
        XCTAssertEqual(message.loadUnaligned(fromByteOffset: 0x1C, as: UInt32.self), 2)
        XCTAssertEqual(u32(message, block: 1, 0x10), 2)
        XCTAssertEqual((0...1).map { u32(message, block: $0, 0x48) }, [1, 1])
        XCTAssertEqual(message.loadUnaligned(fromByteOffset: 0x20 + 0x1C, as: Double.self), 0.7)
    }

    func testTheLastLiftClearsEveryContact() throws {
        let fingers = [Finger(slot: 1, x: 0.1, y: 0.2), Finger(slot: 2, x: 0.7, y: 0.8)]
        let message = try XCTUnwrap(make(fingers, down: false, from: template()))
        defer { free(message) }
        for offset in [0x44, 0x48] {
            XCTAssertEqual((0...2).map { u32(message, block: $0, offset) }, [0, 0, 0])
        }
    }

    func testThreeFingersKeepTheTarget() throws {
        let message = try XCTUnwrap(make((1...3).map {
            Finger(slot: $0, x: 0.1 * Double($0), y: 0.5)
        }, from: template()))
        defer { free(message) }
        XCTAssertTrue(message.loadUnaligned(fromByteOffset: 0x1C, as: UInt32.self) == 4)
        XCTAssertTrue((1...3).map { u32(message, block: $0, 0x10) } == [1, 2, 3])
        XCTAssertTrue((0...3).allSatisfy { u32(message, block: $0, 0x4C) == 0x32 })
    }

    func testAnUnknownLayoutIsRefused() {
        var bytes = template()
        bytes[0x18] = 0xB0
        XCTAssertTrue(make([Finger(slot: 1, x: 0, y: 0)], from: bytes) == nil)
    }

    func testMalformedFingerListsAreRefused() {
        XCTAssertEqual(Message.fingers(from: [1, 0.1, 0.2, 2, 0.3, 0.4]),
                       [Finger(slot: 1, x: 0.1, y: 0.2), Finger(slot: 2, x: 0.3, y: 0.4)])
        for bad: [Double] in [[], [1, 0], [0, 0, 0], [6, 0, 0], [1.5, 0, 0], [1, .nan, 0], [1, 0, 0, 1, 0, 0]] {
            XCTAssertNil(Message.fingers(from: bad))
        }
    }
}
