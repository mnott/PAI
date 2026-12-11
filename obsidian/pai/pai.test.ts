// @ts-nocheck
import { describe, it } from "vitest";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

// ---- load the plugin with a stub obsidian module ----
class Base { constructor(a) { this.app = a; this.contentEl = null; } }
const stub = {
  Plugin: class extends Base {}, ItemView: class extends Base { constructor(leaf) { super(); this.leaf = leaf; this.app = leaf && leaf.app; } },
  Modal: class extends Base {}, FuzzySuggestModal: class extends Base {}, PluginSettingTab: class extends Base {},
  Menu: class { static last: any; items: any[] = []; shown = false; constructor() { (stub as any).Menu.last = this; } addItem(f: any) { const it: any = { title: "", checked: false, disabled: false, setTitle(t: string) { this.title = t; return this; }, setChecked(c: boolean) { this.checked = c; return this; }, setDisabled(d: boolean) { this.disabled = d; return this; }, onClick(f: any) { this.click = f; return this; } }; f(it); this.items.push(it); return this; } showAtPosition() { this.shown = true; } },
  Setting: class {}, Notice: class { constructor(m: string) { (globalThis as any).__paiNotices?.push(m); } }, MarkdownRenderer: { render: async () => {} }, Keymap: { isModEvent: () => false },
  setIcon: () => {}, TFile: class {},
};
const M: any = Module;
const origLoad = M._load;
M._load = function (req: string, ...rest: any[]) { return req === "obsidian" ? stub : origLoad.call(this, req, ...rest); };
const here = dirname(fileURLToPath(import.meta.url));
const P: any = createRequire(import.meta.url)(join(here, "./main.js"));
M._load = origLoad;

// ---- fakes ----
function fakeVault(files: Record<string, string>) {
  const map = new Map(Object.entries(files));
  const dirs = new Set<string>();
  const renames: string[][] = [];
  const mk = (p: string) => ({ path: p, name: p.split("/").pop(), stat: { ctime: Date.UTC(2026, 0, 5, 9, 30), mtime: 1 } });
  const app = {
    vault: {
      getMarkdownFiles: () => [...map.keys()].filter((p) => p.endsWith(".md")).map(mk),
      adapter: {
        exists: async (p: string) => map.has(p) || dirs.has(p),
        read: async (p: string) => map.get(p),
        write: async (p: string, t: string) => { map.set(p, t); },
        mkdir: async (p: string) => { dirs.add(p); },
      },
    },
    fileManager: { renameFile: async (f: any, to: string) => { renames.push([f.path, to]); map.set(to, map.get(f.path)); map.delete(f.path); } },
  };
  return { app, map, dirs, renames };
}
const note = (id: string, body = "**You:** (2026-01-05 09:30)\n\nhi\n") => `---\ntype: chat\ncreated: 2026-01-05T09:30:00.000Z\nthread: ${id}\n---\n\n# T\n\n${body}`;

class FakeWS {
  static last: FakeWS; sent: any[] = []; closed = false; onopen: any; onmessage: any; onclose: any; onerror: any;
  constructor(public url: string) { FakeWS.last = this; }
  send(s: string) { this.sent.push(JSON.parse(s)); }
  close() { this.closed = true; }
}
function timers() {
  const iv: any[] = [];
  return { iv, setTimeout: () => 1, clearTimeout: () => {}, setInterval: (f: any, ms: number) => { iv.push({ f, ms, on: true }); return iv.length - 1; }, clearInterval: (h: number) => { if (iv[h]) iv[h].on = false; } };
}
const cfg = { url: "ws://x", app: "Vault", token: "t", session: "Own" };
function connected() {
  const t = timers();
  const c = new P.ChatClient({ WebSocket: FakeWS, timers: t, paneId: "p" });
  c.setConfig(cfg);
  c.connect();
  FakeWS.last.onopen();
  FakeWS.last.onmessage({ data: JSON.stringify({ v: 1, type: "ready" }) });
  return { c, t, ws: FakeWS.last };
}

class El {
  children: El[] = []; listeners: Record<string, any[]> = {}; attrs: Record<string, string> = {}; text = ""; value = ""; cls = ""; tag: string; selected = false; style: any = {};
  constructor(tag = "div", o: any = {}) { this.tag = tag; this.cls = o.cls || ""; this.text = o.text || ""; if (o.value !== undefined) this.value = o.value; Object.assign(this.attrs, o.attr || {}); }
  createDiv(o?: any) { return this.createEl("div", o); } createSpan(o?: any) { return this.createEl("span", o); }
  createEl(tag: string, o?: any) { const e = new El(tag, o); this.children.push(e); return e; }
  empty() { this.children = []; } addClass(c: string) { this.cls += " " + c; } setText(t: string) { this.text = t; }
  setAttribute(k: string, v: string) { this.attrs[k] = v; } toggleClass() {} replaceWith() {} focus() {}
  addEventListener(n: string, f: any) { (this.listeners[n] = this.listeners[n] || []).push(f); }
  fire(n: string) { for (const f of this.listeners[n] || []) f({}); }
  find(c: string): El | null { if (this.cls.split(" ").includes(c)) return this; for (const ch of this.children) { const r = ch.find(c); if (r) return r; } return null; }
}

