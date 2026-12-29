import Foundation
import CoreVideo
import CoreMedia
import os
import SimNativeSupport

// The capture + encode engine, reused verbatim from SimStreamHelper. Replicates
// main.swift's frameHandler: MJPEG always encodes while clients exist; H.264 runs
// only while AVCC is active. Encoded bytes (JPEG, or natively-framed AVCC
// envelopes) are handed back through a Swift closure on a native encode thread;
// the node-swift binding (sim-module.swift) marshals them onto the JS thread via
// a NodeAsyncQueue (threadsafe function).

struct Frame: Identifiable {
    let id = UUID()
    let pixelBuffer: CVPixelBuffer
    /// False when `pixelBuffer` wraps SimulatorKit's live framebuffer surface
    /// (no pixel consumer was attached, so the private copy was skipped). Such
    /// frames are only good for their dimensions.
    var isPrivateCopy = true
    /// Monotonic capture time (`DispatchTime` uptime, seconds) taken when
    /// FrameCapture read the surface; screen recordings are timed from this
    /// rather than from when the frame reached a consumer.
    var captureTime: Double = Double(DispatchTime.now().uptimeNanoseconds) / 1e9
    /// Surface identity + seed capture read for these pixels; nil when
    /// unknown. Lets the recording index tell new pixels from re-emits.
    var stamp: SurfaceFrameStamp?
}

protocol FrameEncoder {
    associatedtype Encoded
    /// Whether this encoder reads pixels (and so needs a private frame copy).
    static var readsPixels: Bool { get }
    /// Whether the encoder's rate control dropped the frame.
    static func wasDropped(_ encoded: Encoded) -> Bool
    func encode(_ frame: Frame) async throws -> Encoded
}

extension FrameEncoder {
    static var readsPixels: Bool { true }
    static func wasDropped(_ encoded: Encoded) -> Bool { false }
}

protocol CaptureConsuming: Sendable {
    // this is intentionally synchronous. CaptureEngine sends all frames to all consumers,
    // and lets them handle internal backpressure as they see fit. if instead this were async
    // (and CaptureEngine waited for all consumers to finish), a single bad consumer could
    // jam up the entire pipeline.
    func handleFrame(_ frame: Frame)
}

actor CaptureConsumer<E: FrameEncoder>: CaptureConsuming {
    nonisolated let continuation: AsyncStream<Frame>.Continuation
    private nonisolated let newest = OSAllocatedUnfairLock<UUID?>(initialState: nil)

    /// VideoToolbox's low-latency rate control earns back an overspent budget
    /// per submitted frame, not per second. After a scene change the screen is
    /// often still and submits only the 5 fps idle re-emit, so the picture
    /// froze for seconds. A dropped frame is resubmitted at the encoder's frame
    /// rate until it goes through, a newer one arrives, or the next idle tick
    /// is due.
    private static var dropRetryInterval: Duration { .milliseconds(16) }
    private static var maxDropRetries: Int { 11 }

    init(
        encoder: E,
        diagnostics: EncoderDiagnostics? = nil,
        onFrame: @escaping @isolated(any) (E.Encoded) async -> Void
    ) {
        let codec = String(describing: E.self).replacingOccurrences(of: "Encoder", with: "")
        let (stream, continuation) = AsyncStream.makeStream(
            of: Frame.self,
            // drop old frames if there's backpressure
            bufferingPolicy: .bufferingNewest(1)
        )
        self.continuation = continuation
        Task { [newest] in
            _ = onFrame.isolation
            for await frame in stream {
                do {
                    var encoded = try await encoder.encode(frame)
                    var retries = 0
                    while E.wasDropped(encoded), retries < Self.maxDropRetries {
                        try await Task.sleep(for: Self.dropRetryInterval)
                        guard newest.withLock({ $0 }) == frame.id else { break }
                        retries += 1
                        encoded = try await encoder.encode(frame)
                    }
                    diagnostics?.recordSuccess(codec: codec)
                    await onFrame(encoded)
                } catch {
                    // One line per distinct failure plus periodic counts; the
                    // per-frame print used to flood the log (x20 per second).
                    let size = frame.pixelBuffer.dimensions
                    if let diagnostics {
                        diagnostics.recordFailure(codec: codec, error: error, width: size.width, height: size.height)
                    } else {
                        print("error encoding \(E.self) frame: \(error)")
                    }
                    continue
                }
            }
        }
    }

    nonisolated func handleFrame(_ frame: Frame) {
        if E.readsPixels, !frame.isPrivateCopy { return }
        newest.withLock { $0 = frame.id }
        continuation.yield(frame)
    }

    deinit { continuation.finish() }
}

