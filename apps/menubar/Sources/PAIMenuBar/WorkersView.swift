import SwiftUI
import PAIMenuBarCore

/// The main window's Workers tab: a native table over the same queue the
/// popover reads (Store.shared.queue), sorted running → queued → finished,
/// with the popover's actions per row. Actions are compact SF Symbol buttons
/// (never wrapping); Job takes the flexible width with the full label and
/// worker id in the tooltip; Session shows the project; the state dot follows
/// the flow legend (`Palette.workerState`).
struct WorkersView: View {
    @ObservedObject var store: Store
    @ObservedObject var endpoints: EndpointManager
    @State private var message: String?
    @State private var confirmStopId: String?
    @State private var liveRow: QueueResponse.Row?

    /// Fixed column widths; Job (the first column) absorbs the rest.
    static let sessionWidth: CGFloat = 120
    static let stateWidth: CGFloat = 92
    static let modelWidth: CGFloat = 150
    static let elapsedWidth: CGFloat = 64
    static let tierWidth: CGFloat = 44
    static let actionsWidth: CGFloat = 108

    var body: some View {
        let base = endpoints.baseURL
        ScrollView {
            Table(sortWorkerRows(store.queue?.jobs() ?? []), selection: .constant(nil)) {
                TableColumn("Job") { r in
                    HStack(spacing: 5) {
                        Dot(pair: Palette.workerState(r.state))
                        Text(r.task ?? r.id ?? "?").lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .help(jobTooltip(r))
                }
                TableColumn("Session") { r in
                    Text(sessionText(r)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        .frame(width: Self.sessionWidth, alignment: .leading)
                        .help(r.session ?? "no session")
                }
                TableColumn("State") { r in
                    Text(r.stateText ?? r.state ?? "?").font(.caption).lineLimit(1)
                        .foregroundStyle(Color(Palette.workerState(r.state)))
                        .frame(width: Self.stateWidth, alignment: .leading)
                }
                TableColumn("Model") { r in
                    Text(modelChipText(r)).font(.caption).lineLimit(1)
                        .frame(width: Self.modelWidth, alignment: .leading)
                        .help(modelChipText(r))
                }
                TableColumn("Elapsed") { r in
                    Text(elapsedText(r)).monospacedDigit().font(.caption).lineLimit(1)
                        .frame(width: Self.elapsedWidth, alignment: .trailing)
                }
                TableColumn("Tier") { r in
                    Text(tierText(r)).font(.caption).lineLimit(1)
                        .frame(width: Self.tierWidth, alignment: .leading)
                }
                TableColumn("Actions") { r in
                    HStack(spacing: 2) {
                        Button { liveRow = r } label: {
                            Image(systemName: "text.alignleft").font(.system(size: 11)).foregroundStyle(Color(Palette.dim))
                        }
                        .buttonStyle(.plain).frame(width: 18, height: 18).help("Live view")
                        .disabled(r.id == nil)
                        ForEach(workerActions(r), id: \.action) { act in
                            Button {
                                if act.confirm { confirmStopId = r.id }
                                else { Task { message = await store.performAction(baseURL: base, id: r.id ?? "", action: act.action) } }
                            } label: {
                                Image(systemName: workerActionIcon(act))
                                    .font(.system(size: 11))
                                    .foregroundStyle(act.confirm ? Color(Palette.bad) : Color(Palette.dim))
                            }
                            .buttonStyle(.plain)
                            .frame(width: 18, height: 18)
                            .help(workerActionTooltip(act))
                        }
                    }
                    .fixedSize()
                    .frame(width: Self.actionsWidth, alignment: .leading)
                }
            }
            .frame(minHeight: 300)
            if let message { Text(message).font(.caption2).foregroundStyle(.secondary).padding(8) }
        }
        .sheet(item: Binding(get: { liveRow.flatMap { $0.id }.map { LiveSheetId(id: $0, title: liveRow?.task ?? $0) } },
                             set: { if $0 == nil { liveRow = nil } })) { s in
            LiveWorkerView(id: s.id, title: s.title, base: base, onClose: { liveRow = nil })
                .frame(minWidth: 720, minHeight: 460)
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

struct LiveSheetId: Identifiable { let id: String; let title: String }