describe("sessionOptions", () => {
  const hub = [{ id: "s2", name: "Zed" }, { id: "s1", name: "Alpha" }, { id: "s3", name: "Own" }, { id: "s4", name: "Beta" }];
  it("private mode lists all sessions, own first then by name", () => {
    const o = P.sessionOptions(hub, { mode: "private", current: "s4", own: "Own" });
    assert.deepEqual(o.map((x: any) => x.label), ["Own", "Alpha", "Beta", "Zed"]);
    assert.deepEqual(o.filter((x: any) => x.selected).map((x: any) => x.id), ["s4"]);
  });
  it("presenting mode lists all sessions too; current and own stay when offline", () => {
    const o = P.sessionOptions(hub, { mode: "presenting", current: "s1", own: "Own" });
    assert.deepEqual(o.map((x: any) => x.label), ["Own", "Alpha", "Beta", "Zed"]);
    const o1 = P.sessionOptions(hub, { mode: "presenting", current: "Beta", own: "Gone" });
    assert.deepEqual(o1.map((x: any) => x.label), ["Gone (offline)", "Alpha", "Beta", "Own", "Zed"]);
    const o2 = P.sessionOptions([], { mode: "presenting", current: "Ghost", own: "Own" });
    assert.deepEqual(o2.map((x: any) => x.label), ["Own (offline)", "Ghost (offline)"]);
    assert.equal(o2.find((x: any) => x.selected).id, "Ghost");
  });
  it("no current selects own", () => {
    const o = P.sessionOptions(hub, { mode: "private", own: "Own" });
    assert.equal(o.find((x: any) => x.selected).label, "Own");
  });
});

describe("thread-session binding", () => {
  it("default session on creation and when missing; survives toData/fromData", () => {
    const st = new P.ThreadStore(null, null, "Own");
    assert.equal(st.active().session, "Own");
    st.setSession("Other");
    const st2 = P.ThreadStore.fromData(JSON.parse(JSON.stringify(st.toData())), "Own");
    assert.equal(st2.active().session, "Other");
    const old = P.ThreadStore.fromData({ threads: [{ id: "a", title: "A", messages: [] }] }, "Own");
    assert.equal(old.active().session, "Own");
    const n = st.newThread();
    st.add({ ...P.ThreadStore.blank("z", "Z"), session: "" });
    assert.equal(st.active().session, "Own");
    assert.ok(n);
  });
  it("outgoing frame carries the thread session; text is unchanged", () => {
    const { c, ws } = connected();
    const st = new P.ThreadStore(null, null, "Own");
    st.setSession("Other");
    const th = st.active();
    const id = c.send(st.outgoing(th, "hello", "private"), st.context(th), th.session);
    const f = ws.sent.find((x: any) => x.type === "message");
    assert.equal(f.id, id);
    assert.equal(f.session, "Other");
    assert.equal(f.text, "(private) [Chat: Chat] hello");
    c.send("x");
    assert.equal(ws.sent.filter((x: any) => x.type === "message")[1].session, "Own");
  });
  it("setDefaultSession backfills threads without one", () => {
    const st = P.ThreadStore.fromData({ threads: [{ id: "a", title: "A", messages: [] }] });
    assert.equal(st.active().session, "");
    st.setDefaultSession("Own");
    assert.equal(st.active().session, "Own");
  });
});

describe("reply routing", () => {
  const mkStore = () => {
    const st = new P.ThreadStore([{ ...P.ThreadStore.blank("a", "Alpha", false, "S1"), messages: [] }, { ...P.ThreadStore.blank("b", "Beta", false, "S2"), messages: [] }], "a", "S1");
    return st;
  };
  it("routes by [Chat: title] tag and strips it", () => {
    const st = mkStore();
    const f = { type: "reply", text: "[Chat: Beta] answer" };
    const th = st.route(f);
    assert.equal(th.id, "b");
    assert.equal(th.messages[0].text, "answer");
  });
  it("progress frame sets progress, adds no message", () => {
    const st = mkStore();
    const th = st.route({ type: "reply", text: "[Chat: Beta] ⏳ [1/3] working" });
    assert.equal(th.id, "b");
    assert.equal(th.messages.length, 0);
    assert.equal(st.progressOf(th).cur.n, 1);
  });
  it("falls back to the unique thread bound to frame.session, else active", () => {
    const st = mkStore();
    assert.equal(st.route({ type: "reply", text: "x", session: "s2" }).id, "b");
    st.threads[0].session = "S2";
    assert.equal(st.route({ type: "reply", text: "y", session: "S2" }).id, "a"); // ambiguous -> active
  });
  it("inReplyTo owner beats the session fallback; tag title beats both", () => {
    const st = mkStore();
    st.threads[0].messages.push({ id: "m1", role: "me", text: "q", ts: 1, status: "sent" });
    assert.equal(st.route({ type: "reply", text: "x", inReplyTo: "m1", session: "S2" }).id, "a");
    assert.equal(st.route({ type: "reply", text: "[Chat: Alpha] x", session: "S2" }).id, "a");
  });
});

