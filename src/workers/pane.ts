import { ensureNoindexTmp } from "./no-index.js";
/**
 * pane.ts — the per-worker follow pane in iTerm2.
 *
 * One small-font pane per worker, stacked in a right-hand column: the first
 * pane of a scope splits the caller's session vertically, every further one
 * splits a pane PAI created (never the discussion pane — every PAI pane is
 * marked with the iTerm variable `user.paiWorkerPane` at split time and
 * pickSplit only splits marked panes), so panes stack top to bottom. The split
 * never sizes the new session or the window (setting rows
 * or bounds makes iTerm resize the window in visible steps), so the panes share
 * the space the window already had. The follow
 * command is part of the split itself — iTerm creates the new session already
 * running it — so no text is ever typed into any session afterwards; a separate
 * typing step raced the operator's keystrokes (focus briefly sits on the new
 * pane after a split, and in one observed failure the command landed in the
 * operator's own shell). A split still makes the new session the tab's active
 * one — the scripts re-select the launching session right after, so a pane
 * opening never steals the keystrokes the operator is typing. Each
 * pane runs `pai worker follow <id> --auto-exit <n>` under the `pai-worker`
 * dynamic profile (Close Sessions On End), so panes disappear by themselves.
 *
 * Panes are tracked per scope (AIBroker session id, else tab key) in
 * <logDir>/panes/<key>/<worker id>.json (one file per worker), iTerm session unique id, newest first —
 * the split lands below the lowest live worker pane.
 *
 * The dynamic profile's font is the family of iTerm's DEFAULT profile (the
 * `Default Bookmark Guid` entry in New Bookmarks) at workers.pane.fontSize —
 * never the launching session's profile, which the Python version did and
 * which produced iTerm's "unknown parent name" dialog whenever the two
 * differed. `Dynamic Profile Parent Name` is only written when that name
 * actually exists in New Bookmarks; when iTerm's preferences cannot be read
 * the profile is still written, with font Menlo-Regular and no parent.
 */

import { pidAlive, readExit, readRecord } from "./pane-exec.js";
import { spawn } from "node:child_process";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readWorkersSection, type WorkersConfig } from "./config.js";
import { ledgerPath, panesDir, statusPath, workersLogDir } from "./paths.js";
import { appendLedger } from "./ledger.js";
import { paiHomePath } from "../config/pai-home.js";
import { listRecords } from "./pane-exec.js";
import { itermUuid, scopeKey } from "./scope.js";
import { isJobCaller, jobHost, jobSessionName } from "./pane-job.js";
import { psTable, psTableAsync, psTableOrNull } from "./ps-table.js";
import { escapePaneTitle, paneTitle } from "./pane-title.js";
import { PANE_EXEC_ENV, PANE_EXEC_PID_ENV, quoteArg } from "./pane-exec.js";
import { panePolicy } from "./pane-policy.js";

export const PROFILE_NAME = "pai-worker";

/** Where the dynamic profile lives (env override keeps tests off the real one). */
export function dynamicProfilePath(): string {
  return process.env.PAI_WORKER_PROFILE ?? join(
    homedir(),
    "Library",
    "Application Support",
    "iTerm2",
    "DynamicProfiles",
    "pai-worker.json"
  );
}

// ---------------------------------------------------------------------------
// JXA scripts (arguments are passed as argv items, never interpolated).
// JXA, not AppleScript: iTerm's AppleScript window collection can get stuck
// failing every enumeration ("every window doesn't understand the count
// message", -1708) while the JXA object model keeps answering.
// ---------------------------------------------------------------------------

// Shared prelude: locate the window/tab/session with a given unique id.
const FIND_SESSION = `function findSession(app, id) {
    function arr(f) { try { return f() || []; } catch (e) { return []; } }
    var ws = arr(function () { return app.windows(); });
    for (var i = 0; i < ws.length; i++) {
        if (!ws[i]) continue;
        var ts = arr(function () { return ws[i].tabs(); });
        for (var j = 0; j < ts.length; j++) {
            if (!ts[j]) continue;
            var ss = arr(function () { return ts[j].sessions(); });
            for (var k = 0; k < ss.length; k++) {
                try { if (ss[k] && ss[k].id() === id) return { w: ws[i], t: ts[j], s: ss[k], all: ss }; } catch (e) {}
            }
        }
    }
    return null;
}`;

// A split or new tab makes the new session the active one. Capture what was
// active before and put it back afterwards, so typing focus stays with the
// operator's session. Only restores a selection inside the app's own window:
// never activates iTerm, raises a window or touches the frontmost app.
const CAPTURE_ACTIVE = `var prevTab = null, prevSess = null;
    try { prevTab = f.w.currentTab(); prevSess = prevTab.currentSession(); } catch (e) {}`;
const RESTORE_ACTIVE = `try {
        if (prevTab && f.w.currentTab().id() !== prevTab.id()) prevTab.select();
        if (prevSess && prevTab.currentSession().id() !== prevSess.id()) prevSess.select();
    } catch (e) {}`;


// "id<TAB>columns<TAB>rows<TAB>paIPane" of every session in the launching
// session's tab. The fourth field is the flag of a pane PAI created: the iTerm
// user variable `user.paiWorkerPane`, which every pane PAI opens sets at split
// time (WORKER_SPLIT_SCRIPT) — a pane that only set it later (the follow view)
// is still marked by the time the next placement is computed. Any non-empty
// value marks a PAI pane, not just "1": the follow view and `pane exec` set the
// variable to the worker/run id, which would otherwise read as a discussion
// pane again. A value that names a worker/run id is passed through as-is
// (pickSplit's sameWorker groups a worker's panes together); a bare mark comes
// back as "1". This script is the one place that decides the mark; the TS side
// (chooseSplit) reads only the fourth field.
export const TAB_SIZES_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, argv[0]);
    if (!f) return "notfound";
    return f.all.map(function (o) {
        var pai = "";
        try {
            var v = String(o.variable({ named: "user.paiWorkerPane" }));
            if (v !== "" && v !== "missing value" && v !== "null") pai = v === "1" ? "1" : v;
        } catch (e) {}
        return o.id() + "\\t" + o.columns() + "\\t" + o.rows() + "\\t" + pai;
    }).join("\\n");
}`;

export interface TabPane {
  id: string;
  cols: number;
  rows: number;
  /** True when the pane carries the `user.paiWorkerPane` flag: PAI created it. */
  pai?: boolean;
  /** The flag's value when it names a worker/run id ("" or "1" when it marks only "a PAI pane"). */
  worker?: string;
}
export interface SplitChoice {
  id: string;
  dir: "h" | "v";
  cols: number;
  rows: number;
}


/** Smaller half of a split: "h" stacks top/bottom, "v" puts the halves side by side (one cell for the divider). */
function halves(p: TabPane, dir: "h" | "v"): { cols: number; rows: number } {
  return dir === "h" ? { cols: p.cols, rows: Math.floor((p.rows - 1) / 2) } : { cols: Math.floor((p.cols - 1) / 2), rows: p.rows };
}
const fits = (h: { cols: number; rows: number }) => h.cols >= panePolicy().minCols && h.rows >= panePolicy().minRows;

/**
 * The one placement policy for every pane PAI opens (a worker's follow pane, a
 * `pai pane run` / `pai build run` pane, a reopened pane): pick the pane to
 * split and the direction from the tab's real sizes. A pane PAI did not create
 * (`pai` false — the discussion pane) is NEVER split stacked. It splits "v"
 * (new pane to its right, side by side) only as the first pane, when the tab
 * holds no PAI pane yet; which non-PAI pane takes that first split is the
 * caller's own pane (`hostId`) or, for a caller outside the tab, the largest
 * non-PAI pane. That first split gives the discussion pane ~50% of the tab and
 * the PAI area the other half.
 *
 * Once PAI panes exist they are the only candidates and the direction is always
 * "h" while any of them can still be stacked to >= minRows: iTerm equalises the
 * sibling columns of one row on every vertical split, so a new column next to
 * the discussion pane squeezes it too — the operator wants at least half the
 * screen for the discussion and the PAI panes stacked in the right-hand area.
 * A pane of the worker/run the new pane belongs to (`sameWorker`) is stacked
 * first, so the same topic sits together; otherwise the newest PAI pane (tab
 * order) stacks first. Only when no PAI pane can be stacked does a "v" split
 * open a new column — inside the right area, on the TALLEST PAI pane, never on
 * the discussion pane. The small fallback keeps that order: a stacked half of a
 * PAI pane over any vertical split, a discussion pane never a fallback.
 * null = nothing splits at all.
 *
 * After a non-first "v" split iTerm can shrink the discussion pane below 50%
 * (equalised columns); there is no reliable way to restore it — a JXA
 * `session.columns = …` resizes the whole window in visible steps, which the
 * split code has always refused — so no restore is attempted; the stacking
 * policy above keeps the discussion pane at its half in normal use.
 */
export function pickSplit(panes: TabPane[], hostId: string, sameWorker?: string): (SplitChoice & { small: boolean }) | null {
  // a tab where no pane carries the mark but several panes exist was filled by
  // an older build that never marked its panes (iTerm's `set variable` takes
  // `to:`, not `value:`): the first pane in tab order is the discussion pane,
  // every later one is a PAI pane, so the next pane stacks instead of adding
  // yet another column
  if (panes.length > 1 && !panes.some((p) => p.pai === true)) {
    panes = panes.map((p, i) => (i === 0 ? p : { ...p, pai: true }));
  }
  const pai = panes.filter((p) => p.pai === true);
  // no PAI pane yet: a non-PAI pane splits, and only "v" — the first pane
  // opens to its right, never below it. The caller's own pane takes the split;
  // a caller outside the tab (a worker whose pane is gone) splits its owner's
  // pane: the largest non-PAI pane in the tab.
  if (!pai.length) {
    const nonPai = panes.filter((p) => !p.pai);
    const host = panes.find((p) => p.id === hostId && !p.pai) ?? [...nonPai].sort((a, b) => b.cols * b.rows - a.cols * a.rows)[0];
    if (!host) return null;
    const v = halves(host, "v");
    if (fits(v)) return { id: host.id, dir: "v", ...v, small: false };
    const h = halves(host, "h");
    // still never stacked: an "h" half would sit below a pane PAI did not create
    return h.cols > 0 && h.rows > 0 ? { id: host.id, dir: "v", ...v, small: true } : null;
  }
  // stacked first, newest group first: the new pane of a worker that already
  // has one goes under that worker's pane, else under the newest PAI pane (tab
  // order); only when none can be stacked does a "v" split open a new column
  const stack = [...pai].reverse();
  if (sameWorker) stack.sort((a, b) => Number(b.worker === sameWorker) - Number(a.worker === sameWorker));
  for (const p of stack) {
    const h = halves(p, "h");
    if (fits(h)) return { id: p.id, dir: "h", ...h, small: false };
  }
  // no pane stacks to the minimum any more: open a new column, on the tallest
  // PAI pane (newest wins a tie) — a new column inside the right area, never
  // beside the discussion pane
  let vBest: (SplitChoice & { small: boolean }) | null = null;
  for (const p of [...pai].reverse()) {
    const v = halves(p, "v");
    if (fits(v) && (!vBest || p.rows > vBest.rows)) vBest = { id: p.id, dir: "v", ...v, small: false };
  }
  if (vBest) return vBest;
  // nothing reaches the minimum: a small pane never stops a start, so take the
  // PAI-pane split whose smaller half is largest — stacked before side by side,
  // a discussion pane is never a fallback
  let best: (SplitChoice & { small: boolean; score: number }) | null = null;
  for (const p of pai) {
    for (const d of ["h", "v"] as const) {
      const h = halves(p, d);
      const score = Math.min(h.cols / panePolicy().minCols, h.rows / panePolicy().minRows);
      if (h.cols > 0 && h.rows > 0 && (!best || score > best.score)) best = { id: p.id, dir: d, ...h, small: true, score };
    }
  }
  return best ? { id: best.id, dir: best.dir, cols: best.cols, rows: best.rows, small: true } : null;
}

// The one iTerm split script: split the pane pickSplit chose (argv[4]) side by
// side ("v") or stacked ("h", argv[5]) and run followCmd (argv[2]: the worker's
// follow or the `pai pane exec` wrapper), naming the new session with the
// pane's purpose (argv[6]) — iTerm renames a session after its command
// ("node"), so without this every pane shows the same title. argv[3] is the
// profile ("" = default profile); argv[1] previously registered pane ids,
// reported back as live. Used by every pane PAI opens: a worker's follow pane,
// a `pai pane run` / `pai build run` pane, a reopened pane. The new session is
// marked as a PAI pane at birth (`user.paiWorkerPane` = "1", before the command
// starts; the follow view later rewrites it to the worker id, which still
// counts — TAB_SIZES_SCRIPT marks any non-empty value): pickSplit only ever
// splits marked panes, so an unmarked pane — the operator's discussion pane —
// can never be split again. Returns
// "<live ids>,|<new session id>".
// Exported for the script-content tests (window size, argv-only arguments).
export const WORKER_SPLIT_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var targetID = argv[0], candList = argv[1], followCmd = argv[2], profileName = argv[3];
    var paneTitle = argv[6] || "";
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, targetID);
    if (!f) return "notfound";
    ${CAPTURE_ACTIVE}
    var sessIDs = f.all.map(function (o) { return o.id(); });
    var lived = [];
    var live = [];
    (candList === "" ? [] : candList.split(",")).forEach(function (cid) {
        var at = sessIDs.indexOf(cid);
        if (at < 0) return;
        lived.push(cid);
        live.push(f.all[at]);
    });
    // the pane and direction were chosen in TypeScript from the tab's real sizes (pickSplit)
    var splitS = f.all[sessIDs.indexOf(argv[4])] || f.s;
    var stack = argv[5] === "h";
    // the follow command is part of the split itself: the pane is born already
    // running it, so no text is ever typed into any session — a typing step
    // raced the operator's keystrokes and could even land in the operator's
    // own session
    var newS;
    if (!stack) {
        newS = profileName === ""
            ? splitS.splitVerticallyWithDefaultProfile({ command: followCmd })
            : splitS.splitVertically({ withProfile: profileName, command: followCmd });
    } else {
        newS = profileName === ""
            ? splitS.splitHorizontallyWithDefaultProfile({ command: followCmd })
            : splitS.splitHorizontally({ withProfile: profileName, command: followCmd });
    }
    live.push(newS);
    // mark the new pane as PAI's before anything runs in it: pickSplit reads
    // the mark (TAB_SIZES_SCRIPT) and only ever splits marked panes
    try { newS.setVariable({ named: "user.paiWorkerPane", to: "1" }); } catch (e) {}
    // the pane's purpose in the title bar; a session that vanished right after
    // the split must not fail the script
    if (paneTitle) { try { newS.name = paneTitle; } catch (e) {} }
    ${RESTORE_ACTIVE}
    return lived.map(function (l) { return l + ","; }).join("") + "|" + newS.id();
}`;

