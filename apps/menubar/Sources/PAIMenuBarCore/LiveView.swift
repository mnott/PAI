import Foundation

// Live worker view: Codable model of GET /cockpit/worker/<id>/view, the URL
// builder and the merge-by-seq rule (append only events after the cursor).

public struct LiveItem: Codable, Equatable, Identifiable {
    public var seq: Int
    public var ts: String?
    public var role: String
    public var text: String
    public var tool: String?
    public var isError: Bool?
    public var id: Int { seq }
    public init(seq: Int, ts: String? = nil, role: String, text: String, tool: String? = nil, isError: Bool? = nil) {
        self.seq = seq; self.ts = ts; self.role = role; self.text = text; self.tool = tool; self.isError = isError
    }
}

public struct LiveStatus: Codable, Equatable {
    public var id: String?
    public var state: String?
    public var live: Bool?
}

public struct LiveViewResponse: Codable, Equatable {
    public var items: [LiveItem]
    public var next: Int
    public var status: LiveStatus?
}

/// `<base>/cockpit/worker/<id>/view?after=N&limit=M` (token only off-loopback).
public func liveViewURL(base: URL, id: String, after: Int = 0, limit: Int? = nil, token: String? = nil) -> URL? {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/")
    guard let enc = id.addingPercentEncoding(withAllowedCharacters: allowed), !enc.isEmpty,
          var c = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return nil }
    c.percentEncodedPath = "/cockpit/worker/\(enc)/view"
    var q = [URLQueryItem(name: "after", value: String(max(0, after)))]
    if let limit { q.append(URLQueryItem(name: "limit", value: String(limit))) }
    if let token, let h = base.host, !h.hasPrefix("127."), h != "localhost", h != "::1" {
        q.append(URLQueryItem(name: "token", value: token))
    }
    c.queryItems = q
    return c.url
}

/// Appends only items after the cursor and not already held (no duplicates);
/// returns the new list (sorted by seq) and the cursor to poll with next.
public func mergeLive(_ held: [LiveItem], cursor: Int, response: LiveViewResponse) -> (items: [LiveItem], cursor: Int) {
    var seen = Set(held.map(\.seq))
    var out = held
    for it in response.items.sorted(by: { $0.seq < $1.seq }) where it.seq > cursor && !seen.contains(it.seq) {
        out.append(it); seen.insert(it.seq)
    }
    let top = max(cursor, response.next, out.last?.seq ?? 0)
    return (out, top)
}

/// True when the status says the worker is no longer live.
public func liveFinished(_ s: LiveStatus?) -> Bool {
    guard let s else { return false }
    return s.live == false
}