describe("chatFilePath", () => {
  const ts = new Date(2026, 2, 7, 14, 5).getTime();
  it("presenting goes to Chat/, private to Chat/Private/, custom folder honoured", () => {
    assert.equal(P.chatFilePath(ts, "Plan: x", "presenting"), "Chat/2026/03/2026-03-07 14.05 Plan x.md");
    assert.equal(P.chatFilePath(ts, "T", undefined), "Chat/2026/03/2026-03-07 14.05 T.md");
    assert.equal(P.chatFilePath(ts, "T", "private"), "Chat/Private/2026/03/2026-03-07 14.05 T.md");
    assert.equal(P.chatFilePath(ts, "T", "private", "Priv/"), "Priv/2026/03/2026-03-07 14.05 T.md");
  });
  it("save mode follows the last user message; modeMovedPath keeps the sub-path", () => {
    const th = { messages: [{ role: "me", mode: "private" }, { role: "session" }, { role: "me", mode: "presenting" }] };
    assert.equal(P.threadMode(th, "private"), "presenting");
    assert.equal(P.threadMode({ messages: [] }, "private"), "private");
    assert.equal(P.modeMovedPath("Chat/2026/03/a.md", "private"), "Chat/Private/2026/03/a.md");
    assert.equal(P.modeMovedPath("Chat/Private/2026/03/a.md", "presenting"), "Chat/2026/03/a.md");
    assert.equal(P.modeMovedPath("Chat/2026/03/a.md", "presenting"), "Chat/2026/03/a.md");
    assert.equal(P.modeMovedPath("Elsewhere/a.md", "private"), "Elsewhere/a.md");
  });
});

describe("migrateLegacyChat", () => {
  it("moves _chat/** to Chat/** keeping sub-path, via renameFile", async () => {
    const v = fakeVault({ "_chat/2026/01/2026-01-05 09.30 A.md": note("a"), "_chat/2025/12/b.md": note("b"), "Other/x.md": "x" });
    assert.equal(await P.migrateLegacyChat(v.app), 2);
    assert.ok(v.map.has("Chat/2026/01/2026-01-05 09.30 A.md"));
    assert.ok(v.map.has("Chat/2025/12/b.md"));
    assert.ok(v.map.has("Other/x.md"));
    assert.equal(v.renames.length, 2);
    assert.ok(v.dirs.has("Chat/2026/01"));
  });
  it("never overwrites: existing target gets a (2) suffix", async () => {
    const v = fakeVault({ "_chat/2026/01/a.md": note("new"), "Chat/2026/01/a.md": note("old") });
    await P.migrateLegacyChat(v.app);
    assert.equal(v.map.get("Chat/2026/01/a.md"), note("old"));
    assert.equal(v.map.get("Chat/2026/01/a (2).md"), note("new"));
  });
  it("is idempotent", async () => {
    const v = fakeVault({ "_chat/2026/01/a.md": note("a") });
    assert.equal(await P.migrateLegacyChat(v.app), 1);
    assert.equal(await P.migrateLegacyChat(v.app), 0);
    assert.equal(await P.migrateChatNotes(v.app), 0);
  });
  it("private-marked notes go to Chat/Private/", async () => {
    const v = fakeVault({
      "_chat/2026/01/p.md": note("p", "**You:** (2026-01-05 09:30) [private]\n\nsecret\n"),
      "_chat/2026/01/q.md": note("q", "**You:** (2026-01-05 09:30) [presenting]\n\nok\n"),
    });
    await P.migrateLegacyChat(v.app);
    assert.ok(v.map.has("Chat/Private/2026/01/p.md"));
    assert.ok(v.map.has("Chat/2026/01/q.md"));
    assert.ok(v.map.has("Chat/Private/2026/01/p.md") && !v.map.has("Chat/2026/01/p.md"));
  });
  it("flat files go into the year/month tree", async () => {
    const v = fakeVault({ "_chat/2026-01-05 Topic.md": note("f") });
    assert.equal(await P.migrateLegacyChat(v.app), 1);
    assert.deepEqual([...v.map.keys()], [P.chatFilePath(Date.UTC(2026, 0, 5, 9, 30), "Topic")]);
    const v2 = fakeVault({ "Chat/2026-01-05 Flat.md": note("g") });
    assert.equal(await P.migrateChatNotes(v2.app), 1);
    assert.deepEqual([...v2.map.keys()], [P.chatFilePath(Date.UTC(2026, 0, 5, 9, 30), "Flat")]);
  });
  it("relinkThreads follows moved notes by thread id", async () => {
    const v = fakeVault({ "_chat/2026/01/a.md": note("t1") });
    const st = P.ThreadStore.fromData({ threads: [{ id: "t1", title: "T", file: "_chat/2026/01/a.md", messages: [] }] });
    await P.migrateLegacyChat(v.app);
    assert.equal(await P.relinkThreads(st, v.app.vault), true);
    assert.equal(st.threads[0].file, "Chat/2026/01/a.md");
  });
});

