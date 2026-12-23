import Foundation
import XCTest

/// A small seeded generator, so every randomized schedule can be replayed from its seed.
struct SplitMix64 {
    var state: UInt64

    init(seed: UInt64) { state = seed }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var mixed = state
        mixed = (mixed ^ (mixed >> 30)) &* 0xBF58_476D_1CE4_E5B9
        mixed = (mixed ^ (mixed >> 27)) &* 0x94D0_49BB_1331_11EB
        return mixed ^ (mixed >> 31)
    }
}

func makeTemporaryDirectory(_ name: String) throws -> String {
    let path = NSTemporaryDirectory() + "mimeet-tests-\(name)-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
    return path
}

/// Runs `background` on another thread while `foreground` runs on this one, and returns when both are done.
func runConcurrently(_ background: @escaping () -> Void, alongside foreground: () -> Void) {
    let group = DispatchGroup()
    group.enter()
    DispatchQueue.global(qos: .userInteractive).async {
        background()
        group.leave()
    }
    foreground()
    group.wait()
}

func normalized(_ value: Any) -> String {
    String(describing: value).lowercased().replacingOccurrences(of: "_", with: "")
}

func energy(_ frame: [Int16]) -> Double {
    frame.reduce(0.0) { $0 + Double($1) * Double($1) }
}
