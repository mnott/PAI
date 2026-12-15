import XCTest
@testable import PAIMenuBarCore

func fixture(_ name: String) -> Data {
    let url = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .appendingPathComponent("Fixtures/\(name).json")
    return try! Data(contentsOf: url)
}

final class CoreTests: XCTestCase {
    func testDecodeAllFixtures() throws {
        let limits = try JSONDecoder().decode(LimitsResponse.self, from: fixture("limits"))
        XCTAssertNotNil(limits.limits)
        let system = try JSONDecoder().decode(SystemResponse.self, from: fixture("system"))
        XCTAssertNotNil(system.current?.memTotal)
        let queue = try JSONDecoder().decode(QueueResponse.self, from: fixture("queue"))
        XCTAssertFalse(queue.table!.isEmpty)
        let data = try JSONDecoder().decode(DataResponse.self, from: fixture("data"))
        XCTAssertFalse(data.speed!.isEmpty)
    }

    func testCloudLimitFiltering() throws {
        let limits = try JSONDecoder().decode(LimitsResponse.self, from: fixture("limits"))
        let active = limits.activeCloud()
        // Only providers with kind != local, no error, non-empty windows.
        XCTAssertFalse(active.contains(where: { $0.kind == "local" }))
        for l in active {
            XCTAssertNil(l.error)
            XCTAssertFalse((l.windows ?? []).isEmpty)
        }
        XCTAssertEqual(active.count, 1) // only anthropic has windows in the fixture
        XCTAssertEqual(active.first?.provider, "anthropic")
    }

    func testResetFormatting() {
        let now: Double = 1_000_000_000_000
        XCTAssertEqual(formatReset(now: now, resetAt: now + 2 * 86400_000 + 3 * 3600_000), "resets in 2d 3h")
        XCTAssertEqual(formatReset(now: now, resetAt: now - 1000), "resets in 0d 0h")
    }

    func testElapsedFormatting() {
        XCTAssertEqual(formatElapsed(seconds: 59), "59s")
        XCTAssertEqual(formatElapsed(seconds: 720), "12m")
        XCTAssertEqual(formatElapsed(seconds: 3900), "1h05")
    }

    func testTTFTJoinForLocalModels() throws {
        let data = try JSONDecoder().decode(DataResponse.self, from: fixture("data"))
        // h1 present -> use h1; h1 null -> fall back to h24.
        let withH1 = data.speed!.first(where: { $0.h1?.ttftP50 != nil })!
        let (p50, _) = data.ttft(provider: withH1.provider!)
        XCTAssertEqual(p50, withH1.h1?.ttftP50)

        let nullH1 = data.speed!.first(where: { $0.h1?.ttftP50 == nil && $0.h24?.ttftP50 != nil })!
        let (p50b, p90b) = data.ttft(provider: nullH1.provider!)
        XCTAssertEqual(p50b, nullH1.h24?.ttftP50)
        XCTAssertEqual(p90b, nullH1.h24?.ttftP90)

        let (none, _) = data.ttft(provider: "nonexistent-provider")
        XCTAssertNil(none)
    }

    func testJobGroupingBySession() throws {
        let queue = try JSONDecoder().decode(QueueResponse.self, from: fixture("queue"))
        let groups = queue.groupedBySession()
        let sessions = groups.map(\.session)
        XCTAssertEqual(sessions, sessions.sorted())
        let total = groups.reduce(0) { $0 + $1.rows.count }
        XCTAssertEqual(total, queue.jobs().count)
        XCTAssertFalse(queue.jobs().contains(where: { $0.kind != "job" }))
    }

    func testActionRequestBuilder() throws {
        let base = URL(string: "http://127.0.0.1:8790")!
        let req = actionRequest(baseURL: base, id: "abc-123", action: "stop")
        XCTAssertEqual(req.url?.absoluteString, "http://127.0.0.1:8790/cockpit/queue/act")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try JSONSerialization.jsonObject(with: req.httpBody!) as! [String: String]
        XCTAssertEqual(body["action"], "stop")
        XCTAssertEqual(body["id"], "abc-123")
    }

    func testMenuTitle() {
        XCTAssertEqual(menuTitle(running: 3, gpu: 99.6), "3▸ GPU 100%")
        XCTAssertEqual(menuTitle(running: 0, gpu: nil), "0▸")
    }

    func queue() throws -> QueueResponse { try JSONDecoder().decode(QueueResponse.self, from: fixture("queue")) }

    func testModelChipsPerWhereItRuns() throws {
        let jobs = try queue().jobs()
        let texts = jobs.map(modelChipText)
        XCTAssertTrue(texts.contains("↑ cloud: sonnet"))
        XCTAssertTrue(texts.contains("signal-2 #1"))
        XCTAssertTrue(texts.contains("signal-2 #2"))
        let cloud = jobs.first { $0.local == false }!
        XCTAssertEqual(modelHue(model: cloud.model!, local: false), 270)
        XCTAssertEqual(modelHue(model: "signal-2", local: true), localHue)
    }

    func testSectionsIncludePausedAndWaiting() throws {
        let secs = try queue().sections()
        XCTAssertEqual(secs.map(\.name), ["Running", "Waiting", "Paused"])
        XCTAssertEqual(secs.map(\.rows.count), [6, 1, 1])
        XCTAssertEqual(secs[2].rows.first?.task, "paused fixture job")
        XCTAssertEqual(secs[2].rows.first?.topic, "snapshot")
        // empty sections stay present for a stable layout
        XCTAssertEqual(try queue().sections(rows: []).map(\.rows.count), [0, 0, 0])
    }

    func testInstanceSummaryAndIdle() throws {
        let q = try queue()
        XCTAssertEqual(q.instanceSummary(provider: "signal-2"), "#1 1/2 · #2 2/2")
        XCTAssertEqual(q.busyTotal(provider: "signal-2"), 3)
        XCTAssertEqual(q.instanceStats(provider: "apple-fm"), [.init(label: "#1", busy: 0, cap: 1)])
        let limits = try JSONDecoder().decode(LimitsResponse.self, from: fixture("limits"))
        let l = limits.localUp().first!
        XCTAssertFalse(localIdle(limit: l, busy: q.busyTotal(provider: "signal-2")))
        XCTAssertTrue(localIdle(limit: l, busy: 0))
    }

