import Foundation

// Pure row logic for the main window's Workers table: ordering, tier and
// elapsed formatting. The popover keeps its own section layout; this is the
// flat-table variant (running first, then queued, then finished).

/// State rank for the Workers table order: running < queued < everything else.
public func workerStateRank(_ state: String?) -> Int {
    switch state ?? "" {
    case "running": return 0
    case "waiting", "queued": return 1
    default: return 2
    }
}

/// Table order: running first, then queued, then finished; inside a rank by
/// priority (now > high > normal > low), then oldest first. Rows without an id
/// keep their input order after the sorted ones.
public func sortWorkerRows(_ rows: [QueueResponse.Row]) -> [QueueResponse.Row] {
    let keyed = rows.enumerated().map { (i, r) in (workerStateRank(r.state), priorityRank(r.priority), -(r.seconds ?? 0), i, r) }
    return keyed.sorted { a, b in
        if a.0 != b.0 { return a.0 < b.0 }
        if a.1 != b.1 { return a.1 < b.1 }
        if a.2 != b.2 { return a.2 < b.2 }
        return a.3 < b.3
    }.map(\.4)
}

/// Priority rank: "now" first, then high, normal, low; unknown last.
public func priorityRank(_ p: String?) -> Int {
    switch p ?? "" {
    case "now": return 0
    case "high": return 1
    case "normal": return 2
    case "low": return 3
    default: return 4
    }
}

/// Tier column: the job's level (L1 coordinates, L2 works); "–" when absent.
public func tierText(_ r: QueueResponse.Row) -> String {
    guard let l = r.level else { return "–" }
    return "L\(l)"
}

/// Elapsed column: wall-clock `seconds` (the router's active time is 0 while a
/// worker is in line for a slot), formatted like the popover.
public func elapsedText(_ r: QueueResponse.Row) -> String {
    formatElapsed(seconds: r.seconds ?? 0)
}

/// The action buttons a row offers, mirroring the popover's JobRow:
/// pause/continue, stop (needs confirmation) and the priority levels it offers.
public struct WorkerAction: Equatable {
    public var label: String
    public var action: String
    public var confirm: Bool
}

public func workerActions(_ r: QueueResponse.Row) -> [WorkerAction] {
    let a = r.actions ?? []
    var out: [WorkerAction] = []
    if a.contains("pause") { out.append(.init(label: "pause", action: "pause", confirm: false)) }
    if a.contains("resume") || (a.contains("start-now") && r.state == "paused") {
        out.append(.init(label: "continue", action: "start-now", confirm: false))
    } else if a.contains("start-now") {
        out.append(.init(label: "start now", action: "start-now", confirm: false))
    }
    if a.contains("stop") || a.contains("kill") { out.append(.init(label: "stop", action: "stop", confirm: true)) }
    for p in ["prio-low", "prio-normal", "prio-high", "prio-now"] where a.contains(p) {
        out.append(.init(label: String(p.dropFirst(5)), action: p, confirm: false))
    }
    return out
}

/// A row is finished when it is neither running nor queued (done, stopped, paused…).
public func workerFinished(_ r: QueueResponse.Row) -> Bool { workerStateRank(r.state) == 2 }