// TTys of every session in the launching session's tab (no-worker pane variant),
// comma-joined.
const TAB_TTYS_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, argv[0]);
    if (!f) return "notfound";
    return f.all.map(function (o) { return o.tty(); }).join(",");
}`;

// Bounds (x1, y1, x2, y2, comma-joined) of the window hosting one iTerm
// session — read-only, for `pai worker pane <id> --check`. Exported for the
// script-content tests (reads bounds, never sets them).
export const WINDOW_BOUNDS_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, argv[0]);
    if (!f) return "notfound";
    var b = f.w.bounds();
    return [b.x, b.y, b.x + b.width, b.y + b.height].join(", ");
}`;

// ---------------------------------------------------------------------------
// osascript / ps / defaults helpers
// ---------------------------------------------------------------------------

/** Run a JXA script with argv. Rejects when osascript itself cannot run. */
export { osascript as osascriptJxa };
/** An osascript call that has not answered in this long is killed: a busy or dialog-blocked iTerm never answers. */
export const OSASCRIPT_TIMEOUT_MS = 5_000;

let osascriptTimeoutMs = OSASCRIPT_TIMEOUT_MS;
/** Default osascript timeout for the calls that follow (pane open retries widen it: 5/10/20 s). */
export function setOsascriptTimeout(ms: number = OSASCRIPT_TIMEOUT_MS): void {
  osascriptTimeoutMs = ms;
}

function osascript(script: string, args: string[], timeoutMs = osascriptTimeoutMs): Promise<{ stdout: string; stderr: string }> {
  // any non-listing script may change iTerm (split, close, rebalance): the next listing is fresh
  if (!listingCache.has(script)) listingCache.clear();
  return new Promise((resolve, reject) => {
    const proc = spawn("osascript", ["-l", "JavaScript", "-", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    const killer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`osascript timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    let out = "";
    let err = "";
    proc.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    proc.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    proc.on("error", (e) => {
      clearTimeout(killer);
      reject(e);
    });
    proc.on("close", () => {
      clearTimeout(killer);
      resolve({ stdout: out, stderr: err });
    });
    proc.stdin.on("error", () => undefined);
    proc.stdin.write(script);
    proc.stdin.end();
  });
}

/** Read-only iTerm listings by script: one osascript per script per TTL, shared by every daemon task and concurrent caller. */
const listingCache = new Map<string, { at: number; value?: { stdout: string; stderr: string }; pending?: Promise<{ stdout: string; stderr: string }> }>();

/** Run a read-only listing script through the shared cache (a failure is never cached). */
export function osascriptListing(script: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const hit = listingCache.get(script);
  if (hit?.pending) return hit.pending;
  if (hit?.value && Date.now() - hit.at < panePolicy().listingMinMs && !args.length) return Promise.resolve(hit.value);
  const entry: NonNullable<typeof hit> = { at: Date.now() };
  listingCache.set(script, entry);
  const p = osascript(script, args).then(
    (v) => {
      delete entry.pending;
      entry.value = v;
      entry.at = Date.now();
      return v;
    },
    (e: unknown) => {
      if (listingCache.get(script) === entry) listingCache.delete(script);
      throw e;
    }
  );
  entry.pending = p;
  return p;
}

const FRONTMOST_SESSION_SCRIPT = `function run() {
    var app = Application("iTerm2");
    if (!app.running()) return "";
    return app.currentWindow().currentSession().id();
}`;

/** Why the last iTerm query came back empty (TCC denial, timeout, ...); "" when it answered. */
let lastItermQueryError = "";
export function itermQueryError(): string {
  return lastItermQueryError;
}

/** Name the real cause of an osascript failure: AppleEvents denied (TCC -1743), timeout, or its own text. */
export function describeItermError(text: string): string {
  const t = text.trim();
  if (/-1743|not authori[sz]ed to send apple events/i.test(t)) return "AppleEvents to iTerm denied for this process (macOS Automation/TCC)";
  if (/timed out/i.test(t)) return `iTerm did not answer (${t})`;
  return t.split("\n")[0].slice(0, 200);
}

/** The iTerm session id (bare uuid) in the operator's frontmost window, "" when there is none. Read-only. */
export async function frontmostItermSession(): Promise<string> {
  try {
    const r = await osascript(FRONTMOST_SESSION_SCRIPT, []);
    const out = r.stdout.trim();
    if (!out && r.stderr.trim()) lastItermQueryError = describeItermError(r.stderr);
    return out;
  } catch (e) {
    lastItermQueryError = describeItermError((e as Error).message ?? String(e));
    return "";
  }
}

/** Live iTerm sessions as AIBroker sees them (it holds the Automation permission when this process does not). */
export async function brokerSessionList(
  call: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>> = async (m, a, t) =>
    (await import("../cli/lib/aibroker-client.js")).callAiBroker(m, a, t)
): Promise<{ id: string; name: string; active: boolean }[]> {
  const r = (await call("sessions", {}, 3_000)) as { sessions?: { sessionId?: string; name?: string; paiName?: string | null; kind?: string; active?: boolean }[] };
  // other kinds (claude-job, claude-daemon) are conversations, not iTerm sessions: nothing can be split there
  return (r.sessions ?? [])
    .filter((x) => x.sessionId && (!x.kind || x.kind === "claude" || x.kind === "shell"))
    .map((x) => ({ id: x.sessionId!, name: x.paiName || x.name || "", active: !!x.active }));
}

async function brokerItermSessions(): Promise<string[]> {
  return (await brokerSessionList()).map((x) => x.id);
}

/**
 * The frontmost iTerm session, else any live one, else one AIBroker knows; "" only when none is found.
 * A failed query leaves its cause in itermQueryError() so a refusal can name it.
 */
export async function anyItermSession(
  seam: { front?: () => Promise<string>; list?: () => Promise<{ id: string }[]>; broker?: () => Promise<string[]> } = {}
): Promise<string> {
  const broker = seam.broker ?? brokerItermSessions;
  lastItermQueryError = "";
  const front = await (seam.front ?? frontmostItermSession)();
  if (front) return front;
  try {
    const first = (await (seam.list ?? realHostDeps.listSessions)())[0]?.id;
    if (first) return first;
  } catch (e) {
    lastItermQueryError ||= describeItermError((e as Error).message ?? String(e));
  }
  try {
    const first = (await broker())[0];
    if (first) return first;
  } catch (e) {
    lastItermQueryError ||= `AIBroker unavailable: ${describeItermError((e as Error).message ?? String(e))}`;
  }
  return "";
}

/** Drop the cached listings (tests, and after a change the cache cannot see). */
export function clearListingCache(): void {
  listingCache.clear();
}

function psOutput(format: string): string {
  try {
    return psTable(format);
  } catch {
    return "";
  }
}

async function psOutputAsync(format: string): Promise<string> {
  try {
    return await psTableAsync(format);
  } catch {
    return "";
  }
}

/** TTys of running `worker follow` processes, normalised to /dev/ttysNNN. */
function followTtys(): Set<string> {
  const ttys = new Set<string>();
  for (const line of psOutput("tty=,command=").split("\n")) {
    const parts = line.trim().split(/\s+/, 2);
    if (parts.length < 2 || parts[0] === "ps") continue;
    if (!/(^|\/)(worker-follow|pai worker follow|pane exec|glm-ps follow)\b/.test(parts[1])) continue;
    if (parts[0].startsWith("ttys")) ttys.add(`/dev/${parts[0]}`);
  }
  return ttys;
}

/** True while a `follow <wid>` process runs (its pane shows that worker). */
export function workerPaneOpen(wid: string): boolean {
  const pat = new RegExp(`(?:worker follow|worker-follow|pane exec|glm-ps follow) ${wid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  return psOutput("command=").split("\n").some((ln) => pat.test(ln));
}

/** True while a `follow <id>` process runs in this iTerm session (its pane shows that id). */
async function followRunsHere(uid: string): Promise<boolean> {
  if (!uid) return false;
  const tty = await itermTtyOf(uid);
  if (!tty) return false;
  return (await psOutputAsync("tty=,command="))
    .split("\n")
    .some((ln) => ln.trim().startsWith(`${tty.replace(/^\/dev\//, "")} `) && /(^|\/)(worker[- ]follow|pane exec|glm-ps follow)\b/.test(ln));
}

// The tty of the iTerm session with a given unique id (argv[0]), "" when not live.
const SESSION_TTY_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "";
    var f = findSession(app, argv[0]);
    if (!f) return "";
    try { return f.s.tty(); } catch (e) { return ""; }
}`;

/** The /dev/ttysNNN of the iTerm session with that unique id, "" when it is not live. */
async function itermTtyOf(uid: string): Promise<string> {
  try {
    const out = (await osascript(SESSION_TTY_SCRIPT, [uid])).stdout.trim();
    return out && out !== "?" && out !== "??" ? (out.startsWith("/dev/") ? out : `/dev/${out}`) : "";
  } catch {
    return "";
  }
}

/** One entry of iTerm's New Bookmarks (the fields the pane cares about). */
export interface Bookmark {
  Name?: string;
  Guid?: string;
  "Normal Font"?: string;
}

/** What reading iTerm's preferences yielded — `error` carries the reason. */
export interface PrefsRead {
  bookmarks: Bookmark[];
  defaultGuid: string | null;
  error: string | null;
}

/** plutil's message for an ExecFileSync failure, else the exception text. */
function toolErr(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  const stderr = typeof err.stderr === "string" ? err.stderr : err.stderr?.toString("utf8");
  return (stderr || err.message || String(e)).trim();
}

/**
 * Read New Bookmarks and Default Bookmark Guid from an iTerm preferences
 * plist. Key-scoped `plutil -extract`, never a whole-file JSON conversion:
 * real iTerm preferences carry `<date>` objects (SULastCheckTime & friends)
 * which `plutil -convert json` rejects outright — "Invalid object in plist
 * for JSON format" — so the whole-file read always failed and the dynamic
 * profile was never written.
 */
export function readItermPlist(plistPath: string): PrefsRead {
  let bookmarks: Bookmark[] = [];
  try {
    const out = execFileSync(
      "plutil",
      ["-extract", "New Bookmarks", "json", "-o", "-", plistPath],
      { encoding: "utf8", timeout: 10_000 }
    );
    const parsed = JSON.parse(out) as unknown;
    if (Array.isArray(parsed)) bookmarks = parsed as Bookmark[];
  } catch (e) {
    return { bookmarks: [], defaultGuid: null, error: `extracting New Bookmarks: ${toolErr(e)}` };
  }
  let defaultGuid: string | null = null;
  try {
    const out = execFileSync(
      "plutil",
      ["-extract", "Default Bookmark Guid", "raw", "-o", "-", plistPath],
      { encoding: "utf8", timeout: 10_000 }
    );
    defaultGuid = out.trim() || null;
  } catch {
    // no default guid set — defaultBookmarkFrom() yields null, fine
  }
  return { bookmarks, defaultGuid, error: null };
}

/** iTerm's exported preferences, via a temp plist (no shell pipe involved). */
export function itermPrefs(): PrefsRead {
  let dir: string | null = null;
  try {
    dir = mkdtempSync(join(ensureNoindexTmp(), "pai-iterm-"));
    const plist = join(dir, "iterm2.plist");
    execFileSync("defaults", ["export", "com.googlecode.iterm2", plist], {
      encoding: "utf8",
      timeout: 10_000,
    });
    return readItermPlist(plist);
  } catch (e) {
    return { bookmarks: [], defaultGuid: null, error: `defaults export: ${toolErr(e)}` };
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort cleanup of a temp dir
      }
    }
  }
}

/** The New Bookmarks entry of that profile name, null if absent. */
function bookmarkFrom(read: PrefsRead, named: string): Bookmark | null {
  return read.bookmarks.find((b) => b.Name === named) ?? null;
}

/** The bookmark iTerm marks default, null when it is missing or unreadable. */
function defaultBookmarkFrom(read: PrefsRead): Bookmark | null {
  return read.defaultGuid
    ? read.bookmarks.find((b) => b.Guid === read.defaultGuid) ?? null
    : null;
}

/** The default profile, read fresh from iTerm's preferences. */
export function defaultBookmark(): Bookmark | null {
  return defaultBookmarkFrom(itermPrefs());
}

/**
 * The pane profile's font: the family of iTerm's default profile at
 * `fontSize` points ("MesloLGLNFM-Regular 18" + 13 → "MesloLGLNFM-Regular 13"),
 * or "Menlo-Regular <fontSize>" when the default font cannot be read.
 */
export function paneFont(font: string | undefined, fontSize: number): string {
  const idx = (font ?? "").lastIndexOf(" ");
  if (idx > 0) {
    const family = font!.slice(0, idx);
    if (!Number.isNaN(parseFloat(font!.slice(idx + 1)))) return `${family} ${fontSize}`;
  }
  return `Menlo-Regular ${fontSize}`;
}

/** Write the pai-worker dynamic profile; iTerm2 loads that directory itself. */
export function writeDynamicProfile(
  parent: Bookmark | null,
  fontSize: number,
  read: () => PrefsRead = itermPrefs
): void {
  const profile: Record<string, unknown> = {
    Name: PROFILE_NAME,
    Guid: "pai-worker-dynamic-profile",
    "Normal Font": paneFont(parent?.["Normal Font"], fontSize),
    "Close Sessions On End": true,
  };
  // Parent name only when iTerm actually has that profile loaded — a name it
  // does not know makes every split open an error dialog instead of a pane.
  if (parent?.Name && bookmarkFrom(read(), parent.Name)) {
    profile["Dynamic Profile Parent Name"] = parent.Name;
  }
  const path = dynamicProfilePath();
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ Profiles: [profile] }, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}

let warnedPrefs = false;

/**
 * Profile for new worker panes, creating the small-font one on demand.
 * "" means "split with the default profile" (also the fallback when the
 * dynamic profile does not show up in time).
 *
 * The profile file is written whenever it is missing — even when iTerm's
 * preferences cannot be read; then it gets font "Menlo-Regular <fontSize>"
 * and no parent, and the reason is logged to stderr once.
 */
export async function followProfile(
  fontSize: number,
  read: () => PrefsRead = itermPrefs
): Promise<string> {
  const first = read();
  const parent = defaultBookmarkFrom(first);
  const path = dynamicProfilePath();
  const existed = existsSync(path);
  if (!existed) writeDynamicProfile(parent, fontSize, () => first);
  if (!parent) {
    if (!warnedPrefs) {
      warnedPrefs = true;
      const reason = first.error ?? "no profile is marked default";
      const what = existed
        ? `keeping ${path} as-is`
        : `wrote ${path} with Menlo-Regular ${fontSize} and no parent`;
      process.stderr.write(
        `pai worker pane: cannot read iTerm's default profile (${reason}) — ${what}\n`
      );
    }
    if (first.error) return ""; // polling cannot succeed against unreadable prefs
  }
  for (let i = 0; i < 10; i++) {
    // iTerm2 picks DynamicProfiles up quickly; allow it 2 s
    if (bookmarkFrom(read(), PROFILE_NAME)) return PROFILE_NAME;
    await new Promise((r) => setTimeout(r, 200));
  }
  process.stderr.write(`pai worker pane: profile ${PROFILE_NAME} not visible, splitting with default\n`);
  return "";
}