actor CaptureEngine {
    private enum Phase {
        case unstarted
        case starting
        case running
        case stopped
    }

    private let deviceUDID: String
    /// Optional cap (bits/s) on the resolution-scaled H.264 bitrate.
    private let maxBitrate: Int?
    private let frameCapture = FrameCapture()
    private var phase = Phase.unstarted

    // mjpeg is stateless so we can share a single encoder instance
    private let mjpegEncoder = MJPEGEncoder()
    private let encoderDiagnostics = EncoderDiagnostics()
    // Separate so viewer seeds don't queue behind (or evict the cache of)
    // per-frame MJPEG viewer encodes.
    private let snapshotEncoder = MJPEGEncoder()
    // Opt-in rolling buffer stills; its own queue so neither seeds nor
    // viewer encodes wait on it. Idle unless `thumbnailJPEG` is called.
    private let thumbnailEncoder = ThumbnailEncoder()

    private(set) var screenSize = Dimensions(width: 0, height: 0)
    private var consumers = [UUID: CaptureConsuming]()
    /// Number of attached consumers that read pixels. FrameCapture only pays
    /// for the private per-frame copy while this is non-zero.
    private let pixelConsumers = PixelConsumerCount()

    init(deviceUDID: String, maxBitrate: Int? = nil) {
        self.deviceUDID = deviceUDID
        self.maxBitrate = maxBitrate
    }

    func setPreferredScreenSize(width: Int, height: Int) async {
        await frameCapture.setPreferredScreenSize(width: width, height: height)
    }

    /// Content-changed frame count only; a lock read, no actor hop or JSON.
    nonisolated var contentChangeCount: Int { frameCapture.contentChanges.value }

    /// JSON snapshot for `serve-sim doctor`: display selection + encoder state.
    func diagnostics() async -> String {
        let capture = await frameCapture.diagnosticsJSON()
        let encoders = jsonString(encoderDiagnostics.snapshot())
        let phaseName: String
        switch phase {
        case .unstarted: phaseName = "unstarted"
        case .starting: phaseName = "starting"
        case .running: phaseName = "running"
        case .stopped: phaseName = "stopped"
        }
        return "{\"phase\":\"\(phaseName)\",\"consumers\":\(consumers.count),\"capture\":\(capture),\"encoders\":\(encoders)}"
    }

    func start() async throws {
        guard phase == .unstarted else { return }
        phase = .starting
        // Latch `started` only after capture actually begins: if start() throws
        // (e.g. device not booted), a later retry should still be allowed.
        let (frames, frameContinuation) = AsyncStream.makeStream(
            of: Frame.self,
            // drop old frames if there's backpressure
            bufferingPolicy: .bufferingNewest(1)
        )
        do {
            try await frameCapture.start(deviceUDID: deviceUDID, pixelConsumers: pixelConsumers) { [recorderTap] pixelBuffer, timestamp, isCopy, stamp in
                let frame = Frame(
                    pixelBuffer: pixelBuffer,
                    isPrivateCopy: isCopy,
                    captureTime: timestamp.seconds,
                    stamp: stamp
                )
                // The recorder needs every frame, so it's fed here rather
                // than through the newest-only stream the live encoders share.
                recorderTap.recorder?.handleFrame(frame)
                frameContinuation.yield(frame)
            }
        } catch {
            // Preserve retryability after an ordinary start failure, but never
            // overwrite a concurrent stop() that moved the actor to .stopped.
            frameContinuation.finish()
            await frameCapture.stop()
            if phase == .starting { phase = .unstarted }
            throw error
        }
        // Actor methods are reentrant across the await above. A simulator can
        // be shut down while FrameCapture is starting; do not resurrect a
        // session that stop() already marked stopped.
        guard phase == .starting else {
            frameContinuation.finish()
            await frameCapture.stop()
            throw CancellationError()
        }
        Task {
            for await frame in frames {
                handleFrame(frame)
            }
        }
        phase = .running
    }

    private func addConsumer<E: FrameEncoder>(
        encoder: E,
        onFrame: sending @escaping @isolated(any) (E.Encoded) async -> Void
    ) -> (@Sendable () async -> Void) {
        let consumer = CaptureConsumer(encoder: encoder, diagnostics: encoderDiagnostics) { [weak self] encoded in
            guard let self, await self.phase == .running else { return }
            await onFrame(encoded)
        }
        let id = UUID()
        consumers[id] = consumer
        if E.readsPixels {
            pixelConsumers.increment()
            // Emit a copied frame now rather than waiting for the next screen
            // change or idle tick, so a new viewer's first IDR is immediate.
            Task { [frameCapture] in await frameCapture.requestFrame() }
        }
        return { await self.removeConsumer(id, readsPixels: E.readsPixels) }
    }

    private func removeConsumer(
        _ id: UUID,
        readsPixels: Bool
    ) {
        guard consumers.removeValue(forKey: id) != nil else { return }
        if readsPixels { pixelConsumers.decrement() }
    }

    private func handleFrame(_ frame: Frame) {
        guard phase == .running else { return }
        screenSize = frame.pixelBuffer.dimensions
        for consumer in consumers.values {
            consumer.handleFrame(frame)
        }
    }

    /// Reports the screen size with the first frame after subscribing (at most
    /// one idle tick away) and whenever it changes, without encoding anything.
    func addSizeConsumer(
        onSize: sending @escaping (Dimensions) async -> Void
    ) -> (@Sendable () async -> Void) {
        var last: Dimensions?
        return addConsumer(encoder: SizeEncoder()) { size in
            guard size != last else { return }
            last = size
            await onSize(size)
        }
    }

    /// JPEG of the current screen, encoded on demand. Used to seed new viewers
    /// so the session doesn't JPEG-encode every frame just in case.
    func snapshotJPEG() async throws -> (Dimensions, Data)? {
        guard phase == .running, let pixelBuffer = await frameCapture.copyCurrentFrame() else { return nil }
        let frame = Frame(pixelBuffer: pixelBuffer)
        return (frame.pixelBuffer.dimensions, try await snapshotEncoder.encode(frame))
    }

    /// Downscaled JPEG of the current screen for the opt-in rolling buffer:
    /// one copy of the current surface (as for viewer seeds), then a
    /// downscale + encode off the actor. Nothing runs unless it's called.
    func thumbnailJPEG(maxDimension: Int, quality: Double) async throws -> (source: Dimensions, size: ThumbnailSize, data: Data)? {
        guard phase == .running, let pixelBuffer = await frameCapture.copyCurrentFrame() else { return nil }
        let (size, data) = try await thumbnailEncoder.encode(pixelBuffer, maxDimension: maxDimension, quality: quality)
        return (pixelBuffer.dimensions, size, data)
    }

    func addMJPEGConsumer(
        onFrame: sending @escaping (Dimensions, Data) async -> Void
    ) -> (@Sendable () async -> Void) {
        return addConsumer(encoder: mjpegEncoder, onFrame: { [weak self] data in
            guard let self else { return }
            await onFrame(screenSize, data)
        })
    }

    /// `onFrame` returns the fraction (0...1] of the full bitrate this viewer's
    /// link can take, or nil to leave it alone. It throws when the frame was not
    /// delivered.
    func addAVCCConsumer(
        onFrame: sending @escaping (Dimensions, Data, Int32) async throws -> Double?
    ) -> (@Sendable () async -> Void) {
        let encoder = AVCCEncoder(diagnostics: encoderDiagnostics, maxBitrate: maxBitrate)
        return addConsumer(encoder: encoder) { [weak self, weak encoder] encoded in
            let flagDescription: Int32 = 1 << 0
            let flagKeyframe: Int32 = 1 << 1

            guard let self, let encoded else { return }
            do {
                if let description = encoded.description {
                    _ = try await onFrame(
                        screenSize,
                        AVCCEnvelope.description(avcc: description),
                        flagDescription,
                    )
                }
                let bitrateScale: Double?
                switch encoded.kind {
                case .keyframe:
                    bitrateScale = try await onFrame(
                        screenSize,
                        AVCCEnvelope.keyframe(avcc: encoded.avcc),
                        flagKeyframe,
                    )
                case .delta:
                    bitrateScale = try await onFrame(
                        screenSize,
                        AVCCEnvelope.delta(avcc: encoded.avcc),
                        0,
                    )
                }
                if let bitrateScale { await encoder?.setBitrateScale(bitrateScale) }
            } catch {
                await encoder?.requestKeyframe()
            }
        }
    }

    // MARK: - Recording

    /// The active recorder, read by FrameCapture's frame callback.
    private let recorderTap = RecorderTap()
    private var recording: ScreenRecorder?

    var isRecording: Bool { recording != nil }

    /// Start recording the screen to an MP4 at `options.path`. One recording
    /// per capture session; it counts as a pixel consumer, so frames are
    /// copied (and timestamped) for it even when no viewer is attached.
    func startRecording(_ options: ScreenRecorder.Options) throws {
        guard phase == .running else { throw RecordingErrors.notRunning }
        guard recording == nil else { throw RecordingErrors.alreadyRecording }
        let recorder = ScreenRecorder(options: options)
        pixelConsumers.increment()
        recording = recorder
        recorderTap.recorder = recorder
        Task { [frameCapture] in await frameCapture.requestFrame() }
    }

    /// Finish the active recording; returns its JSON summary.
    func stopRecording() async throws -> String {
        guard let recorder = recording else { throw RecordingErrors.notRecording }
        recording = nil
        recorderTap.recorder = nil
        pixelConsumers.decrement()
        return try await recorder.finish()
    }

    enum RecordingErrors: Error, CustomStringConvertible {
        case notRunning, alreadyRecording, notRecording
        var description: String {
            switch self {
            case .notRunning: return "Capture is not running"
            case .alreadyRecording: return "A recording is already in progress"
            case .notRecording: return "No recording in progress"
            }
        }
    }

    func stop() {
        if phase == .stopped { return }
        phase = .stopped
        if let recorder = recording {
            recorderTap.recorder = nil
            recorder.cancel()
            recording = nil
        }
        Task { [frameCapture] in await frameCapture.stop() }
        consumers.removeAll()
        pixelConsumers.reset()
    }
}

