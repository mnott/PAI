import Foundation

/// Decoded /cockpit/flow.json: the work-flow graph (sessions -> workers ->
/// continuations/handoffs -> merge), laid out left-to-right by the router.
public struct FlowResponse: Codable {
    public struct Node: Codable, Identifiable {
        public var id: String
        public var kind: String?      // "session" | "worker"
        public var label: String?
        public var state: String?
        public var model: String?
        public var provider: String?
        public var tier: String?
        public var startedAt: Double?
        public var endedAt: Double?
        public var local: Bool?
        public var cloud: Bool?
        public var merged: Bool?
        public var x: Double?
        public var y: Double?
        public var col: Int?
        public var row: Int?
    }
    public struct Edge: Codable {
        public var from: String
        public var to: String
        public var kind: String?      // parent | continuation | fallthrough | handoff | merge
    }
    public var nodes: [Node]?
    public var edges: [Edge]?
    public var generatedAt: Double?

    /// Fill colour per node state (matches the cockpit flow page palette).
    public static func color(state: String?) -> FlowColor {
        switch state ?? "" {
        case "running", "live": return FlowColor(hex: 0x6b95f5)
        case "queued": return FlowColor(hex: 0x8b93a7)
        case "done": return FlowColor(hex: 0x46c47a)
        case "failed", "lost", "killed": return FlowColor(hex: 0xef6b6b)
        case "review", "asking": return FlowColor(hex: 0xe8a43a)
        case "deepfrozen": return FlowColor(hex: 0x9a6bd8)
        default: return FlowColor(hex: 0x8b93a7)
        }
    }

    /// Short tail of an id ("session:sess-1" -> "sess-1").
    public static func tail(_ id: String) -> String {
        let parts = id.split(separator: ":")
        return parts.count > 1 ? String(parts.last!) : id
    }
}

/// A plain RGB colour the SwiftUI views can map; kept Core-only (no AppKit import here).
public struct FlowColor: Equatable {
    public var r: Double, g: Double, b: Double
    public init(hex: Int) {
        r = Double((hex >> 16) & 0xff) / 255
        g = Double((hex >> 8) & 0xff) / 255
        b = Double(hex & 0xff) / 255
    }
}
