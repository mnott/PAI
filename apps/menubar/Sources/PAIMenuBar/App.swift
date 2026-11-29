import SwiftUI
import AppKit
import PAIMenuBarCore

extension Store {
    static let shared = Store()
}

extension EndpointManager {
    static let shared = EndpointManager()
}

/// Settings window opened from the popover; brought to front despite LSUIElement.
final class SettingsWindowController: NSWindowController {
    static let shared = SettingsWindowController()

    convenience init() {
        let settings = SettingsView()
        let hosting = NSHostingView(rootView: AnyView(settings))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 560),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "PAI Settings"
        window.contentView = hosting
        window.center()
        self.init(window: window)
    }

    func show() {
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
    }
}

struct SettingsView: View {
    @ObservedObject var endpoints = EndpointManager.shared
    @State private var newHost = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Router endpoints").font(.headline)
            Text("The first one that answers is used, in this order; the app switches when it stops answering.")
                .font(.caption).foregroundStyle(.secondary)
            ForEach(Array(endpoints.candidates.enumerated()), id: \.offset) { _, c in
                HStack(spacing: 6) {
                    Circle().fill(c == endpoints.active ? Color.green : Color.secondary.opacity(0.4)).frame(width: 7, height: 7)
                    Text(c.label).font(.caption.bold()).frame(width: 70, alignment: .leading)
                    Text(c.url.absoluteString).font(.caption.monospaced()).lineLimit(1)
                    Spacer()
                    if let i = endpoints.extras.firstIndex(where: { normalizeHost($0) == c.url }) {
                        Button("Remove") { endpoints.extras.remove(at: i); endpoints.extrasChanged() }.controlSize(.mini)
                    }
                }
            }
            Text(endpoints.active.map { "Using \($0.url.absoluteString)" } ?? "No endpoint answers")
                .font(.caption).foregroundStyle(endpoints.active == nil ? .red : .secondary)
            HStack {
                TextField("Add host (name, name:port or URL)", text: $newHost).textFieldStyle(.roundedBorder)
                Button("Add") {
                    guard normalizeHost(newHost) != nil, !endpoints.extras.contains(newHost) else { return }
                    endpoints.extras.append(newHost); newHost = ""; endpoints.extrasChanged()
                }
            }
            LoginItemToggle()
            DictationSettingsSection()
        }
        .padding(12)
        .frame(width: 440)
    }
}

/// Drives refresh cadence (1 s while the popover or the main window is open,
/// 15 s while neither is) and the menu bar title.
@MainActor
final class Poller: ObservableObject {
    @Published var title = "PAI"
    /// Popover open.
    @Published var visible = false
    /// Main window open (drives fast polling too).
    @Published var mainWindowOpen = false
    private var started = false

    func start() {
        guard !started else { return }
        started = true
        Task { @MainActor in
            while true {
                await EndpointManager.shared.ensure(failing: Store.shared.error != nil)
                await Store.shared.refresh(baseURL: EndpointManager.shared.baseURL)
                let running = (Store.shared.queue?.jobs() ?? []).filter { $0.state == "running" }.count
                title = Store.shared.error != nil ? "PAI ✕" : menuTitle(running: running, gpu: Store.shared.system?.current?.gpu)
                switch DictationController.shared.status {
                case .recording: title = "● " + title
                case .transcribing: title = "… " + title
                default: break
                }
                // 1 s while the popover or main window is open, 15 s otherwise; sliced so open/close takes effect at once
                let began = Date()
                while Date().timeIntervalSince(began) < ((visible || mainWindowOpen) ? Store.openInterval : Store.closedInterval) {
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
            }
        }
    }
}

/// The main window's tab. Persisted so a reopened window remembers the last one.
enum MainTab: String, CaseIterable, Identifiable {
    case workers = "Workers"
    case flow = "Flow"
    case cockpit = "Cockpit"
    case settings = "Settings"
    var id: String { rawValue }

