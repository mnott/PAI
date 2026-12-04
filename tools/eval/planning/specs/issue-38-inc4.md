# PAI#38 increment 4: live worker view in the Mac menubar app

NO GPU on the host: no model servers and no Metal builds of model engines. The Swift app build is fine; run it through the PAI build queue (`pai build`, the queue has 3 slots shared with CaseLeaf) and never build in parallel outside it. Commit on your worker branch only.

## State (from the issue, comment 22052)
Increments 1–3 are merged on main:
- `src/workers/liveview.ts` provides readLiveView and `pai worker view <id> [--after N] [--json]`; the cursor is the event line number.
- The router serves `GET /cockpit/worker/<id>/view?after=N&limit=M` (400 for a bad id or cursor, 404 for an unknown worker, behind the cockpit auth gate).
- `pai worker view pane-...` reads `pai pane run` logs.

Not built: the app part.

## Build
In the menubar app sources (find PAIMenuBarCore and WorkersView in this repo):
1. Swift Codable models for the view response, a URL builder for the endpoint, and merge-by-seq (append only events after the cursor, no duplicates). Put these in PAIMenuBarCore, with unit tests in its test target.
2. A LiveWorkerView that polls the endpoint every 2 s while visible, stops when closed, and auto-scrolls unless the user scrolled up. It is opened from a row in WorkersView. It shows "worker finished" when the status says so.
3. Proof: Core unit tests pass. The app builds. Show a rendered screenshot of the LiveWorkerView against a real running or finished worker. The view must be visible in the image, not merely "the build passed". If the host screen is not free, use `pai vm` (vmac); only one VM at a time, and CaseLeaf may hold it, so wait via the queue. `npx tsc --noEmit` only if TS changed.

Commit: `feat(menubar): live worker view polling /cockpit/worker/<id>/view (PAI#38)`. Post a progress comment on APPS/PAI#38 with the screenshot path.
