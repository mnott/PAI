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

/// Reload the visible web panes at their current URLs (hash preserved). Wired to
/// the View menu's "Reload" command (Cmd+R) and to the build-id poll.
@MainActor
func reloadWebPanes() { WebPaneCache.shared.reloadLiveViews() }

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
    /// Watches the router's page build id so a new cockpit/flow build reaches an
    /// open app without restarting it. Polled only while a window is visible.
    private let buildWatcher = BuildWatcher()

    func start() {
        guard !started else { return }
        started = true
        Task { @MainActor in
            // Build-id poll: cheap (one GET of /cockpit), only while the popover or
            // main window is visible; reloads live views when the served build changes.
            while true {
                let due = buildWatcher.pollDue(visible: visible || mainWindowOpen)
                paiLog("app: build poll tick visible=\(visible) mainWindowOpen=\(mainWindowOpen) due=\(due)")
                if due {
                    if await buildWatcher.refresh(base: EndpointManager.shared.baseURL) { reloadWebPanes() }
                }
                try? await Task.sleep(nanoseconds: 5_000_000_000)
            }
        }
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
    let ok = DispatchQueue.main.sync { renderSnapshot(MainRootView(store: Store.shared, endpoints: EndpointManager.shared), size: CGSize(width: 1000, height: 700), to: URL(fileURLWithPath: path)) }
    exit(ok ? 0 : 1)
}

/// Debug hook: `--snapshot-live <worker-id> <path>` fetches that worker's live view once and renders it offscreen.
func maybeSnapshotLiveAndExit() {
    let a = CommandLine.arguments
    guard let idx = a.firstIndex(of: "--snapshot-live"), idx + 2 < a.count else { return }
    let id = a[idx + 1], path = a[idx + 2]
    Task { @MainActor in
        let model = LiveModel()
        await model.fetchOnce(base: EndpointManager.shared.baseURL, id: id)
        let v = LiveWorkerContent(id: id, title: "Live view", model: model, pinned: .constant(true), onClose: {})
            .frame(width: 900, height: 560).background(Color(NSColor.windowBackgroundColor))
        exit(renderSnapshot(v, size: CGSize(width: 900, height: 560), to: URL(fileURLWithPath: path)) ? 0 : 1)
    }
}

@main
struct PAIApp: App {
    @StateObject private var poller = Poller()

    init() {
        // Wire the main window's visibility before any window can open (the
        // label's .task only runs when the label view appears, which is not
        // guaranteed before --show-main opens the window).
        MainWindowController.onVisibilityChange = { [poller] open in poller.mainWindowOpen = open }
        LoginItem.registerOnFirstRun()
        maybeSnapshotAndExit()
        maybeSnapshotLiveAndExit()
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
            // The label view is created at app launch, so this task runs once at startup.
            Text(poller.title).task {
                paiLog("app: menu bar label appeared; mainWindowOpen=\(poller.mainWindowOpen)")
                poller.start()
                DictationController.shared.start()
            }
        }
        .menuBarExtraStyle(.window)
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
        // The system's translucent menu material lets a bright desktop show
        // through and wash out chart labels and secondary text. A near-opaque
        // windowBackgroundColor layer (follows light/dark) on the root view is
        // the one place opacity is set; per-section backgrounds stay as they are.
        .background(Color(nsColor: .windowBackgroundColor).opacity(0.94))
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

    static func setLidAwake(_ on: Bool) -> String? { admin(lidAwakeAdminShell(on)) }

    /// nil on success, else an error message.
    static func setOptIn(_ on: Bool) -> String? {
        admin(on ? sudoersInstallScript(user: NSUserName()) : sudoersRemoveScript)
    }
}
