// Unix-socket JSON-lines protocol: hello, hb every 250 ms, cmd/ack, events with per-connection seq.
import Darwin
import Foundation

public let protoVersion = 1

public final class Connection {
    public let fd: Int32
    public let id: Int
    public var role: String?            // from the peer's hello
    public var peerPID: Int32 = 0
    public var helloReceived = false
    private var seq: UInt64 = 0
    private let wq: DispatchQueue
    private var pending = 0
    private let lock = NSLock()
    public private(set) var closed = false
    public var onClose: ((Connection) -> Void)?
    static let maxPending = 2_000       // bounded outbound queue: a stuck reader is dropped, it reconnects and replays

    init(fd: Int32, id: Int) {
        self.fd = fd; self.id = id
        wq = DispatchQueue(label: "mc.conn.\(id).w")
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    }

    /// Sends {v, type, src, seq, t_ns, ...fields}.
    public func send(_ type: String, _ fields: [String: Any] = [:], src: String) {
        lock.lock()
        if closed { lock.unlock(); return }
        if pending >= Connection.maxPending { lock.unlock(); close(reason: "outbound_full"); return }
        seq += 1; pending += 1
        var m = fields; m["v"] = 1; m["type"] = type; m["src"] = src; m["seq"] = seq; m["t_ns"] = HostClock.ns()
        lock.unlock()
        let data = Array((JSONLine.encode(m) + "\n").utf8)
        wq.async { [weak self] in
            guard let self else { return }
            var off = 0
            while off < data.count {
                let n = data.withUnsafeBytes { Darwin.write(self.fd, $0.baseAddress! + off, data.count - off) }
                if n <= 0 { if errno == EINTR { continue }; self.close(reason: "write_error"); break }
                off += n
            }
            self.lock.lock(); self.pending -= 1; self.lock.unlock()
        }
    }

    public func close(reason: String) {
        lock.lock(); if closed { lock.unlock(); return }; closed = true; lock.unlock()
        Darwin.shutdown(fd, SHUT_RDWR)
        Log.shared.event("conn_closed", ["conn": id, "role": role ?? "", "reason": reason])
        onClose?(self)
    }

    /// Blocking line reader; calls handler per decoded object. Runs on its own thread.
    func readLoop(_ handler: @escaping ([String: Any]) -> Void) {
        var buf = [UInt8](); buf.reserveCapacity(65_536)
        var chunk = [UInt8](repeating: 0, count: 16_384)
        while !closed {
            let n = chunk.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
            if n <= 0 { if n < 0 && errno == EINTR { continue }; break }
            buf.append(contentsOf: chunk[0..<n])
            while let nl = buf.firstIndex(of: 0x0A) {
                let line = String(decoding: buf[0..<nl], as: UTF8.self)
                buf.removeSubrange(0...nl)
                if line.isEmpty { continue }
                if let obj = JSONLine.decode(Substring(line)) { handler(obj) }
                else { Log.shared.event("ipc_bad_json", ["conn": id]) }
            }
            if buf.count > 1 << 20 { close(reason: "line_too_long"); break }
        }
        close(reason: "eof")
        Darwin.close(fd)
    }
}

/// Listening side: one socket path, many connections. `onMessage` runs on the connection's reader thread.
public final class IPCServer {
    public let path: String
    public let src: String
    private var lfd: Int32 = -1
    private var nextID = 0
    private let lock = NSLock()
    public private(set) var connections: [Int: Connection] = [:]
    public var helloFields: () -> [String: Any] = { [:] }
    public var onHello: ((Connection) -> Void)?
    public var onMessage: ((Connection, [String: Any]) -> Void)?
    public var onDisconnect: ((Connection) -> Void)?
    private var hbTimer: DispatchSourceTimer?
    public var heartbeatFields: () -> [String: Any] = { [:] }

    public init(name: String, src: String) { path = Paths.run + "/\(name).sock"; self.src = src }