describe("importRolodexState", () => {
  const data = {
    threads: [{ id: "t1", title: "Plan", created: 1, file: "_chat/2026/01/x.md", messages: [{ id: "m1", role: "me", text: "hi", ts: 5, status: "sent" }] }],
    activeId: "t1", inputHistory: ["a", 3, "b"], paneId: "old", autoSaveChats: false, chatMode: "private", autoLinkNames: true, networkTerm: "ignored",
  };
  it("converts threads (session set, _chat file kept), history and settings", () => {
    const r = P.importRolodexState(JSON.stringify(data), "Own");
    assert.equal(r.threads.length, 1);
    assert.equal(r.threads[0].session, "Own");
    assert.equal(r.threads[0].file, "_chat/2026/01/x.md");
    assert.equal(r.activeId, "t1");
    assert.deepEqual(r.history, ["a", "b"]);
    assert.deepEqual(r.settings, { autoSaveChats: false, chatMode: "private", autoLinkNames: true });
  });
  it("legacy single chat becomes a thread; garbage gives empty result", () => {
    const r = P.importRolodexState({ chat: { days: { d: [{ role: "me", text: "x", ts: 1, id: "m" }] } } });
    assert.equal(r.threads.length, 1);
    assert.deepEqual(P.importRolodexState("not json").threads, []);
    assert.deepEqual(P.importRolodexState({}).threads, []);
  });
});

describe("ChatClient sessions", () => {
  it("subscribe frame after hello on connect and on session switch", () => {
    const t = timers();
    const c = new P.ChatClient({ WebSocket: FakeWS, timers: t, paneId: "p" });
    c.setConfig(cfg);
    const pl: any = Object.create(P.prototype);
    pl.chat = c; pl.saveData = async () => {}; pl.refreshViews = () => {}; pl.settings = {}; pl.history = { items: [] };
    pl.store = new P.ThreadStore([{ id: "a", title: "A", created: 1, session: "S1", messages: [] }, { id: "b", title: "B", created: 2, session: "S1", messages: [] }], "a", "S1");
    pl.syncSubscription();
    c.connect(); const ws = FakeWS.last; ws.onopen();
    ws.onmessage({ data: JSON.stringify({ v: 1, type: "ready" }) });
    const subs = () => ws.sent.filter((x: any) => x.type === "subscribe");
    assert.equal(ws.sent[0].type, "hello");
    assert.ok(ws.sent.findIndex((x: any) => x.type === "subscribe") > 0);
    assert.deepEqual(subs(), [{ v: 1, type: "subscribe", sessions: ["S1"], active: "S1", chats: [{ title: "A", session: "S1" }, { title: "B", session: "S1" }] }]);
    pl.setThreadSession("S2");
    assert.deepEqual(subs()[1], { v: 1, type: "subscribe", sessions: ["S2", "S1"], active: "S2", chats: [{ title: "A", session: "S2" }, { title: "B", session: "S1" }] });
    pl.renameChat("Z");
    assert.deepEqual(subs()[2].chats, [{ title: "Z", session: "S2" }, { title: "B", session: "S1" }]);
    pl.persist();
    assert.equal(subs().length, 3);
  });

  it("requests sessions after ready and every 30 s, stops on disconnect", () => {
    const { c, t, ws } = connected();
    assert.deepEqual(ws.sent.filter((x: any) => x.type === "sessions"), [{ v: 1, type: "sessions" }]);
    const timer = t.iv.find((i: any) => i.ms === 30000);
    assert.ok(timer);
    timer.f();
    assert.equal(ws.sent.filter((x: any) => x.type === "sessions").length, 2);
    c.requestSessions();
    assert.equal(ws.sent.filter((x: any) => x.type === "sessions").length, 3);
    c.disconnect();
    assert.equal(timer.on, false);
  });
  it("stores the sessions frame and does not forward it; unknown frames still forwarded", () => {
    const { c, ws } = connected();
    const seen: any[] = [], lists: any[] = [];
    c.onFrame = (f: any) => seen.push(f);
    c.onSessions = (l: any) => lists.push(l);
    ws.onmessage({ data: JSON.stringify({ v: 1, type: "sessions", sessions: [{ id: "s1", name: "A", kind: "claude" }, { id: "s2" }, null] }) });
    assert.deepEqual(c.sessions, [{ id: "s1", name: "A", kind: "claude" }, { id: "s2", name: "s2" }]);
    assert.equal(lists.length, 1);
    assert.equal(seen.length, 0);
    ws.onmessage({ data: JSON.stringify({ v: 1, type: "reply", text: "x" }) });
    assert.equal(seen.length, 1);
  });
  it("no sessions request when not connected", () => {
    const c = new P.ChatClient({ WebSocket: FakeWS, timers: timers() });
    assert.equal(c.requestSessions(), false);
  });
});

