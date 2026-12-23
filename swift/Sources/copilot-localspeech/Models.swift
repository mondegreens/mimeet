// Model layer on FluidAudio v0.18.4. Provisioning fetches the pinned revisions once;
// at runtime `ModelHub.offlineMode = true`, so nothing is ever downloaded during a call. Every model is optional: a model that
// fails to load leaves its capability unavailable (commands answer `model_unavailable`, VAD falls back to energy).
import AVFoundation
import CoreML
import CopilotKit
import FluidAudio
import Foundation

enum ModelError: Error { case unavailable, empty, failed(String) }

/// Pinned Hugging Face revisions — the single place to change a model version.
let pinnedRevisions: [String: String] = [
    "FluidInference/nemotron-speech-streaming-en-0.6b-coreml": "0651794847e50f9687bcaa096c3f8ec696ac6fc4",
    "FluidInference/parakeet-tdt-0.6b-v3-coreml": "7dd20fe6b1797d35f5e3307e8b1732d9a178edfe",
    "FluidInference/silero-vad-coreml": "b419383c55c110e2c9271fa6ee0ea83d03c70d96",
    "FluidInference/ls-eend-coreml": "28ce1b1f8ef186729df63b3886fbaae7bc10c4a1",
    "FluidInference/campplus-coreml": "f316edbc70d9023a94aaf8965538aba4330dc28e",
]
var modelsRoot: URL { URL(fileURLWithPath: Paths.mc + "/models") }

/// Runs async jobs one after another (FluidAudio's managers are actors/async; our callers are dispatch queues).
final class AsyncPump {
    private let cont: AsyncStream<@Sendable () async -> Void>.Continuation
    init() {
        let (s, c) = AsyncStream.makeStream(of: (@Sendable () async -> Void).self)
        cont = c
        Task.detached(priority: .userInitiated) { for await job in s { await job() } }
    }
    func run(_ job: @escaping @Sendable () async -> Void) { cont.yield(job) }
    /// Runs a job and blocks the calling (non-async) thread for its result.
    func wait<T>(_ job: @escaping @Sendable () async -> T) -> T {
        let sem = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var out: T?
        run { out = await job(); sem.signal() }
        sem.wait()
        return out!
    }
}

func findFile(under dir: URL, prefix: String, suffix: String) -> URL? {
    guard let e = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil) else { return nil }
    for case let u as URL in e where u.lastPathComponent.hasPrefix(prefix) && u.lastPathComponent.hasSuffix(suffix) { return u }
    return nil
}

/// Groups token timings into words and gives each word the mean confidence of its tokens.
func wordsWithConfidence(_ toks: [TokenTiming]) -> [(w: String, s0: Double, s1: Double, conf: Double)] {
    buildWordTimings(from: toks).map { wt in
        let inWord = toks.filter { $0.startTime >= wt.startTime - 1e-3 && $0.endTime <= wt.endTime + 1e-3 }
        let c = inWord.isEmpty ? 0 : inWord.map { Double($0.confidence) }.reduce(0, +) / Double(inWord.count)
        return (wt.word, wt.startTime, wt.endTime, c)
    }
}

final class Models {
    private(set) var tdt: AsrManager?
    private var tdtModels: AsrModels?
    private(set) var cam: CampPlusEmbedder?
    private(set) var vadModel: MLModel?
    private(set) var lseendURL: URL?
    private(set) var nemotronDir: URL?
    var hasTDT: Bool { tdt != nil }
    var hasCAM: Bool { cam != nil }
    let tdtPump = AsyncPump()                // utterance finals, gap spans and voice prints share it, one job at a time
    var loadErrors: [String: String] = [:]
    var loadMs: [String: Int] = [:]
    var channels: [Channel: ChannelSpeech] = [:]
    var loadedNames: [String] {
        var n: [String] = []
        if vadModel != nil { n.append("silero") }; if nemotronDir != nil { n.append("nemotron_1120") }
        if tdt != nil { n.append("tdt_v3") }; if lseendURL != nil { n.append("lseend_ch") }; if cam != nil { n.append("campplus") }
        return n
    }

    // MARK: provisioning (copilot-localspeech --provision)
    static func provision() async -> [String: Any] {
        ModelRegistry.revisionOverrides = pinnedRevisions
        let root = modelsRoot
        try? FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var steps: [String: Any] = [:]
        func step(_ name: String, _ f: () async throws -> Void) async {
            let t0 = Date()
            do { try await f(); steps[name] = ["ok": true, "s": Int(Date().timeIntervalSince(t0))] }
            catch { steps[name] = ["ok": false, "error": "\(error)"] }
        }
        await step("silero") { try await ModelHub.download(.vad, to: root) }
        await step("campplus") { try await ModelHub.download(.campPlus, to: root) }
        await step("tdt_v3") { _ = try await AsrModels.download(to: root.appendingPathComponent(Repo.parakeetV3.folderName), version: .v3) }
        await step("nemotron_1120") { let m = StreamingNemotronAsrManager(requestedChunkSize: .ms1120); try await m.loadModels(to: root) }
        await step("lseend_ch") { _ = try await LSEENDModel.loadFromHuggingFace(variant: .callhome, stepSize: .step100ms, cacheDirectory: root) }
        let manifest: [String: Any] = ["fluidaudio": "0.18.4", "revisions": pinnedRevisions, "steps": steps, "root": root.path]
        try? Paths.atomicWrite(Data(JSONLine.encode(manifest).utf8), to: root.path + "/manifest.json")
        return manifest
    }

