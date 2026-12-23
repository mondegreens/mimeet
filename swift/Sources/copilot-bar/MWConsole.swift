// Section titles.
import SwiftUI

/// A section's title: small, semibold, secondary capitals, always at the section's top-left.
struct SectionTitle: View {
    let title: String
    var sub: String = ""
    let scale: Double
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title).font(.system(size: 13 * scale, weight: .semibold)).foregroundStyle(.secondary)
            if !sub.isEmpty { Text(sub).font(.system(size: 12 * scale)).foregroundStyle(.tertiary).lineLimit(1) }
            Spacer(minLength: 0)
        }
    }
}