// ---------------------------------------------------------------------------
// Pane registry
// ---------------------------------------------------------------------------

export interface PaneEntry {
  session: string;
  worker: string;
  opened: string;
  /** the scope (registry key) the entry was opened under */
  scope?: string;
  /** iTerm uuid of the session that started the process: its tab is where the pane must be */
  host?: string;
}

/**
 * One file per worker, `<panes>/<scope>/<worker id>.json`: concurrent opens
 * for the same scope write different files, so none can be lost (the former
 * shared `<scope>.json` list was a read-modify-write that dropped entries when
 * workers started a second apart). Legacy `<scope>.json` lists are still read.
 */
function readEntry(path: string, scope: string): PaneEntry[] {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return (Array.isArray(v) ? v : [v])
      .filter((e): e is PaneEntry => !!e && typeof (e as PaneEntry).session === "string" && typeof (e as PaneEntry).worker === "string")
      .map((e) => ({ ...e, scope }));
  } catch {
    return [];
  }
}

/** Registry entries of one scope (`scope` set) or of all scopes, oldest first. */
export function loadRegistry(logDir: string, scope?: string): PaneEntry[] {
  const root = panesDir(logDir);
  const out: PaneEntry[] = [];
  // one readdir with types for the whole tree: a plain readdirSync stats every entry, and the
  // scope dirs are mostly empty (622 of them) — that listing was the bulk of the reaper tick's sync fs time
  let dirents: Dirent[];
  try {
    dirents = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirents.sort((x, y) => x.name.localeCompare(y.name))) {
    const name = d.name;
    const full = join(root, name);
    if (name.endsWith(".json")) {
      const sc = name.slice(0, -5);
      if (!scope || sc === scope) out.push(...readEntry(full, sc));
    } else if (d.isDirectory() && (!scope || name === scope)) {
      try {
        for (const f of readdirSync(full, { withFileTypes: true })) if (f.isFile() && f.name.endsWith(".json")) out.push(...readEntry(join(full, f.name), name));
      } catch {
        /* not a directory */
      }
    }
  }
  return out.sort((x, y) => x.opened.localeCompare(y.opened));
}

function entryPath(logDir: string, e: PaneEntry): string {
  return join(panesDir(logDir), e.scope ?? "", `${e.worker}.json`);
}

export function saveEntry(logDir: string, e: PaneEntry): void {
  const path = entryPath(logDir, e);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ session: e.session, worker: e.worker, opened: e.opened, ...(e.host ? { host: e.host } : {}) }, null, 1), "utf8");
  renameSync(tmp, path);
}

/** dropEntry for the pane audit, which replaces a vanished pane's entry. */
export function dropPaneEntry(logDir: string, e: PaneEntry, caller: string, reason: string): void {
  dropEntry(logDir, e, caller, reason);
}

/** Forget an entry (its per-worker file; a legacy list is rewritten without it). */
function dropEntry(logDir: string, e: PaneEntry, caller: string, reason: string): void {
  process.stderr.write(`[pane-registry] drop caller=${caller} run=${e.worker} session=${e.session} reason=${reason}\n`);
  // the caller's stderr may be a pane that is gone: the ledger is where the next lost entry stays visible
  try {
    appendLedger(ledgerPath(logDir), "PANE-ENTRY-DROP", { run: e.worker, session: e.session, caller, reason });
  } catch {
    /* the ledger must never stop a drop */
  }
  const legacy = join(panesDir(logDir), `${e.scope}.json`);
  rmSync(entryPath(logDir, e), { force: true });
  if (existsSync(legacy)) {
    const rest = readEntry(legacy, e.scope ?? "").filter((x) => x.session !== e.session);
    writeFileSync(legacy, JSON.stringify(rest.map(({ scope: _s, ...x }) => x), null, 1), "utf8");
  }
}

// ---------------------------------------------------------------------------
// Ending panes of finished workers
// ---------------------------------------------------------------------------

// One listing for every caller. Each property is read on its own: iTerm 3.7 can
// throw on name() for a session, which must not drop the others.
const LIST_SESSIONS_SCRIPT = `function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "";
    function get(s, k) { try { return String(s[k]()); } catch (e) { return ""; } }
    function arr(f) { try { return f() || []; } catch (e) { return []; } }
    var out = "";
    arr(function () { return app.windows(); }).forEach(function (w) {
        if (!w) return;
        arr(function () { return w.tabs(); }).forEach(function (t) {
            if (!t) return;
            arr(function () { return t.sessions(); }).forEach(function (s) {
                if (!s) return;
                var id = get(s, "id");
                function v(n) { try { return String(s.variable({ named: n })); } catch (e) { return ""; } }
                if (id) out += id + "\\t" + get(s, "tty") + "\\t" + v("jobPid") + "\\t" + v("pid") + "\\t" + get(s, "name") + "\\n";
            });
        });
    });
    return out;
}`;

export interface ItermSession {
  id: string;
  tty: string;
  /** Pid of the session's foreground job (variable "jobPid"), undefined when iTerm gave none. */
  jobPid?: number;
  /** Pid of the session's root process (variable "pid"). */
  pid?: number;
  /** Undefined when iTerm would not give the session's name. */
  name?: string;
}

/** Every open iTerm session. [] when iTerm is not running; rejects when the script fails twice. */
export async function listItermSessions(
  run: (script: string, args: string[]) => Promise<{ stdout: string }> = osascriptListing
): Promise<ItermSession[]> {
  let p: { stdout: string };
  try {
    p = await run(LIST_SESSIONS_SCRIPT, []);
  } catch {
    await new Promise((r) => setTimeout(r, 300)); // a window may be mid-close; one retry
    p = await run(LIST_SESSIONS_SCRIPT, []);
  }
  return p.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [id, tty, jobPid, pid, ...name] = l.split("\t");
      return { id, tty, jobPid: Number(jobPid) || undefined, pid: Number(pid) || undefined, name: name.join("\t") || undefined };
    });
}

// Ends one session by its unique id, never a window or the app.
const END_SESSION_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "notrunning";
    var f = findSession(app, argv[0]);
    if (!f) return "notfound";
    f.s.close();
    return "closed";
}`;

// Ends many sessions in one call (one osascript for a whole reaper tick).
const END_SESSIONS_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return "";
    var done = [];
    argv.forEach(function (id) {
        try {
            var f = findSession(app, id);
            if (f) { f.s.close(); done.push(id); }
        } catch (e) {}
    });
    return done.join(",");
}`;

/** Close several registered panes with one AppleScript call and drop their entries; returns the ids closed. Only registry sessions are touched. */
export async function closePanesBatch(logDir: string, wids: string[], run: typeof osascript = osascript): Promise<string[]> {
  const entries = loadRegistry(logDir).filter((x) => wids.includes(x.worker));
  if (!entries.length) return [];
  let closedSessions: string[] = [];
  try {
    const out = (await run(END_SESSIONS_SCRIPT, entries.map((e) => e.session))).stdout.trim();
    closedSessions = out ? out.split(",") : [];
  } catch {
    /* iTerm gone: the entries are stale either way */
  }
  for (const e of entries) dropEntry(logDir, e, "closePanesBatch", closedSessions.includes(e.session) ? "pane closed" : "pane already gone");
  return [...new Set(entries.map((e) => e.worker))];
}

/** The real iTerm / tmux calls, swappable so tests never touch either. */
export interface PaneOps {
  listIterm(): Promise<Array<{ id: string; name: string }>>;
  closeIterm(id: string): Promise<boolean>;
  listTmux(): Array<{ id: string; command: string }> | Promise<Array<{ id: string; command: string }>>;
  closeTmux(id: string): boolean | Promise<boolean>;
}

/**
 * The one place a real iTerm session is closed. Only a pane PAI opened (one in
 * the pane registry) is closed: an inherited ITERM_SESSION_ID names the
 * operator's own session, and closing that twice on 2026-10-21 took their
 * window down. Anything else is refused with one stderr line.
 */
export async function closeRegisteredIterm(
  id: string,
  run: typeof osascript = osascript,
  registered: (id: string) => boolean = isRegisteredSession
): Promise<boolean> {
  if (!registered(id)) {
    process.stderr.write(`[pai worker] pane: refusing to close iTerm session ${id}: not a pane PAI opened\n`);
    return false;
  }
  const p = await run(END_SESSION_SCRIPT, [id]);
  return p.stdout.trim() === "closed";
}

/**
 * The registry snapshot behind the close guard. The reaper closes many panes in one pass, and each guard
 * used to re-read the whole registry synchronously — 30 ms of blocking per close. One snapshot per tick is
 * enough: a pane PAI opened is registered before it is ever closed, and a drop only removes entries.
 */
let registrySnapshot: { at: number; entries: PaneEntry[] } | null = null;
const REGISTRY_SNAPSHOT_MS = 250;

function registrySnapshotNow(): PaneEntry[] {
  const now = Date.now();
  if (!registrySnapshot || now - registrySnapshot.at > REGISTRY_SNAPSHOT_MS) {
    registrySnapshot = { at: now, entries: loadRegistry(workersLogDir(readWorkersSection().workers)) };
  }
  return registrySnapshot.entries;
}

function isRegisteredSession(id: string): boolean {
  try {
    const uid = itermUuid(id) || id;
    const same = (session: string | undefined): boolean => !!session && (itermUuid(session) || session) === uid;
    if (registrySnapshotNow().some((e) => same(e.session))) return true;
    // a `pane exec` wrapper vouches for its own session: PAI started that pane even if its registry entry is gone
    return listRecords().some((r) => same(r.session));
  } catch {
    return false;
  }
}