    /// The sidebar order shown in the window.
    static var ordered: [MainTab] { [.workers, .flow, .cockpit, .settings] }
}

/// Opens the main window (and brings the app to the front so it can be focused
/// and shows in Cmd-Tab). Works from the popover button, the menu command and
/// the --show-main / PAI_SHOW_MAIN launch flags used for headless checks.
@MainActor
func openMainWindow() {
    NSApp.activate(ignoringOtherApps: true)
    // Trigger the WindowGroup scene (its commands are wired to the window id).
    NSApp.sendAction(#selector(NSApplication.unhideAllApplications(_:)), to: nil, from: nil)
    Task { @MainActor in
        for _ in 0..<10 {
            if let win = NSApp.windows.first(where: { $0.identifier?.rawValue == "main" || $0.title == "PAI" }) {
                NSApp.setActivationPolicy(.regular)
                win.makeKeyAndOrderFront(nil)
                return
            }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
    }
}

/// Renders a SwiftUI view offscreen to a PNG (no window, no screen capture).
/// WKWebView content is blank in this mode — live proof uses --show-main.
@MainActor
func renderSnapshot<V: View>(_ view: V, size: CGSize, to url: URL) -> Bool {
    let host = NSHostingView(rootView: AnyView(view))
    host.frame = CGRect(origin: .zero, size: size)
    guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
    host.cacheDisplay(in: host.bounds, to: rep)
    guard let data = rep.representation(using: .png, properties: [:]) else { return false }
    do { try data.write(to: url); return true } catch { return false }
}

/// Debug hook: `--snapshot <path>` renders the main window content offscreen and exits.
func maybeSnapshotAndExit() {
    guard let idx = CommandLine.arguments.firstIndex(of: "--snapshot") else { return }
    guard idx + 1 < CommandLine.arguments.count else { exit(2) }
    let path = CommandLine.arguments[idx + 1]
    let ok = DispatchQueue.main.sync { renderSnapshot(MainRoot(poller: Poller()), size: CGSize(width: 1000, height: 700), to: URL(fileURLWithPath: path)) }
    exit(ok ? 0 : 1)
}

@main
struct PAIApp: App {
    @StateObject private var poller = Poller()

    init() {
        LoginItem.registerOnFirstRun()
        maybeSnapshotAndExit()
        // Headless proof hooks: open the main window at startup (--show-main or PAI_SHOW_MAIN=1).
        let wantsMain = CommandLine.arguments.contains("--show-main") || ProcessInfo.processInfo.environment["PAI_SHOW_MAIN"] == "1"
        if wantsMain {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { openMainWindow() }
        }
    }

    var body: some Scene {
        MenuBarExtra {
            // The window used to keep an old height while the content changed
            // (sections appear/disappear), leaving an empty band. The hosting
            // controller now sizes the window to the content's ideal height,
            // capped at the screen's visible height with scrolling beyond it.
            PopoverRoot(store: Store.shared, endpoints: EndpointManager.shared, visible: $poller.visible)
        } label: {
            Image(nsImage: makeMenuBarIcon())
            Text(poller.title).task { poller.start(); DictationController.shared.start(); MainWindowController.shared.show() }
        }
        .menuBarExtraStyle(.window)

        // The main window. LSUIElement keeps the Dock icon hidden while only
        // the menu bar is used; MainWindow flips the activation policy to
        // .regular while it is open so the window can be focused and appears
        // in Cmd-Tab, and back to .accessory when it closes.
        Window("PAI", id: "main") {
            MainRoot(poller: poller)
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { n in
                    if (n.object as? NSWindow)?.identifier?.rawValue == "main" {
                        NSApp.setActivationPolicy(.regular)
                        poller.mainWindowOpen = true
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.didResignKeyNotification)) { n in
                    guard let win = n.object as? NSWindow, win.identifier?.rawValue == "main" else { return }
                    // Back to accessory only when no other window is visible (the Settings window counts too).
                    if !NSApp.windows.contains(where: { $0.isVisible && $0.identifier?.rawValue != "main" }) {
                        NSApp.setActivationPolicy(.accessory)
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: NSWindow.willCloseNotification)) { n in
                    guard let win = n.object as? NSWindow, win.identifier?.rawValue == "main" else { return }
                    poller.mainWindowOpen = false
                    if !NSApp.windows.contains(where: { $0.isVisible }) { NSApp.setActivationPolicy(.accessory) }
                }
        }
        .defaultSize(width: 1000, height: 700)
        .commands {
            CommandGroup(after: .appInfo) {
                Button("Open PAI window") { openMainWindow() }
                    .keyboardShortcut("w", modifiers: [.command, .shift])
            }
        }
    }
}

/// Sidebar + detail for the main window.
struct MainRoot: View {
    @ObservedObject var poller: Poller
    @State private var selection: MainTab? = MainTab(rawValue: UserDefaults.standard.string(forKey: "pai.mainTab") ?? "") ?? .workers

    var body: some View {
        NavigationSplitView {
            List(MainTab.ordered, selection: $selection) { tab in
                Label(tab.rawValue, systemImage: icon(tab)).tag(tab)
            }
            .navigationTitle("PAI")
        } detail: {
            switch selection ?? .workers {
            case .workers: WorkersView(store: Store.shared, endpoints: EndpointManager.shared)
            case .flow: WebPane(path: "cockpit/flow", endpoints: EndpointManager.shared)
            case .cockpit: WebPane(path: "cockpit", endpoints: EndpointManager.shared)
            case .settings: SettingsTab()
            }
        }
        .onChange(of: selection) { sel in
            if let t = sel { UserDefaults.standard.set(t.rawValue, forKey: "pai.mainTab") }
        }
    }

    func icon(_ tab: MainTab) -> String {
        switch tab {
        case .workers: return "list.bullet"
        case .flow: return "point.toward.line.connected"
        case .cockpit: return "gauge.with.dots.needle.bottom.50percent"
        case .settings: return "gearshape"
        }
    }
}

/// Settings tab: the existing popover settings embedded, with a note that the
/// full cockpit lives in its own tab.
struct SettingsTab: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("Settings").font(.title2.bold())
                SettingsView()
                Divider()
                Text("Full cockpit controls live in the Cockpit tab.").font(.caption).foregroundStyle(.secondary)
            }
            .padding(16)
        }
    }
}

