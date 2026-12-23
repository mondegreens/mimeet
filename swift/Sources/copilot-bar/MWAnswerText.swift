// A written answer as it is laid out on screen: paragraphs, lists with a hanging indent, and bold, italic and code inside a line.
// The reader is asked for this small part of Markdown (engine/src/answer/verify.ts, LAYOUT_RULE); anything else it writes is shown as
// text. Links are never made clickable: the text comes from a model that read other people's words.
import SwiftUI

enum AnswerLayout {
    enum Block: Equatable { case paragraph(String), heading(String), item(marker: String, depth: Int, text: String) }

    private static let bullets: Set<Character> = ["-", "*", "+", "•"]
    private static let maxNumberDigits = 3, spacesPerLevel = 2, maxDepth = 3

    /// The blocks of an answer in order. A line that follows a paragraph line directly belongs to the same paragraph.
    static func blocks(_ answer: String) -> [Block] {
        var out: [Block] = [], open = false
        for raw in answer.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { open = false; continue }
            if let item = item(line, indent: raw.prefix { $0 == " " || $0 == "\t" }.reduce(0) { $0 + ($1 == "\t" ? spacesPerLevel : 1) }) {
                out.append(item); open = false
            } else if line.hasPrefix("#"), let text = line.drop(while: { $0 == "#" }).trimmedAfterSpace {
                out.append(.heading(text)); open = false
            } else if open, case .paragraph(let before)? = out.last {
                out[out.count - 1] = .paragraph(before + "\n" + line)
            } else {
                out.append(.paragraph(line)); open = true
            }
        }
        return out
    }
    private static func item(_ line: String, indent: Int) -> Block? {
        let depth = min(indent / spacesPerLevel, maxDepth)
        if let first = line.first, bullets.contains(first), let text = line.dropFirst().trimmedAfterSpace { return .item(marker: "•", depth: depth, text: text) }
        let digits = line.prefix { $0.isNumber }
        guard (1...maxNumberDigits).contains(digits.count), let stop = line.dropFirst(digits.count).first, stop == "." || stop == ")",
              let text = line.dropFirst(digits.count + 1).trimmedAfterSpace else { return nil }
        return .item(marker: "\(digits).", depth: depth, text: text)
    }

    /// Bold, italic and code inside a line; links lose their address.
    static func inline(_ text: String) -> AttributedString {
        guard var styled = try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)) else { return AttributedString(text) }
        for run in styled.runs where run.link != nil || run.imageURL != nil { styled[run.range].link = nil; styled[run.range].imageURL = nil }
        return styled
    }
}
private extension Substring {
    /// The text after at least one space, or nil when there is no space or nothing after it ("**bold**" is not a list item).
    var trimmedAfterSpace: String? {
        guard first == " " || first == "\t" else { return nil }
        let text = trimmingCharacters(in: .whitespaces)
        return text.isEmpty ? nil : text
    }
}

struct AnswerText: View {
    let answer: String
    var font: Font = .body
    var scale: Double = 1
    private var blocks: [AnswerLayout.Block] { AnswerLayout.blocks(answer) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                row(block).padding(.top, i == 0 ? 0 : gap(blocks[i - 1], block))
            }
        }
        .font(font).lineSpacing(2 * scale).textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    /// List items sit close together; anything else stands apart.
    private func gap(_ above: AnswerLayout.Block, _ below: AnswerLayout.Block) -> Double {
        if case .item = above, case .item = below { return 4 * scale }
        if case .item = below { return 6 * scale }
        return 10 * scale
    }
    @ViewBuilder private func row(_ block: AnswerLayout.Block) -> some View {
        switch block {
        case .paragraph(let text): Text(AnswerLayout.inline(text)).fixedSize(horizontal: false, vertical: true)
        case .heading(let text): Text(AnswerLayout.inline(text)).fontWeight(.semibold).fixedSize(horizontal: false, vertical: true)
        case .item(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 6 * scale) {
                Text(marker).foregroundStyle(.secondary).monospacedDigit()
                Text(AnswerLayout.inline(text)).fixedSize(horizontal: false, vertical: true)
            }.padding(.leading, Double(depth) * 16 * scale)
        }
    }
}