/** A subprocess off the event loop: stdout, killed at `timeoutMs`, rejects on failure. */
function execAsync(cmd: string, args: string[], timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export const realPaneOps: PaneOps = {
  async listIterm() {
    if (process.platform !== "darwin") return [];
    const sessions = await listItermSessions();
    // iTerm renames a pane after its running command ("node"), so the follow
    // command is looked up by the session's tty instead
    const cmdByTty = new Map<string, string>();
    for (const line of (await psOutputAsync("tty=,command=")).split("\n")) {
      const [tty, ...rest] = line.trim().split(/\s+/);
      if (tty && tty !== "??") cmdByTty.set(`/dev/${tty}`, rest.join(" "));
    }
    return sessions.map((x) => ({ id: x.id, name: `${x.name ?? ""} ${cmdByTty.get(x.tty) ?? ""}`.trim() }));
  },
  closeIterm: (id) => closeRegisteredIterm(id),
  async listTmux() {
    try {
      const out = await execAsync("tmux", ["list-panes", "-a", "-F", "#{pane_id}\t#{pane_start_command}"]);
      return out.split("\n").filter(Boolean).map((l) => ({ id: l.split("\t")[0], command: l.split("\t").slice(1).join(" ") }));
    } catch {
      return [];
    }
  },
  async closeTmux(id) {
    try {
      await execAsync("tmux", ["kill-pane", "-t", id]);
      return true;
    } catch {
      return false;
    }
  },
};

// A follow command of any PAI id: a worker, a plan run or a `pai pane run` pane.
const FOLLOW_ID = /(?:worker[- ]follow|pane exec) ([A-Za-z0-9._-]+)/;

/** End one worker's registered iTerm pane, found by worker id. True if a pane was closed. */
export async function closePaneForWorker(logDir: string, wid: string, ops: PaneOps = realPaneOps): Promise<boolean> {
  let closed = false;
  for (const e of loadRegistry(logDir).filter((x) => x.worker === wid)) {
    try {
      if (await ops.closeIterm(e.session)) closed = true;
    } catch {
      /* iTerm gone: the entry is stale either way */
    }
    dropEntry(logDir, e, "closePaneForWorker", "worker pane closed");
  }
  return closed;
}

/**
 * The follow pane closing its own iTerm session on exit, so a pane closes even
 * when the runner died and even under a profile without Close Sessions On End.
 * No-op outside iTerm.
 */
export async function closeOwnPane(env: NodeJS.ProcessEnv, ops: PaneOps = realPaneOps): Promise<boolean> {
  const uid = itermUuid(env.ITERM_SESSION_ID ?? "");
  if (!uid) return false;
  // never close the session itself while its follow still runs: that follow is
  // the pane's own view, and closing here would cut off the output it shows
  if (await followRunsHere(uid)) return false;
  return ops.closeIterm(uid).catch(() => false);
}

export interface CloseEndedResult {
  closed: string[];
  kept: string[];
}

/**
 * Close every open follow pane whose worker, plan run or pane run has ended:
 * registry entries first (by id), then any iTerm session named after / tmux pane
 * started with a `worker follow <id>` command of an ended id. `ended(id)` says
 * whether that id is over; unknown ids are never closed. `dryRun` only reports.
 */
export async function closeEndedPanes(
  logDir: string,
  ended: (wid: string) => boolean,
  dryRun: boolean,
  ops: PaneOps = realPaneOps
): Promise<CloseEndedResult> {
  const res: CloseEndedResult = { closed: [], kept: [] };
  const seen = new Set<string>();
  const handle = async (backend: "iterm" | "tmux", id: string, worker: string, entry?: PaneEntry): Promise<void> => {
    const key = `${backend}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!ended(worker)) {
      res.kept.push(`${worker} ${key} (running)`);
      return;
    }
    if (!dryRun) {
      const ok = backend === "tmux" ? await ops.closeTmux(id) : await ops.closeIterm(id).catch(() => false);
      if (entry) dropEntry(logDir, entry, "closeEndedPanes", ok ? "ended, pane closed" : "ended, close failed"); // stale whether or not the pane still existed
      if (!ok && !entry) return;
    }
    res.closed.push(`${worker} ${key}${dryRun ? " (dry run)" : ""}`);
  };
  // Registry first, listing second: the listing then covers every entry read. The other way round, a pane
  // opened (and registered) while the slow listing ran is in the registry but not the listing, and is dropped as stale.
  const registry = loadRegistry(logDir);
  // iTerm unreachable: no live-session view, registry entries are still handled
  const sessions = await ops.listIterm().catch(() => []);
  const open = new Set(sessions.map((s) => s.id));
  for (const e of registry) {
    await new Promise<void>((res) => setImmediate(res)); // one entry per loop turn: IPC answers between entries
    // iTerm answered and the session is gone: a stale entry, forgotten without a close
    // (a live worker's entry stays: the audit needs it to reopen the pane, and the listing may have missed the session)
    if (sessions.length && !open.has(e.session)) {
      if (!dryRun && ended(e.worker)) dropEntry(logDir, e, "closeEndedPanes", "stale: session not in iTerm listing");
      continue;
    }
    await handle("iterm", e.session, e.worker, e);
  }
  for (const s of sessions) {
    const m = FOLLOW_ID.exec(s.name);
    if (m) await handle("iterm", s.id, m[1]);
  }
  for (const t of await ops.listTmux()) {
    const m = FOLLOW_ID.exec(t.command);
    if (m) await handle("tmux", t.id, m[1]);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * The pane title of a worker: its status label plus the provider or model it
 * runs on ("<label> · gyro-m"). "" when the status cannot be read — the split
 * then names nothing and the follow view's own title (which reads the status
 * again) is the fallback.
 */
export function workerPaneTitle(logDir: string, wid: string): string {
  try {
    const st = JSON.parse(readFileSync(statusPath(logDir, wid), "utf8")) as { label?: string; provider?: string; model?: string };
    return paneTitle(st.label ?? "", st.provider || st.model || "");
  } catch {
    return "";
  }
}

/**
 * The command a worker pane runs: one exec-able line with no shell syntax —
 * iTerm's split command parameter execs without a shell (proven live: panes
 * survive `sleep 30` and a single-quoted `/bin/sh -c`, die instantly on
 * `export …; …` or a redirect), so the command must be one exec-able line.
 * No --auto-exit: a finished worker's pane stays until the operator closes it
 * (exit the follow) or the next pane opened in the same scope replaces it.
 * Absolute node on the CLI entry file also sidesteps the panes' bare launchd
 * PATH (no pai, no node) and the `#!/usr/bin/env node` shebang. A path with a
 * space or quote is single-quoted, which both iTerm's command parser and sh honour.
 */
export function followCommand(wid?: string): string {
  const args = [process.execPath, absoluteCliPath(), "worker", "follow", ...(wid ? [wid] : [])];
  return args.map(quoteArg).join(" ");
}

/** One command-line argument, single-quoted only when it holds characters outside the safe set (re-exported from pane-exec.ts: one rule for every pane command line). */
export { quoteArg } from "./pane-exec.js";

/** Absolute path of the running pai CLI; falls back to PATH lookup at spawn. */
function absoluteCliPath(): string {
  const argv1 = process.argv[1] ?? "";
  if (argv1.endsWith("pai")) return argv1;
  return "pai";
}

// ---------------------------------------------------------------------------
// Host session — which iTerm session launched this process
// ---------------------------------------------------------------------------

/** Lookups behind resolveHostSession, swappable so tests never touch ps or iTerm. */
export interface HostDeps {
  /** [ppid, tty] of a pid, null when ps cannot say. tty is as ps prints it ("ttys004", "??"). */
  psOf(pid: number): [number, string] | null;
  /** Command line per pid, one batched ps call; pids ps does not know are absent. */
  commandsOf(pids: number[]): Map<number, string>;
  /** Every open iTerm session. Empty when iTerm is not running; rejects when the listing fails. */
  listSessions(): Promise<ItermSession[]>;
  /** AIBroker's session-name registry, for a background job's tab (default: ~/.aibroker/session-names.json). */
  registryPath?: string;
  /** AIBroker's session list: a background job cannot script iTerm itself. */
  brokerSessions?(): Promise<{ id: string; name?: string }[]>;
  /** Pause between listing attempts (tests inject a no-op). */
  sleep?(ms: number): Promise<void>;
  /** Pids of `claude attach <id>` client processes for a Claude session (short or full id). */
  attachClients?(cid: string): number[];
  /** Clients of the Claude daemon that runs this session (processes connected to its control.sock, helpers excluded), newest started first; tty as ps prints it. Several means the daemon cannot say which shows the session. */
  daemonClients?(cid: string): { pid: number; tty: string }[];
  /** ITERM_SESSION_ID in a process's environment, "" when unreadable or unset. */
  itermIdOf?(pid: number): string;
  /** iTerm session uid the AIBroker registry records for a Claude session id, "" when none. */
  registryHost?(cid: string): string;
  /** iTerm session uid the statusline recorded for a Claude session id (short or full) in session-claude-map.json, "" when none. */
  mapHost?(cid: string): string;
  /** iTerm session uid of the AIBroker session this conversation is named after (transcript title / cwd project), "" when none. */
  nameHost?(): Promise<string>;
}

/** Entries older than this are dropped by the statusline writer and ignored here. */


/** The iTerm uid recorded for a Claude session id (prefix match for short ids), newest entry wins, "" when none or stale. */
export function lookupSessionMap(mapPath: string, cid: string, now: number = Date.now()): string {
  try {
    const m = JSON.parse(readFileSync(mapPath, "utf8")) as Record<string, { uid?: unknown; ts?: unknown }>;
    const hits = Object.entries(m)
      .filter(([k, v]) => (k === cid || (cid.length >= 8 && k.startsWith(cid))) && typeof v?.uid === "string" && typeof v.ts === "number" && now - v.ts < panePolicy().sessionMapMaxAgeMs)
      .sort((a, b) => (b[1].ts as number) - (a[1].ts as number));
    return (hits[0]?.[1].uid as string | undefined) ?? "";
  } catch {
    return "";
  }
}

/** The daemon's own pty hosts and spare workers: connected to it, but not clients showing a session. */
export function isDaemonHelper(cmd: string): boolean {
  return /--bg-pty-host\b|--bg-spare\b/.test(cmd);
}

/**
 * Pids holding a unix socket connected to the daemon. `daemonLsof` and `allLsof` are `lsof -F pfdn`
 * outputs for the daemon's sockets and for every unix socket: a daemon socket's DEVICE address A is
 * the peer a client names as `->A`.
 */
export function daemonPeerPids(daemonLsof: string, allLsof: string): number[] {
  const addrs = new Set([...daemonLsof.matchAll(/^d(0x[0-9a-f]+)$/gim)].map((m) => m[1].toLowerCase()));
  const pids = new Set<number>();
  let pid = 0;
  for (const l of allLsof.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n->") && addrs.has(l.slice(3).toLowerCase())) pids.add(pid);
  }
  return [...pids];
}

/**
 * The Claude daemon behind a background session: the process listening on `<dir>/control.sock`, where the
 * session's pty host runs as `--bg-pty-host <dir>/pty/<short>.sock`. The host's parent is the fast path when
 * it is that listener; an orphaned host (ppid 1) still finds the daemon through the socket. 0 when unknown.
 * `listeners(sock)` returns the pids lsof reports for the socket path.
 */
export function findDaemonPid(short: string, table: { pid: number; ppid: number; cmd: string }[], listeners: (sock: string) => number[]): number {
  const hostRe = new RegExp(`--bg-pty-host\\s+(\\S*)/pty/${short}\\.sock`, "i");
  for (const r of table) {
    const dir = hostRe.exec(r.cmd)?.[1];
    if (dir === undefined) continue;
    const found = listeners(`${dir}/control.sock`);
    if (r.ppid > 1 && found.includes(r.ppid)) return r.ppid;
    if (found.length) return found[0];
  }
  return 0;
}

export const realHostDeps: HostDeps = {
  psOf(pid) {
    try {
      const out = execFileSync("ps", ["-o", "ppid=,tty=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      }).trim();
      const [ppid, tty] = out.split(/\s+/);
      return ppid && tty ? [Number(ppid), tty] : null;
    } catch {
      return null;
    }
  },
  commandsOf(pids) {
    const m = new Map<number, string>();
    if (!pids.length) return m;
    let out = "";
    try {
      out = execFileSync("ps", ["-o", "pid=,command=", "-p", pids.join(",")], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
      });
    } catch (e) {
      out = (e as { stdout?: string }).stdout ?? ""; // ps exits 1 when some pid is gone
    }
    for (const l of out.split("\n")) {
      const r = /^\s*(\d+)\s+(.*)$/.exec(l);
      if (r) m.set(Number(r[1]), r[2]);
    }
    return m;
  },
  async listSessions() {
    if (process.platform !== "darwin") return [];
    return listItermSessions(); // rejects on failure: resolveHostSession reports why
  },
  brokerSessions: () => brokerSessionList(),
  attachClients(cid) {
    const short = cid.slice(0, 8);
    const re = new RegExp(`\\battach\\s+(${short}|${cid})\\b`, "i");
    let out = "";
    try {
      out = psTable("pid=,command=");
    } catch {
      return [];
    }
    return out.split("\n").flatMap((l) => {
      const r = /^\s*(\d+)\s+(.*)$/.exec(l);
      return r && re.test(r[2]) && !/--bg-pty-host/.test(r[2]) ? [Number(r[1])] : [];
    });
  },
  daemonClients(cid) {
    try {
      const lsof = (args: string[]): string => {
        try {
          return execFileSync("lsof", args, { encoding: "utf8", timeout: 10_000, maxBuffer: 64 << 20 });
        } catch (e) {
          return (e as { stdout?: string }).stdout ?? ""; // lsof exits 1 when it lists nothing
        }
      };
      const short = cid.slice(0, 8);
      const table = psTable("pid=,ppid=,command=").split("\n").flatMap((l) => {
        const r = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
        return r ? [{ pid: Number(r[1]), ppid: Number(r[2]), cmd: r[3] }] : [];
      });
      const daemon = findDaemonPid(short, table, (sock) => [...lsof(["-nP", "-Fp", "--", sock]).matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1])));
      if (!daemon) return [];
      const peers = daemonPeerPids(lsof(["-a", "-nP", "-p", String(daemon), "-U", "-Fpfdn"]), lsof(["-nP", "-U", "-Fpfdn"]));
      const cmds = new Map(table.map((r) => [r.pid, r.cmd]));
      const rows: { pid: number; tty: string; started: number }[] = [];
      for (const pid of peers) {
        if (pid === daemon || pid === process.pid || isDaemonHelper(cmds.get(pid) ?? "")) continue;
        const out = execFileSync("ps", ["-o", "tty=,lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
        const m = /^(\S+)\s+(.*)$/.exec(out);
        if (m) rows.push({ pid, tty: m[1], started: Date.parse(m[2]) || 0 });
      }
      return rows.sort((x, y) => y.started - x.started).map(({ pid, tty }) => ({ pid, tty }));
    } catch {
      return [];
    }
  },
  itermIdOf(pid) {
    try {
      const out = execFileSync("ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
      return /\bITERM_SESSION_ID=(\S+)/.exec(out)?.[1] ?? "";
    } catch {
      return "";
    }
  },
  mapHost(cid) {
    return lookupSessionMap(paiHomePath("session-claude-map.json"), cid);
  },
  async nameHost() {
    try {
      const { detectSessionName } = await import("./session-name.js");
      const name = await detectSessionName();
      if (!name) return "";
      const names = JSON.parse(readFileSync(join(homedir(), ".aibroker", "session-names.json"), "utf8")) as Record<string, unknown>;
      return Object.keys(names).find((k) => names[k] === name) ?? "";
    } catch {
      return "";
    }
  },
  registryHost(cid) {
    try {
      const dir = join(homedir(), ".aibroker");
      const entries = (JSON.parse(readFileSync(join(dir, "session-restore.json"), "utf8")) as { entries?: Record<string, unknown>[] }).entries ?? [];
      const hit = entries.find((e) => [e.claudeSessionId, e.sessionId].some((v) => typeof v === "string" && (v === cid || v.startsWith(cid))));
      if (!hit || typeof hit.name !== "string") return "";
      const names = JSON.parse(readFileSync(join(dir, "session-names.json"), "utf8")) as Record<string, unknown>;
      return Object.keys(names).find((k) => names[k] === hit.name) ?? "";
    } catch {
      return "";
    }
  },
};

/** True when the process chain from `start` passes a `--bg-pty-host` process: a session under the Claude background daemon. */
export function underBackgroundDaemon(deps: HostDeps = realHostDeps, start: number = process.pid): boolean {
  const cmds = deps.commandsOf(ancestorPids(deps, start));
  return [...cmds.values()].some((c) => /--bg-pty-host\b/.test(c));
}

/** Pids from `start` up through its parents (self included), stopping at init or an unknown pid. */
function ancestorPids(deps: HostDeps, start: number): number[] {
  const pids: number[] = [];
  for (let pid = start; pids.length < 64 && pid > 1; ) {
    pids.push(pid);
    const row = deps.psOf(pid);
    if (!row) break;
    pid = row[0];
  }
  return pids;
}

/** /dev/ttysNNN of the nearest ancestor (self included) that has a real tty, null when none. */
export function ancestorTty(deps: HostDeps = realHostDeps, start: number = process.pid): string | null {
  let pid = start;
  for (let i = 0; i < 64 && pid > 1; i++) {
    const row = deps.psOf(pid);
    if (!row) return null;
    const [ppid, tty] = row;
    if (tty && tty !== "??" && tty !== "?") return tty.startsWith("/dev/") ? tty : `/dev/${tty}`;
    pid = ppid;
  }
  return null;
}

export interface HostSession {
  /** iTerm unique id of the host session, "" when none was found. */
  uid: string;
  /** ITERM_SESSION_ID-shaped value for status/scope: the env value when it names the host, else the bare uid. "" when none. */
  term: string;
  /** Which step resolved it: "foreground jobPid", "attach <short>", "tty", "env", or "none". */
  via: string;
  reason?: string;
}

const UUID_RE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** Claude session id from a Claude process command line: `--session-id <uuid>` or `--bg-pty-host …/pty/<short>.sock`. */
function claudeIdOf(cmd: string): string | undefined {
  return new RegExp(`--session-id[ =](${UUID_RE})`, "i").exec(cmd)?.[1] ?? /--bg-pty-host\s+\S*\/pty\/([0-9a-f]{8})\.sock/i.exec(cmd)?.[1];
}

/** Parent Claude session id from `--resume <uuid>`, `--resume <dir>/<uuid>.jsonl` or `--resume=…` in a command line (a fork resumes its parent). */
export function resumeParentIdOf(cmd: string): string | undefined {
  return new RegExp(`--resume[ =]\\S*?(${UUID_RE})(?:\\.jsonl)?(?=\\s|$)`, "i").exec(cmd)?.[1];
}

/**
 * The one place that decides which iTerm session hosts this process; first hit
 * wins:
 *  0. map: the statusline-recorded session-claude-map.json entry for the Claude session id, when live; a fork
 *     without an entry uses its `--resume` parent's entry
 *  1. foreground: a session whose jobPid is CLAUDE_PID or an ancestor pid
 *  2. background (`claude attach <short>`): the Claude session id from env or an
 *     ancestor's command line, matched against each session's jobPid command;
 *     several matches are ambiguous and fail loudly
 *  2b. daemon client: the one plain `claude` connected to the session's daemon
 *     (control.sock); its tty names the iTerm session. Several clients are ambiguous
 *  3. the tty of the nearest ancestor that has one
 *  4. ITERM_SESSION_ID, only when it names a live session — a reattached session
 *     keeps its old id in the process env for good
 *  5. TERM_SESSION_ID (iTerm exports it to every pane shell; a worker's env keeps it while ITERM_SESSION_ID is
 *     gone), only when live: a script started by a worker has no tty and no Claude ancestor, but still
 *     carries its parent's pane — the child's pane opens next to it
 */
export async function resolveHostSession(
  env: NodeJS.ProcessEnv = process.env,
  deps: HostDeps = realHostDeps,
  start: number = process.pid
): Promise<HostSession> {
  const h = await resolveHostSessionInner(env, deps, start);
  lastHostFailure = h.uid ? "" : (h.reason ?? "");
  return h;
}

/** Why the last host lookup of this process found nothing (e.g. the iTerm listing timed out under load); "" after a hit. */
let lastHostFailure = "";
export function lastHostLookupFailure(): string {
  return lastHostFailure;
}

async function resolveHostSessionInner(
  env: NodeJS.ProcessEnv,
  deps: HostDeps,
  start: number
): Promise<HostSession> {
  // a background job is decided here and nowhere below: the later steps know nothing about its tab (#48)
  if (isJobCaller(env)) {
    let list: { id: string; name?: string }[] = (await deps.brokerSessions?.().catch(() => [])) ?? [];
    if (!list.length) list = await deps.listSessions().catch(() => []);
    const hit = jobHost(env, list, deps.registryPath);
    if (hit) return { uid: hit.id, term: hit.id, via: hit.via };
    return { uid: "", term: "", via: "none", reason: `job "${jobSessionName(env)}": no tab of that name and TERM_SESSION_ID is not live` };
  }
  let sessions: ItermSession[] = [];
  let listFail = "";
  // a failed listing is not "no live session": parallel starts make osascript time out in turns
  // (2026-11-26: a detached start read it as "ITERM_SESSION_ID ... is not a live iTerm2 session"), so retry before giving up
  const pause = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  try {
    for (let n = 0; ; n++) {
      try {
        sessions = await deps.listSessions();
        break;
      } catch (e) {
        if (n >= 3) throw e;
        await pause(1000 * 2 ** n + Math.floor(Math.random() * 500));
      }
    }
  } catch (e) {
    listFail = `session listing failed: ${(e as Error).message?.trim().split("\n")[0] ?? e}`;
  }
  const envTerm = env.ITERM_SESSION_ID ?? "";
  const envUid = itermUuid(envTerm);
  const found = (s: { id: string }, via: string): HostSession => ({ uid: s.id, term: s.id === envUid ? envTerm : s.id, via });
  const notes: string[] = listFail ? [listFail] : [];

  const ancestors = ancestorPids(deps, start);
  const jobPids = sessions.flatMap((s) => (s.jobPid ? [s.jobPid] : []));
  const cmds = deps.commandsOf([...new Set([...ancestors, ...jobPids])]);

  const cid = env.CLAUDE_CODE_SESSION_ID || ancestors.map((p) => claudeIdOf(cmds.get(p) ?? "")).find(Boolean);
  if (cid) {
    const mapped = deps.mapHost?.(cid) ?? "";
    const mapLive = mapped && sessions.find((s) => s.id === mapped);
    if (mapLive) return found(mapLive, "map");
    notes.push(mapped ? `map: entry for ${cid.slice(0, 8)} names ${mapped}, not a live session` : `map: no entry for ${cid.slice(0, 8)}`);
    if (!mapped) {
      const parent = ancestors.map((p) => resumeParentIdOf(cmds.get(p) ?? "")).find(Boolean);
      if (parent) {
        const pm = deps.mapHost?.(parent) ?? "";
        const pLive = pm && sessions.find((s) => s.id === pm);
        if (pLive) return found(pLive, `map (parent ${parent.slice(0, 8)})`);
        notes.push(pm ? `map: parent ${parent.slice(0, 8)} names ${pm}, not a live session` : `map: no entry for parent ${parent.slice(0, 8)}`);
      }
    }
  }

  // A daemon-hosted session (resume/fork) runs under a pty host spawned by the shared claude daemon, whose own
  // ancestry leads to whichever window first started that daemon. Past the pty host, ancestors say nothing about
  // where this session is shown, so the foreground match stops there.
  const hostAt = ancestors.findIndex((p) => /--bg-pty-host\b/.test(cmds.get(p) ?? ""));
  const fg = new Set(hostAt >= 0 ? ancestors.slice(0, hostAt + 1) : ancestors);
  if (Number(env.CLAUDE_PID)) fg.add(Number(env.CLAUDE_PID));
  const byJob = sessions.find((s) => s.jobPid && fg.has(s.jobPid));
  if (byJob) return found(byJob, "foreground jobPid");
  notes.push(`foreground: no session jobPid is CLAUDE_PID ${env.CLAUDE_PID || "(unset)"} or an ancestor`);

  if (cid) {
    const short = cid.slice(0, 8);
    const attach = new RegExp(`\\battach\\s+(${short}|${cid})\\b`, "i");
    const hits = sessions.filter((s) => s.jobPid && attach.test(cmds.get(s.jobPid) ?? ""));
    if (hits.length === 1) return found(hits[0], `attach ${short}`);
    const why = hits.length ? `ambiguous, ${hits.length} sessions run attach ${short}: ${hits.map((s) => s.id).join(", ")}` : `no session runs attach ${short}`;
    if (hits.length) return { uid: "", term: "", via: "none", reason: [...notes, `attach: ${why}`].join("; ") };
    notes.push(`attach: ${why}`);
    for (const pid of deps.attachClients?.(cid) ?? []) {
      const uid = itermUuid(deps.itermIdOf?.(pid) ?? "");
      const live = uid && sessions.find((s) => s.id === uid);
      if (live) return found(live, `attach client ${pid}`);
    }
    notes.push("attach client: no attach process with a live ITERM_SESSION_ID");
    const clients = deps.daemonClients?.(cid) ?? [];
    if (clients.length === 1) {
      const c = clients[0];
      const tty = c.tty && c.tty !== "??" && c.tty !== "?" ? (c.tty.startsWith("/dev/") ? c.tty : `/dev/${c.tty}`) : "";
      const live = tty && sessions.find((s) => s.tty === tty);
      if (live) return found(live, `daemon client pid ${c.pid} tty ${tty}`);
      notes.push(`daemon client: pid ${c.pid} tty ${c.tty} matched no session`);
    } else {
      notes.push(clients.length ? `daemon client: ${clients.length} clients, ambiguous` : "daemon client: none connected to the daemon");
    }
    const reg = deps.registryHost?.(cid) ?? "";
    const regLive = reg && sessions.find((s) => s.id === reg);
    if (regLive) return found(regLive, "registry");
    notes.push("registry: no AIBroker entry for this Claude session");
  } else {
    notes.push("attach: no Claude session id in env or ancestors");
  }

  // A conversation hosted by Claude's background daemon has no tty and no usable ITERM_SESSION_ID, and its
  // (resumed/forked) claude session id may have no map or registry entry: the AIBroker session it is named after
  // still names the iTerm tab the operator watches.
  const named = (await deps.nameHost?.().catch(() => "")) ?? "";
  const namedLive = named && sessions.find((s) => s.id === named);
  if (namedLive) return found(namedLive, "registry (session name)");
  notes.push(named ? `registry: session name resolves to ${named}, not a live session` : "registry: no AIBroker session of this name");

  const tty = ancestorTty(deps, start);
  const byTty = tty ? sessions.find((s) => s.tty === tty) : undefined;
  if (byTty) return found(byTty, "tty");
  notes.push(tty ? `tty: ancestor tty ${tty} matched no session` : "tty: no tty ancestor");

  // Under a pty host the env comes from the daemon's spawner (another window), so it says nothing about this session.
  if (hostAt >= 0) {
    notes.push("env: ITERM_SESSION_ID / TERM_SESSION_ID skipped, inherited from the daemon's spawner");
    return { uid: "", term: "", via: "none", reason: `no live iTerm2 session matched; ${notes.join("; ")}` };
  }
  if (envUid && sessions.some((s) => s.id === envUid)) return { uid: envUid, term: envTerm, via: "env" };
  notes.push(`env: ITERM_SESSION_ID ${envTerm ? `${envTerm} is not live` : "is unset"}`);

  const parentTerm = env.TERM_SESSION_ID ?? "";
  const parentUid = itermUuid(parentTerm);
  if (parentUid && sessions.some((s) => s.id === parentUid)) return { uid: parentUid, term: parentTerm, via: "parent pane" };
  notes.push(`parent pane: TERM_SESSION_ID ${parentTerm ? `${parentTerm} is not live` : "is unset"}`);

  const why = sessions.length === 0 ? "iTerm2 not running or unreachable" : "no live iTerm2 session matched";
  return { uid: "", term: "", via: "none", reason: `${why}; ${notes.join("; ")}` };
}

export type PaneBackend = "tmux" | "iterm" | "none";

/** The one place that decides where a follow pane opens: tmux (any OS) > iTerm2 (macOS) > nowhere. */
export function paneBackend(
  env: NodeJS.ProcessEnv,
  platform: string = process.platform,
  hostTerm: string = ""
): PaneBackend {
  if (env.TMUX) return "tmux";
  if (platform === "darwin" && (env.ITERM_SESSION_ID || hostTerm)) return "iterm";
  return "none";
}

const NO_HOST = "pai worker pane: no live iTerm2 host session (foreground, attach, tty lookups found none, ITERM_SESSION_ID not live)";

export function noPaneMessage(wid?: string): string {
  return `no pane support here, use: pai worker follow${wid ? ` ${wid}` : ""}`;
}

/** Split the current tmux window horizontally (right-hand column) and run cmd in it, focus stays put. */
function tmuxSplit(cmd: string, env: NodeJS.ProcessEnv): void {
  const target = env.TMUX_PANE ? ["-t", env.TMUX_PANE] : [];
  try {
    execFileSync("tmux", ["split-window", "-h", "-d", "-l", "40%", ...target, cmd], { stdio: "pipe" });
  } catch (e) {
    const err = e as { stderr?: Buffer; message?: string };
    throw new Error(`pai worker pane: tmux split-window failed: ${(err.stderr?.toString() || err.message || "").trim().slice(0, 200)}`);
  }
  // the new pane's purpose in tmux's pane title (the follow view repeats it as
  // OSC at its start); best effort — a title never fails a split
  const t = tmuxPaneTitle;
  tmuxPaneTitle = "";
  if (t) {
    try {
      execFileSync("tmux", ["select-pane", ...target, "-T", t], { stdio: "ignore" });
    } catch {
      /* title is decoration */
    }
  }
}

/** Title `tmuxSplit` gives the pane it opens next (set by openPaneForWorker / openFollowPane). */
let tmuxPaneTitle = "";

/**
 * The one placement policy for iTerm: read the tab's real sizes, run pickSplit
 * on them, and return the pane id and direction the split script must use.
 * Every pane PAI opens in iTerm goes through this — a worker's follow pane, a
 * `pai pane run` / `pai build run` pane, a reopened pane — so there is one
 * placement, no per-path variant. A pane PAI did not create (the discussion
 * pane) is never split stacked: with PAI panes present the split lands in a PAI
 * pane, never the discussion pane. `sameWorker` names the worker/run the new
 * pane belongs to: its pane in this tab stacks first (same topic together).
 */
async function chooseSplit(hostUid: string, sameWorker?: string, osa: typeof osascript = osascript): Promise<SplitChoice | null> {
  const sizes = (await osa(TAB_SIZES_SCRIPT, [hostUid])).stdout.trim();
  const panes: TabPane[] = sizes.includes("\t")
    ? sizes.split("\n").map((l) => {
        const [id, c, r, v] = l.split("\t");
        // any non-empty value marks a PAI pane; a value that names a worker/run
        // id (the follow view, `pane exec`) also carries it for pickSplit
        return { id, cols: Number(c), rows: Number(r), pai: !!v, worker: v && v !== "1" ? v : undefined };
      })
    : [];
  const choice = panes.length ? pickSplit(panes, hostUid, sameWorker) : null;
  if (choice?.small) {
    process.stderr.write(`[pai worker] pane: no pane of the tab splits to ${panePolicy().minCols}x${panePolicy().minRows}; opening a small ${choice.cols}x${choice.rows} pane\n`);
  }
  return choice;
}

/**
 * Worker state straight from its status file (pane.ts cannot import status.ts: it imports us).
 * Ended = any state but "running"/"queued", or a live state whose runner pid is gone (a ghost
 * that died before it could write its end state). A missing/unreadable file or a status without
 * a pid is never ended.
 */
export function workerEnded(logDir: string, wid: string): boolean {
  if (wid.startsWith("plan-") || wid.startsWith("pane-")) return planEnded(logDir, wid);
  try {
    const st = JSON.parse(readFileSync(statusPath(logDir, wid), "utf8")) as { state?: string; pid?: number };
    if (!st.state) return false;
    if (st.state !== "running" && st.state !== "queued") return true;
    // a pane-exec worker is alive while its wrapper is, whatever pid the status holds (admission waits before the runner pid is its own)
    const rec = readRecord(wid);
    if (rec && readExit(wid) === null && pidAlive(rec.wrapper)) return false;
    if (typeof st.pid !== "number" || st.pid <= 0) return false;
    try {
      process.kill(st.pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "EPERM";
    }
  } catch {
    return false;
  }
}

/** A plan pane is over once its run wrote an end state or its runner pid is gone. */
function planEnded(logDir: string, wid: string): boolean {
  try {
    const st = JSON.parse(readFileSync(join(logDir, wid.startsWith("pane-") ? `${wid}.panestatus` : `${wid}.planstatus`), "utf8")) as { state?: string; pid?: number };
    if (!st.state) return false;
    if (st.state !== "running") return true;
    if (typeof st.pid !== "number" || st.pid <= 0) return false;
    try {
      process.kill(st.pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== "EPERM";
    }
  } catch {
    return false;
  }
}

/**
 * Whether a live pid still belongs to the worker itself (status.ts ownsPid's rule,
 * replicated here because pane.ts cannot import status.ts): its start time is
 * within 120 s of the worker's recorded start, or its command line names the
 * worker's id or label. A reused pid matches neither.
 */
function pidNamesWorker(st: { id?: string; label?: string; pid?: number; started?: string; procStart?: number }): boolean {
  if (typeof st.pid !== "number" || st.pid <= 0) return false;
  const started = st.procStart ?? (st.started ? Date.parse(st.started.replace(" ", "T")) : NaN);
  if (!Number.isNaN(started)) {
    try {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(st.pid)], { encoding: "utf8" }).trim();
      if (out && out.toUpperCase() !== "STARTED") {
        const psStart = Date.parse(out.split("\n")[0] ?? "");
        if (!Number.isNaN(psStart) && Math.abs(psStart - started) <= 120_000) return true;
      }
    } catch {
      /* ps unreadable: fall through to the command-line check */
    }
  }
  let cmd = "";
  try {
    cmd = execFileSync("ps", ["-ww", "-o", "command=", "-p", String(st.pid)], { encoding: "utf8" });
  } catch {
    return false;
  }
  return (!!st.id && cmd.includes(st.id)) || (!!st.label && st.label.length >= 8 && cmd.includes(st.label));
}

/**
 * The single rule for closing a worker's pane from outside: its own process has exited AND the worker ended
 * (done, failed, killed or lost; a failed one lingers longer, see paneReapable). A same-id restart reuses the pane, so a pane whose process is still alive is never closed. The pane's
 * process is the one the pane-exec wrapper ran (exit file written) or, for a pane without a wrapper record,
 * the pid in the status file.
 */
export function paneMayClose(logDir: string, wid: string): boolean {
  if (wid.startsWith("plan-") || wid.startsWith("pane-")) return planEnded(logDir, wid);
  try {
    const st = JSON.parse(readFileSync(statusPath(logDir, wid), "utf8")) as { state?: string; pid?: number };
    if (!st.state || st.state === "running" || st.state === "queued") return false;
    if (readRecord(wid)) return readExit(wid) !== null;
    // reuse-aware: a plain pidAlive keeps the pane open forever when the killed
    // worker's pid was taken by an unrelated process (2026-11-24). Same rule as
    // status.ts ownsPid — pane.ts cannot import it (status.ts imports us), so
    // it is replicated here: the pid must match the worker's start time, or
    // name the worker in its own command line.
    if (typeof st.pid !== "number" || st.pid <= 0 || !pidAlive(st.pid)) return true;
    return !pidNamesWorker(st);
  } catch {
    return false;
  }
}

/** The replacement rule: a new pane in a scope closes that scope's panes of ended workers. */
export async function closeEndedInScope(logDir: string, scope: string, ops: PaneOps = realPaneOps): Promise<void> {
  for (const e of loadRegistry(logDir, scope)) {
    if (!paneMayClose(logDir, e.worker)) continue;
    await ops.closeIterm(e.session).catch(() => false);
    dropEntry(logDir, e, "closeEndedInScope", "ended worker replaced in scope");
  }
}

/** osascript text meaning iTerm cannot be reached from this process (not a script bug). */
const ITERM_UNREACHABLE = /-2700|-1743|can't be found|not authori[sz]ed to send apple events/i;

/** Neither own osascript nor AIBroker could open the pane: the start is refused, never paneless. */
export class PaneOpenRefusedError extends Error {}

/** Outcome of opening a worker's follow pane: the report line plus, on a fresh open, the new iTerm session id. */
export interface PaneOpenResult {
  message: string;
  session: string | null;
  /** Opened by AIBroker (iTerm unreachable from this process): osascript verification is impossible too. */
  viaBroker?: boolean;
}

/** Open (or only report on) the stacked follow pane of one worker. */
export async function openPaneForWorker(
  logDir: string,
  config: WorkersConfig,
  wid: string,
  term: string,
  env: NodeJS.ProcessEnv,
  command?: string,
  /** Open even when a process for the worker runs (a wrapper whose terminal is gone shows nothing). */
  force = false,
  /** Test seam (osascript, AIBroker call, daemon-hosted flag); newTab: `term` is another session's, so open a tab of its own in that window. */
  seam: { osascript?: typeof osascript; broker?: (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<Record<string, unknown>>; daemon?: boolean; newTab?: boolean } = {}
): Promise<PaneOpenResult> {
  if (!force && workerPaneOpen(wid)) return { message: `pane for ${wid} already open`, session: null };
  const backend = paneBackend(env, process.platform, term);
  if (backend === "none") return { message: noPaneMessage(wid), session: null };
  if (backend === "tmux") {
    tmuxPaneTitle = workerPaneTitle(logDir, wid);
    tmuxSplit(command ?? followCommand(wid), env);
    return { message: `pane opened for ${wid}`, session: null };
  }
  const uid = itermUuid(term);
  if (!uid) throw new Error(NO_HOST);
  const scope = scopeKey(term);
  await closeEndedInScope(logDir, scope);
  const reg = loadRegistry(logDir, scope);
  const profile = await followProfile(config.pane.fontSize);
  const cmd = command ?? followCommand(wid);
  // registry newest first: the split lands below the lowest live worker pane
  const cands = [...reg].reverse().map((e) => e.session).join(",");
  const title = workerPaneTitle(logDir, wid);
  const osa = seam.osascript ?? osascript;
  const daemonHosted = seam.newTab || isJobCaller(env) || (seam.daemon ?? (!itermUuid(env.ITERM_SESSION_ID ?? "") && (underBackgroundDaemon() || !!env.CLAUDE_CODE_SESSION_ID)));
  let choice: SplitChoice | null = null;
  let osaCause = "";
  let p: { stdout: string; stderr: string } = { stdout: "", stderr: "" };
  if (daemonHosted) {
    osaCause = "daemon-hosted caller: no iTerm access of its own";
  } else {
    try {
      choice = await chooseSplit(uid, reg.some((e) => e.worker === wid) ? wid : undefined, osa);
      p = await osa(WORKER_SPLIT_SCRIPT, [uid, cands, cmd, profile, choice?.id ?? "", choice?.dir ?? "v", title]);
      const failText = `${p.stderr} ${p.stdout}`;
      if (!p.stdout.includes("|") && ITERM_UNREACHABLE.test(failText)) osaCause = describeItermError(failText);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!ITERM_UNREACHABLE.test(msg) && !/osascript timed out/.test(msg)) throw e;
      osaCause = describeItermError(msg);
    }
  }
  let out = p.stdout.trim();
  if (osaCause) {
    // iTerm is out of this process's reach (daemon-hosted: -2700, TCC -1743, timeout): AIBroker holds the permission
    const call = seam.broker ?? (async (m: string, a: Record<string, unknown>, t: number) => (await import("../cli/lib/aibroker-client.js")).callAiBroker(m, a, t));
    try {
      const r = (await call(
        "pane_open",
        { hostSession: uid, label: title || wid, command: cmd, split: seam.newTab ? "tab" : "vertical", profile: profile || undefined, targetSession: choice?.id || undefined, dir: choice?.dir ?? "v" },
        20_000
      )) as { sessionId?: string; tty?: string };
      if (!r?.sessionId) throw new Error("AIBroker pane_open returned no sessionId");
      out = `${cands}|${r.sessionId}`;
    } catch (e) {
      throw new PaneOpenRefusedError(`pai worker pane: no pane could be opened for ${wid}: iTerm via osascript: ${osaCause}; via AIBroker pane_open: ${(e instanceof Error ? e.message : String(e)).slice(0, 250)}`);
    }
  } else if (out === "notfound" || out === "notrunning") {
    throw new Error(
      out === "notfound"
        ? "pai worker pane: resolved iTerm2 session vanished"
        : "pai worker pane: iTerm2 is not running"
    );
  }
  const bar = out.indexOf("|");
  if (bar < 0) {
    throw new Error(
      `pai worker pane: osascript failed: ${(p.stderr || out).slice(0, 200)}`
    );
  }
  const live = new Set(out.slice(0, bar).split(",").filter(Boolean));
  // only an ended worker's entry is forgotten: a live sibling's pane may sit outside this tab's listing
  for (const e of reg) if (!live.has(e.session) && workerEnded(logDir, e.worker)) dropEntry(logDir, e, "openPaneForWorker", "stale: session not in split listing");
  saveEntry(logDir, {
    session: out.slice(bar + 1),
    worker: wid,
    opened: new Date().toISOString().replace("T", " ").slice(0, 19),
    scope,
    host: itermUuid(term) || undefined,
  });
  return { message: `pane opened for ${wid}`, session: out.slice(bar + 1), ...(osaCause ? { viaBroker: true } : {}) };
}

/**
 * One `--check` line with the bounds of the window hosting `term`'s iTerm
 * session — the before/after pair that shows whether a split moved it.
 * Read-only; never touches the window.
 */
async function windowBoundsLine(term: string): Promise<string> {
  const uid = itermUuid(term);
  if (!uid) return "window bounds: (not in iTerm2)";
  try {
    const p = await osascript(WINDOW_BOUNDS_SCRIPT, [uid]);
    const out = p.stdout.trim();
    if (out && out !== "notfound" && out !== "notrunning") return `window bounds: ${out}`;
    const why =
      out === "notfound" ? "iTerm2 session not found"
      : out === "notrunning" ? "iTerm2 not running"
      : (p.stderr.trim() || "no output").slice(0, 120);
    return `window bounds: (${why})`;
  } catch (e) {
    return `window bounds: (osascript: ${String((e as Error).message ?? e).slice(0, 120)})`;
  }
}

/**
 * Report-only variant used by `pai worker pane <id> --check`: whether a pane
 * runs for the worker, the bounds of the window hosting the asking session,
 * plus the dynamic profile's path, its existence, and the font it contains
 * (or, when missing, would write).
 */
export async function checkPaneForWorker(
  wid: string,
  fontSize: number,
  term: string,
  env: NodeJS.ProcessEnv,
  platform: string = process.platform
): Promise<string> {
  const lines = [workerPaneOpen(wid) ? `pane for ${wid} open` : `no pane for ${wid}`];
  if (paneBackend(env, platform, term) !== "iterm") return lines.join("\n");
  lines.push(await windowBoundsLine(term));
  const path = dynamicProfilePath();
  if (existsSync(path)) {
    let font = "(unreadable)";
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as {
        Profiles?: Array<{ "Normal Font"?: string }>;
      };
      font = parsed.Profiles?.[0]?.["Normal Font"] ?? "(none)";
    } catch {
      // font stays "(unreadable)"
    }
    lines.push(`profile file: ${path} (exists)`);
    lines.push(`profile font: ${font}`);
  } else {
    const parent = defaultBookmark();
    lines.push(`profile file: ${path} (missing)`);
    lines.push(`profile font (would write): ${paneFont(parent?.["Normal Font"], fontSize)}`);
  }
  return lines.join("\n");
}

/**
 * Split this iTerm tab and run `pai worker follow` in the new pane, unless
 * one already runs here (detected by TTY — iTerm overwrites session names
 * with the running command, so names cannot serve as idempotence).
 */
export async function openFollowPane(
  logDir: string,
  _config: WorkersConfig,
  term: string,
  checkOnly: boolean,
  env: NodeJS.ProcessEnv
): Promise<string> {
  void logDir;
  const backend = paneBackend(env, process.platform, term);
  if (backend === "none") return noPaneMessage();
  if (backend === "tmux") {
    if (checkOnly) return "no follow pane";
    tmuxSplit(followCommand(), env);
    return "follow pane opened";
  }
  const uid = itermUuid(term);
  if (!uid) throw new Error(NO_HOST);
  const p = await osascript(TAB_TTYS_SCRIPT, [uid]);
  const out = p.stdout.trim();
  if (out === "notfound") throw new Error("pai worker pane: resolved iTerm2 session vanished");
  if (out === "notrunning") throw new Error("pai worker pane: iTerm2 is not running");
  const tabTtys = new Set(out.split(",").map((t) => t.trim()).filter(Boolean));
  const overlap = [...tabTtys].filter((t) => followTtys().has(t));
  if (overlap.length > 0) return "follow pane already open";
  if (checkOnly) return "no follow pane";
  // one exec-able line, no shell syntax — see followCommand(); the same
  // placement policy as every other pane (chooseSplit -> WORKER_SPLIT_SCRIPT)
  const cmd = followCommand();
  // no worker id to group by: the newest PAI pane stacks first
  const choice = await chooseSplit(uid);
  const s = await osascript(WORKER_SPLIT_SCRIPT, [uid, "", cmd, "", choice?.id ?? "", choice?.dir ?? "v", "worker follow"]);
  const sout = s.stdout.trim();
  if (sout === "notfound") throw new Error("pai worker pane: resolved iTerm2 session vanished");
  if (sout === "notrunning") throw new Error("pai worker pane: iTerm2 is not running");
  // WORKER_SPLIT_SCRIPT answers "<live ids>,|<new session id>"; the follow
  // pane is not registered, so only the new id is of interest here
  if (sout.includes("|")) return "follow pane opened";
  throw new Error(`pai worker pane: osascript failed: ${(s.stderr || sout).slice(0, 200)}`);
}

// ---------------------------------------------------------------------------
// Fail-closed visibility: a headless worker runs only behind a verified pane
// ---------------------------------------------------------------------------

/**
 * The operator-only switch that lets a run go headless: this file's existence.
 * The PreToolUse Bash hook denies any command naming it, so a Claude session
 * cannot create it through Bash; only the operator's own shell can.
 */
export function headlessOverridePath(): string {
  return process.env.PAI_HEADLESS_OK_FILE ?? paiHomePath("headless-ok");
}

/**
 * Why this process may run a worker without a verified pane, null when it may
 * not. Two reasons only, both the operator's: PAI_WORKER_ALLOW_HIDDEN=1 in
 * their own shell (buildRunEnv strips it from every spawned worker, so the
 * consent ends at the process it was set for), or the override file. A worker's
 * own child worker is not a reason: it opens its own pane like any other start.
 */
export const ALLOW_HIDDEN_ENV = "PAI_WORKER_ALLOW_HIDDEN";

export function headlessAllowed(env: NodeJS.ProcessEnv = process.env, file: string = headlessOverridePath()): string | null {
  if (env[ALLOW_HIDDEN_ENV] === "1") return `${ALLOW_HIDDEN_ENV}=1 (operator override)`;
  if (existsSync(file)) return `operator override file ${file}`;
  return null;
}

/**
 * The one rule for "this process is already the pane's own child": only the direct child of the pane-exec
 * wrapper is (the wrapper's pid is in the env and equals our ppid). A grandchild inherits the variables but
 * opens its own pane; PAI_WORKER=1 or PAI_PANE_RUN=1 alone decide nothing.
 */
export function inVisiblePane(env: NodeJS.ProcessEnv = process.env, ppid: number = process.ppid): boolean {
  return Boolean(env[PANE_EXEC_ENV]) && Number(env[PANE_EXEC_PID_ENV]) === ppid;
}

// Reports where the pane sits, without raising or focusing anything: a window
// need not be frontmost, only visible (several sessions live in several windows). JSON on stdout; `fail` set when the pane is not a visible, usable
// neighbour of the host session.
export const VERIFY_PANE_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return JSON.stringify({ fail: "iTerm2 is not running" });
    var h = findSession(app, argv[0]);
    if (!h) return JSON.stringify({ fail: "host session " + argv[0] + " is gone" });
    var p = findSession(app, argv[1]);
    if (!p) return JSON.stringify({ fail: "pane session " + argv[1] + " is gone (closed right after opening)" });
    function ids(ss) { return ss.map(function (o) { return o.id(); }); }
    var where = argv[2] || "split";
    if (where !== "window" && h.w.id() !== p.w.id()) return JSON.stringify({ fail: "pane is in window " + p.w.id() + ", host in window " + h.w.id() });
    if (where === "split" && ids(h.all).indexOf(argv[1]) < 0) return JSON.stringify({ fail: "pane is not in the host's tab" });
    var tabs = p.w.tabs();
    var tabIdx = 0;
    for (var i = 0; i < tabs.length; i++) if (ids(tabs[i].sessions()).indexOf(argv[1]) >= 0) tabIdx = i + 1;
    var selected = ids(p.w.currentTab().sessions()).indexOf(argv[1]) >= 0;
    var b = p.w.bounds();
    // On screen: the frame intersects a display (NSScreen is bottom-left origin, iTerm top-left).
    ObjC.import("AppKit");
    var scr = $.NSScreen.screens, top = scr.objectAtIndex(0).frame.size.height, onScreen = false;
    for (var k = 0; k < scr.count; k++) {
        var f = scr.objectAtIndex(k).frame, fy = top - f.origin.y - f.size.height;
        if (b.x < f.origin.x + f.size.width && b.x + b.width > f.origin.x && b.y < fy + f.size.height && b.y + b.height > fy) onScreen = true;
    }
    var hidden = false;
    try { hidden = Application("System Events").processes.byName("iTerm2").visible() === false; } catch (e) {}
    return JSON.stringify({
        window: p.w.id(), bounds: [b.x, b.y, b.width, b.height], tab: tabIdx + "/" + tabs.length,
        selectedTab: selected, onScreen: onScreen, hidden: hidden, miniaturized: p.w.miniaturized(),
        rows: p.s.rows(), cols: p.s.columns(), tty: p.s.tty(), hostRows: h.s.rows(), hostCols: h.s.columns()
    });
}`;

// Host session's tab selection and size, read before anything is opened.
// JSON on stdout.
const HOST_TAB_SCRIPT = `${FIND_SESSION}
function run(argv) {
    var app = Application("iTerm2");
    if (!app.running()) return JSON.stringify({ fail: "iTerm2 is not running" });
    var h = findSession(app, argv[0]);
    if (!h) return JSON.stringify({ fail: "host session " + argv[0] + " is gone" });
    var selected = h.w.currentTab().sessions().map(function (o) { return o.id(); }).indexOf(argv[0]) >= 0;
    return JSON.stringify({ selectedTab: selected, rows: h.s.rows(), cols: h.s.columns() });
}`;

/** True unless the host session's tab is known not to be its window's selected tab. */
async function hostTabSelected(hostUid: string): Promise<boolean> {
  try {
    const p = await osascript(HOST_TAB_SCRIPT, [hostUid]);
    return (JSON.parse(p.stdout.trim()) as { selectedTab?: boolean }).selectedTab !== false;
  } catch {
    return true; // unreadable: split, and let verifyPane judge the result
  }
}

/** Where a follow pane sits: always a split of the host's tab. */
export type PanePlacement = "split";

const placements = new Map<string, PanePlacement>();

/** The placement openVerifiedPane used for a worker in this process, for the status record. */
export function panePlacement(wid: string): PanePlacement | undefined {
  return placements.get(wid);
}


/** True while a `worker follow <wid>` process runs on that tty. */
function followRunsOn(tty: string, wid: string): boolean {
  const short = tty.replace(/^\/dev\//, "");
  const table = psTableOrNull("tty=,command=");
  if (table === null) {
    // ps failed: the follow command is unknown, never a reason to refuse a start
    console.error(`PANE-UNVERIFIED: process table unreadable, \`worker follow ${wid}\` not confirmed on ${short}`);
    return true;
  }
  return table
    .split("\n")
    .some((ln) => ln.trim().startsWith(`${short} `) && new RegExp(`(?:worker follow|pane exec) ${wid}\\b`).test(ln));
}

