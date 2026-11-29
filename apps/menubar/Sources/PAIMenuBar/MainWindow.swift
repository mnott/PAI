import SwiftUI
import AppKit
import WebKit
import PAIMenuBarCore

/// The app's main window: sidebar (Workers / Flow / Cockpit / Settings) over a
/// detail view. Surfaced despite LSUIElement the same way the settings window is.
final class MainWindowController: NSWindowController {
    static let shared = MainWindowController()

    convenience init() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 960, height: 640),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = "PAI"
        window.setFrameAutosaveName("PAIMainWindow")
        window.contentView = NSHostingView(rootView: AnyView(MainRootView(store: Store.shared, endpoints: EndpointManager.shared)))
        window.center()
        self.init(window: window)
    }

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        if window?.isVisible != true { showWindow(nil) }
        window?.makeKeyAndOrderFront(nil)
    }
}

enum MainTab: Hashable, CaseIterable {
    case workers, flow, cockpit, settings

    var title: String {
        switch self {
        case .workers: return "Workers"
        case .flow: return "Flow"
        case .cockpit: return "Cockpit"
        case .settings: return "Settings"
        }
    }
}

struct MainRootView: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @State private var tab: MainTab = .workers

    var body: some View {
        NavigationSplitView {
            List(selection: $tab) {
                ForEach(MainTab.allCases, id: \.self) { t in
                    Label(t.title, systemImage: icon(t))
                        .tag(t)
                }
            }
            .navigationSplitViewColumnWidth(min: 150, ideal: 170, max: 220)
        } detail: {
            Group {
                switch tab {
                case .workers: WorkersView(store: store, endpoints: endpoints)
                case .flow: FlowWebView(url: endpoints.baseURL.appendingPathComponent("cockpit/flow"))
                case .cockpit: CockpitWebView(url: endpoints.baseURL.appendingPathComponent("cockpit"))
                case .settings: SettingsPlaceholder(store: store, endpoints: endpoints)
                }
            }
        }
    }

    private func icon(_ t: MainTab) -> String {
        switch t {
        case .workers: return "list.bullet"
        case .flow: return "point.topleft.down.curvedto.point.bottomright.up"
        case .cockpit: return "gauge.with.dots.needle.bottom.50percent"
        case .settings: return "gearshape"
        }
    }
}

