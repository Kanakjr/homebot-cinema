import UIKit

/// End-of-file reasons matching `shell.rs` `EVENT_END_FILE` payloads.
enum EndReason: Equatable {
    case eof
    case stop
    case quit
    case redirect
    case other
    case error(code: Int, message: String)

    var payload: [String: Any] {
        switch self {
        case .eof: return ["reason": "eof"]
        case .stop: return ["reason": "stop"]
        case .quit: return ["reason": "quit"]
        case .redirect: return ["reason": "redirect"]
        case .other: return ["reason": "other"]
        case .error(let code, let message):
            return ["reason": "error", "error": ["code": code, "message": message, "critical": true]]
        }
    }
}

/// Protocol shared by `MPVEngine` and (Phase 4) `AVEngine`.
protocol PlayerEngine: AnyObject {
    var layerView: UIView { get }
    var isPlaying: Bool { get }
    func load(url: URL, headers: [String: String], startAt: Double?) throws
    func stop()
    func setProperty(_ name: String, _ value: Any)
    func observe(_ name: String)
    var onProperty: ((String, Any?) -> Void)? { get set }
    var onEnded: ((EndReason) -> Void)? { get set }
    func command(_ args: [String])
}