/** True when an osascript error means the object was simply not resolvable yet:
 * -1728 ("Can't get object") right after a split is transient — the new session
 * exists but is not yet enumerable, and the same call succeeds seconds later
 * (observed 2026-10-26: two `worker run` starts died on it, the identical
 * command 10 s later opened its pane fine). */
function transientOsaError(stderr: string): boolean {
  return stderr.includes("(-1728)");
}

/**
 * Check the iTerm pane of a worker. Resolves with a line naming window, tab and size,
 * followed by a mark for each visibility shortfall (NOT SELECTED, MINIMISED, HIDDEN,
 * OFF SCREEN); rejects only when the pane does not exist or does not run the
 * worker: gone, other window or tab, or its follow command not running
 * (polled for up to ~7 s while the new session starts it). An osascript that
 * errors instead of answering JSON is retried with a short backoff while it
 * looks transient (-1728, the new session not yet resolvable); a hard error is
 * immediate.
 */
export async function verifyPane(
  hostUid: string,
  paneUid: string,
  wid: string,
  run: (script: string, args: string[]) => Promise<{ stdout: string; stderr: string }> = osascript,
  running: (tty: string, wid: string) => boolean = followRunsOn,
  tries = panePolicy().verifyTries,
  pollMs = panePolicy().verifyPollMs,
  placement: PanePlacement = "split"
): Promise<string> {
  let last = "";
  for (let i = 0; i < tries; i++) {
    const p = await run(VERIFY_PANE_SCRIPT, [hostUid, paneUid, placement]);
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(p.stdout.trim()) as Record<string, unknown>;
    } catch {
      const said = (p.stderr || p.stdout || "nothing").trim().slice(0, 200);
      // a new session is not resolvable for a moment after the split: retry a
      // transient osascript error (-1728) with a short backoff before giving up
      if (transientOsaError(p.stderr) && i < tries - 1) {
        await new Promise((res) => setTimeout(res, pollMs));
        continue;
      }
      throw new Error(`pane verification failed: osascript said ${said}`);
    }
    if (typeof r.fail === "string") throw new Error(`pane verification failed: ${r.fail}`);
    const rows = Number(r.rows);
    const cols = Number(r.cols);
    const where = `window ${r.window} [${(r.bounds as number[]).join(",")}] tab ${r.tab}, pane ${cols}x${rows}, ${r.tty}`;
    // visibility never stops a start: each shortfall is a mark on the description, logged and audited
    const marks: string[] = [];
    if (r.selectedTab !== true) marks.push("NOT SELECTED");
    if (r.miniaturized === true) marks.push("MINIMISED");
    if (r.hidden === true) marks.push("HIDDEN");
    if (r.onScreen !== true) marks.push("OFF SCREEN");
    if (running(String(r.tty), wid)) return marks.length ? `${where} ${marks.join(" ")}` : where;
    last = where;
    await new Promise((res) => setTimeout(res, pollMs));
  }
  throw new Error(`pane verification failed: \`worker follow ${wid}\` is not running in the pane (${last})`);
}