/// Native workers table from /cockpit/queue: id, label, state, model/route,
/// elapsed, tier; pause/continue, stop and priority actions per row.
struct WorkersView: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @State private var busyId: String?
    @State private var lastResult = ""

    private var rows: [QueueResponse.Row] { store.queue?.jobs() ?? [] }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Workers").font(.headline)
                Spacer()
                if let s = store.staleLine() { Text(s).font(.caption).foregroundStyle(.secondary) }
                Text("\(rows.count) active").font(.caption).foregroundStyle(.secondary)
            }
            .padding(10)

            if rows.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "list.bullet").font(.title2).foregroundStyle(.secondary)
                    Text("No active workers").font(.headline)
                    Text("Nothing running, waiting or paused.").font(.caption).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 6) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { _, row in
                            workerRow(row)
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 10)
                }
            }
            if !lastResult.isEmpty {
                Text(lastResult).font(.caption.monospaced()).foregroundStyle(.secondary).padding([.horizontal, .bottom], 10)
            }
        }
    }

    private func workerRow(_ row: QueueResponse.Row) -> some View {
        let id = row.id ?? ""
        return HStack(spacing: 8) {
            Circle().fill(stateColor(row.state)).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(id).font(.caption.monospaced().bold()).lineLimit(1).truncationMode(.middle)
                Text(row.task ?? row.activity ?? "").font(.caption).lineLimit(1).foregroundStyle(.secondary)
            }
            .frame(width: 190, alignment: .leading)
            Spacer()
            Text(row.model ?? "").font(.caption.monospaced()).foregroundStyle(.secondary)
            Text(elapsed(row.seconds)).font(.caption.monospaced()).foregroundStyle(.secondary).frame(width: 64, alignment: .trailing)
            Text(row.priority ?? "").font(.caption2.bold()).foregroundStyle(.secondary)
            Menu("Actions") {
                ForEach(row.actions ?? [], id: \.self) { action in
                    Button(actionLabel(action)) { run(id, action) }
                }
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
            .disabled(busyId == id || (row.actions ?? []).isEmpty)
        }
        .padding(8)
        .background(Color(NSColor.controlBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 6))
    }

    private func run(_ id: String, _ action: String) {
        busyId = id
        Task {
            let msg = await store.performAction(baseURL: endpoints.baseURL, id: id, action: action)
            lastResult = "\(action) → \(msg)"
            busyId = nil
            await store.refresh(baseURL: endpoints.baseURL, forceData: true)
        }
    }

    private func actionLabel(_ a: String) -> String {
        switch a {
        case "stop": return "Stop"
        case "pause": return "Pause"
        case "continue", "resume": return "Resume"
        case "boost": return "Boost"
        case "decrease": return "Lower"
        default: return a.capitalized
        }
    }

    private func elapsed(_ s: Double?) -> String {
        guard let s else { return "—" }
        let t = Int(s)
        if t < 60 { return "\(t)s" }
        if t < 3600 { return "\(t / 60)m" }
        return "\(t / 3600)h \(t % 3600 / 60)m"
    }

    private func stateColor(_ s: String?) -> Color {
        switch s ?? "" {
        case "running": return Color(red: FlowColor(hex: 0x6b95f5).r, green: FlowColor(hex: 0x6b95f5).g, blue: FlowColor(hex: 0x6b95f5).b)
        case "waiting": return Color(red: FlowColor(hex: 0x8b93a7).r, green: FlowColor(hex: 0x8b93a7).g, blue: FlowColor(hex: 0x8b93a7).b)
        case "paused", "frozen", "deep-frozen": return Color(red: FlowColor(hex: 0x9a6bd8).r, green: FlowColor(hex: 0x9a6bd8).g, blue: FlowColor(hex: 0x9a6bd8).b)
        default: return .secondary
        }
    }
}

/// The flow page served by the router, embedded in a WKWebView.
struct FlowWebView: View {
    var url: URL
    @State private var reloadToken = 0

    var body: some View {
        WebView(url: url, reloadToken: reloadToken)
            .overlay(alignment: .bottomTrailing) {
                Button("Reload") { reloadToken += 1 }.controlSize(.mini).padding(8)
            }
    }
}

/// The existing cockpit dashboard, embedded in a WKWebView.
struct CockpitWebView: View {
    var url: URL

    var body: some View {
        WebView(url: url, reloadToken: 0)
    }
}

/// Thin wrapper over WKWebView so the tab keeps one instance per URL.
struct WebView: NSViewRepresentable {
    var url: URL
    var reloadToken: Int

    func makeNSView(context: Context) -> WKWebView {
        let w = WKWebView()
        w.load(URLRequest(url: url))
        return w
    }

    func updateNSView(_ w: WKWebView, context: Context) {
        if context.coordinator.lastURL != url || context.coordinator.lastToken != reloadToken {
            context.coordinator.lastURL = url
            context.coordinator.lastToken = reloadToken
            w.load(URLRequest(url: url))
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url, token: reloadToken) }

    class Coordinator {
        var lastURL: URL
        var lastToken: Int
        init(url: URL, token: Int) { lastURL = url; lastToken = token }
    }
}

/// Settings placeholder: the existing settings content plus a hint that the
/// full pane is phase 2.
struct SettingsPlaceholder: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Settings").font(.headline)
            Text("Full settings live in phase 2; endpoint configuration and login-item control are here meanwhile.")
                .font(.caption).foregroundStyle(.secondary)
            SettingsView().frame(maxWidth: .infinity, alignment: .leading)
            Spacer()
        }
        .padding(16)
    }
}
