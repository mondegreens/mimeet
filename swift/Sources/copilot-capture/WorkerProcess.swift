// The call's voice worker, as capture sees it: capture starts the bundled Node worker for an authorized call, connects to its private
// socket, proves its identity, sends the call's state in `capture_hello`, keeps it alive with heartbeats, restarts it with backoff
// when it is lost, and makes sure it never outlives the call. Socket work runs on the link's own queue, never on an audio callback
// or the capture control queue; results are delivered on the control queue.
import CopilotKit
import Darwin
import Foundation

final class VoiceWorkerLink {
    enum Phase: String { case absent, starting, ready, restarting, draining, stopped }
    typealias Reply = (Result<Any?, VoiceWireError>) -> Void
    private struct Pending { let deadlineNs: UInt64; let timeoutReason: String; let reply: Reply }
    static let killGraceNs: UInt64 = 1_000_000_000
    static let queuedMessages = 256

    let callId: String
    let captureInstance: String
    let sockPath: String
    let callDir: String
    private let tunables: CaptureVoiceTunables
    private let q = DispatchQueue(label: "mc.voice-worker.link")
    private let deliver: DispatchQueue

    /// Delivered on the control queue.
    var onMessage: ((String, [String: Any]) -> Void)?
    var onPhase: ((Phase, String?, String?) -> Void)?
    var onHelloReply: ((CaptureHelloReply) -> Void)?
    /// Built on the control queue when a connection is proved.
    var helloBody: (() -> CaptureHello?)?
    /// Read on the link queue every tick; must be safe to call from any thread.
    var heartbeatBody: (() -> Heartbeat)?
    /// What runs as the worker; set before `start()`.
    var command = VoiceWorkerLink.executable

    private var process: Process?
    private var spawnedNs: UInt64 = 0
    private var connectedNs: UInt64 = 0
    private var fd: Int32 = -1
    private var reader: DispatchSourceRead?
    private var timer: DispatchSourceTimer?
    private var input = Data()
    private var output = Data()
    private var seq: Int64 = 0
    private var workerInstance: String?
    private(set) var phase: Phase = .absent
    private var restarts = 0
    private var nextSpawnNs: UInt64 = 0
    private var lastInboundNs: UInt64 = 0
    private var lastHeartbeatNs: UInt64 = 0
    private var lastConnectAttemptNs: UInt64 = 0
    private var pending: [String: Pending] = [:]
    private var queued: [Data] = []
    private var endDeadlineNs: UInt64?
    private var finishing = false

    init(callId: String, captureInstance: String, mc: String, tunables: CaptureVoiceTunables, deliver: DispatchQueue) {
        self.callId = callId; self.captureInstance = captureInstance; self.tunables = tunables; self.deliver = deliver
        sockPath = VoicePaths.workerSocket(mc, callId); callDir = VoicePaths.callDir(mc, callId)
    }

    static let sourceWorker = "src/voice/worker-main.ts"

    /// The bundled Node and worker inside the installed app. Under COPILOT_TEST only, the worker source of a checkout (MC_ENGINE_SRC,
    /// else the `engine` folder of the checkout this binary was built in) run by a Node (MC_NODE_PATH, else the first `node` on PATH).
    static func executable() -> (node: String, arguments: [String])? {
        let binary = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath()
        let contents = binary.deletingLastPathComponent().deletingLastPathComponent()
        let node = contents.appendingPathComponent("MacOS/copilot-node").path
        let worker = contents.appendingPathComponent("Resources/engine/voice-worker.mjs").path
        let files = FileManager.default
        if files.isExecutableFile(atPath: node), files.fileExists(atPath: worker) { return (node, [worker]) }
        guard isTestMode else { return nil }
        let env = ProcessInfo.processInfo.environment
        let source = env["MC_ENGINE_SRC"] ?? sequence(first: binary.deletingLastPathComponent(), next: { dir in
            let parent = dir.deletingLastPathComponent()
            return parent.path == dir.path ? nil : parent
        }).map { $0.appendingPathComponent("engine").path }.first { files.fileExists(atPath: $0 + "/" + sourceWorker) }
        let testNode = env["MC_NODE_PATH"] ?? (env["PATH"] ?? "").split(separator: ":").map { "\($0)/node" }.first { files.isExecutableFile(atPath: $0) }
        guard let source, let testNode, files.isExecutableFile(atPath: testNode), files.fileExists(atPath: source + "/" + sourceWorker) else { return nil }
        return (testNode, ["--experimental-strip-types", source + "/" + sourceWorker])
    }