const WINDOW_STATE_SCRIPT = `function run(argv) {
    var app = Application("iTerm2");
    var ws = app.windows(), w = null;
    for (var i = 0; i < ws.length; i++) if (String(ws[i].id()) === argv[0]) w = ws[i];
    if (!w) return JSON.stringify({ fail: "window " + argv[0] + " is gone" });
    ObjC.import("AppKit");
    var scr = $.NSScreen.screens, top = scr.objectAtIndex(0).frame.size.height;
    var vf = scr.objectAtIndex(0).visibleFrame, b = w.bounds();
    return JSON.stringify({
        miniaturized: w.miniaturized(), bounds: [b.x, b.y, b.width, b.height],
        main: [vf.origin.x, top - vf.origin.y - vf.size.height, vf.size.width, vf.size.height]
    });
}`;

const WINDOW_SET_SCRIPT = `function run(argv) {
    var app = Application("iTerm2");
    var ws = app.windows(), w = null;
    for (var i = 0; i < ws.length; i++) if (String(ws[i].id()) === argv[0]) w = ws[i];
    if (!w) return JSON.stringify({ fail: "window " + argv[0] + " is gone" });
    w.miniaturized = false;
    if (argv.length > 1) w.bounds = { x: Number(argv[1]), y: Number(argv[2]), width: Number(argv[3]), height: Number(argv[4]) };
    return JSON.stringify({ ok: true });
}`;