struct SizeEncoder: FrameEncoder {
    static var readsPixels: Bool { false }
    func encode(_ frame: Frame) async throws -> Dimensions { frame.pixelBuffer.dimensions }
}

/// Lock-protected count shared by CaptureEngine (writer) and FrameCapture
/// (reader on its capture queue).
final class PixelConsumerCount: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func increment() { lock.lock(); count += 1; lock.unlock() }
    func decrement() { lock.lock(); count = max(0, count - 1); lock.unlock() }
    func reset() { lock.lock(); count = 0; lock.unlock() }
    var isEmpty: Bool { lock.lock(); defer { lock.unlock() }; return count == 0 }
}

actor MJPEGEncoder: FrameEncoder {
    private let videoEncoder = VideoEncoder(quality: 0.7)
    private var lastImage: (UUID, Data)?

    init() {}

    func encode(_ frame: Frame) async throws -> Data {
        if let (id, data) = lastImage, id == frame.id { return data }
        let data = try await videoEncoder.encode(pixelBuffer: frame.pixelBuffer)
        lastImage = (frame.id, data)
        return data
    }
}

/// Rolling-buffer stills (see `ThumbnailJPEG`), on a utility queue so they
/// never compete with the live encoders' user-interactive work.
actor ThumbnailEncoder {
    let queue = DispatchSerialQueue(label: "thumbnail-encoder", qos: .utility)
    nonisolated var unownedExecutor: UnownedSerialExecutor { queue.asUnownedSerialExecutor() }

    func encode(_ pixelBuffer: CVPixelBuffer, maxDimension: Int, quality: Double) throws -> (ThumbnailSize, Data) {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { throw ThumbnailJPEG.Errors.emptySource }
        return try ThumbnailJPEG.encode(
            bgra: base,
            width: CVPixelBufferGetWidth(pixelBuffer),
            height: CVPixelBufferGetHeight(pixelBuffer),
            bytesPerRow: CVPixelBufferGetBytesPerRow(pixelBuffer),
            maxDimension: maxDimension,
            quality: quality
        )
    }
}

