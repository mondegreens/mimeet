import Foundation
import XCTest
import CopilotKit
@testable import copilot_capture

final class PlaybackClock {
    var ns: UInt64 = 1_000_000_000
}

/// A playback owner on a temporary run folder with real page files, and no audio device.
final class PlaybackFixture {
    static let callId = "call-1"
    static let format = PCMFormat(sampleRate: 24_000, channels: 1, encoding: .s16le)

    let root: String
    let lane: VoiceLane
    let clock: PlaybackClock
    let playback: VoicePlayback

    init(lane: VoiceLane = .speak, speed: Double = 1.0, epoch: Int64 = 1) throws {
        let sharedClock = PlaybackClock()
        let folder = try makeTemporaryDirectory("playback")
        var tunables = CaptureVoiceTunables()
        tunables.speed = speed
        self.root = folder
        self.lane = lane
        self.clock = sharedClock
        self.playback = try VoicePlayback(callId: PlaybackFixture.callId, captureInstance: "capture-1", mc: folder,
                                          tunables: tunables, now: { sharedClock.ns })
        try FileManager.default.createDirectory(atPath: spoolDirectory, withIntermediateDirectories: true)
        _ = try playback.prepareOutput(lane: lane, rate: 48_000, latencyNs: 10_000_000, epoch: epoch)
    }

    deinit {
        try? FileManager.default.removeItem(atPath: root)
    }

    var spoolDirectory: String { VoicePaths.spool(root, PlaybackFixture.callId, lane) }

    /// Writes `frames` mono 16-bit frames counting up from `startValue` into a page of the lane's spool.
    func writePage(_ name: String, frames: Int, startValue: Int16 = 100, directory: String? = nil) throws -> String {
        let path = (directory ?? spoolDirectory) + "/" + name + ".pcm"
        var bytes = Data()
        for index in 0..<frames {
            var value = (startValue &+ Int16(truncatingIfNeeded: index)).littleEndian
            withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
        }
        try bytes.write(to: URL(fileURLWithPath: path))
        return path
    }

    func block(parent: String = "parent-1", first: Int64, frames: Int64, page: String, file: String, offset: Int64 = 0,
               byteCount: Int64? = nil, predecessor: Int64? = nil, epoch: Int64 = 1, attempt: Int64 = 0,
               format: PCMFormat = PlaybackFixture.format) -> PCMBlock {
        PCMBlock(callId: PlaybackFixture.callId, lane: lane, parentId: parent, attempt: attempt, outputEpoch: epoch,
                 targetGeneration: 1, firstFrame: first, frameCount: frames, pageId: page, file: file, byteOffset: offset,
                 byteCount: byteCount ?? frames * 2, format: format, predecessorFirstFrame: predecessor, written: true)
    }

    func key(parent: String = "parent-1", epoch: Int64 = 1, attempt: Int64 = 0) throws -> ParentKey {
        try ParentKey(callId: PlaybackFixture.callId, lane: lane, parentId: parent, attempt: attempt, outputEpoch: epoch)
    }

    func written(_ key: ParentKey) -> Int64 {
        playback.inventory().first { $0.parentKey == key }?.counters.writtenThrough ?? 0
    }

    func faults() -> [String] {
        playback.pump().compactMap { event in
            if case let .fault(_, reason) = event { return reason }
            return nil
        }
    }
}
