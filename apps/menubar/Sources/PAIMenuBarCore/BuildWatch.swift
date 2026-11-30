import Foundation

/// Watches the router's page build id so an open web pane picks up a new
/// cockpit/flow build without restarting the app. The pure logic lives here:
/// `buildChanged` decides whether a freshly read id means "reload", and
/// `shouldPoll` gates the cheap 30 s poll to visible windows only.

/// True when `fresh` is a real build id different from the one seen before.
/// A nil/empty fresh (router unreachable, header missing) never reloads; the
/// first successful read records the id without reloading (seen starts nil).
public func buildChanged(seen: String?, fresh: String?) -> Bool {
    guard let f = fresh?.trimmingCharacters(in: .whitespacesAndNewlines), !f.isEmpty else { return false }
    guard let s = seen else { return false }
    return s != f
}

/// True when the poll should run now: only while a window is visible, and at
/// most once per `interval`. `last` is nil until the first poll.
public func shouldPoll(visible: Bool, last: Date?, interval: TimeInterval, now: Date) -> Bool {
    guard visible else { return false }
    guard let l = last else { return true }
    return now.timeIntervalSince(l) >= interval
}

/// The build id a router response carries: the `X-PAI-Build` header, or the
/// `build` field of a JSON body (the cockpit data endpoint already reports it).
public func parseBuildId(header: String?, jsonBody: Data?) -> String? {
    if let h = header?.trimmingCharacters(in: .whitespacesAndNewlines), !h.isEmpty { return h }
    guard let body = jsonBody,
          let o = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
          let b = o["build"] as? String, !b.isEmpty else { return nil }
    return b
}

/// Polls the build id from a base URL. Cheap: one GET of the cockpit page per
/// interval, only while visible. `seen` is the last id accepted; a change flips
/// it and reports true so callers reload their live views.
@MainActor
public final class BuildWatcher: ObservableObject {
    public init() {}
    /// The build id currently believed to be served (nil until first read).
    @Published public private(set) var seen: String?
    /// Bumps whenever the served build changes; web panes observe this to reload.
    @Published public private(set) var generation = 0
    /// Poll cadence while a window is visible.
    public var interval: TimeInterval = 30
    private var lastPoll: Date?

    /// Read the build id once and report whether it changed from `seen`.
    /// Never reloads on a missing/unreadable id (keeps the current page).
    @discardableResult
    public func refresh(base: URL, session: URLSession = .shared) async -> Bool {
        lastPoll = Date()
        var req = URLRequest(url: base.appendingPathComponent("cockpit"), timeoutInterval: 2.0)
        req.httpMethod = "GET"
        guard let (data, resp) = try? await session.data(for: req), let h = resp as? HTTPURLResponse else { return false }
        let id = parseBuildId(header: h.value(forHTTPHeaderField: "X-PAI-Build"), jsonBody: data)
        if buildChanged(seen: seen, fresh: id) {
            seen = id
            generation += 1
            return true
        }
        // first successful read: record it without triggering a reload
        if seen == nil, let id { seen = id }
        return false
    }

    /// True when the poll is due (visible and past the interval).
    public func pollDue(visible: Bool, now: Date = Date()) -> Bool {
        shouldPoll(visible: visible, last: lastPoll, interval: interval, now: now)
    }
}