    public func start() throws {
        guard path.utf8.count <= 103 else { throw POSIXError(.ENAMETOOLONG) }   // sun_path is 104 bytes
        unlink(path)
        lfd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard lfd >= 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { p in
            let b = Array(path.utf8); p.copyBytes(from: b); p[b.count] = 0
        }
        let old = umask(0o177)
        let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(lfd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        umask(old)
        guard r == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        chmod(path, 0o600)
        guard listen(lfd, 16) == 0 else { throw POSIXError(.init(rawValue: errno) ?? .EIO) }
        Thread.detachNewThread { [weak self] in self?.acceptLoop() }
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "mc.hb", qos: .userInitiated))
        t.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250), leeway: .milliseconds(5))
        t.setEventHandler { [weak self] in
            guard let self else { return }
            let f = self.heartbeatFields()
            for c in self.snapshot() where c.helloReceived { c.send("hb", f, src: self.src) }
        }
        t.resume(); hbTimer = t
    }

    public func snapshot() -> [Connection] { lock.lock(); defer { lock.unlock() }; return Array(connections.values) }

    public func broadcast(_ type: String, _ fields: [String: Any], roles: Set<String>? = nil) {
        for c in snapshot() where c.helloReceived && (roles == nil || roles!.contains(c.role ?? "")) { c.send(type, fields, src: src) }
    }

    private func acceptLoop() {
        while true {
            let fd = accept(lfd, nil, nil)
            if fd < 0 { if errno == EINTR { continue }; Log.shared.event("ipc_accept_error", ["errno": Int(errno)]); usleep(100_000); continue }
            lock.lock(); nextID += 1; let c = Connection(fd: fd, id: nextID); connections[c.id] = c; lock.unlock()
            c.onClose = { [weak self] c in self?.remove(c) }
            var h = helloFields(); h["proto"] = protoVersion; h["pid"] = Int(getpid()); h["build_sha"] = buildSHA
            c.send("hello", h, src: src)
            Thread.detachNewThread { [weak self] in
                c.readLoop { msg in self?.handle(c, msg) }
            }
        }
    }
    private func remove(_ c: Connection) {
        lock.lock(); connections[c.id] = nil; lock.unlock()
        onDisconnect?(c)
    }
    private func handle(_ c: Connection, _ m: [String: Any]) {
        let type = m["type"] as? String ?? ""
        if !c.helloReceived {
            guard type == "hello" else { Log.shared.event("ipc_no_hello", ["conn": c.id]); c.close(reason: "no_hello"); return }
            guard (m["proto"] as? Int) == protoVersion, (m["v"] as? Int) == 1 else {
                Log.shared.event("fault", ["dependency": "ipc", "reason": "protocol_mismatch", "conn": c.id, "peer_proto": m["proto"] ?? NSNull()])
                c.close(reason: "protocol_mismatch"); return
            }
            c.role = m["role"] as? String
            c.peerPID = Int32((m["pid"] as? Int) ?? 0)
            c.helloReceived = true
            Log.shared.event("conn_hello", ["conn": c.id, "role": c.role ?? "", "pid": Int(c.peerPID)])
            onHello?(c)
            return
        }
        onMessage?(c, m)
    }
}

/// Client side for peers (the bar stub, later localspeech): connects, sends hello, reconnects every 250 ms.
public final class IPCClient {
    public let path: String
    public let role: String
    public let src: String
    public var onMessage: ((IPCClient, [String: Any]) -> Void)?
    public var heartbeatFields: () -> [String: Any] = { [:] }
    public private(set) var conn: Connection?
    public init(name: String, role: String, src: String) { path = Paths.run + "/\(name).sock"; self.role = role; self.src = src }

    public func start() {
        Thread.detachNewThread { [weak self] in
            while let self {
                if let c = self.connectOnce() {
                    self.conn = c
                    c.send("hello", ["proto": protoVersion, "pid": Int(getpid()), "build_sha": buildSHA, "role": self.role, "epoch": 0], src: self.src)
                    c.readLoop { [weak self] m in guard let self else { return }; self.onMessage?(self, m) }
                    self.conn = nil
                }
                usleep(250_000)
            }
        }
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "mc.client.hb"))
        t.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        t.setEventHandler { [weak self] in guard let self, let c = self.conn else { return }; c.send("hb", self.heartbeatFields(), src: self.src) }
        t.resume(); hb = t
    }
    private var hb: DispatchSourceTimer?
    private var nextID = 0
    private func connectOnce() -> Connection? {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0); guard fd >= 0 else { return nil }
        var addr = sockaddr_un(); addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { p in let b = Array(path.utf8); p.copyBytes(from: b); p[b.count] = 0 }
        let r = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        if r != 0 { Darwin.close(fd); return nil }
        nextID += 1
        return Connection(fd: fd, id: nextID)
    }
    public func send(_ type: String, _ fields: [String: Any]) { conn?.send(type, fields, src: src) }
}