describe("ChatView header", () => {
  function plugin(mode = "presenting") {
    const calls: any[] = [];
    const store = new P.ThreadStore(null, null, "Own");
    const chat = new P.ChatClient({ WebSocket: FakeWS, timers: timers() });
    chat.setConfig(cfg);
    chat.sessions = [{ id: "s1", name: "Own" }, { id: "s2", name: "Other" }];
    return {
      calls, store, chat, settings: { chatMode: mode, autoSaveChats: true }, history: new P.InputHistory(),
      get model() { return store.model(); }, notePath: () => "", configPath: () => "p",
      sessionPickerOptions() { const th = store.active(); return P.sessionOptions(chat.sessions, { mode: this.settings.chatMode, current: th.session, own: "Own" }); },
      setThreadSession(id: string) { calls.push(id); store.setSession(id); }, persist() {},
      sessionMenuRows() { const th = store.active(); return P.sessionMenuItems(chat.sessions, { mode: this.settings.chatMode, current: th.session, own: "Own" }); },
    };
  }
  async function open(pl: any) {
    const v = new P.ChatView({ app: { workspace: {} } }, pl);
    v.contentEl = new El();
    v.app = { workspace: {} };
    await v.onOpen();
    return v;
  }
  it("renders a session chip button with the current session name and chevron", async () => {
    const v = await open(plugin("presenting"));
    const head = v.contentEl.find("pai-chat-head");
    const chip = head.find("pai-chat-session");
    assert.equal(chip.tag, "button");
    assert.equal(chip.attrs.title, "Switch session");
    assert.equal(chip.find("pai-session-name").text, "Own");
    assert.ok(chip.find("pai-session-chevron").text.includes("\u25BE"));
    assert.ok(head.find("pai-mode-chip"));
    assert.equal(v.getViewType(), "pai");
    assert.equal(v.getDisplayText(), "PAI");
  });
  it("camera button sends screen frame; reply renders image or text, ephemeral", async () => {
    const pl: any = plugin("presenting");
    pl.requestScreen = () => P.prototype.requestScreen.call(pl);
    pl.refreshViews = () => {};
    pl.chat.connect(); const ws = FakeWS.last; ws.onopen();
    ws.onmessage({ data: JSON.stringify({ v: 1, type: "ready" }) });
    const v = await open(pl);
    const cam = v.contentEl.find("pai-chat-screen");
    assert.equal(cam.attrs.title, "Show session screen");
    assert.equal(cam.attrs["aria-label"], "Show session screen");
    cam.fire("click");
    const sess = pl.store.active().session;
    assert.deepEqual(ws.sent.filter((x: any) => x.type === "screen"), [{ v: 1, type: "screen", session: sess }]);
    const before = JSON.stringify(pl.store.toData());
    await P.prototype.onFrame.call(pl, { v: 1, type: "screen", session: sess, text: "t1", image: "QUJD" });
    await P.prototype.onFrame.call(pl, { v: 1, type: "screen", session: sess, text: "plain text" });
    assert.equal(JSON.stringify(pl.store.toData()), before);
    v.render();
    const blocks = v.list.children.filter((c: any) => c.tag === "details");
    assert.equal(blocks.length, 2);
    assert.match(blocks[0].children[0].text, /^Screen of .+ \u00B7 \d\d:\d\d$/);
    assert.equal(blocks[0].children[1].tag, "img");
    assert.equal(blocks[0].children[1].attrs.src, "data:image/png;base64,QUJD");
    assert.equal(blocks[1].children[1].tag, "pre");
    assert.equal(blocks[1].children[1].text, "plain text");
  });
  it("menu: presenting and private both list all sessions, check current, no hint", async () => {
    const v = await open(plugin("presenting"));
    let m = v.openSessionMenu();
    assert.deepEqual(m.items.map((i: any) => i.title), ["Own", "Other"]);
    assert.ok(m.items[0].checked);
    assert.ok(m.shown);
    const v2 = await open(plugin("private"));
    m = v2.openSessionMenu();
    assert.deepEqual(m.items.map((i: any) => i.title), ["Own", "Other"]);
    assert.deepEqual(m.items.map((i: any) => i.checked), [true, false]);
  });
  it("menu: status dot only when the hub frame has state", async () => {
    const pl = plugin("private");
    pl.chat.sessions = [{ id: "s1", name: "Own", state: "busy" }, { id: "s2", name: "Other", state: "idle" }, { id: "s3", name: "Z" }];
    const m = (await open(pl)).openSessionMenu();
    assert.deepEqual(m.items.map((i: any) => i.title), ["\u25CF Own", "\u25CB Other", "Z"]);
  });
  it("picking an item switches the thread session and updates the chip; chip click opens menu and asks hub", async () => {
    const pl = plugin("private");
    const v = await open(pl);
    let asked = 0;
    pl.chat.requestSessions = () => { asked++; return true; };
    v.sessionChip.fire("click");
    assert.equal(asked, 1);
    const m = (stub as any).Menu.last;
    m.items[1].click();
    assert.deepEqual(pl.calls, ["s2"]);
    assert.equal(pl.store.active().session, "s2");
    assert.equal(v.sessionChip.find("pai-session-name").text, "Other");
  });
  it("chat client keeps state from the sessions frame", () => {
    const { c, ws } = connected();
    ws.onmessage({ data: JSON.stringify({ v: 1, type: "sessions", sessions: [{ id: "a", name: "A", state: "busy" }, { id: "b" }] }) });
    assert.deepEqual(c.sessions, [{ id: "a", name: "A", state: "busy" }, { id: "b", name: "b" }]);
  });
});