/// Wraps the popover content so the window follows its ideal height.
struct PopoverRoot: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @Binding var visible: Bool

    /// The window's preferred size, derived from the measured content height;
    /// nil until the content has been measured (AppKit then sizes to content).
    private var windowSize: CGSize? {
        guard let h = popoverWindowSize(measured: store.contentIdealHeight,
                                        visibleHeight: visibleScreenHeight()) else { return nil }
        return CGSize(width: 420, height: h)
    }

    var body: some View {
        Group {
            if popoverNeedsScroll(ideal: store.contentIdealHeight, visibleHeight: visibleScreenHeight()) {
                ScrollView { PopoverContent(store: store, endpoints: endpoints, visible: $visible) }
            } else {
                PopoverContent(store: store, endpoints: endpoints, visible: $visible)
            }
        }
        .background(WindowConfigurator(windowSize: windowSize))
    }
}

/// Screen height minus the menu bar: the cap for the popover window.
func visibleScreenHeight() -> CGFloat {
    guard let screen = NSScreen.main else { return 1024 }
    return screen.visibleFrame.height
}

/// Keeps the popover window at the content's ideal height, recomputed on every
/// content change. `setFrame` (not just preferredContentSize) is what actually
/// resizes AppKit's MenuBarExtra window; the top edge stays anchored so the
/// panel keeps hanging directly under the menu bar while it grows or shrinks.
struct WindowConfigurator: NSViewRepresentable {
    var windowSize: CGSize?

    func makeNSView(context: Context) -> NSView {
        let v = NSView()
        DispatchQueue.main.async { apply(to: v.window, host: v.window?.contentView as? NSHostingView<AnyView>) }
        return v
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        DispatchQueue.main.async { apply(to: nsView.window, host: nsView.window?.contentView as? NSHostingView<AnyView>) }
    }

    private func apply(to win: NSWindow?, host: NSHostingView<AnyView>?) {
        guard let win, let size = windowSize else { return }
        if let host { host.sizingOptions = [.preferredContentSize] }
        // AppKit grows a window from its origin (bottom), so without this the
        // panel drifts down and leaves a gap under the menu bar; anchoring the
        // top edge keeps it hanging directly below the status item.
        // AppKit already sizes the window to its content once preferredContentSize
        // is set; only force a resize when it did not follow (e.g. after the
        // popover was resized by hand or the host missed an update).
        if frameMatches(win.frame, size: size) { return }
        win.setFrame(resizedFrame(win.frame, height: size.height), display: false)
    }
}

/// Admin prompts via AppleScript: no stored password.
enum PowerPrompt {
    static func admin(_ shell: String) -> String? {
        let esc = shell.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
        var err: NSDictionary?
        NSAppleScript(source: "do shell script \"\(esc)\" with administrator privileges")?.executeAndReturnError(&err)
        guard let err else { return nil }
        return (err[NSAppleScript.errorMessage] as? String) ?? "declined"
    }

    static func setMode(_ m: PowerMode) -> String? { admin(powerModeAdminShell(m)) }

    /// nil on success, else an error message.
    static func setOptIn(_ on: Bool) -> String? {
        admin(on ? sudoersInstallScript(user: NSUserName()) : sudoersRemoveScript)
    }
}
