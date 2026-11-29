import SwiftUI
import PAIMenuBarCore

/// The main window's Workers tab: a native table over the same queue the
/// popover reads (Store.shared.queue), sorted running → queued → finished,
/// with the popover's actions per row.
struct WorkersView: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @State private var message: String?
    @State private var confirmStopId: String?

    var body: some View {
        let base = endpoints.baseURL
        ScrollView {
            Table(sortWorkerRows(store.queue?.jobs() ?? []), selection: .constant(nil)) {
                TableColumn("Job") { r in
                    HStack(spacing: 5) {
                        Dot(pair: Palette.state(r.state))
                        Text(r.task ?? r.id ?? "?").lineLimit(1).help(r.summary ?? "")
                    }
                }
                TableColumn("State") { r in Text(r.stateText ?? r.state ?? "?") }
                TableColumn("Model") { r in Text(modelChipText(r)) }
                TableColumn("Elapsed") { r in Text(elapsedText(r)).monospacedDigit() }
                TableColumn("Tier") { r in Text(tierText(r)) }
                TableColumn("Actions") { r in
                    HStack(spacing: 4) {
                        ForEach(workerActions(r), id: \.action) { act in
                            Button(act.label) {
                                if act.confirm { confirmStopId = r.id }
                                else { Task { message = await store.performAction(baseURL: base, id: r.id ?? "", action: act.action) } }
                            }
                            .controlSize(.small)
                        }
                    }
                }
            }
            .frame(minHeight: 300)
            if let message { Text(message).font(.caption2).foregroundStyle(.secondary).padding(8) }
        }
        .confirmationDialog("Stop \((store.queue?.jobs() ?? []).first(where: { $0.id == confirmStopId })?.task ?? "job")?",
                            isPresented: Binding(get: { confirmStopId != nil }, set: { if !$0 { confirmStopId = nil } }),
                            titleVisibility: .visible) {
            Button("Stop", role: .destructive) {
                Task { message = await store.performAction(baseURL: base, id: confirmStopId ?? "", action: "stop") }
                confirmStopId = nil
            }
        }
    }
}