actor AVCCEncoder: FrameEncoder {
    private static let timeout: Duration = .milliseconds(500)

    static func wasDropped(_ encoded: H264Encoder.Encoded?) -> Bool { encoded == nil }

    let h264Encoder: H264Encoder
    var forceKeyframe = true

    init(diagnostics: EncoderDiagnostics? = nil, maxBitrate: Int? = nil) {
        h264Encoder = H264Encoder(fps: 60, maxBitrate: maxBitrate, diagnostics: diagnostics)
    }

    func encode(_ frame: Frame) async throws -> H264Encoder.Encoded? {
        // TODO: cancel after timeout using TaskGroup
        do {
            let result = try await h264Encoder.encode(
                frame.pixelBuffer,
                forceKeyframe: forceKeyframe,
            )
            if result != nil { forceKeyframe = false }
            return result
        } catch {
            requestKeyframe()
            throw error
        }
    }

    /// Restart the reference chain with the next frame. Later deltas may build on
    /// a frame the viewer never got, and no periodic keyframe would repair that.
    func requestKeyframe() { forceKeyframe = true }

    func setBitrateScale(_ scale: Double) async {
        await h264Encoder.setBitrateScale(scale)
    }

    deinit {
        Task { [h264Encoder] in await h264Encoder.stop() }
    }
}

/// Lock-protected handle on the active `ScreenRecorder`, shared between the
/// engine actor (which sets it) and FrameCapture's frame callback (which
/// hands it every captured frame without an actor hop).
private final class RecorderTap: @unchecked Sendable {
    private let lock = NSLock()
    private var _recorder: ScreenRecorder?

    var recorder: ScreenRecorder? {
        get { lock.withLock { _recorder } }
        set { lock.withLock { _recorder = newValue } }
    }
}