describe("plugin wiring", () => {
  it("static exports, ids and settings defaults", () => {
    assert.equal(P.VIEW_TYPE, "pai");
    assert.equal(P.CHAT_DIR, "Chat");
    assert.equal(P.DEFAULT_SETTINGS.privateFolder, "Chat/Private");
    for (const k of ["ThreadStore", "ChatClient", "ChatModel", "migrateChatNotes", "migrateLegacyChat", "chatFilePath", "sessionOptions", "importRolodexState"]) assert.ok(P[k], k);
  });
  it("saveThread moves the note when the mode flips (renameFile, links kept)", async () => {
    const v = fakeVault({ "Chat/2026/01/2026-01-05 09.30 T.md": note("t1") });
    const pl: any = Object.create(P.prototype);
    pl.app = { ...v.app, vault: { ...v.app.vault, getAbstractFileByPath: (p: string) => ({ path: p }) } };
    pl.settings = { ...P.DEFAULT_SETTINGS, chatMode: "private" };
    pl.persist = () => {}; pl.refreshViews = () => {};
    pl.chat = new P.ChatClient({}); pl.chat.setConfig(cfg);
    const th = { id: "t1", title: "T", created: Date.UTC(2026, 0, 5, 9, 30), session: "Own", file: "Chat/2026/01/2026-01-05 09.30 T.md", messages: [{ id: "m", role: "me", text: "q", ts: 1, mode: "private", status: "sent" }] };
    pl.store = new P.ThreadStore([th], "t1", "Own");
    await pl.saveThread(th, true);
    assert.equal(th.file, "Chat/Private/2026/01/2026-01-05 09.30 T.md");
    assert.deepEqual(v.renames, [["Chat/2026/01/2026-01-05 09.30 T.md", th.file]]);
    assert.ok(v.map.get(th.file).includes("session: Own"));
  });
});

describe("pai-chat import on first load", () => {
  const oldData = JSON.stringify({ chatMode: "private", paneId: "obsidian-old", threads: [{ id: "t9", title: "Old", created: 1, session: "Own", messages: [] }], activeId: "t9" });
  const oldCfg = JSON.stringify(cfg);
  async function load(files: Record<string, string>, own: any = {}) {
    const v = fakeVault(files);
    const notices: string[] = []; (globalThis as any).__paiNotices = notices;
    const pl: any = Object.create(P.prototype);
    pl.app = { ...v.app, vault: { ...v.app.vault, configDir: ".obsidian", on: () => ({}) }, workspace: { on: () => ({}), getLeavesOfType: () => [] } };
    pl.manifest = { dir: ".obsidian/plugins/pai" };
    let saved: any = null;
    pl.loadData = async () => own;
    pl.saveData = async (d: any) => { saved = d; };
    for (const m of ["registerView", "addRibbonIcon", "addCommand", "addSettingTab", "registerEvent", "registerHoverLinkSource"]) pl[m] = () => {};
    pl.runMigration = async () => 0;
    pl.chat = null;
    const origConnect = P.ChatClient.prototype.connect;
    P.ChatClient.prototype.connect = () => {};
    try { await pl.onload(); } finally { P.ChatClient.prototype.connect = origConnect; }
    return { pl, v, saved: () => saved, notices };
  }
  it("imports data.json and aibroker.json of pai-chat once and tells the user it can be removed", async () => {
    const r = await load({ ".obsidian/plugins/pai-chat/data.json": oldData, ".obsidian/plugins/pai-chat/aibroker.json": oldCfg });
    assert.equal(r.pl.settings.chatMode, "private");
    assert.equal(r.pl.store.active().id, "t9");
    assert.notEqual(r.pl.paneId, "obsidian-old");
    assert.equal(r.saved().importedFrom, "pai-chat");
    assert.equal(r.v.map.get(".obsidian/plugins/pai/aibroker.json"), oldCfg);
    assert.ok(r.notices.some((n) => n.includes("pai-chat") && n.includes("removed")));
    assert.ok(r.v.map.has(".obsidian/plugins/pai-chat/data.json"), "old files stay");
  });
  it("is idempotent: own state with importedFrom is not overwritten and no notice", async () => {
    const own = { importedFrom: "pai-chat", chatMode: "presenting", threads: [{ id: "mine", title: "Mine", created: 1, session: "Own", messages: [] }], activeId: "mine" };
    const r = await load({ ".obsidian/plugins/pai-chat/data.json": oldData, ".obsidian/plugins/pai/aibroker.json": oldCfg }, own);
    assert.equal(r.pl.settings.chatMode, "presenting");
    assert.equal(r.pl.store.active().id, "mine");
    assert.equal(r.notices.length, 0);
  });
  it("without pai-chat it still imports from rolodex-views", async () => {
    const r = await load({ ".obsidian/plugins/rolodex-views/data.json": oldData });
    assert.equal(r.saved().importedFrom, "rolodex-views");
    assert.equal(r.pl.store.active().id, "t9");
  });
});

