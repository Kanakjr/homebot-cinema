import Foundation

/// Trailing-edge throttle for high-frequency player properties (`time-pos`, `demuxer-cache-time`).
/// Matches `shell.rs` `spawn_event_loop`: at most one emit per 250 ms per property, always delivering
/// the latest value so a seek while paused is never lost.
final class PropertyCoalescer {
    static let defaultInterval: TimeInterval = 0.25
    static let coalescedNames: Set<String> = ["time-pos", "demuxer-cache-time"]

    private let interval: TimeInterval
    private let clock: () -> TimeInterval
    private var pending: [String: Any] = [:]
    private var lastEmit: [String: TimeInterval] = [:]
    private let lock = NSLock()

    init(
        interval: TimeInterval = PropertyCoalescer.defaultInterval,
        clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.interval = interval
        self.clock = clock
    }

    /// Push a property update. Returns immediate `(name, value)` pairs to emit now.
    /// Passing `nil` removes any queued update (property became unavailable).
    func push(name: String, value: Any?) -> [(String, Any)] {
        lock.lock()
        defer { lock.unlock() }
        guard let value else {
            pending.removeValue(forKey: name)
            return []
        }
        if !Self.coalescedNames.contains(name) {
            pending.removeValue(forKey: name)
            return [(name, value)]
        }
        pending[name] = value
        return flushLocked(now: clock())
    }

    /// Emit any pending coalesced properties whose throttle window has elapsed.
    func flushDue() -> [(String, Any)] {
        lock.lock()
        defer { lock.unlock() }
        return flushLocked(now: clock())
    }

    /// Clear transient queued values (e.g. on `stop`).
    func clear(names: Set<String>? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if let names {
            for k in names { pending.removeValue(forKey: k) }
        } else {
            pending.removeAll()
        }
    }

    private func flushLocked(now: TimeInterval) -> [(String, Any)] {
        var out: [(String, Any)] = []
        let dueKeys = pending.keys.filter { key in
            guard let prev = lastEmit[key] else { return true }
            return (now - prev) >= interval
        }
        for key in dueKeys.sorted() {
            if let value = pending.removeValue(forKey: key) {
                lastEmit[key] = now
                out.append((key, value))
            }
        }
        return out
    }
}
