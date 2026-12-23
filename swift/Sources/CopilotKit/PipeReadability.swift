import Foundation

/// Reads a child pipe until EOF, then unregisters the readability callback so a closed descriptor cannot spin.
public enum PipeReadability {
    public static func handler(onData: @escaping (Data) -> Void, onEOF: @escaping () -> Void = {}) -> (FileHandle) -> Void {
        { handle in
            let data = handle.availableData
            guard !data.isEmpty else {
                handle.readabilityHandler = nil
                onEOF()
                return
            }
            onData(data)
        }
    }
}