describe("chat css layout", () => {
  const css = readFileSync(join(here, "styles.css"), "utf8");
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
  it("session reply bubble is full width, never shrunk", () => {
    const hit = rules.filter((r) => /\.pai-chat-bubble\.pai-chat-session/.test(r.sel));
    assert.ok(hit.some((r) => /width:\s*100%/.test(r.body) && /display:\s*block/.test(r.body)));
    for (const r of hit) for (const m of r.body.matchAll(/max-width:\s*(\d+)(%|em|px)/g)) assert.ok(m[2] === "%" && +m[1] >= 60, r.sel + " " + m[0]);
    assert.ok(!hit.some((r) => /inline-block|fit-content/.test(r.body)));
  });
  it("header select width rule does not match the reply bubble", () => {
    for (const r of rules) if (/9em/.test(r.body)) assert.ok(!/^\.pai-chat-session\b/.test(r.sel), r.sel);
  });
  it("body block, user bubble right-aligned with max width", () => {
    assert.ok(rules.some((r) => r.sel === ".pai-chat-body" && /display:\s*block/.test(r.body)));
    assert.ok(rules.some((r) => /pai-chat-me/.test(r.sel) && /align-self:\s*flex-end/.test(r.body)));
    assert.ok(rules.some((r) => /pai-chat-me/.test(r.sel) && /max-width:\s*88%/.test(r.body)));
  });
});

describe("chat text is selectable and copyable", () => {
  const css = readFileSync(join(here, "styles.css"), "utf8").replace(/\/\*[^]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
  const sel = (s: string) => rules.some((r) => r.sel.split(",").map((x) => x.trim()).includes(s) && /(?<!-webkit-)user-select:\s*text/.test(r.body) && /-webkit-user-select:\s*text/.test(r.body) && /cursor:\s*text/.test(r.body));
  it("messages container and message body have user-select: text", () => {
    assert.ok(sel(".pai-chat-list"));
    assert.ok(sel(".pai-chat-body"));
    assert.ok(!rules.some((r) => /pai-chat-foot|pai-chat-head|pai-mode-chip|pai-session/.test(r.sel) && /user-select:\s*text/.test(r.body)));
  });
  it("mode chip is a bordered, filled chip in both modes", () => {
    const css = readFileSync(join(here, "styles.css"), "utf8");
    for (const sel of [".pai-mode-chip", ".pai-mode-chip.pai-mode-presenting"]) {
      const m = css.match(new RegExp("^" + sel.replace(/\./g, "\\.") + " \\{([^}]*)\\}", "m"));
      assert.ok(m, sel);
      assert.match(m![1], /border:/); assert.match(m![1], /background:/);
    }
    assert.equal(P.modeChipState("presenting").text, "Live");
    assert.equal(P.modeChipState("private").text, "Private");
    assert.match(P.modeChipState("private").title, /Click to switch/);
  });
  it("hello frame carries the vault name, config name wins", () => {
    const c = new P.ChatClient({ paneId: "p" }); c.vaultName = "MyVault"; c.setConfig(cfg);
    assert.equal(c.helloFrame().name, "MyVault");
    c.setConfig({ ...cfg, name: "Own" }); assert.equal(c.helloFrame().name, "Own");
  });
  it("copyMessage writes the message text to the clipboard", async () => {
    let written: any = null;
    Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (t: string) => { written = t; } } }, configurable: true, writable: true });
    assert.equal(await P.copyMessage({ text: "**md** source" }), true);
    assert.equal(written, "**md** source");
  });
  it("context menu has Copy message that copies", async () => {
    let written: any = null;
    Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (t: string) => { written = t; } } }, configurable: true, writable: true });
    P.messageMenu({ text: "hello" });
    const it0 = (stub as any).Menu.last.items[0];
    assert.equal(it0.title, "Copy message");
    it0.click(); await Promise.resolve();
    assert.equal(written, "hello");
  });
});

