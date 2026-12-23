// swift-tools-version:5.10
import PackageDescription

let infoFlags: (String) -> [LinkerSetting] = { name in
    [.unsafeFlags(["-Xlinker", "-sectcreate", "-Xlinker", "__TEXT", "-Xlinker", "__info_plist",
                   "-Xlinker", Context.packageDirectory + "/../install/Info-\(name).plist"])]
}
let aecDefines = ["WEBRTC_MAC", "WEBRTC_POSIX", "WEBRTC_ARCH_ARM64", "WEBRTC_HAS_NEON", "WEBRTC_LIBRARY_IMPL", "NDEBUG"]
let aecC: [CSetting] = [.headerSearchPath("webrtc"), .headerSearchPath("abseil"), .define("WEBRTC_APM_DEBUG_DUMP", to: "0"), .unsafeFlags(["-O2"])]
    + aecDefines.map { .define($0) }
let aecCXX: [CXXSetting] = [.headerSearchPath("webrtc"), .headerSearchPath("abseil"), .define("WEBRTC_APM_DEBUG_DUMP", to: "0"),
                            .unsafeFlags(["-O2", "-Wno-deprecated-declarations"])] + aecDefines.map { .define($0) }
let strict: [SwiftSetting] = [.unsafeFlags(["-Xcc", "-Werror=unguarded-availability-new"])]

let package = Package(
    name: "MeetingCopilot",
    platforms: [.macOS("14.2")],
    products: [
        .executable(name: "copilot-capture", targets: ["copilot-capture"]),
        .executable(name: "copilot-bar", targets: ["copilot-bar"]),
        .executable(name: "copilot-localspeech", targets: ["copilot-localspeech"]),
        .executable(name: "copilot-launcher", targets: ["copilot-launcher"]),
        .executable(name: "copilot-voiceout", targets: ["copilot-voiceout"]),
    ],
    dependencies: [
        // FluidAudio pinned to v0.18.4; exact version, no ranges.
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.4"),
    ],
    targets: [
        .target(name: "CAtomics", cSettings: [.unsafeFlags(["-O2", "-Werror=unguarded-availability-new"])]),
        // WebRTC AEC3 for capture's echo cancellation: vendored C++ (Sources/MCAEC3/README.md), arm64 only like capture
        .target(name: "MCAEC3", exclude: ["README.md", "LICENSE-webrtc", "PATENTS-webrtc", "LICENSE-abseil"],
                cSettings: aecC, cxxSettings: aecCXX,
                linkerSettings: [.linkedFramework("CoreFoundation")]),
        .target(name: "CopilotKit", dependencies: ["CAtomics"], swiftSettings: strict),
        .executableTarget(name: "copilot-capture", dependencies: ["CopilotKit", "CAtomics", "MCAEC3"],
                          swiftSettings: strict, linkerSettings: infoFlags("capture")),
        .executableTarget(name: "copilot-localspeech", dependencies: ["CopilotKit", .product(name: "FluidAudio", package: "FluidAudio")],
                          swiftSettings: strict, linkerSettings: infoFlags("localspeech")),
        .executableTarget(name: "copilot-launcher", swiftSettings: strict),
        .executableTarget(name: "copilot-voiceout", dependencies: ["CAtomics", "CopilotKit"],
                          swiftSettings: strict, linkerSettings: infoFlags("voiceout")),
        .testTarget(name: "VoiceInterfacesTests", dependencies: ["CopilotKit"]),
        .testTarget(name: "VoiceCaptureTests", dependencies: ["copilot-capture", "CopilotKit", "CAtomics", "MCAEC3"]),
        .testTarget(name: "VoiceCaptureIntegrationTests", dependencies: ["copilot-capture", "copilot-voiceout", "CopilotKit", "CAtomics", "MCAEC3"]),
        .testTarget(name: "VoiceLocalSpeechTests", dependencies: ["copilot-localspeech", "CopilotKit"]),
        .testTarget(name: "VoiceWindowTests", dependencies: ["copilot-bar", "CopilotKit"]),
        .executableTarget(name: "copilot-bar", dependencies: ["CopilotKit"],
                          swiftSettings: strict, linkerSettings: infoFlags("bar")),
    ],
    cxxLanguageStandard: .cxx17
)
