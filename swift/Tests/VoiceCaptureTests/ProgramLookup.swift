import Foundation
import XCTest
@testable import copilot_capture

struct ProgramLookupFailure: Error, CustomStringConvertible {
    let description: String
}

/// The case of a program enumeration whose name contains one of `tokens`, found by walking its raw values.
func program<P: RawRepresentable>(_ type: P.Type, anyOf tokens: [String]) throws -> P where P.RawValue == UInt64 {
    var seen: [String] = []
    for raw in 0..<32 {
        guard let candidate = P(rawValue: UInt64(raw)) else { continue }
        let name = String(describing: candidate).lowercased()
        seen.append(name)
        if tokens.contains(where: { name.contains($0) }) { return candidate }
    }
    throw ProgramLookupFailure(description: "no \(type) case is named like \(tokens); the cases are \(seen)")
}

func originalProgram() throws -> ListenProgram { try program(ListenProgram.self, anyOf: ["original"]) }
func interpretedProgram() throws -> ListenProgram { try program(ListenProgram.self, anyOf: ["interpreted", "interpret", "translated"]) }
func ownProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["own"]) }
func translatedProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["translated", "translate"]) }
func stoppedProgram() throws -> SpeakProgram { try program(SpeakProgram.self, anyOf: ["stopped", "stop", "silent", "off"]) }