/** Where a window [x,y,w,h] must sit to lie fully inside frame [x,y,w,h]: unchanged when it already does, else the same size moved in (shrunk to the frame when larger). */
export function boundsInside(b: number[], f: number[]): number[] {
  const w = Math.min(b[2], f[2]);
  const h = Math.min(b[3], f[3]);
  const x = Math.min(Math.max(b[0], f[0]), f[0] + f[2] - w);
  const y = Math.min(Math.max(b[1], f[1]), f[1] + f[3] - h);
  return [x, y, w, h];
}

const fixedWindows = new Set<string>();

/**
 * Bring a minimised and/or off-screen iTerm window back: un-minimise it and move it fully inside the main
 * display's visible frame (size kept when it fits). A window already fully on screen keeps its bounds.
 * Once per window per process. Returns true when the window was changed.
 */
export async function ensureWindowVisible(
  windowId: string,
  run: (script: string, args: string[]) => Promise<{ stdout: string; stderr: string }> = osascript
): Promise<boolean> {
  if (fixedWindows.has(windowId)) return false;
  fixedWindows.add(windowId);
  const st = JSON.parse((await run(WINDOW_STATE_SCRIPT, [windowId])).stdout.trim()) as {
    fail?: string; miniaturized?: boolean; bounds?: number[]; main?: number[];
  };
  if (st.fail || !st.bounds || !st.main) throw new Error(st.fail ?? "window state unreadable");
  const target = boundsInside(st.bounds, st.main);
  const moved = target.some((v, i) => v !== st.bounds![i]);
  const args = moved ? [windowId, ...target.map(String)] : [windowId];
  const res = JSON.parse((await run(WINDOW_SET_SCRIPT, args)).stdout.trim()) as { fail?: string };
  if (res.fail) throw new Error(res.fail);
  return true;
}

