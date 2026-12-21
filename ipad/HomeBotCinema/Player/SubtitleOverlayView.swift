import Foundation
import UIKit

/// Parsed subtitle cue with start/end timestamps in seconds.
struct SubtitleCue: Equatable {
    let start: Double
    let end: Double
    let text: String
}

/// Minimal SRT / WebVTT parser for sidecar subtitles rendered over `AVPlayer` (section 6.7).
enum SubtitleCueParser {
    static func parse(_ raw: String) -> [SubtitleCue] {
        var text = raw
        if text.hasPrefix("\u{FEFF}") {
            text.removeFirst()
        }
        let normalized = text
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let blocks = normalized.components(separatedBy: "\n\n")
        var cues: [SubtitleCue] = []

        for block in blocks {
            let lines = block
                .split(separator: "\n", omittingEmptySubsequences: false)
                .map { String($0).trimmingCharacters(in: .whitespaces) }
            guard let first = lines.first, !first.isEmpty else { continue }
            if first.uppercased().hasPrefix("WEBVTT") || first.hasPrefix("NOTE") || first.hasPrefix("STYLE") || first.hasPrefix("REGION") {
                continue
            }
            guard let timeIdx = lines.firstIndex(where: { $0.contains("-->") }) else { continue }
            let timingLine = lines[timeIdx]
            let parts = timingLine.components(separatedBy: "-->")
            guard parts.count >= 2 else { continue }
            guard let start = parseTimestamp(parts[0]),
                  let end = parseTimestamp(parts[1]),
                  end > start else { continue }

            let bodyLines = lines[(timeIdx + 1)...]
                .filter { !$0.isEmpty }
                .map(stripTags)
                .filter { !$0.isEmpty }
            guard !bodyLines.isEmpty else { continue }
            cues.append(SubtitleCue(start: start, end: end, text: bodyLines.joined(separator: "\n")))
        }
        return cues.sorted { lhs, rhs in
            lhs.start == rhs.start ? lhs.end < rhs.end : lhs.start < rhs.start
        }
    }

    static func parseTimestamp(_ raw: String) -> Double? {
        // Strip cue settings after whitespace (e.g. "00:01:02.500 align:start position:10%")
        let token = raw
            .trimmingCharacters(in: .whitespaces)
            .split(separator: " ", maxSplits: 1)
            .first
            .map(String.init)?
            .replacingOccurrences(of: ",", with: ".") ?? ""
        let parts = token.split(separator: ":").map(String.init)
        switch parts.count {
        case 3:
            guard let h = Double(parts[0]), let m = Double(parts[1]), let s = Double(parts[2]) else { return nil }
            return h * 3600 + m * 60 + s
        case 2:
            guard let m = Double(parts[0]), let s = Double(parts[1]) else { return nil }
            return m * 60 + s
        default:
            return nil
        }
    }

    static func cue(at time: Double, in cues: [SubtitleCue]) -> SubtitleCue? {
        guard !cues.isEmpty else { return nil }
        var low = 0
        var high = cues.count - 1
        var match: SubtitleCue?
        while low <= high {
            let mid = (low + high) / 2
            let c = cues[mid]
            if c.start <= time {
                if time < c.end {
                    match = c
                }
                low = mid + 1
            } else {
                high = mid - 1
            }
        }
        return match
    }

    private static func stripTags(_ line: String) -> String {
        // Remove SSA override tags like {\an8} and HTML-like tags such as <i>, </b>, <c.yellow>.
        let noSSA = line.replacingOccurrences(of: "\\{[^}]*\\}", with: "", options: .regularExpression)
        return noSSA.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }
}

/// Visual subtitle settings mapped from mpv `sub-*` properties.
struct SubtitleStyle: Equatable {
    var scale: CGFloat = 1.0
    var posPercent: CGFloat = 94.0
    var delaySeconds: Double = 0.0
    var textColor: UIColor = .white
    var backColor: UIColor = UIColor(white: 0, alpha: 0.55)
    var borderColor: UIColor = .black

    mutating func apply(property name: String, value: Any) {
        switch name {
        case "sub-scale":
            if let v = Self.doubleValue(value), v.isFinite {
                scale = CGFloat(max(0.4, min(3.0, v)))
            }
        case "sub-pos":
            if let v = Self.doubleValue(value), v.isFinite {
                posPercent = CGFloat(max(10.0, min(100.0, v)))
            }
        case "sub-delay":
            if let v = Self.doubleValue(value), v.isFinite {
                delaySeconds = max(-300.0, min(300.0, v))
            }
        case "sub-color":
            if let s = value as? String, let c = Self.parseMPVColor(s) {
                textColor = c
            }
        case "sub-back-color":
            if let s = value as? String, let c = Self.parseMPVColor(s) {
                backColor = c
            }
        case "sub-border-color":
            if let s = value as? String, let c = Self.parseMPVColor(s) {
                borderColor = c
            }
        default:
            break
        }
    }

    static func doubleValue(_ value: Any) -> Double? {
        if let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() {
            return n.doubleValue
        }
        if let s = value as? String {
            return Double(s.trimmingCharacters(in: .whitespaces))
        }
        return nil
    }