    // MARK: runtime load: local folders only
    func loadAll(emit: @escaping (String, [String: Any]) -> Void) {
        ModelHub.offlineMode = true
        ModelRegistry.revisionOverrides = pinnedRevisions
        let root = modelsRoot
        func timed(_ name: String, _ f: () throws -> Void) {
            let t0 = Date()
            do { try f(); loadMs[name] = Int(Date().timeIntervalSince(t0) * 1000) }
            catch { loadErrors[name] = "\(error)"; Log.shared.event("model_unavailable", ["model": name, "error": "\(error)"]) }
        }
        timed("silero") {
            guard let u = findFile(under: root.appendingPathComponent("silero-vad"), prefix: "silero-vad-unified-256ms", suffix: ".mlmodelc") else { throw ModelError.unavailable }
            let cfg = MLModelConfiguration(); cfg.computeUnits = .cpuAndNeuralEngine
            vadModel = try MLModel(contentsOf: u, configuration: cfg)
        }
        timed("campplus") { cam = CampPlusEmbedder(models: try CampPlusModels.load(from: root.appendingPathComponent("campplus"))) }
        timed("tdt_v3") {
            let m = try AsrModels.loadLocal(from: root.appendingPathComponent(Repo.parakeetV3.folderName), version: .v3)
            tdtModels = m
            tdt = AsrManager(models: m)
        }
        timed("nemotron_1120") {
            let d = root.appendingPathComponent(Repo.nemotronStreaming1120.folderName)
            guard FileManager.default.fileExists(atPath: d.path) else { throw ModelError.unavailable }
            nemotronDir = d
        }
        timed("lseend_ch") {
            guard let u = findFile(under: root.appendingPathComponent("ls-eend"), prefix: "ls_eend_ch_100ms", suffix: ".mlmodelc") else { throw ModelError.unavailable }
            lseendURL = u
        }
        if let t = tdt, let m = tdtModels {
            let err: String? = tdtPump.wait { do { try await t.loadModels(m); return nil } catch { return "\(error)" } }
            if let err { loadErrors["tdt_v3"] = err; tdt = nil }
        }
    }

    func status() -> [String: Any] {
        ["loaded": loadedNames, "errors": loadErrors, "load_ms": loadMs, "root": modelsRoot.path,
         "channels": channels.mapValues { $0.status() }]
    }

    func processors(for ch: Channel, emit: @escaping (String, [String: Any]) -> Void) -> [ChannelProcessor] {
        let cs = ChannelSpeech(channel: ch, models: self, emit: emit)
        channels[ch] = cs
        return [cs]
    }

    // MARK: TDT v3 spans (gap path): 2 s of context either side, words outside the span dropped
    func transcribe(_ x: [Int16], firstSample: UInt64, keep: ClosedRange<UInt64>) -> Result<([[String: Any]], Double), ModelError> {
        guard let t = tdt else { return .failure(.unavailable) }
        let f = x.map { Float($0) / 32768 }
        let t0 = Date()
        let r: Result<[TokenTiming], ModelError> = tdtPump.wait {
            do {
                var st = try TdtDecoderState()
                let res = try await t.transcribe(f, decoderState: &st)
                return .success(res.tokenTimings ?? [])
            } catch { return .failure(.failed("\(error)")) }
        }
        let rtf = Date().timeIntervalSince(t0) / (Double(x.count) / 16_000)
        switch r {
        case .failure(let e): return .failure(e)
        case .success(let toks):
            let words = wordsWithConfidence(toks).compactMap { w -> [String: Any]? in
                let a = firstSample + UInt64(max(0, w.s0) * 16_000), b = firstSample + UInt64(max(0, w.s1) * 16_000)
                guard keep.contains(a) || keep.contains(b) else { return nil }
                return ["w": w.w, "s0": a, "s1": b, "conf": (w.conf * 1000).rounded() / 1000]
            }
            return .success((words, (rtf * 1000).rounded() / 1000))
        }
    }

    // MARK: CAM++: mean of per-span embeddings over spans ≥ 1.5 s, L2-normalised
    func embed(_ clips: [[Int16]]) -> Result<([Float], String), ModelError> {
        guard let cam else { return .failure(.unavailable) }
        guard !clips.isEmpty else { return .failure(.empty) }
        let vecs: [[Float]] = tdtPump.wait {
            var out: [[Float]] = []
            for c in clips { if let v = try? await cam.embed(audio: c.map { Float($0) / 32768 }) { out.append(v) } }
            return out
        }
        guard let d = vecs.first?.count, d > 0 else { return .failure(.failed("embed")) }
        var m = [Float](repeating: 0, count: d)
        for v in vecs { for i in 0..<d { m[i] += v[i] } }
        let n = sqrt(m.reduce(0) { $0 + $1 * $1 })
        return .success((n > 0 ? m.map { $0 / n } : m, "campplus"))
    }
}
