import SwiftUI
import PAIMenuBarCore

/// Polls GET /cockpit/worker/<id>/view; keeps items merged by seq.
@MainActor
final class LiveModel: ObservableObject {
    @Published var items: [LiveItem] = []
    @Published var status: LiveStatus?
    @Published var error: String?
    private(set) var cursor = 0
    private var task: Task<Void, Never>?

    func fetchOnce(base: URL, id: String) async {
        guard let url = liveViewURL(base: base, id: id, after: cursor, limit: 200, token: readCockpitToken()) else {
            error = "bad worker id"; return
        }
        do {
            var req = URLRequest(url: url, timeoutInterval: 5)
            req.httpMethod = "GET"
            let (data, resp) = try await URLSession.shared.data(for: req)
            if let h = resp as? HTTPURLResponse, h.statusCode != 200 {
                error = h.statusCode == 404 ? "worker not found" : "HTTP \(h.statusCode)"; return
            }
            let r = try JSONDecoder().decode(LiveViewResponse.self, from: data)
            let m = mergeLive(items, cursor: cursor, response: r)
            items = m.items; cursor = m.cursor; status = r.status; error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Polls every 2 s until stopped; stops by itself once the worker finished
    /// and the last fetch brought nothing new.
    func start(base: URL, id: String) {
        stop()
        task = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                let before = self.cursor
                await self.fetchOnce(base: base, id: id)
                if liveFinished(self.status) && self.cursor == before && self.error == nil { return }
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }

    func stop() { task?.cancel(); task = nil }
}

struct LiveItemRow: View {
    let item: LiveItem
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label).font(.caption.monospaced()).foregroundStyle(color)
                .frame(width: 74, alignment: .leading)
            Text(item.text).font(.system(size: 12, design: item.role == "assistant" ? .default : .monospaced))
                .foregroundStyle(item.isError == true ? Color.red : Color.primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 2)
    }
    private var label: String {
        item.role == "tool" || (item.role == "result" && item.tool != nil) ? (item.tool ?? item.role) : item.role
    }
    private var color: Color {
        switch item.role {
        case "assistant": return .blue
        case "tool": return .orange
        case "result": return item.isError == true ? .red : .green
        case "user": return .purple
        default: return .secondary
        }
    }
}

/// Live transcript of one worker: polls while visible, auto-scrolls to the
/// newest line unless the user scrolled up.
struct LiveWorkerView: View {
    let id: String
    let title: String
    let base: URL
    var onClose: (() -> Void)?
    @StateObject private var model = LiveModel()
    @State private var pinned = true

    var body: some View { LiveWorkerContent(id: id, title: title, model: model, pinned: $pinned, onClose: onClose)
        .onAppear { model.start(base: base, id: id) }
        .onDisappear { model.stop() }
    }
}

struct LiveWorkerContent: View {
    let id: String
    let title: String
    @ObservedObject var model: LiveModel
    @Binding var pinned: Bool
    var onClose: (() -> Void)?

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(title).font(.headline).lineLimit(1)
                Text(id).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                if liveFinished(model.status) {
                    Label("worker finished", systemImage: "checkmark.circle.fill").font(.caption).foregroundStyle(.green)
                } else if let e = model.error {
                    Text(e).font(.caption).foregroundStyle(.red)
                } else {
                    Label("live", systemImage: "dot.radiowaves.left.and.right").font(.caption).foregroundStyle(.secondary)
                }
                if let onClose { Button("Close", action: onClose).keyboardShortcut(.cancelAction) }
            }
            .padding(10)
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(model.items) { LiveItemRow(item: $0).id($0.seq) }
                        Color.clear.frame(height: 1).id("bottom")
                            .onAppear { pinned = true }
                            .onDisappear { pinned = false }
                    }
                    .padding(.horizontal, 10)
                }
                .onChange(of: model.items.count) { _ in
                    if pinned { proxy.scrollTo("bottom", anchor: .bottom) }
                }
            }
            Divider()
            HStack {
                Text("\(model.items.count) events").font(.caption2).foregroundStyle(.secondary)
                Spacer()
                if !pinned { Text("scrolled up: auto-scroll paused").font(.caption2).foregroundStyle(.secondary) }
            }
            .padding(.horizontal, 10).padding(.vertical, 4)
        }
    }
}