    func testEngineLinesPerRuntime() throws {
        let q = try queue()
        let json = #"{"limits":[{"provider":"apple-fm","kind":"local","up":true,"instances":[{"id":"apple-fm#1","inflight":0}]},{"provider":"gyro-x","kind":"local","up":true,"instances":[{"id":"gyro-x#2","inflight":0}]}]}"#
        let lim = try JSONDecoder().decode(LimitsResponse.self, from: Data(json.utf8))
        let a = engineLines(limit: lim.limits![0], queue: q)
        XCTAssertTrue(a.idle)
        XCTAssertEqual(a.slots, [.init(label: "#1", busy: 0, cap: 1)])
        // runtime absent from the queue still gets its own idle + slot line
        let b = engineLines(limit: lim.limits![1], queue: q)
        XCTAssertTrue(b.idle)
        XCTAssertEqual(b.slots, [.init(label: "#2", busy: 0, cap: 1)])
    }

    func testPaceDecoded() throws {
        let limits = try JSONDecoder().decode(LimitsResponse.self, from: fixture("limits"))
        XCTAssertEqual(limits.activeCloud().first?.windows?.first?.pace, 62.5)
    }

    func testSessionHuesStableAndDistinct() throws {
        XCTAssertEqual(nameHash("alpha"), nameHash("alpha"))
        let hues = try queue().sessionHues()
        XCTAssertEqual(Set(hues.values).count, hues.count)
        XCTAssertEqual(hues["alpha"], assignHues(["alpha"])["alpha"].map { _ in hues["alpha"]! })
        XCTAssertTrue(sessionHuePalette.contains(hue(for: "anything")))
    }

    func testStateColoursAndChipDarkLight() {
        XCTAssertEqual(Palette.state("running"), Palette.ok)
        XCTAssertEqual(Palette.state("waiting"), Palette.warn)
        XCTAssertEqual(Palette.state("paused"), Palette.dim)
        XCTAssertNotEqual(Palette.ok.light, Palette.ok.dark)
        let l = chipColors(hue: 270, dark: false), d = chipColors(hue: 270, dark: true)
        XCTAssertLessThan(l.text.l, d.text.l) // lighter text on the dark menu bar
        XCTAssertEqual(chipColors(hue: 10, dark: false, topic: true).fill.a, 0)
        let c = rgb(HSLA(0, 100, 50))
        XCTAssertEqual(c.r, 1, accuracy: 0.01); XCTAssertEqual(c.g, 0, accuracy: 0.01)
    }

    func testFilterJobs() throws {
        let rows = try queue().jobs()
        XCTAssertEqual(filterJobs(rows, query: "").count, rows.count)
        XCTAssertEqual(filterJobs(rows, query: "PAUSED fixture").count, 1)
        XCTAssertEqual(filterJobs(rows, query: "cloud: sonnet").count, 1)
    }

    // Workers table (main window): running first, then queued, then finished;
    // tier from level ("–" when absent); elapsed like the popover.
    func testWorkerOrderTierAndElapsed() throws {
        let rows = try queue().jobs()
        let sorted = sortWorkerRows(rows)
        let ranks = sorted.map { workerStateRank($0.state) }
        XCTAssertEqual(ranks, ranks.sorted()) // non-decreasing: running, queued, finished
        XCTAssertLessThan(workerStateRank("running"), workerStateRank("waiting"))
        XCTAssertLessThan(workerStateRank("waiting"), workerStateRank("paused"))
        // priority inside a rank: now > high > normal > low
        func r(_ state: String, _ prio: String?, _ secs: Double?, _ level: Int?) -> QueueResponse.Row {
            QueueResponse.Row(slot: nil, kind: "job", id: nil, state: state, stateText: nil, priority: prio,
                              session: nil, model: nil, instance: nil, task: nil, activity: nil, now: nil,
                              seconds: secs, summary: nil, actions: nil, topic: nil, level: level, local: nil)
        }
        XCTAssertEqual(sortWorkerRows([r("running", "low", 100, nil), r("running", "now", 5, nil), r("running", "high", 900, nil)]).map(\.priority), ["now", "high", "low"])
        // oldest first inside the same priority
        XCTAssertEqual(sortWorkerRows([r("waiting", "normal", 10, nil), r("waiting", "normal", 300, nil)]).map(\.seconds), [300, 10])
        XCTAssertEqual(tierText(r("running", nil, 0, 1)), "L1")
        XCTAssertEqual(tierText(r("running", nil, 0, 2)), "L2")
        XCTAssertEqual(tierText(r("running", nil, 0, nil)), "–")
        XCTAssertEqual(elapsedText(r("running", nil, 720, nil)), "12m")
        XCTAssertEqual(elapsedText(r("paused", nil, nil, nil)), "0s")
        XCTAssertTrue(workerFinished(r("done", nil, 0, nil)))
        XCTAssertFalse(workerFinished(r("waiting", nil, 0, nil)))
    }

