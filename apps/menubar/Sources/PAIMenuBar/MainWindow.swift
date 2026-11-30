import SwiftUI
import AppKit
import PAIMenuBarCore

/// The app's main window: sidebar (Workers / Flow / Cockpit / Settings) over a
/// detail view. The app stays LSUIElement (menu bar only); the activation
/// policy flips to .regular while this window is open so it can be focused and
/// shows in Cmd-Tab, and back to .accessory once nothing else is visible.
final class MainWindowController: NSWindowController, NSWindowDelegate {
    static let shared = MainWindowController()
    /// Set by PAIApp so the poller switches to the 1 s cadence while the window is open.
    @MainActor static var onVisibilityChange: ((Bool) -> Void)?
    /// Local Cmd+R monitor while the window is key/visible; SwiftUI .commands does not reach an NSWindow.
    private var reloadMonitor: Any?

    convenience init() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable],
                              backing: .buffered, defer: false)
        window.title = "PAI"
        window.identifier = NSUserInterfaceItemIdentifier("main")
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("PAIMainWindow")
        window.contentView = NSHostingView(rootView: AnyView(MainRootView(store: Store.shared, endpoints: EndpointManager.shared)))
        window.center()
        self.init(window: window)
        window.delegate = self
    }

    @MainActor func show() {
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        showWindow(nil)
        window?.makeKeyAndOrderFront(nil)
        installReloadMonitor()
        Self.onVisibilityChange?(true)
    }

    private func installReloadMonitor() {
        removeReloadMonitor()
        reloadMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let mods = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if mods == .command, event.charactersIgnoringModifiers == "r" {
                reloadWebPanes()
                return nil
            }
            return event
        }
    }

    private func removeReloadMonitor() {
        if let m = reloadMonitor { NSEvent.removeMonitor(m); reloadMonitor = nil }
    }

    func windowWillClose(_ notification: Notification) {
        Task { @MainActor in
            removeReloadMonitor()
            Self.onVisibilityChange?(false)
            // Back to menu-bar-only unless another window (Settings) is still up.
            let others = NSApp.windows.contains { $0.isVisible && $0 !== self.window && $0.level == .normal && $0.canBecomeMain }
            if !others { NSApp.setActivationPolicy(.accessory) }
        }
    }
}

/// Opens the main window from the popover button, the menu command and the
/// --show-main / PAI_SHOW_MAIN launch flags.
@MainActor
func openMainWindow() { MainWindowController.shared.show() }

/// The main window's tab, remembered across launches.
enum MainTab: String, CaseIterable, Identifiable {
    case workers = "Workers"
    case flow = "Flow"
    case cockpit = "Cockpit"
    case settings = "Settings"
    var id: String { rawValue }

    var icon: String {
        switch self {
        case .workers: return "list.bullet"
        case .flow: return "point.topleft.down.curvedto.point.bottomright.up"
        case .cockpit: return "gauge.with.dots.needle.bottom.50percent"
        case .settings: return "gearshape"
        }
    }
}

struct MainRootView: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @State private var tab: MainTab = MainTab(rawValue: UserDefaults.standard.string(forKey: "pai.mainTab") ?? "") ?? .workers

    var body: some View {
        NavigationSplitView {
            List(MainTab.allCases, selection: Binding<MainTab?>(get: { tab }, set: { if let t = $0 { tab = t } })) { t in
                HStack(spacing: 6) {
                    Label(t.rawValue, systemImage: t.icon)
                    Spacer()
                    // live counter next to Workers: running / queued
                    if t == .workers {
                        Text(workerCounter(store.queue?.jobs() ?? []))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
                .tag(t)
            }
            .navigationSplitViewColumnWidth(min: 150, ideal: 170, max: 220)
        } detail: {
            switch tab {
            case .workers: WorkersView(store: store, endpoints: endpoints)
            case .flow: WebPane(path: "cockpit/flow", endpoints: endpoints)
            case .cockpit: WebPane(path: "cockpit", endpoints: endpoints)
            case .settings: SettingsTab()
            }
        }
        .onChange(of: tab) { UserDefaults.standard.set($0.rawValue, forKey: "pai.mainTab") }
    }
}

/// Settings tab: the existing settings content (endpoints, login item, dictation).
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
