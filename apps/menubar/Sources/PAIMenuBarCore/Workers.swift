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

/// Session/project column label: the router's session name ("Capgemini",
/// "CaseLeaf", "PAI"), clipped so it never dominates the table; "–" when absent.
public func sessionText(_ r: QueueResponse.Row) -> String {
    let s = (r.session ?? "").trimmingCharacters(in: .whitespaces)
    if s.isEmpty || s == "unknown" { return "–" }
    return s.count > 14 ? String(s.prefix(13)) + "…" : s
}

/// Live sidebar counter for the Workers tab: "running / queued", e.g. "3 / 2".
public func workerCounter(_ rows: [QueueResponse.Row]) -> String {
    let running = rows.filter { $0.state == "running" }.count
    let queued = rows.filter { ["waiting", "queued"].contains($0.state ?? "") }.count
    return "\(running) / \(queued)"
}

/// Tooltip for a job row: the full task label plus the worker id, so a clipped
/// name is never lost ("sandboxed ps… (20261129-224928-47168)").
public func jobTooltip(_ r: QueueResponse.Row) -> String {
    var parts = [r.task ?? r.id ?? "?"]
    if let id = r.id, r.task != nil, id != r.task { parts.append(id) }
    if let s = r.summary, !s.isEmpty { parts.append(s) }
    return parts.joined(separator: " · ")
}

/// SF Symbol for a row action button (compact icon column, never wrapping):
/// pause/play toggle, stop (destructive), priority arrows (up = raise,
/// down = lower), and an arrow for start-now.
public func workerActionIcon(_ act: WorkerAction) -> String {
    switch act.action {
    case "pause": return "pause.circle.fill"
    case "start-now": return act.label == "continue" ? "play.circle.fill" : "arrow.right.circle.fill"
    case "stop": return "stop.circle.fill"
    case "prio-low": return "arrow.down.circle.fill"
    case "prio-normal", "prio-high", "prio-now": return "arrow.up.circle.fill"
    default: return "circle"
    }
}

/// Tooltip text for a row action button.
public func workerActionTooltip(_ act: WorkerAction) -> String {
    switch act.action {
    case "pause": return "Pause this job"
    case "start-now": return act.label == "continue" ? "Resume this job" : "Start now (jump the queue)"
    case "stop": return "Stop this job (needs confirmation)"
    case "prio-low": return "Lower priority"
    case "prio-normal": return "Set priority: normal"
    case "prio-high": return "Raise priority"
    case "prio-now": return "Set priority: now"
    default: return act.label
    }
}
