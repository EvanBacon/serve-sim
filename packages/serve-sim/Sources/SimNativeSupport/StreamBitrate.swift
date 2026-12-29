/// Average bitrate for the H.264 preview stream.
///
/// A fixed 6 Mbps starved full-resolution iPhone screens (1206x2622 @ 60 fps
/// is ~0.03 bits/pixel): under full-screen motion VideoToolbox's low-latency
/// rate control dropped to ~15 fps and frames queued for 700+ ms. Scale with
/// the pixel rate instead (0.1 bits/pixel, ~19 Mbps for an iPhone Pro). Simple
/// UI content still encodes far below the target; the cap bounds iPad-sized
/// screens for viewers on a LAN. `cap` (`--max-bitrate`) clamps the result,
/// below the floor too, for slow links.
public enum StreamBitrate {
    public static let minimum = 6_000_000
    public static let maximum = 30_000_000
    static let bitsPerPixel = 0.1

    public static func average(width: Int, height: Int, fps: Int, cap: Int? = nil) -> Int {
        let scaled: Int
        if width > 0, height > 0, fps > 0 {
            let target = Int(Double(width * height * fps) * bitsPerPixel)
            scaled = min(max(target, minimum), maximum)
        } else {
            scaled = minimum
        }
        guard let cap, cap > 0 else { return scaled }
        return min(scaled, cap)
    }

    /// Lower than this, one scene change overspends the encoder's budget for
    /// seconds. A slower link drops frames instead.
    static let adaptiveFloor = 1_000_000

    /// `bitrate` reduced for a link that can't carry all of it. Never raises it.
    public static func scaled(_ bitrate: Int, by scale: Double) -> Int {
        min(bitrate, max(adaptiveFloor, Int(Double(bitrate) * scale)))
    }

    /// How much to shrink each side of the picture (1 or 2) for a link at `scale`.
    ///
    /// Detailed content (a map) at full resolution has a minimum frame size
    /// that no bitrate setting gets under, so a slow link showed a few sharp
    /// frames per second. A quarter of the pixels moves smoothly. Full
    /// resolution returns once the link has fully recovered, typically a few
    /// seconds after motion stops; the wide gap keeps a borderline link from
    /// switching (and paying for a keyframe) back and forth.
    public static func downscale(from current: Int, at scale: Double) -> Int {
        if scale < 0.35 { return 2 }
        if scale >= 1 { return 1 }
        return current
    }
}