describe("images", () => {
  const BASE = "/vault";
  function imgVault() {
    const v = fakeVault({});
    const bin = new Map<string, any>();
    Object.assign(v.app.vault.adapter, {
      writeBinary: async (p: string, b: any) => { bin.set(p, b); v.map.set(p, "bin"); },
      getBasePath: () => BASE,
      getResourcePath: (p: string) => "app://" + p,
    });
    return { ...v, bin };
  }
  const png = (type = "image/png") => ({ type, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
  function view(mode: string, app: any) {
    const store = new P.ThreadStore(null, null, "Own");
    const pl: any = { app, store, settings: { chatMode: mode, privateFolder: "Chat/Private" } };
    pl.attachImages = (files: any[], now?: number) => P.prototype.attachImages.call(pl, files, now);
    const v: any = Object.create(P.ChatView.prototype);
    v.plugin = pl; v.ta = new El("textarea");
    return { v, pl };
  }
  it("paste writes Chat/attachments and appends the tag", async () => {
    const { app, bin } = imgVault();
    const { v } = view("presenting", app);
    let prevented = false;
    const tags = await v.onImages({ preventDefault: () => { prevented = true; } }, { files: [png()] });
    assert.ok(prevented);
    assert.equal(tags.length, 1);
    const [p] = [...bin.keys()];
    assert.match(p, /^Chat\/attachments\/\d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.png$/);
    assert.equal(v.ta.value, `[image: ${BASE}/${p}]`);
  });
  it("private mode writes under the private folder", async () => {
    const { app, bin } = imgVault();
    const { v } = view("private", app);
    await v.onImages({ preventDefault() {} }, { files: [png("image/jpeg")] });
    assert.match([...bin.keys()][0], /^Chat\/Private\/attachments\/.+\.jpg$/);
  });
  it("never overwrites an existing name", async () => {
    const { app, bin } = imgVault();
    const now = Date.UTC(2026, 0, 5, 9, 30);
    const a = await P.saveImage(app, new ArrayBuffer(1), "png", "presenting", "", now);
    const b = await P.saveImage(app, new ArrayBuffer(1), "png", "presenting", "", now);
    assert.notEqual(a.rel, b.rel);
    assert.match(b.rel, /-2\.png$/);
    assert.equal(bin.size, 2);
  });
  it("non-image files are ignored without preventDefault", async () => {
    const { app, bin } = imgVault();
    const { v } = view("presenting", app);
    let prevented = false;
    const r = await v.onImages({ preventDefault: () => { prevented = true; } }, { files: [png("text/plain")] });
    assert.deepEqual(r, []);
    assert.ok(!prevented);
    assert.equal(bin.size, 0);
    assert.equal(v.ta.value, "");
  });
  it("splitImageTags strips tags and gives vault-relative paths", () => {
    const { app } = imgVault();
    const r = P.splitImageTags(`hi\n[image: ${BASE}/Chat/attachments/a b.png]`, app);
    assert.equal(r.text, "hi");
    assert.deepEqual(r.rels, ["Chat/attachments/a b.png"]);
  });
  it("reply frame with images is saved, routed and rendered as img", async () => {
    const { app, bin } = imgVault();
    const store = new P.ThreadStore(null, null, "Own");
    const pl: any = { app, store, settings: { chatMode: "presenting", privateFolder: "Chat/Private", autoSaveChats: false }, persist() {}, refreshViews() {}, progressTimer: 0 };
    const f: any = { type: "reply", text: "look", images: [{ name: "x", mime: "image/png", data: Buffer.from([9, 8, 7]).toString("base64") }, { mime: "image/bmp", data: "AA==" }] };
    await P.prototype.onFrame.call(pl, f);
    assert.equal(f.images, undefined);
    assert.equal(bin.size, 1);
    const msg = store.model().messages.find((m: any) => m.role === "session");
    assert.equal(msg.images.length, 1);
    const el = new El();
    P.renderImages(el, msg.images, app);
    const img = el.find("pai-chat-images").children[0];
    assert.equal(img.tag, "img");
    assert.equal(img.attrs.src, "app://" + msg.images[0]);
  });
  it("applied reply to a non-active open thread brings it into view and renders", async () => {
    const store = new P.ThreadStore([{ id: "a", title: "A", created: 1, session: "S1", messages: [] }, { id: "b", title: "B", created: 2, session: "S2", messages: [{ id: "m", role: "me", text: "q", ts: 1, status: "sent" }] }], "a", "S1");
    let n = -1;
    const pl: any = { store, settings: { autoSaveChats: false }, persist() {}, refreshViews() { n = store.model().messages.length; }, progressTimer: 0 };
    await P.prototype.onFrame.call(pl, { type: "reply", text: "[Chat: B] answer" });
    assert.equal(store.activeId, "b");
    assert.equal(n, 2);
  });
  it("user message with image tag renders thumbnail and stripped text", () => {
    const { app } = imgVault();
    const { rels, text } = P.splitImageTags(`see\n[image: ${BASE}/Chat/attachments/q.png]`, app);
    const el = new El();
    P.renderImages(el, rels, app);
    assert.equal(text, "see");
    assert.equal(el.find("pai-chat-img").tag, "img");
  });
  it("commands have bare names; removed commands are gone", () => {
    const src = readFileSync(join(here, "main.js"), "utf8");
    const names = [...src.matchAll(/addCommand\(\{[^}]*?name: "([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(names.sort(), ["close chat", "continue in chat pane", "new chat", "open chat", "switch session"]);
    for (const id of ["save-chat", "open-saved-chat", "insert-chat-prompt", "migrate-chat"]) assert.ok(!src.includes(`id: "${id}"`));
  });
});