    func start() {
        // the start itself holds the process strongly; the repeating timer holds it weakly, so a stopped process can go away
        q.async { [self] in
            self.stopOrphan()
            self.setPhase(.starting, reason: nil)
            let timer = DispatchSource.makeTimerSource(queue: self.q)
            let period = min(self.tunables.workerConnectRetryMs, self.tunables.workerHeartbeatMs)
            timer.schedule(deadline: .now(), repeating: .milliseconds(Int(period)))
            timer.setEventHandler { [weak self] in self?.tick() }
            timer.resume(); self.timer = timer
        }
    }

    /// Sends one message. With `reply`, the message carries a request id and the reply (or a timeout with `timeoutReason`) is
    /// delivered on the control queue. Messages sent before the worker is ready wait (bounded); `droppable` ones are skipped.
    func send<T: Encodable>(_ type: String, _ body: T, droppable: Bool = false, timeoutMs: Int64? = nil,
                            timeoutReason: String = VoiceReason.controlExpired.rawValue, reply: Reply? = nil) {
        let requestId = (body as? RequestBody)?.requestIdentifier
        q.async {
            do {
                let line = try self.encode(type, body)
                if let reply, let requestId {
                    let deadline = HostClock.ns() + UInt64(timeoutMs ?? self.tunables.controlTimeoutMs) * 1_000_000
                    self.pending[requestId] = Pending(deadlineNs: deadline, timeoutReason: timeoutReason, reply: reply)
                }
                if self.phase == .ready || self.phase == .draining { self.write(line) }
                else if droppable { self.fail(requestId, VoiceWireError(VoiceReason.queueFull.rawValue, "worker not ready")) }
                else if self.queued.count < Self.queuedMessages { self.queued.append(line) }
                else { self.fail(requestId, VoiceWireError(VoiceReason.queueFull.rawValue, "worker not ready")) }
            } catch let error as VoiceWireError {
                self.fail(requestId, error)
            } catch {
                self.fail(requestId, VoiceWireError(VoiceReason.decodeError.rawValue, "\(error)"))
            }
        }
    }

    /// Ordinary call end: output stops at once; recognition of captured audio drains in the worker, which then exits. The process is
    /// killed if it is still alive after the drain bound plus the journal shutdown bound plus one second.
    func callEnd(lastSamples: PerSource<Int64>) {
        let id = UUID().uuidString.lowercased()
        send("call_end", CallEnd(requestId: id, lastSamples: lastSamples), reply: { _ in })
        q.async {
            let bound = UInt64(self.tunables.callEndDrainMs + self.tunables.journalShutdownMs) * 1_000_000 + Self.killGraceNs
            self.endDeadlineNs = HostClock.ns() + bound
            self.finishing = true
            self.setPhase(.draining, reason: nil)
        }
    }
    /// Recording Off: the worker stops vendor traffic and output permission and replies; the link stays open only to collect the
    /// acknowledgements of capture's terminal receipts, then shuts the worker down. Bounded by the control timeout.
    func privacyStop(done: @escaping () -> Void) {
        let id = UUID().uuidString.lowercased()
        q.async {
            self.finishing = true
            self.endDeadlineNs = HostClock.ns() + UInt64(self.tunables.controlTimeoutMs) * 1_000_000
            self.setPhase(.draining, reason: nil)
        }
        send("privacy_stop", PrivacyStop(requestId: id), timeoutReason: VoiceReason.workerLost.rawValue) { _ in done() }
    }
    func shutdown(reason: String) {
        let id = UUID().uuidString.lowercased()
        send("shutdown", Shutdown(requestId: id, reason: reason), droppable: true) { _ in }
        q.async {
            self.finishing = true
            self.endDeadlineNs = min(self.endDeadlineNs ?? .max, HostClock.ns() + UInt64(self.tunables.journalShutdownMs) * 1_000_000)
        }
    }

    // MARK: link queue