/** No iTerm2 or tmux reachable: the caller runs its command directly ("no terminal", not a violation). */
export class NoTerminalError extends Error {}

/**
 * The pane opened but cannot be verified: its half-created session is closed
 * and the run goes headless instead of not starting at all (observed
 * 2026-10-26: a transient osascript -1728 during verification killed a start
 * that the identical command succeeded with 10 s later). Not a violation: the
 * ledger records PANE-UNVERIFIED with this reason.
 */
export class PaneUnverifiedError extends NoTerminalError {
  constructor(message: string) {
    super(`pane unavailable, running headless: ${message}`);
  }
}

/** Test seams of openVerifiedPane: the real iTerm-touching steps. */
export interface PaneSeam {
  /** The pane's command (default: `worker follow <wid>`); the launcher passes `pane exec <wid>`. */
  command?: string;
  split?: typeof openPaneForWorker;
  verify?: typeof verifyPane;
  /** Un-minimise / move a window back on screen (default: ensureWindowVisible). */
  fixWindow?: (windowId: string) => Promise<boolean>;
  hostSelected?: (hostUid: string) => Promise<boolean>;
  daemon?: () => boolean;
  /** iTerm session of PAI's default worker window for a daemon-hosted caller (default: the operator's frontmost iTerm session). */
  defaultHost?: () => Promise<string>;
  /** AIBroker's session list, for a background job with no tab of its own. */
  brokerSessions?: () => Promise<{ id: string; active?: boolean }[]>;
  /** Is the process listing (ps) denied to this process (Seatbelt sandbox)? Default: probe `ps` for EPERM. */
  listingDenied?: () => boolean | Promise<boolean>;
}

/** True when `ps` is refused by the OS ("Operation not permitted"), as inside the worker sandbox. */
export function processListingDenied(): boolean {
  try {
    execFileSync("/bin/ps", ["-o", "pid=", "-p", String(process.pid)], { stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
    return false;
  } catch (e) {
    const x = e as { code?: string; stderr?: Buffer | string; message?: string };
    return x.code === "EPERM" || x.code === "EACCES" || /not permitted/i.test(`${x.stderr ?? ""} ${x.message ?? ""}`);
  }
}

/**
 * Open the worker's pane and prove the operator can see it. A pane that cannot
 * be verified is closed again and throws PaneUnverifiedError (a headless run,
 * not a refused start); anything else — a vanished host, iTerm not running —
 * throws as before and refuses the start. Needs a live iTerm2 host session
 * that ITERM_SESSION_ID itself names, or tmux; a stale or invented id is
 * refused, whatever the process-tree lookup would find.
 */
export async function openVerifiedPane(
  logDir: string,
  config: WorkersConfig,
  wid: string,
  term: string,
  env: NodeJS.ProcessEnv,
  ops: PaneOps = realPaneOps,
  seam: PaneSeam = {}
): Promise<string> {
  const split = seam.split ?? openPaneForWorker;
  const verify = seam.verify ?? verifyPane;
  if (env.TMUX) {
    const r = await openPaneForWorker(logDir, config, wid, term, env, seam.command);
    if (!r.message.startsWith("pane opened")) throw new PaneUnverifiedError(`pane verification failed: ${r.message}`);
    return "tmux pane";
  }
  const envUid = itermUuid(env.ITERM_SESSION_ID ?? "");
  let hostUid = itermUuid(term);
  let trustedEnv = false;
  if (envUid && !hostUid && (await (seam.listingDenied ?? processListingDenied)())) {
    // inside the Seatbelt sandbox /bin/ps is denied, so the tty lookup that yields the host is empty — that
    // says nothing about the session being gone. Trust the session ITERM_SESSION_ID names; if the pane still
    // cannot open there the run goes paneless (below), never failed.
    hostUid = envUid;
    term = env.ITERM_SESSION_ID ?? "";
    trustedEnv = true;
  }
  // A caller with a Claude session id and no iTerm host is daemon-hosted whatever the process chain shows
  // (the chain check misses it when ps is partial or the pty host is not an ancestor).
  // a background job with no tab of its own gets a new one, never a split of another session's tab (#48). With
  // AIBroker unreachable hostUid stays empty and the daemon-hosted fallback below applies: a start is not refused.
  let newTab = false;
  if (!hostUid && isJobCaller(env)) {
    const list = await (seam.brokerSessions ?? brokerSessionList)().catch(() => []);
    const base = list.find((s) => s.active) ?? list[0];
    if (base) {
      hostUid = term = base.id;
      newTab = true;
      process.stderr.write("[pai worker] pane: background job without a tab of its own; opening a new tab for it\n");
    }
  }
  const daemon = !envUid && !hostUid ? (seam.daemon ?? (() => underBackgroundDaemon()))() || !!env.CLAUDE_CODE_SESSION_ID : false;
  if (daemon) {
    // a daemon-hosted caller has no iTerm host of its own: its pane opens in the default worker window (the
    // operator's frontmost iTerm session, where L0-started workers show) instead of failing the start
    const dflt = itermUuid(await (seam.defaultHost ?? anyItermSession)().catch(() => ""));
    if (dflt) {
      hostUid = dflt;
      term = dflt;
      process.stderr.write(`[pai worker] pane: caller runs under Claude's background daemon; opening in the default worker window (iTerm session ${dflt})\n`);
    }
  }
  if (!envUid && !hostUid) {
    const cid = env.CLAUDE_CODE_SESSION_ID ?? "";
    // an iTerm listing that failed (osascript timeout under load) is not "no terminal": say what failed
    const failed = lastHostFailure.match(/session listing failed: [^;]*/)?.[0];
    const refusal = failed
      ? `iTerm did not answer, so the host session could not be found (${failed})`
      : daemon || cid
      ? `this conversation runs under Claude's background daemon; no iTerm host found for claude session ${cid || "(unknown)"} (${lastItermQueryError || "iTerm is not running or has no session"})`
      : "neither TMUX nor ITERM_SESSION_ID is set: this process does not run in a terminal pane the operator sees";
    throw new NoTerminalError(refusal);
  }
  if (envUid && envUid !== hostUid) {
    // an inherited id that died with its terminal (iTerm relaunched) while the tty lookup found the live host:
    // the pane opens in the found host; only no live host at all is refused
    if (!hostUid) throw new Error(`ITERM_SESSION_ID names ${envUid}, which is not a live iTerm2 session`);
    process.stderr.write(`[pai worker] pane: ITERM_SESSION_ID ${envUid} is not live; using the host found by tty: ${hostUid}\n`);
  }
  // Every pane is a split of the host's own tab: never a window, never another tab. A host tab that is not
  // the selected one still gets its split (the operator finds it there); only the visibility proof is skipped.
  let hostShown: boolean;
  let r: Awaited<ReturnType<typeof openPaneForWorker>>;
  try {
    hostShown = isJobCaller(env) || (await (seam.hostSelected ?? hostTabSelected)(hostUid));
    r = newTab
      ? await split(logDir, config, wid, term, env, seam.command, false, { newTab })
      : await split(logDir, config, wid, term, env, seam.command);
  } catch (e) {
    if (!trustedEnv) throw e;
    if (e instanceof PaneOpenRefusedError) throw e;
    const why = (e as Error).message?.split("\n")[0] ?? String(e);
    process.stderr.write(`[pai worker] pane: process listing denied (sandbox) and ITERM_SESSION_ID ${envUid} could not open a pane; running without a pane\n`);
    throw new PaneUnverifiedError(`host from ITERM_SESSION_ID (listing denied): ${why}`);
  }
  if (!r.session) {
    // "already open" for a new id: an earlier, timed-out attempt's pane (osascript timed out after iTerm opened it).
    // Close it and go paneless: a pane problem never refuses a start.
    await closePaneForWorker(logDir, wid, ops).catch(() => false);
    throw new PaneUnverifiedError(`pane verification failed: ${r.message}`);
  }
  if (r.viaBroker) {
    placements.set(wid, "split");
    process.stderr.write("[pai worker] pane: opened through AIBroker (iTerm not reachable from this process); not verifiable by osascript\n");
    return `opened via AIBroker (iTerm session ${r.session})`;
  }
  if (!hostShown) {
    placements.set(wid, "split");
    process.stderr.write("[pai worker] pane: split in the host tab (not the selected one)\n");
    return `host tab not selected (iTerm session ${r.session})`;
  }
  try {
    let where = await verify(hostUid, r.session, wid);
    const hidden = where.match(/\b(MINIMISED|OFF SCREEN)\b/);
    const winId = where.match(/^window (\S+) \[/)?.[1];
    if (hidden && winId) {
      try {
        if (await (seam.fixWindow ?? ((id: string) => ensureWindowVisible(id)))(winId)) {
          where = await verify(hostUid, r.session, wid);
          process.stderr.write(`[pai worker] pane: window ${winId} was ${hidden[1]}; brought back: ${where}\n`);
        }
      } catch (e) {
        process.stderr.write(`[pai worker] pane: window ${winId} is ${hidden[1]} and could not be brought back (${(e as Error).message.split("\n")[0]}); pane stays invisible\n`);
      }
    }
    placements.set(wid, "split");
    const shown = where.match(/\b(NOT SELECTED|MINIMISED|HIDDEN|OFF SCREEN)\b/g);
    if (shown) {
      appendLedger(ledgerPath(logDir), "PANE-MARK", { id: wid, session: r.session, marks: shown.join(","), where });
      process.stderr.write(`[pai worker] pane: ${shown.join(", ")} for ${wid}: ${where}\n`);
    }
    return `${where} (iTerm session ${r.session})`;
  } catch (e) {
    // the half-created pane goes, whatever verification said: the registry entry
    // openPaneForWorker just saved is what names it, and ops.closeIterm guards it
    await closePaneForWorker(logDir, wid, ops).catch(() => false);
    // a verification failure is no longer a dead start: the caller runs headless
    if (e instanceof Error && e.message.startsWith("pane verification failed:")) throw new PaneUnverifiedError(e.message);
    throw e;
  }
}

/**
 * The `pane exec` wrapper closing its own iTerm session after it wrote its exit file, so the pane goes
 * with the process even under a profile without Close Sessions On End. tmux panes end with their command.
 */
export async function closeSelfPane(env: NodeJS.ProcessEnv, ops: PaneOps = realPaneOps): Promise<boolean> {
  const uid = itermUuid(env.ITERM_SESSION_ID ?? "");
  return uid ? ops.closeIterm(uid).catch(() => false) : false;
}