    // Row actions mirror the popover: pause/continue, stop (confirm), priorities offered.
    func testWorkerActionsMirrorPopover() throws {
        // A running row as the router offers it today (no bare stop; kill is for finished rows).
        let json = #"{"id":"r","state":"running","actions":["pause","back-to-queue","freeze","deep-freeze","to-local","prio-low","prio-normal","prio-high","prio-now"]}"#
        let running = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(json.utf8))
        let acts = workerActions(running).map(\.action)
        XCTAssertTrue(acts.contains("pause"))
        XCTAssertFalse(acts.contains("stop")) // no destructive action offered while running
        XCTAssertEqual(workerActions(running).first(where: { $0.action == "pause" })!.confirm, false)
        // a finished row that offers kill gets a confirmed stop
        let done = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(#"{"id":"d","state":"done","actions":["kill"]}"#.utf8))
        XCTAssertEqual(workerActions(done).map(\.label), ["stop"])
        XCTAssertEqual(workerActions(done).first(where: { $0.action == "stop" })?.confirm, true)
        // a paused row with start-now gets "continue"
        let jsonP = #"{"id":"p","state":"paused","actions":["resume","stop"]}"#
        let p = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(jsonP.utf8))
        XCTAssertEqual(workerActions(p).map(\.label), ["continue", "stop"])
        // priority labels drop the prio- prefix
        let json2 = #"{"id":"q","state":"waiting","actions":["start-now","prio-low","prio-high"]}"#
        let q2 = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(json2.utf8))
        XCTAssertEqual(workerActions(q2).map(\.label), ["start now", "low", "high"])
    }

    // Workers table polish: flow-legend dot colours, session column, sidebar
    // counter, job tooltip.
    func testWorkerStateColoursFollowFlowLegend() {
        XCTAssertEqual(Palette.workerState("running"), Palette.acc)   // blue
        XCTAssertEqual(Palette.workerState("queued"), Palette.dim)    // grey
        XCTAssertEqual(Palette.workerState("waiting"), Palette.dim)
        XCTAssertEqual(Palette.workerState("done"), Palette.ok)       // green
        XCTAssertEqual(Palette.workerState("failed"), Palette.bad)
        XCTAssertEqual(Palette.workerState("lost"), Palette.bad)
        XCTAssertEqual(Palette.workerState("killed"), Palette.bad)
        XCTAssertEqual(Palette.workerState("review"), Palette.warn)   // amber
        XCTAssertEqual(Palette.workerState("asking"), Palette.warn)
        XCTAssertEqual(Palette.workerState("paused"), Palette.dim)    // everything else grey
        XCTAssertEqual(Palette.workerState(nil), Palette.dim)
        XCTAssertEqual(Palette.workerLegend.map(\.label), ["running", "queued", "done", "failed", "review"])
    }

    func testSessionTextAndCounter() throws {
        let q = try queue()
        let jobs = q.jobs()
        XCTAssertEqual(sessionText(QueueResponse.Row(session: "Capgemini")), "Capgemini")
        XCTAssertEqual(sessionText(QueueResponse.Row(session: "a-very-long-project-name-that-would-overrun")), "a-very-long-p…")
        XCTAssertEqual(sessionText(QueueResponse.Row(session: "Capgemini-A-Slightly-Longer-Name")), "Capgemini-A-S…")
        XCTAssertEqual(sessionText(QueueResponse.Row(session: nil)), "–")
        XCTAssertEqual(sessionText(QueueResponse.Row(session: "unknown")), "–")
        // fixture: 6 running, 1 waiting (the paused one is neither)
        XCTAssertEqual(workerCounter(jobs), "6 / 1")
        XCTAssertEqual(workerCounter([]), "0 / 0")
    }

    func testJobTooltipCarriesFullLabelAndId() {
        let r = QueueResponse.Row(id: "20261129-224928", task: "sandboxed ps probe of the router", summary: "s")
        XCTAssertEqual(jobTooltip(r), "sandboxed ps probe of the router · 20261129-224928 · s")
        // no task: id alone; no id: task alone
        XCTAssertEqual(jobTooltip(QueueResponse.Row(id: "abc")), "abc")
        XCTAssertEqual(jobTooltip(QueueResponse.Row(task: "t", summary: nil)), "t")
    }

    func testWorkerActionIconsAndTooltips() {
        XCTAssertEqual(workerActionIcon(.init(label: "pause", action: "pause", confirm: false)), "pause.circle.fill")
        XCTAssertEqual(workerActionIcon(.init(label: "continue", action: "start-now", confirm: false)), "play.circle.fill")
        XCTAssertEqual(workerActionIcon(.init(label: "start now", action: "start-now", confirm: false)), "arrow.right.circle.fill")
        XCTAssertEqual(workerActionIcon(.init(label: "stop", action: "stop", confirm: true)), "stop.circle.fill")
        XCTAssertEqual(workerActionIcon(.init(label: "low", action: "prio-low", confirm: false)), "arrow.down.circle.fill")
        XCTAssertEqual(workerActionIcon(.init(label: "now", action: "prio-now", confirm: false)), "arrow.up.circle.fill")
        XCTAssertTrue(workerActionTooltip(.init(label: "stop", action: "stop", confirm: true)).contains("Stop"))
        XCTAssertTrue(workerActionTooltip(.init(label: "low", action: "prio-low", confirm: false)).contains("Lower"))
    }

    func testMachineBadgeAndRequest() throws {
        XCTAssertEqual(machineBadge(nil), "normal")
        let tz = TimeZone(identifier: "UTC")!
        let m = QueueResponse.Machine(state: "frozen", since: 1_700_000_000_000, until: nil)
        XCTAssertEqual(machineBadge(m, timeZone: tz), "frozen since 22:13")
        XCTAssertEqual(machineBadge(.init(state: "deep-frozen", since: nil, until: nil)), "deep-frozen")
        let req = machineActionRequest(baseURL: URL(string: "http://127.0.0.1:8790")!, action: "freeze", forMs: 900_000)
        let body = try JSONSerialization.jsonObject(with: req.httpBody!) as! [String: Any]
        XCTAssertEqual(body["action"] as? String, "freeze")
        XCTAssertEqual(body["all"] as? Bool, true)
        XCTAssertEqual(body["forMs"] as? Double, 900_000)
    }

    func testEndpointCandidatesAndPick() async throws {
        let tail = parseTailnetHost(json: Data(#"{"Self":{"DNSName":"box.example.ts.net."}}"#.utf8))
        XCTAssertEqual(tail, "box.example.ts.net")
        let c = buildCandidates(tailnetHost: tail, extras: ["other.lan", "127.0.0.1:8790", "http://x:9000/"])
        XCTAssertEqual(c.map(\.url.absoluteString),
                       ["http://127.0.0.1:8790", "http://box.example.ts.net:8790", "http://other.lan:8790", "http://x:9000"])
        XCTAssertEqual(c.first?.label, "local")
        // first answering wins, in order; none -> nil
        let second = await pickEndpoint(c) { $0.host == "box.example.ts.net" || $0.host == "x" }
        XCTAssertEqual(second?.label, "tailnet")
        let none = await pickEndpoint(c) { _ in false }
        XCTAssertNil(none)
        XCTAssertNil(normalizeHost("  "))
    }

    func testTailSeriesKeepsLastSixMinutes() {
        let s = (0..<20).map { SystemResponse.Sample(t: Double($0) * 60_000, cpu: 1) }
        XCTAssertEqual(tailSeries(s).count, 7)
    }

    // The popover window must follow the content's ideal height (sections
    // appear/disappear: queue rows, battery chart on battery only), capped at
    // the screen's visible height with scrolling beyond it.
    func testPopoverHeightFollowsContent() {
        // few jobs, no battery: short content; many jobs: taller content
        XCTAssertEqual(popoverHeight(ideal: 300, visibleHeight: 900), 300)
        XCTAssertEqual(popoverHeight(ideal: 640, visibleHeight: 900), 640)
        // battery chart appears on battery only: content grows, window follows
        XCTAssertLessThan(popoverHeight(ideal: 300, visibleHeight: 900), popoverHeight(ideal: 380, visibleHeight: 900))
        // taller than the screen: capped, and the content scrolls
        XCTAssertEqual(popoverHeight(ideal: 1200, visibleHeight: 900), 900)
        XCTAssertTrue(popoverNeedsScroll(ideal: 1200, visibleHeight: 900))
        XCTAssertFalse(popoverNeedsScroll(ideal: 640, visibleHeight: 900))
        // never below the floor
        XCTAssertEqual(popoverHeight(ideal: 40, visibleHeight: 900), 120)
    }

    // A fresh popover measures 0 before its first layout; feeding that back
    // would collapse the window. Any real measurement replaces the size and
    // the top edge stays anchored under the menu bar.
    func testPopoverWindowSizeAndAnchoring() {
        XCTAssertNil(popoverWindowSize(measured: 0, visibleHeight: 900)) // not measured yet
        XCTAssertEqual(popoverWindowSize(measured: 300, visibleHeight: 900), 300)
        XCTAssertEqual(popoverWindowSize(measured: 1200, visibleHeight: 900), 900) // capped
        let f = CGRect(x: 100, y: 400, width: 420, height: 700) // top edge at 1100
        XCTAssertEqual(anchoredTop(f, newHeight: 300), 1100)
        let grown = resizedFrame(f, height: 900)
        XCTAssertEqual(grown.maxY, 1100) // grows downward, top stays put
        XCTAssertEqual(grown.height, 900)
        let shrunk = resizedFrame(f, height: 300)
        XCTAssertEqual(shrunk.maxY, 1100)
        XCTAssertEqual(shrunk.minY, 800)
        XCTAssertTrue(frameMatches(f, size: CGSize(width: 420, height: 700)))
        XCTAssertFalse(frameMatches(f, size: CGSize(width: 420, height: 300)))
    }

    // A flat or single-sample series must never render as a filled block.
    func testFlatSeriesIsNotFilled() {
        XCTAssertEqual(drawableSeries([50]), [])           // one sample: nothing to draw
        XCTAssertEqual(drawableSeries([]), [])
        XCTAssertEqual(drawableSeries([50, 50, 50]), [50, 50, 50]) // flat: drawn as a line
    }

    // The battery chart is only worth its space when it shows a real curve; a
    // flat series (typical on AC) must hide the whole chart, not draw an empty
    // frame around a single horizontal line.
    func testBatteryChartHiddenWhenFlat() {
        XCTAssertFalse(shouldShowBatteryChart([]))              // no samples: hidden
        XCTAssertFalse(shouldShowBatteryChart([80]))            // one sample: hidden
        XCTAssertFalse(shouldShowBatteryChart([80, 80, 80]))    // flat on AC: hidden
        XCTAssertTrue(shouldShowBatteryChart([79, 80, 81]))     // real variation: shown
        XCTAssertTrue(shouldShowBatteryChart([40, 55, 62]))     // discharge curve: shown
    }

    // Notes of resolved/finished deep-freeze records must not be shown; the
    // router only keeps a record while a worker is pending, so its note is live.
    func testMachineBadgeShowsPendingNoteOnly() {
        XCTAssertEqual(machineBadge(nil), "normal")
        let pending = QueueResponse.Machine(state: "deep-frozen", since: nil, until: nil,
                                           note: "resume 20261124-112759-66734: announced 20261124-113037-79994 but it never started")
        XCTAssertEqual(machineBadge(pending), "resume 20261124-112759-66734: announced 20261124-113037-79994 but it never started")
        // resolved record: no note, plain badge — and a cleared note field renders nothing stale
        XCTAssertEqual(machineBadge(.init(state: "deep-frozen", since: nil, until: nil)), "deep-frozen")
        XCTAssertEqual(machineBadge(.init(state: "deep-frozen", since: nil, until: nil, note: "")), "deep-frozen")
    }
}

// The battery chart's fill rule lives in the view layer; mirrored here as a pure
// predicate so it is unit-testable without AppKit.
func areaShouldFill(_ values: [Double]) -> Bool {
    let v = drawableSeries(values)
    return v.count >= 2 && Set(v).count > 1
}

extension CoreTests {
    func testAreaFillsOnlyWithVariation() {
        XCTAssertFalse(areaShouldFill([50]))          // single sample: no block
        XCTAssertFalse(areaShouldFill([50, 50, 50]))  // flat: line only
        XCTAssertTrue(areaShouldFill([40, 55, 62]))   // real variation: fill
    }
}

@MainActor
final class StoreHistoryTests: XCTestCase {
    func sys(now: Double, cpu: Double, buckets: [Double] = []) -> SystemResponse {
        SystemResponse(now: now,
                       current: .init(cpu: cpu, gpu: cpu / 2, socTemp: 60, systemW: 30, memTotal: 100, memUsed: 50),
                       series: .init(series: buckets.map { .init(t: $0, cpu: 10) }))
    }

    func testSuccessiveSamplesGrowChartSeries() {
        let store = Store()
        store.ingest(system: sys(now: 1_000_000, cpu: 10, buckets: [400_000, 700_000]))
        let first = tailSeries(store.history)
        XCTAssertEqual(store.history.count, 3) // 2 seed buckets + 1 live
        store.ingest(system: sys(now: 1_002_500, cpu: 20, buckets: [400_000, 700_000]))
        let second = tailSeries(store.history)
        XCTAssertEqual(store.history.count, 4)
        XCTAssertEqual(second.count, first.count + 1)
        XCTAssertEqual(second.compactMap(\.cpu).last, 20)
        XCTAssertEqual(store.history.last?.memPct, 50)
    }

    func testHistoryCapped() {
        let store = Store()
        for i in 0..<(Store.historyCap + 50) { store.ingest(system: sys(now: 1_000_000 + Double(i) * 1000, cpu: 1)) }
        XCTAssertEqual(store.history.count, Store.historyCap)
    }
}

@MainActor
final class StoreLiveTests: XCTestCase {
    func testSeedDroppedOnceLiveSamplesExist() {
        let store = Store()
        for i in 0..<Store.liveMin {
            store.ingest(system: SystemResponse(now: 1_000_000 + Double(i) * 2500,
                current: .init(cpu: Double(i * 7 % 13)), series: .init(series: [.init(t: 1, cpu: 1), .init(t: 2, cpu: 1)])))
        }
        XCTAssertEqual(store.history.count, Store.liveMin)
        XCTAssertGreaterThan(Set(store.history.compactMap(\.cpu)).count, 2)
    }

    func testLastSpeedSurvivesZeroReading() throws {
        let store = Store()
        let live = try JSONDecoder().decode(LimitsResponse.self, from: fixture("limits"))
        store.ingest(limits: live)
        XCTAssertEqual(store.lastSpeed["signal-2"]?.decodeTps, 40.2)
        var zero = live
        for i in zero.limits!.indices where zero.limits![i].provider == "signal-2" { zero.limits![i].speed = .init(prefillTps: 0, decodeTps: nil) }
        store.ingest(limits: zero)
        XCTAssertEqual(store.lastSpeed["signal-2"]?.decodeTps, 40.2)
        XCTAssertEqual(speedText("decode", live: nil, last: 40.2), "decode 40 t/s")
        XCTAssertEqual(speedText("decode", live: nil, last: nil), "decode —")
    }
}

final class PowerTests: XCTestCase {
    let custom = """
    Battery Power:
     lowpowermode         1
     powermode            0
    AC Power:
     lowpowermode         0
     powermode            2
    """

    func testPowerModePerSource() {
        XCTAssertEqual(parsePowerMode(pmsetCustom: custom, onBattery: true), .low)
        XCTAssertEqual(parsePowerMode(pmsetCustom: custom, onBattery: false), .high)
        XCTAssertEqual(parsePowerMode(pmsetCustom: "AC Power:\n powermode 0\n", onBattery: false), .auto)
    }

    func testBatteryParse() {
        let ac = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; AC attached; not charging present: true\n"
        XCTAssertEqual(parseBattery(pmsetBatt: ac)?.state, "ac")
        let dis = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t55%; discharging; 3:20 remaining present: true\n"
        let b = parseBattery(pmsetBatt: dis)!
        XCTAssertEqual(b.percent, 55); XCTAssertEqual(b.state, "discharging")
        XCTAssertEqual(b.macRemainingMin, 200); XCTAssertTrue(b.onBattery)
        XCTAssertNil(parseBattery(pmsetBatt: "Now drawing from 'AC Power'\n"))
        let chg = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t55%; charging; 1:10 remaining present: true\n"
        XCTAssertEqual(parseBattery(pmsetBatt: chg)?.state, "charging")
    }

    func testRuntimeAtCurrentUsage() {
        let info = BatteryInfo(percent: 55, state: "discharging", macRemainingMin: 200, onBattery: true)
        XCTAssertEqual(runtimeText(info: info, remainingWh: 78.5, watts: 35), "2h 15m at 35 W")
        XCTAssertEqual(runtimeText(info: info, remainingWh: nil, watts: 35), "3h 20m (macOS estimate)")
        var ac = info; ac.state = "charging"
        XCTAssertNil(runtimeText(info: ac, remainingWh: 78, watts: 35))
        XCTAssertEqual(parseRemainingWh(ioreg: "\"Voltage\" = 12000\n\"AppleRawCurrentCapacity\" = 6000\n"), 72)
        let s = [SystemResponse.Sample(t: 0, systemW: 100), .init(t: 100_000, systemW: 30), .init(t: 150_000, systemW: 40)]
        XCTAssertEqual(smoothedWatts(s), 35) // last 90 s only
    }

    func testSudoersAndCommands() {
        XCTAssertEqual(sudoersText(user: "someone"), """
        someone ALL=(root) NOPASSWD: /usr/bin/pmset -a powermode 0
        someone ALL=(root) NOPASSWD: /usr/bin/pmset -a powermode 1
        someone ALL=(root) NOPASSWD: /usr/bin/pmset -a powermode 2
        someone ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 0
        someone ALL=(root) NOPASSWD: /usr/bin/pmset -a disablesleep 1

        """)
        XCTAssertEqual(lidAwakeCommand(true), ["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "disablesleep", "1"])
        XCTAssertEqual(lidAwakeCommand(false).last, "0")
        XCTAssertEqual(lidAwakeAdminShell(true), "/usr/bin/pmset -a disablesleep 1")
        XCTAssertTrue(parseSleepDisabled(pmsetG: "System-wide power settings:\n SleepDisabled\t\t1\nCurrently in use:\n sleep 1\n"))
        XCTAssertFalse(parseSleepDisabled(pmsetG: " SleepDisabled\t\t0\n"))
        XCTAssertFalse(parseSleepDisabled(pmsetG: " sleep 1\n displaysleep 2\n"))
        XCTAssertNotNil(lidAwakeWarning(lidAwake: true, onBattery: true))
        XCTAssertNil(lidAwakeWarning(lidAwake: true, onBattery: false))
        XCTAssertNil(lidAwakeWarning(lidAwake: false, onBattery: true))
        XCTAssertEqual(powerModeCommand(.high), ["/usr/bin/sudo", "-n", "/usr/bin/pmset", "-a", "powermode", "2"])
        XCTAssertEqual(powerModeAdminShell(.low), "/usr/bin/pmset -a powermode 1")
        let script = sudoersInstallScript(user: "someone")
        XCTAssertTrue(script.contains("visudo -cf"))
        XCTAssertTrue(script.contains("chmod 0440"))
        XCTAssertTrue(script.contains("root:wheel"))
        XCTAssertTrue(script.contains(sudoersPath))
        XCTAssertEqual(sudoersRemoveScript, "/bin/rm -f /etc/sudoers.d/pai-powermode")
    }

    func testPowerOptInInstalled() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pai-optin-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        XCTAssertFalse(powerOptInInstalled(at: dir.appendingPathComponent("absent").path))
        let present = dir.appendingPathComponent("pai-powermode")
        try "someone ALL=(root) NOPASSWD: /usr/bin/pmset -a powermode 0\n".write(to: present, atomically: true, encoding: .utf8)
        XCTAssertTrue(powerOptInInstalled(at: present.path))
    }
}

final class CountingProtocol: URLProtocol {
    nonisolated(unsafe) static var hits = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        CountingProtocol.hits += 1
        let r = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: r, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@MainActor
final class StoreOpenRefreshTests: XCTestCase {
    func testOpenRefreshPollsAndDebounces() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [CountingProtocol.self]
        let store = Store(session: URLSession(configuration: cfg))
        let base = URL(string: "http://localhost:1")!
        CountingProtocol.hits = 0
        let first = await store.refreshOnOpen(baseURL: base)
        XCTAssertTrue(first)
        XCTAssertGreaterThanOrEqual(CountingProtocol.hits, 3) // limits, system, queue
        let after = CountingProtocol.hits
        let second = await store.refreshOnOpen(baseURL: base, now: store.lastPoll.addingTimeInterval(0.5))
        XCTAssertFalse(second)
        XCTAssertEqual(CountingProtocol.hits, after)
        let later = await store.refreshOnOpen(baseURL: base, now: store.lastPoll.addingTimeInterval(1.5))
        XCTAssertTrue(later)
        XCTAssertGreaterThan(CountingProtocol.hits, after)
    }

    func testStaleLineOnlyAfterFailure() async {
        let store = Store()
        XCTAssertNil(store.staleLine())
        await store.refresh(baseURL: URL(string: "http://127.0.0.1:1")!)
        XCTAssertNil(store.staleLine()) // never succeeded: nothing to age
    }
}

final class ANEAndModeTests: XCTestCase {
    func testEnergyDeltaToWatts() {
        XCTAssertEqual(energyToWatts(delta: 1500, unit: "mJ", seconds: 1.0)!, 1.5, accuracy: 1e-9)
        XCTAssertEqual(energyToWatts(delta: 3_000_000, unit: "uJ", seconds: 2.0)!, 1.5, accuracy: 1e-9)
        XCTAssertEqual(energyToWatts(delta: 2_000_000_000, unit: "nJ", seconds: 4.0)!, 0.5, accuracy: 1e-9)
        XCTAssertEqual(energyToWatts(delta: 6, unit: "J", seconds: 3)!, 2, accuracy: 1e-9)
        XCTAssertNil(energyToWatts(delta: 1, unit: "mJ", seconds: 0))
        XCTAssertNil(energyToWatts(delta: 1, unit: "furlong", seconds: 1))
        XCTAssertNil(energyToWatts(delta: -5, unit: "mJ", seconds: 1))
    }

    func testWattsFromChannelsPerChannelUnits() {
        // Aggregate channel wins alone (it already sums the per-core channels).
        let agg = wattsFromChannels([
            (name: "GPU Energy", delta: 1500, unit: "mJ"),
            (name: "GPU0 Energy", delta: 1000, unit: "mJ"),
            (name: "GPU1 Energy", delta: 500, unit: "mJ"),
        ], prefix: "GPU", seconds: 1.0)!
        XCTAssertEqual(agg, 1.5, accuracy: 1e-9)
        // No aggregate: sum of matching channels, each converted by its own unit.
        let sum = wattsFromChannels([
            (name: "CPU0 Energy", delta: 1_000_000, unit: "uJ"),
            (name: "CPU1 Energy", delta: 2_000_000_000, unit: "nJ"),
            (name: "ANE Energy", delta: 999, unit: "mJ"),
        ], prefix: "CPU", seconds: 2.0)!
        XCTAssertEqual(sum, 1.5, accuracy: 1e-9) // (1e-3 + 2e-3) / 2
        // Unknown unit on a channel is skipped; the rest still count.
        let partial = wattsFromChannels([
            (name: "GPU0 Energy", delta: 1000, unit: "mJ"),
            (name: "GPU1 Energy", delta: 1000, unit: "furlong"),
        ], prefix: "GPU", seconds: 1.0)!
        XCTAssertEqual(partial, 1.0, accuracy: 1e-9)
        // Unknown unit on the aggregate yields nil rather than a bogus scale.
        XCTAssertNil(wattsFromChannels([(name: "GPU Energy", delta: 1000, unit: "furlong")], prefix: "GPU", seconds: 1.0))
        XCTAssertNil(wattsFromChannels([(name: "ANE Energy", delta: 1000, unit: "mJ")], prefix: "GPU", seconds: 1.0))
        XCTAssertNil(wattsFromChannels([], prefix: "GPU", seconds: 1.0))
        XCTAssertNil(wattsFromChannels([(name: "GPU Energy", delta: 1000, unit: "mJ")], prefix: "GPU", seconds: 0))
        XCTAssertTrue(isAggregateChannel("CPU Energy", prefix: "CPU"))
        XCTAssertFalse(isAggregateChannel("CPU0 Energy", prefix: "CPU"))
    }

    func testChannelPrefixMatch() {
        XCTAssertTrue(channelMatches("ANE Energy", prefix: "ANE"))
        XCTAssertTrue(channelMatches("GPU Energy", prefix: "GPU"))
        XCTAssertTrue(channelMatches("CPU Energy", prefix: "CPU"))
        XCTAssertFalse(channelMatches("ANEEL", prefix: "ANE"))
        XCTAssertFalse(channelMatches("ane energy", prefix: "ANE"))
        XCTAssertFalse(channelMatches("Package Energy", prefix: "ANE"))
    }

    func testWorkModeRuleAndParse() {
        XCTAssertEqual(workModeRule(.balanced, used: 21, pace: 34), "cloud first: 21% < 80% of pace 34%")
        XCTAssertEqual(workModeRule(.balanced, used: 40, pace: 34), "local first: 40% >= 80% of pace 34%")
        // the under-pace cloud lead names the classes it applies to (budget.cloudUnderPace.classes)
        XCTAssertEqual(workModeRule(.balanced, used: 21, pace: 34, classes: ["orchestrate", "plan"]), "cloud first for orchestrate, plan: 21% < 80% of pace 34%")
        XCTAssertEqual(workModeRule(.balanced, used: 40, pace: 34, classes: ["orchestrate", "plan"]), "local first: 40% >= 80% of pace 34%")
        XCTAssertEqual(parseWorkMode("mode: budget \u{2014} t2 = local only"), .budget)
        XCTAssertEqual(parseWorkMode("mode: local \u{2014} t1 and t2 = local first"), .local)
        XCTAssertNil(parseWorkMode("garbage"))
    }

    func testBatteryCaption() {
        let chg = BatteryInfo(percent: 50, state: "charging", macRemainingMin: 40, onBattery: false)
        XCTAssertEqual(batteryCaption(info: chg, remainingWh: nil, watts: nil), "charging, full in 40m")
        let ac = BatteryInfo(percent: 100, state: "charged", macRemainingMin: nil, onBattery: false)
        XCTAssertEqual(batteryCaption(info: ac, remainingWh: nil, watts: nil), "on AC")
    }

    func testActivityLineAndReroute() throws {
        let json = #"{"id":"w1","activity":"tool","now":"Edit src/a.ts","local":true,"actions":["pause","to-cloud"]}"#
        let r = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(json.utf8))
        XCTAssertEqual(activityLine(r), "tool · Edit src/a.ts")
        XCTAssertEqual(rerouteItems(r).map(\.action), ["to-cloud"])
        XCTAssertEqual(rerouteItems(r).first?.label, "Run on cloud (now local)")
        let idle = try JSONDecoder().decode(QueueResponse.Row.self, from: Data(#"{"id":"w2"}"#.utf8))
        XCTAssertNil(activityLine(idle))
    }
}

final class DictationTests: XCTestCase {
    func testHotkeyRecorderPieces() {
        XCTAssertEqual(carbonModifiers(fromEventFlags: 1 << 18 | 1 << 19), 4096 | 2048)
        XCTAssertEqual(carbonModifiers(fromEventFlags: 1 << 20 | 1 << 17), 256 | 512)
        XCTAssertEqual(carbonModifiers(fromEventFlags: 1 << 16), 0) // caps lock ignored
        XCTAssertTrue(isValidDictationHotkey(keyCode: 49, modifiers: 256))
        XCTAssertFalse(isValidDictationHotkey(keyCode: 0, modifiers: 0))
        XCTAssertTrue(isValidDictationHotkey(keyCode: 111, modifiers: 0))
        XCTAssertFalse(isValidDictationHotkey(keyCode: 53, modifiers: 256))
        XCTAssertEqual(DictationHotkey(keyCode: 0, modifiers: 256 | 512).display, "⇧⌘A")
        XCTAssertEqual(DictationHotkey(keyCode: 126, modifiers: 4096).display, "⌃↑")
        XCTAssertEqual(DictationHotkey(keyCode: 109, modifiers: 0).display, "F10")
        XCTAssertEqual(DictationHotkey.default.display, "⌃⌥Space")
        XCTAssertEqual(DictationHotkey(keyCode: 250, modifiers: 256).display, "⌘key 250")
    }

    func testModelPathSearchOrder() {
        let m = dictationModel(id: "base")!
        let dirs = dictationModelDirs(home: "/h")
        XCTAssertNil(dictationModelPath(m, home: "/h", exists: { _ in false }))
        XCTAssertEqual(dictationModelPath(m, home: "/h", exists: { $0 == dirs[1] + "/ggml-base.bin" || $0 == dirs[2] + "/ggml-base.bin" }), dirs[1] + "/ggml-base.bin")
        XCTAssertEqual(dictationModelPath(m, home: "/h", exists: { _ in true }), dirs[0] + "/ggml-base.bin")
        let avail = availableModels(home: "/h", exists: { $0.hasSuffix("/ggml-small.bin") })
        XCTAssertEqual(avail.map(\.id), ["small"])
    }

    func testSettings() throws {
        let dir = NSTemporaryDirectory() + "dict-\(UUID().uuidString)"
        let path = dir + "/dictation.json"
        XCTAssertEqual(DictationSettings.load(path: path), DictationSettings())
        var s = DictationSettings()
        s.language = "de"; s.pushToTalk = true; s.modelId = "small"
        try s.save(path: path)
        XCTAssertEqual(DictationSettings.load(path: path), s)
        try? FileManager.default.removeItem(atPath: dir)
        XCTAssertEqual(DictationHotkey.default.display, "⌃⌥Space")
    }

    func testWavData() {
        let d = wavData(pcm16: [1, -2, 3], sampleRate: 16000)
        XCTAssertEqual(d.count, 44 + 6)
        XCTAssertEqual(String(decoding: d.prefix(4), as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: d[8..<12], as: UTF8.self), "WAVE")
        XCTAssertEqual(wavData(pcm16: [], sampleRate: 16000).count, 44)
    }

    func testInferenceRequest() {
        let req = inferenceRequest(url: URL(string: "http://127.0.0.1:8178")!, wav: Data([1, 2]), language: "de", boundary: "B")
        XCTAssertEqual(req.url?.path, "/inference")
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "multipart/form-data; boundary=B")
        let body = String(decoding: req.httpBody!, as: UTF8.self)
        XCTAssertTrue(body.contains("name=\"language\"\r\n\r\nde\r\n"))
        XCTAssertTrue(body.contains("name=\"file\"; filename=\"audio.wav\""))
        XCTAssertTrue(body.hasSuffix("--B--\r\n"))
    }

    func testParseInference() {
        func p(_ t: String) -> String? { parseInference(Data("{\"text\":\"\(t)\"}".utf8)) }
        XCTAssertEqual(p("  Hello world.\\n"), "Hello world.")
        XCTAssertNil(p("Thank you."))
        XCTAssertNil(p("..."))
        XCTAssertNil(parseInference(Data("garbage".utf8)))
    }
}

final class BuildWatchTests: XCTestCase {
    func testBuildChangedDetectsNewId() {
        XCTAssertTrue(buildChanged(seen: "abc123", fresh: "def456"))
        XCTAssertFalse(buildChanged(seen: "abc123", fresh: "abc123"))
        // first read (nothing seen) never reloads
        XCTAssertFalse(buildChanged(seen: nil, fresh: "abc123"))
        // unreadable fresh never reloads
        XCTAssertFalse(buildChanged(seen: "abc123", fresh: nil))
        XCTAssertFalse(buildChanged(seen: "abc123", fresh: ""))
        XCTAssertFalse(buildChanged(seen: "abc123", fresh: "   "))
    }

    func testShouldPollGatesOnVisibilityAndInterval() {
        let now = Date()
        // not visible -> never polls
        XCTAssertFalse(shouldPoll(visible: false, last: nil, interval: 30, now: now))
        XCTAssertFalse(shouldPoll(visible: false, last: now.addingTimeInterval(-60), interval: 30, now: now))
        // visible, never polled -> polls now
        XCTAssertTrue(shouldPoll(visible: true, last: nil, interval: 30, now: now))
        // visible, polled recently -> no
        XCTAssertFalse(shouldPoll(visible: true, last: now.addingTimeInterval(-10), interval: 30, now: now))
        // visible, past interval -> yes
        XCTAssertTrue(shouldPoll(visible: true, last: now.addingTimeInterval(-31), interval: 30, now: now))
    }

    func testParseBuildIdPrefersHeader() {
        XCTAssertEqual(parseBuildId(header: "hdr-id", jsonBody: Data("{\"build\":\"json-id\"}".utf8)), "hdr-id")
        XCTAssertEqual(parseBuildId(header: "", jsonBody: Data("{\"build\":\"json-id\"}".utf8)), "json-id")
        XCTAssertEqual(parseBuildId(header: nil, jsonBody: Data("{\"build\":\"json-id\"}".utf8)), "json-id")
        XCTAssertNil(parseBuildId(header: "", jsonBody: Data("{\"build\":\"\"}".utf8)))
        XCTAssertNil(parseBuildId(header: nil, jsonBody: Data("garbage".utf8)))
        XCTAssertNil(parseBuildId(header: nil, jsonBody: nil))
    }
}

final class LiveViewTests: XCTestCase {
    func testDecodeAndURL() throws {
        let json = #"{"items":[{"seq":2,"role":"assistant","text":"hi"},{"seq":3,"role":"result","text":"x","isError":true,"tool":"Bash"}],"next":3,"status":{"id":"w1","state":"done","live":false}}"#
        let r = try JSONDecoder().decode(LiveViewResponse.self, from: Data(json.utf8))
        XCTAssertEqual(r.items.count, 2)
        XCTAssertEqual(r.next, 3)
        XCTAssertTrue(liveFinished(r.status))
        XCTAssertFalse(liveFinished(nil))
        let base = URL(string: "http://127.0.0.1:8790")!
        XCTAssertEqual(liveViewURL(base: base, id: "w1", after: 5, limit: 50, token: "t")?.absoluteString,
                       "http://127.0.0.1:8790/cockpit/worker/w1/view?after=5&limit=50")
        XCTAssertEqual(liveViewURL(base: URL(string: "http://mac.ts.net:8790")!, id: "a b", after: 0, token: "t")?.absoluteString,
                       "http://mac.ts.net:8790/cockpit/worker/a%20b/view?after=0&token=t")
    }

    func testMergeNoDuplicates() {
        let a = LiveItem(seq: 1, role: "user", text: "a")
        let b = LiveItem(seq: 2, role: "assistant", text: "b")
        let c = LiveItem(seq: 4, role: "tool", text: "c")
        let m1 = mergeLive([], cursor: 0, response: LiveViewResponse(items: [a, b], next: 2, status: nil))
        XCTAssertEqual(m1.items.map(\.seq), [1, 2]); XCTAssertEqual(m1.cursor, 2)
        let m2 = mergeLive(m1.items, cursor: m1.cursor, response: LiveViewResponse(items: [a, b, c], next: 4, status: nil))
        XCTAssertEqual(m2.items.map(\.seq), [1, 2, 4]); XCTAssertEqual(m2.cursor, 4)
        let m3 = mergeLive(m2.items, cursor: m2.cursor, response: LiveViewResponse(items: [], next: 4, status: nil))
        XCTAssertEqual(m3.items.count, 3)
    }
}