    private func tick() {
        let now = HostClock.ns()
        if let deadline = endDeadlineNs, now >= deadline { terminate(final: true); return }
        if phase == .stopped { return }
        if process?.isRunning != true {
            if finishing { finish(); return }
            if now >= nextSpawnNs { spawn(now: now) }
            return
        }
        if fd < 0 {
            if now - spawnedNs > UInt64(tunables.workerStartTimeoutMs) * 1_000_000 {
                lost(VoiceReason.workerStartTimeout.rawValue); return
            }
            if now - lastConnectAttemptNs >= UInt64(tunables.workerConnectRetryMs) * 1_000_000 { lastConnectAttemptNs = now; connect(now: now) }
            return
        }
        if workerInstance == nil, now - connectedNs > UInt64(tunables.workerStartTimeoutMs) * 1_000_000 {
            lost(VoiceReason.workerStartTimeout.rawValue); return
        }
        if workerInstance != nil, now - lastInboundNs > UInt64(tunables.workerReplyTimeoutMs) * 1_000_000 {
            lost(VoiceReason.workerLost.rawValue); return
        }
        if workerInstance != nil, now - lastHeartbeatNs >= UInt64(tunables.workerHeartbeatMs) * 1_000_000,
           let heartbeat = heartbeatBody?(), let line = try? encode("heartbeat", heartbeat) {
            lastHeartbeatNs = now
            write(line)
        }
        for (id, request) in pending where now >= request.deadlineNs {
            pending.removeValue(forKey: id)
            let reply = request.reply, error = VoiceWireError(request.timeoutReason, "no reply")
            deliver.async { reply(.failure(error)) }
        }
    }
    private func spawn(now: UInt64) {
        guard let (node, arguments) = command() else {
            setPhase(.stopped, reason: VoiceReason.workerStartTimeout.rawValue)
            Log.shared.event("voice_worker_no_executable", ["call_id": callId]); return
        }
        do { try FileManager.default.createDirectory(atPath: callDir + "/live", withIntermediateDirectories: true) }
        catch { Log.shared.event("voice_worker_dir_failed", ["error": "\(error)"]) }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = arguments + ["--sock", sockPath, "--call", callId, "--capture-instance", captureInstance, "--dir", callDir]
        var environment = ["MC_HOME": Paths.mc]
        if isTestMode {
            // a test worker reads keys only from the test's own keychain, never the person's
            environment["COPILOT_TEST"] = "1"
            if let keychain = ProcessInfo.processInfo.environment["MC_KEYCHAIN"] { environment["MC_KEYCHAIN"] = keychain }
        }
        p.environment = environment
        let logPath = VoicePaths.workerLog(Paths.mc, callId)
        if !FileManager.default.fileExists(atPath: logPath) { FileManager.default.createFile(atPath: logPath, contents: nil, attributes: [.posixPermissions: 0o600]) }
        let log = FileHandle(forWritingAtPath: logPath)
        log?.seekToEndOfFile()
        p.standardOutput = log ?? FileHandle.nullDevice; p.standardError = log ?? FileHandle.nullDevice
        p.terminationHandler = { [weak self] exited in
            self?.q.async {
                guard let self, self.process === exited else { return }
                Log.shared.event("voice_worker_exit", ["code": exited.terminationStatus, "call_id": self.callId])
                self.disconnect(); self.process = nil
                if self.finishing { self.finish() } else { self.scheduleRestart(reason: VoiceReason.workerLost.rawValue) }
            }
        }
        do { try p.run(); process = p; spawnedNs = now }
        catch { Log.shared.event("voice_worker_start_failed", ["error": "\(error)"]); scheduleRestart(reason: VoiceReason.workerStartTimeout.rawValue) }
    }
    private func connect(now: UInt64) {
        let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
        guard descriptor >= 0 else { return }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let capacity = MemoryLayout.size(ofValue: address.sun_path)
        guard sockPath.utf8.count < capacity else {
            Darwin.close(descriptor)
            Log.shared.event("voice_worker_socket_path_too_long", ["bytes": sockPath.utf8.count, "limit": capacity - 1, "call_id": callId])
            lost(VoiceReason.workerStartTimeout.rawValue); return
        }
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            sockPath.withCString { source in _ = strlcpy(raw.baseAddress!.assumingMemoryBound(to: CChar.self), source, capacity) }
        }
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard result == 0 else { Darwin.close(descriptor); return }
        var one: Int32 = 1
        setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(descriptor, F_SETFL, O_NONBLOCK)
        fd = descriptor; input.removeAll(); output.removeAll(); seq = 0; workerInstance = nil; lastInboundNs = now; connectedNs = now
        let source = DispatchSource.makeReadSource(fileDescriptor: descriptor, queue: q)
        source.setEventHandler { [weak self] in self?.readAvailable() }
        source.resume(); reader = source
    }
    private func readAvailable() {
        var bytes = [UInt8](repeating: 0, count: 65_536)
        while fd >= 0 {
            let n = Darwin.read(fd, &bytes, bytes.count)
            if n == 0 { lost(VoiceReason.workerLost.rawValue); return }
            if n < 0 { if errno != EWOULDBLOCK && errno != EAGAIN { lost(VoiceReason.workerLost.rawValue) }; return }
            input.append(contentsOf: bytes.prefix(n))
            while let end = input.firstIndex(of: 10) {
                let line = Data(input[input.startIndex..<end])
                input.removeSubrange(input.startIndex...end)
                handle(line)
                if fd < 0 { return }
            }
            if input.count > tunables.maxLineBytes { lost(VoiceReason.lineTooLong.rawValue); return }
        }
    }
    private func handle(_ line: Data) {
        guard let object = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any], let type = object["type"] as? String else {
            lost(VoiceReason.decodeError.rawValue); return
        }
        guard (object["v"] as? NSNumber)?.intValue == voiceProtocolVersion else { lost(VoiceReason.protocolVersion.rawValue); return }
        lastInboundNs = HostClock.ns()
        guard object["call_id"] as? String == callId, object["capture_instance"] as? String == captureInstance,
              workerInstance == nil || object["worker_instance"] as? String == workerInstance || type == "worker_hello" else {
            if let requestId = object["request_id"] as? String, type != "reply" { replyError(requestId, VoiceReason.staleIdentity.rawValue) }
            Log.shared.event("voice_worker_stale_identity", ["type": type]); return
        }
        switch type {
        case "worker_hello":
            guard let hello = try? VoiceWire.decode(WorkerHello.self, from: line), hello.callId == callId,
                  let pid = process?.processIdentifier, hello.pid == Int64(pid) else { lost(VoiceReason.staleIdentity.rawValue); return }
            workerInstance = hello.workerInstance
            sendHello()
        case "reply":
            guard let requestId = object["request_id"] as? String, let request = pending.removeValue(forKey: requestId) else { return }
            let result: Result<Any?, VoiceWireError> = (object["ok"] as? Bool) == true
                ? .success(object["value"]) : .failure(VoiceWireError(object["error"] as? String ?? VoiceReason.decodeError.rawValue,
                                                                       object["detail"] as? String ?? ""))
            deliver.async { request.reply(result) }
        case "heartbeat":
            break
        default:
            deliver.async { [weak self] in self?.onMessage?(type, object) }
        }
    }
    private func sendHello() {
        guard let body = deliver.sync(execute: { helloBody?() }) else { lost(VoiceReason.captureUnavailable.rawValue); return }
        guard let line = try? encode("capture_hello", body) else { lost(VoiceReason.decodeError.rawValue); return }
        let deadline = HostClock.ns() + UInt64(tunables.workerStartTimeoutMs) * 1_000_000
        pending[body.requestId] = Pending(deadlineNs: deadline, timeoutReason: VoiceReason.workerStartTimeout.rawValue) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let value):
                guard let value, let reply = try? VoiceWire.decode(CaptureHelloReply.self, fromObject: value) else {
                    self.q.async { self.lost(VoiceReason.decodeError.rawValue) }; return
                }
                self.q.async {
                    if !self.finishing { self.setPhase(.ready, reason: nil) }
                    let waiting = self.queued; self.queued.removeAll()
                    for line in waiting { self.write(line) }
                }
                self.onHelloReply?(reply)
            case .failure(let error):
                self.q.async { self.lost(error.reason) }
            }
        }
        write(line)
        // the worker is silent until it hears this. The state above can wait seconds for a Bluetooth headset to open, and that wait is not the worker's
        lastInboundNs = HostClock.ns()
    }
    private func encode<T: Encodable>(_ type: String, _ body: T) throws -> Data {
        seq += 1
        var object = try VoiceWire.object(body)
        let envelope = try VoiceWire.object(ChannelEnvelope(type: type, callId: callId, captureInstance: captureInstance,
                                                            workerInstance: workerInstance, seq: seq))
        object.merge(envelope) { _, envelopeValue in envelopeValue }
        var data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes])
        guard data.count < tunables.maxLineBytes else { throw VoiceWireError(VoiceReason.lineTooLong.rawValue, type) }
        data.append(10)
        return data
    }
    private func write(_ line: Data) {
        guard fd >= 0 else { return }
        guard output.count + line.count <= tunables.peerOutputQueueBytes else { lost(VoiceReason.queueFull.rawValue); return }
        output.append(line)
        while !output.isEmpty {
            let sent = output.withUnsafeBytes { Darwin.send(fd, $0.baseAddress, $0.count, 0) }
            if sent > 0 { output.removeFirst(sent) }
            else if sent < 0 && (errno == EWOULDBLOCK || errno == EAGAIN) {
                q.asyncAfter(deadline: .now() + .milliseconds(5)) { [weak self] in self?.write(Data()) }
                return
            } else { lost(VoiceReason.workerLost.rawValue); return }
        }
    }
    private func replyError(_ requestId: String, _ reason: String) {
        struct ErrorReply: Encodable { let requestId: String; let ok: Bool; let error: String }
        if let line = try? encode("reply", ErrorReply(requestId: requestId, ok: false, error: reason)) { write(line) }
    }
    private func fail(_ requestId: String?, _ error: VoiceWireError) {
        guard let requestId, let request = pending.removeValue(forKey: requestId) else { return }
        deliver.async { request.reply(.failure(error)) }
    }
    private func disconnect() {
        reader?.cancel(); reader = nil
        if fd >= 0 { Darwin.close(fd) }
        fd = -1; input.removeAll(); output.removeAll(); workerInstance = nil
    }
    /// The worker is unreachable or misbehaving: it is killed and restarted, unless the call is finishing.
    private func lost(_ reason: String) {
        Log.shared.event("voice_worker_lost", ["reason": reason, "call_id": callId])
        disconnect()
        failAll(reason)
        if let p = process { kill(p) }
        if finishing { return }
        setPhase(.restarting, reason: reason)
    }
    private func scheduleRestart(reason: String) {
        guard !finishing else { finish(); return }
        restarts += 1
        if restarts > tunables.workerRestartsPerCall {
            failAll(VoiceReason.workerRestartLimit.rawValue)
            setPhase(.stopped, reason: VoiceReason.workerRestartLimit.rawValue); timer?.cancel(); timer = nil; return
        }
        let backoff = min(tunables.workerRestartBackoffMaxMs, tunables.workerRestartBackoffMs << Int64(min(restarts - 1, 16)))
        nextSpawnNs = HostClock.ns() + UInt64(backoff) * 1_000_000
        setPhase(.restarting, reason: reason)
    }
    private func kill(_ p: Process) {
        guard p.isRunning else { return }
        p.terminate()
        let pid = p.processIdentifier
        q.asyncAfter(deadline: .now() + .nanoseconds(Int(Self.killGraceNs))) { if p.isRunning { Darwin.kill(pid, SIGKILL) } }
    }
    private func terminate(final: Bool) {
        disconnect()
        if let p = process { kill(p) }
        if final { finish() }
    }
    private func finish() {
        timer?.cancel(); timer = nil
        failAll(VoiceReason.workerLost.rawValue)
        queued.removeAll()
        setPhase(.stopped, reason: nil)
    }
    /// Every request still waiting for a reply fails with `reason`; nothing waits on a worker that is gone.
    private func failAll(_ reason: String) {
        let waiting = pending.values.map(\.reply)
        pending.removeAll()
        for reply in waiting { deliver.async { reply(.failure(VoiceWireError(reason))) } }
    }
    /// A worker of this call left by a capture process that exited: it may not outlive its authority, so it is stopped before ours.
    private func stopOrphan() {
        guard let text = try? String(contentsOfFile: sockPath + ".owner", encoding: .utf8),
              let pid = pid_t(text.trimmingCharacters(in: .whitespacesAndNewlines)), pid > 0, Darwin.kill(pid, 0) == 0 else { return }
        var name = [CChar](repeating: 0, count: 256)
        guard proc_name(pid, &name, UInt32(name.count)) > 0, String(cString: name).contains("node") else { return }
        Log.shared.event("voice_worker_orphan_stopped", ["pid": Int(pid), "call_id": callId])
        Darwin.kill(pid, SIGTERM)
    }
    private func setPhase(_ next: Phase, reason: String?) {
        guard phase != next || reason != nil else { return }
        phase = next
        let instance = workerInstance
        deliver.async { [weak self] in self?.onPhase?(next, instance, reason) }
    }
}

/// A message body that expects a reply names its request id.
protocol RequestBody { var requestIdentifier: String { get } }
extension LanePrepare: RequestBody { var requestIdentifier: String { requestId } }
extension LaneCommit: RequestBody { var requestIdentifier: String { requestId } }
extension LaneAbort: RequestBody { var requestIdentifier: String { requestId } }
extension LaneStop: RequestBody { var requestIdentifier: String { requestId } }
extension CommandIntervalMessage: RequestBody { var requestIdentifier: String { requestId } }
extension ReceiptMessage: RequestBody { var requestIdentifier: String { requestId } }
extension DeviceRoute: RequestBody { var requestIdentifier: String { requestId } }
extension ViewsChanged: RequestBody { var requestIdentifier: String { requestId } }
extension PrivacyStop: RequestBody { var requestIdentifier: String { requestId } }
extension CallEnd: RequestBody { var requestIdentifier: String { requestId } }
extension Shutdown: RequestBody { var requestIdentifier: String { requestId } }