    /// Parses mpv hex colors (`#RRGGBB`, `#AARRGGBB`, `#RGB`) and CSS-like rgba strings.
    static func parseMPVColor(_ raw: String) -> UIColor? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s.hasPrefix("#") {
            let hex = String(s.dropFirst())
            guard let value = UInt64(hex, radix: 16) else { return nil }
            switch hex.count {
            case 6:
                let r = CGFloat((value >> 16) & 0xFF) / 255.0
                let g = CGFloat((value >> 8) & 0xFF) / 255.0
                let b = CGFloat(value & 0xFF) / 255.0
                return UIColor(red: r, green: g, blue: b, alpha: 1.0)
            case 8:
                let a = CGFloat((value >> 24) & 0xFF) / 255.0
                let r = CGFloat((value >> 16) & 0xFF) / 255.0
                let g = CGFloat((value >> 8) & 0xFF) / 255.0
                let b = CGFloat(value & 0xFF) / 255.0
                return UIColor(red: r, green: g, blue: b, alpha: a)
            default:
                return nil
            }
        }
        if s.hasPrefix("rgba(") && s.hasSuffix(")") {
            let inner = s.dropFirst(5).dropLast()
            let nums = inner.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            guard nums.count == 4 else { return nil }
            return UIColor(red: nums[0] / 255.0, green: nums[1] / 255.0, blue: nums[2] / 255.0, alpha: nums[3])
        }
        switch s {
        case "white": return .white
        case "black": return .black
        case "yellow": return .yellow
        case "transparent": return .clear
        default: return nil
        }
    }
}

/// Native subtitle overlay placed above `AVPlayerLayer` and below `WKWebView` for sidecar `.srt`/`.vtt`.
final class SubtitleOverlayView: UIView {
    private let pill = UIView()
    private let label = UILabel()
    private var cues: [SubtitleCue] = []
    private var style = SubtitleStyle()
    private var enabled = false
    private var lastText: String?
    private var bottomConstraint: NSLayoutConstraint?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear

        pill.translatesAutoresizingMaskIntoConstraints = false
        pill.layer.cornerRadius = 8
        pill.layer.masksToBounds = true
        pill.isHidden = true

        label.translatesAutoresizingMaskIntoConstraints = false
        label.numberOfLines = 0
        label.textAlignment = .center
        label.lineBreakMode = .byWordWrapping

        pill.addSubview(label)
        addSubview(pill)

        let bc = pill.bottomAnchor.constraint(equalTo: safeAreaLayoutGuide.bottomAnchor, constant: -24)
        bottomConstraint = bc
        NSLayoutConstraint.activate([
            pill.centerXAnchor.constraint(equalTo: centerXAnchor),
            pill.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 24),
            pill.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -24),
            bc,
            label.topAnchor.constraint(equalTo: pill.topAnchor, constant: 6),
            label.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -6),
            label.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 12),
            label.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -12),
        ])
        refreshStyle()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        updateVerticalPosition()
    }

    func load(cues: [SubtitleCue]) {
        self.cues = cues
        lastText = nil
        if cues.isEmpty {
            pill.isHidden = true
        }
    }

    func loadFile(url: URL) {
        guard let data = try? Data(contentsOf: url),
              let content = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
            load(cues: [])
            return
        }
        load(cues: SubtitleCueParser.parse(content))
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        if !on {
            lastText = nil
            pill.isHidden = true
        }
    }

    func clear() {
        cues = []
        enabled = false
        lastText = nil
        pill.isHidden = true
    }

    func applyStyle(name: String, value: Any) {
        style.apply(property: name, value: value)
        refreshStyle()
    }

    func update(time: Double) {
        guard enabled, !cues.isEmpty else {
            if !pill.isHidden { pill.isHidden = true }
            return
        }
        let shifted = time - style.delaySeconds
        let text = SubtitleCueParser.cue(at: shifted, in: cues)?.text
        guard text != lastText else { return }
        lastText = text
        if let text, !text.isEmpty {
            label.text = text
            pill.isHidden = false
        } else {
            pill.isHidden = true
        }
    }

    private func refreshStyle() {
        let baseFontSize: CGFloat = max(16, min(30, 24 * style.scale))
        label.font = UIFont.systemFont(ofSize: baseFontSize, weight: .semibold)
        label.textColor = style.textColor
        label.layer.shadowColor = style.borderColor.cgColor
        label.layer.shadowRadius = 2.0
        label.layer.shadowOpacity = 0.9
        label.layer.shadowOffset = CGSize(width: 0, height: 1)
        pill.backgroundColor = style.backColor
        updateVerticalPosition()
    }

    private func updateVerticalPosition() {
        let h = max(bounds.height - safeAreaInsets.top - safeAreaInsets.bottom, 200)
        // mpv sub-pos: 100 = bottom edge, 50 = middle.
        let fractionFromBottom = max(0.0, min(0.9, (100.0 - style.posPercent) / 100.0))
        bottomConstraint?.constant = -(16 + h * fractionFromBottom)
    }
}
