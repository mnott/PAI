import Foundation
import ServiceManagement
import SwiftUI

/// Registers the app as a login item (SMAppService.mainApp, macOS 13+) so it
/// comes back after a reboot. Registration is idempotent; on first run the app
/// registers itself unless the user has explicitly turned the toggle off.
enum LoginItem {
    static func isEnabled() -> Bool {
        SMAppService.mainApp.status == .enabled
    }

    /// nil on success, else an error message.
    static func setEnabled(_ on: Bool) -> String? {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            return nil
        } catch {
            return "login item: \(error.localizedDescription)"
        }
    }

    /// Registers on first run; never unregisters without an explicit toggle.
    static func registerOnFirstRun() {
        if UserDefaults.standard.bool(forKey: "pai.loginItemTouched") { return }
        UserDefaults.standard.set(true, forKey: "pai.loginItemTouched")
        _ = setEnabled(true)
    }
}

/// The "Launch at login" row in Settings.
struct LoginItemToggle: View {
    @State private var on = LoginItem.isEnabled()
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Toggle("Launch at login", isOn: $on)
                .onChange(of: on) { newValue in
                    let r = LoginItem.setEnabled(newValue)
                    error = r
                    if r != nil { on = LoginItem.isEnabled() }
                }
            if let error { Text(error).font(.caption2).foregroundStyle(.red) }
        }
    }
}
