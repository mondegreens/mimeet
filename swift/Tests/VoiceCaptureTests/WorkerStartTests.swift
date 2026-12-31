import CopilotKit
import Foundation
import XCTest
@testable import copilot_capture

/// Failure the person would see: they choose a language as the call begins, and the translation says it stopped and does not start.
/// The start of a call's voice worker while capture is busy opening the sound. A Bluetooth headset takes about two seconds to open; the worker
/// says hello meanwhile and can only wait for the answer.
final class WorkerStartTests: XCTestCase {
    /// Says hello, answers capture's hello and its heartbeats, and nothing else, as the real worker does.
    private static let worker = """
    import net from 'node:net';
    const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
    const identity = { v: 1, call_id: arg('--call'), capture_instance: arg('--capture-instance'), worker_instance: 'worker-' + process.pid };
    const nothing = { target_generation: 0, next_unit_ordinal: 0, quarantined_parents: [], retry_eligible: [] };
    let seq = 0;
    net.createServer((socket) => {
      const say = (message) => socket.write(JSON.stringify({ ...identity, seq: ++seq, ...message }) + '\\n');
      say({ type: 'worker_hello', pid: process.pid, protocol: 1 });
      let input = '';
      socket.on('error', () => {});
      socket.on('data', (bytes) => {
        input += bytes;
        for (let end = input.indexOf('\\n'); end >= 0; end = input.indexOf('\\n')) {
          const message = JSON.parse(input.slice(0, end));
          input = input.slice(end + 1);
          if (message.type === 'heartbeat') say({ type: 'heartbeat' });
          if (message.type === 'capture_hello') say({ type: 'reply', request_id: message.request_id, ok: true, value: {
            worker_instance: identity.worker_instance, journal_ready: true, targets: [],
            restored: { speak: nothing, listen: nothing } } });
          if (message.type === 'shutdown') process.exit(0);
        }
      });
    }).listen(arg('--sock'));
    """

    func testAWorkerThatWaitedForTheSoundToOpenIsNotTakenForLost() throws {
        let node = try XCTUnwrap((ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map { "\($0)/node" }
            .first { FileManager.default.isExecutableFile(atPath: $0) }, "no node on PATH")
        // a socket path holds at most 104 bytes, so the folder is short
        let folder = "/tmp/mc-\(UUID().uuidString.prefix(8))", worker = folder + "/worker.mjs"
        try FileManager.default.createDirectory(atPath: folder + "/run", withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        try Self.worker.write(toFile: worker, atomically: true, encoding: .utf8)

        let tunables = CaptureVoiceTunables()
        let control = DispatchQueue(label: "test.control")
        let link = VoiceWorkerLink(callId: UUID().uuidString.lowercased(), captureInstance: "capture", mc: folder, tunables: tunables, deliver: control)
        link.command = { (node, [worker]) }
        var phases: [(VoiceWorkerLink.Phase, String?)] = []
        let ready = expectation(description: "the worker is ready"), stopped = expectation(description: "the worker is gone")
        ready.assertForOverFulfill = false; stopped.assertForOverFulfill = false
        link.helloBody = {
            // the control queue was opening the sound when the worker said hello
            Thread.sleep(forTimeInterval: Double(tunables.workerReplyTimeoutMs) / 1000 + 0.5)
            return CaptureHello(requestId: UUID().uuidString.lowercased(), sources: PerSource(), views: [],
                                lanes: PerLane(speak: LaneDesired(mode: .own, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil),
                                               listen: LaneDesired(mode: .off, target: nil, targetGeneration: 0, cut: nil, voicePlanId: nil)),
                                inventory: Inventory(parents: []), receipts: [], commandIntervals: [], privacyStopped: false, callEnded: false)
        }
        link.heartbeatBody = { Heartbeat(rawMaps: PerSource(), viewsRevision: 0, hostNs: HostNs(HostClock.ns())) }
        link.onPhase = { phase, _, reason in
            phases.append((phase, reason))
            if phase == .ready { ready.fulfill() }
            if phase == .stopped { stopped.fulfill() }
        }
        link.start()
        wait(for: [ready], timeout: 10)
        // past the silence bound: a worker that answers its heartbeats stays
        Thread.sleep(forTimeInterval: Double(tunables.workerReplyTimeoutMs) / 1000 + 0.3)
        let seen = control.sync { phases }
        link.shutdown(reason: "test")
        wait(for: [stopped], timeout: 10)
        XCTAssertEqual(seen.map(\.0), [.starting, .ready], "phases \(seen)")
    }
}
