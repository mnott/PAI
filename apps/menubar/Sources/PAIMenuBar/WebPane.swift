import SwiftUI
import WebKit
import PAIMenuBarCore

/// A WKWebView pane pointed at the router (cockpit pages). Views are kept
/// alive across sidebar switches (a shared cache, capped) so switching tabs
/// does not reload; when the active endpoint changes every live view is
/// reloaded against the new base URL. Loopback needs no token (the cockpit
/// token only guards non-loopback binds); a non-loopback host gets ?token=
/// appended from ~/.pai/router-cockpit.token so the request is accepted.

/// The cockpit token file, or nil when it does not exist yet.
func cockpitTokenFileURL() -> URL? {
    let home = FileManager.default.homeDirectoryForCurrentUser
    let f = home.appendingPathComponent(".pai/router-cockpit.token")
    return FileManager.default.fileExists(atPath: f.path) ? f : nil
}

/// The token from ~/.pai/router-cockpit.token (trimmed), or nil.
func readCockpitToken(file: URL? = cockpitTokenFileURL()) -> String? {
    guard let file, let raw = try? Data(contentsOf: file) else { return nil }
    let t = String(decoding: raw, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
}

/// URL for a cockpit path against a base: loopback needs nothing; any other
/// host carries the token as a query parameter (the router also sets its
/// cookie on the first hit, so later relative fetches pass).
func cockpitURL(base: URL, path: String, token: String?) -> URL {
    var comps = URLComponents(url: base.appendingPathComponent(path), resolvingAgainstBaseURL: false) ?? URLComponents()
    if let host = base.host, !host.hasPrefix("127."), host != "localhost", host != "::1", let token {
        comps.queryItems = [URLQueryItem(name: "token", value: token)]
    }
    return comps.url ?? base.appendingPathComponent(path)
}

/// Shared live web views, keyed by path; at most `cap` exist. Reused across
/// sidebar switches; the least-recently-used one is dropped when a third page
/// opens or the endpoint changes (a stale view on a dead host must not linger).
@MainActor
final class WebPaneCache {
    static let shared = WebPaneCache()
    static let cap = 2

    private var views: [String: WKWebView] = [:]
    /// Load order, oldest first: the LRU victim on eviction.
    private var order: [String] = []
    /// The base URL the live views were loaded against; a change reloads them all.
    private var loadedBase: URL?

    func view(for path: String, base: URL) -> WKWebView {
        touch(path)
        if let existing = views[path] {
            // A cached view pointing at an old host (endpoint switched while the tab was closed): reload it now.
            if loadedBase != base, cockpitURL(base: base, path: path, token: nil).absoluteString != existing.url?.absoluteString.split(separator: "?").first.map(String.init) {
                existing.load(URLRequest(url: cockpitURL(base: base, path: path, token: readCockpitToken())))
            }
            loadedBase = base
            return existing
        }
        while views.count >= Self.cap { evictLeastRecentlyUsed() }
        let w = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        w.navigationDelegate = PaneDelegate.shared
        w.load(URLRequest(url: cockpitURL(base: base, path: path, token: readCockpitToken())))
        views[path] = w
        loadedBase = base
        return w
    }

    /// Reload every live view against a new base (endpoint switch while visible).
    func rebase(to base: URL) {
        guard loadedBase != base else { return }
        loadedBase = base
        for (path, w) in views { w.load(URLRequest(url: cockpitURL(base: base, path: path, token: readCockpitToken()))) }
    }

    /// Reload every live view at its *current* URL, hash included. Used by Cmd+R
    /// and by the build-id poll: the flow page keeps scroll/fold state in the
    /// URL hash, so reloading the exact current URL preserves it (a fresh
    /// base-relative load would drop the fragment).
    func reloadLiveViews() {
        for (_, w) in views {
            guard let url = w.url else { continue }
            w.load(URLRequest(url: url))
        }
    }

    private func touch(_ path: String) {
        order.removeAll { $0 == path }
        order.append(path)
    }

    private func evictLeastRecentlyUsed() {
        guard let victim = order.first else { return }
        order.removeFirst()
        guard let dead = views.removeValue(forKey: victim) else { return }
        // Drop all references so the view can deallocate (WKWebView releases its
        // web content process once nothing holds it; configuration is get-only).
        dead.navigationDelegate = nil
    }
}

/// Watches loads so an unreachable router shows a message instead of WebKit's blank page.
final class PaneDelegate: NSObject, WKNavigationDelegate {
    static let shared = PaneDelegate()
    /// Per-path error state the SwiftUI pane reads.
    var failures: [String: String] = [:]

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        DispatchQueue.main.async {
            if let path = webView.url?.path.dropFirst(), !path.isEmpty { self.failures[String(path)] = error.localizedDescription }
        }
    }
}

struct WebPane: View {
    var path: String
    @ObservedObject var endpoints: EndpointManager
    /// Kept alive so the shared delegate's failure for this path is readable.
    private let delegate = PaneDelegate.shared

    var body: some View {
        let base = endpoints.baseURL
        VStack(spacing: 0) {
            if let failed = delegate.failures[path] {
                Text("cannot reach router: \(failed)").font(.callout).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                WebViewHost(path: path, base: base)
            }
        }
        .onChange(of: endpoints.active?.url.absoluteString ?? "") { _ in
            WebPaneCache.shared.rebase(to: base)
        }
    }
}

/// Wraps a cached WKWebView.
struct WebViewHost: NSViewRepresentable {
    var path: String
    var base: URL

    func makeNSView(context: Context) -> WKWebView {
        WebPaneCache.shared.view(for: path, base: base)
    }

    func updateNSView(_ nsView: WKWebView, context: Context) {}
}
