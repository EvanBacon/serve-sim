import Foundation

/// Builds IndigoHID digitizer messages for any number of fingers.
///
/// `IndigoHIDMessageForMouseNSEvent` only covers one or two fingers that all
/// go down and up together, so one finger of a pinch cannot lift while the
/// other stays. The message it returns is a 0x20-byte header followed by
/// 0xA0-byte blocks: one for the hand, then one per finger carrying its own
/// slot and position. This copies the blocks of a two-finger message and fills
/// in those fields.
///
/// The guest lifts a finger whose slot is missing from the next message and
/// keeps the others. Clearing the contact flags of just one finger instead ends
/// the whole hand, so the flags are only cleared for the last lift.
public enum IndigoFingerMessage {
    public struct Finger: Equatable, Sendable {
        /// 1-based contact slot; keeps the finger's identity across messages.
        public let slot: Int
        public let x: Double
        public let y: Double

        public init(slot: Int, x: Double, y: Double) {
            self.slot = slot
            self.x = x
            self.y = y
        }
    }

    public static let maxFingers = 5

    static let headerSize = 0x20
    static let blockSize = 0xA0
    static let blockSizeOffset = 0x18
    static let blockCountOffset = 0x1C
    // Offsets inside a block.
    static let slotOffset = 0x10
    static let slotEventOffset = 0x14
    static let xOffset = 0x1C
    static let yOffset = 0x24
    static let rangeOffset = 0x44
    static let touchOffset = 0x48

    /// Fingers from JS: `[slot, x, y]` per finger. Nil when malformed.
    public static func fingers(from values: [Double]) -> [Finger]? {
        guard !values.isEmpty, values.count % 3 == 0, values.count / 3 <= maxFingers,
              values.allSatisfy(\.isFinite) else { return nil }
        let fingers = stride(from: 0, to: values.count, by: 3).compactMap { i -> Finger? in
            guard let slot = Int(exactly: values[i]), (1...maxFingers).contains(slot) else { return nil }
            return Finger(slot: slot, x: values[i + 1], y: values[i + 2])
        }
        guard fingers.count * 3 == values.count, Set(fingers.map(\.slot)).count == fingers.count else { return nil }
        return fingers
    }

    /// A `malloc`ed message for the fingers on the screen (or, with `down` false,
    /// the last ones leaving it), or nil when `template` (a
    /// two-finger message of `templateSize` bytes) does not have the expected
    /// layout, e.g. after an Xcode update.
    public static func make(
        template: UnsafeRawPointer, templateSize: Int, fingers: [Finger], down: Bool
    ) -> UnsafeMutableRawPointer? {
        guard !fingers.isEmpty, fingers.count <= maxFingers,
              templateSize >= headerSize + 3 * blockSize,
              template.loadUnaligned(fromByteOffset: blockSizeOffset, as: UInt32.self) == UInt32(blockSize),
              template.loadUnaligned(fromByteOffset: blockCountOffset, as: UInt32.self) == 3 else { return nil }
        for slot in 1...2 {
            let found = template.loadUnaligned(
                fromByteOffset: headerSize + slot * blockSize + slotOffset, as: UInt32.self)
            guard found == UInt32(slot) else { return nil }
        }

        let size = headerSize + (fingers.count + 1) * blockSize
        guard let message = calloc(1, size) else { return nil }
        message.copyMemory(from: template, byteCount: headerSize + blockSize)
        message.storeBytes(of: UInt32(fingers.count + 1), toByteOffset: blockCountOffset, as: UInt32.self)

        fill(message + headerSize, x: fingers[0].x, y: fingers[0].y, down: down)
        for (index, finger) in fingers.enumerated() {
            let block = message + headerSize + (index + 1) * blockSize
            block.copyMemory(from: template + headerSize + blockSize, byteCount: blockSize)
            block.storeBytes(of: UInt32(finger.slot), toByteOffset: slotOffset, as: UInt32.self)
            block.storeBytes(of: UInt32(finger.slot + 1), toByteOffset: slotEventOffset, as: UInt32.self)
            fill(block, x: finger.x, y: finger.y, down: down)
        }
        return message
    }

    private static func fill(_ block: UnsafeMutableRawPointer, x: Double, y: Double, down: Bool) {
        // The doubles are only 4-byte aligned.
        withUnsafeBytes(of: x) { (block + xOffset).copyMemory(from: $0.baseAddress!, byteCount: 8) }
        withUnsafeBytes(of: y) { (block + yOffset).copyMemory(from: $0.baseAddress!, byteCount: 8) }
        block.storeBytes(of: down ? 1 : 0, toByteOffset: rangeOffset, as: UInt32.self)
        block.storeBytes(of: down ? 1 : 0, toByteOffset: touchOffset, as: UInt32.self)
    }
}
