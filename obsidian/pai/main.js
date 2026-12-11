"use strict";
// PAI plugin: chat with PAI sessions through the AIBroker app channel. Plain JS, no build step.
// Ported from the chat part of rolodex-views; adds a hub session picker, thread-session binding and a Chat/ folder.
const obsidian = require("obsidian");
const { Plugin, FuzzySuggestModal, Notice, Modal, PluginSettingTab, Setting, ItemView, MarkdownRenderer, Keymap, Menu } = obsidian;

const VIEW_TYPE = "pai";
const PLUGIN_ID = "pai";
const PAICHAT_ID = "pai-chat";
const OLD_PLUGIN_ID = "rolodex-views";
const CONFIG_FILE = "aibroker.json";
const CHAT_DIR = "Chat";
const PRIVATE_DIR = "Chat/Private";
const LEGACY_DIR = "_chat";
const PROMPTS_PATH = "_sources/chat-prompts.md";
const DEFAULT_SETTINGS = { autoSaveChats: true, chatMode: "presenting", privateFolder: PRIVATE_DIR };
const MAX_HISTORY = 200;
const HISTORY_MAX = 100;
const PING_MS = 25000;
const SESSIONS_MS = 30000;
const BACKOFF_MIN = 1000;
const BACKOFF_MAX = 30000;

// ---- connection config (aibroker.json) ----
// {url, app, token, session}; session = this vault's own/default session. Returns {config} or {error}
function parseConfig(text) {
  let j;
  try { j = JSON.parse(String(text)); } catch (e) { return { error: "invalid JSON: " + e.message }; }
  if (!j || typeof j !== "object") return { error: "not an object" };
  for (const k of ["url", "app", "token", "session"]) {
    if (typeof j[k] !== "string" || !j[k].trim()) return { error: `missing "${k}"` };
  }
  if (!/^wss?:\/\//.test(j.url)) return { error: '"url" must start with ws:// or wss://' };
  return { config: { url: j.url.trim(), app: j.app.trim(), token: j.token, session: j.session.trim() } };
}

// settings tab save: overlay url/app/session (and token when non-empty) on the existing file, keep unknown keys
function mergeConfig(existingText, fields) {
  let obj = {};
  try { const j = JSON.parse(String(existingText)); if (j && typeof j === "object" && !Array.isArray(j)) obj = j; } catch (e) { obj = {}; }
  const f = fields || {};
  for (const k of ["url", "app", "session"]) obj[k] = String(f[k] == null ? "" : f[k]).trim();
  if (typeof f.token === "string" && f.token.trim()) obj.token = f.token.trim();
  const r = parseConfig(JSON.stringify(obj));
  if (r.error) return { error: r.error };
  return { config: r.config, text: JSON.stringify(obj, null, 2) + "\n" };
}

// reconnect delay for the nth failed attempt (0-based): 1 s doubling to 30 s
function backoffDelay(attempt) { return Math.min(BACKOFF_MAX, BACKOFF_MIN * Math.pow(2, Math.max(0, attempt))); }

function docContext(notePath) {
  if (!notePath) return undefined;
  const title = String(notePath).split("/").pop().replace(/\.md$/, "");
  return { doc: { fileId: notePath, title } };
}

// Link target of a rendered internal link: data-href or href, minus alias and stray backslash (table-escaped pipe)
function linkTarget(el) {
  let l = (el && el.dataset && el.dataset.href) || (el && el.getAttribute && (el.getAttribute("data-href") || el.getAttribute("href"))) || "";
  try { l = decodeURI(l); } catch (e) { /* keep raw */ }
  return l.replace(/\\?\|.*$/, "").replace(/\\+$/, "").trim();
}

// ---- markdown helpers ----
// In a markdown table row an unescaped | inside [[..]] splits the cell and breaks the link: escape it
function escapeTablePipes(text) {
  return String(text).split("\n").map((ln) => (/^\s*\|/.test(ln) ? ln.replace(/\[\[[^\]\n]*\]\]/g, (m) => m.replace(/\\?\|/g, "\\|")) : ln)).join("\n");
}

// Normalise sender formatting so Obsidian renders it: blank line before a table or heading glued to the previous line; code fences untouched
function normaliseMarkdown(text) {
  const lines = String(text).split("\n");
  const out = [];
  let fence = null;
  const isTable = (l) => /^\s*\|/.test(l);
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.includes("|");
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const f = /^\s*(```+|~~~+)/.exec(ln);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      out.push(ln);
      continue;
    }
    if (f) { fence = f[1]; }
    else {
      const prev = out.length ? out[out.length - 1] : "";
      const startsTable = isTable(ln) && i + 1 < lines.length && isSep(lines[i + 1]) && !isSep(ln);
      const startsHeading = /^#{1,6}\s/.test(ln) && !/^#{1,6}\s/.test(prev);
      if (prev.trim() !== "" && ((startsTable && !isTable(prev)) || startsHeading)) out.push("");
    }
    out.push(ln);
  }
  return out.join("\n");
}

const NUM_CORE = "(?:[+\\-±]\\s*)?(?:(?:CHF|EUR|USD|GBP|[$€£])\\s*)?\\d[\\d,'’ \\u00a0]*(?:\\.\\d+)?\\s*(?:%|k|K|M|bn|m|mm)?(?:\\s*(?:CHF|EUR|USD|GBP|[$€£]))?";
const NUM_RE = new RegExp("^" + NUM_CORE + "(?:\\s*[–\\-]\\s*" + NUM_CORE + ")?$");
function isNumericText(t) {
  const s = String(t || "").replace(/\*+|_{2}|`/g, "").trim();
  return s !== "" && NUM_RE.test(s);
}
function markNumericCells(table) {
  const rows = Array.from(table.querySelectorAll("tr")).map((r) => Array.from(r.querySelectorAll("th,td")));
  const ncol = rows.reduce((n, r) => Math.max(n, r.length), 0);
  for (let c = 0; c < ncol; c++) {
    let nonEmpty = 0, numeric = 0;
    const cells = [];
    for (const r of rows) {
      const cell = r[c];
      if (!cell) continue;
      cells.push(cell);
      if (cell.tagName && String(cell.tagName).toLowerCase() === "th") continue;
      const t = String(cell.textContent || "").trim();
      if (!t) continue;
      nonEmpty++;
      if (isNumericText(t)) numeric++;
    }
    if (nonEmpty && numeric / nonEmpty >= 0.6) for (const cell of cells) cell.classList.add("pai-chat-num");
  }
}

class ZoomModal extends Modal {
  constructor(app, node) { super(app); this.node = node; }
  onOpen() {
    this.modalEl.addClass("pai-zoom-modal");
    const box = this.contentEl.createDiv({ cls: "pai-zoom-box" });
    const stage = box.createDiv({ cls: "pai-zoom-stage" });
    stage.appendChild(this.node);
    let k = 1, x = 0, y = 0, drag = null;
    const apply = () => { stage.style.transform = "translate(" + x + "px," + y + "px) scale(" + k + ")"; };
    box.addEventListener("wheel", (e) => { e.preventDefault(); k = Math.min(20, Math.max(0.2, k * (e.deltaY < 0 ? 1.15 : 1 / 1.15))); apply(); }, { passive: false });
    box.addEventListener("pointerdown", (e) => { drag = { px: e.clientX - x, py: e.clientY - y }; box.setPointerCapture(e.pointerId); });
    box.addEventListener("pointermove", (e) => { if (drag) { x = e.clientX - drag.px; y = e.clientY - drag.py; apply(); } });
    box.addEventListener("pointerup", () => { drag = null; });
    box.addEventListener("dblclick", () => { k = 1; x = 0; y = 0; apply(); });
  }
  onClose() { this.contentEl.empty(); }
}

// Make diagrams and images in a chat message full width and expandable in a modal.
function enhanceMedia(body, app) {
  const wrap = (el) => {
    if (el.closest(".pai-zoomable")) return;
    if (el.classList.contains("mermaid") && !el.querySelector("svg")) return;
    const host = el.parentElement;
    if (!host) return;
    const box = document.createElement("div");
    box.className = "pai-zoomable";
    host.insertBefore(box, el);
    box.appendChild(el);
    el.querySelectorAll("svg").forEach((svg) => { svg.style.maxWidth = "none"; svg.style.width = "100%"; svg.style.height = "auto"; });
    const btn = document.createElement("button");
    btn.className = "pai-zoom-btn";
    btn.textContent = "\u2922";
    btn.setAttribute("aria-label", "Expand");
    box.appendChild(btn);
    const open = (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      const src = el.tagName === "IMG" ? el : el.querySelector("svg");
      if (!src) return;
      const clone = src.cloneNode(true);
      clone.removeAttribute("width"); clone.removeAttribute("height");
      clone.style.maxWidth = "none"; clone.style.width = "100%"; clone.style.height = "100%";
      new ZoomModal(app, clone).open();
    };
    box.addEventListener("click", (ev) => { if (ev.target.closest("a")) return; open(ev); });
  };
  const run = () => body.querySelectorAll(".mermaid, img").forEach((el) => { if (!(el.tagName === "IMG" && el.closest(".mermaid"))) wrap(el); });
  run();
  const mo = new MutationObserver(run);
  mo.observe(body, { childList: true, subtree: true });
  setTimeout(() => mo.disconnect(), 15000);
}

// ---- images: paste/drop -> vault attachment -> [image: <abs path>] tag in the message ----
const IMG_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
function attachmentDir(mode, privateDir) {
  return mode === "private" ? `${String(privateDir || PRIVATE_DIR).replace(/\/+$/, "") || PRIVATE_DIR}/attachments` : `${CHAT_DIR}/attachments`;
}
async function saveImage(app, bytes, ext, mode, privateDir, now = Date.now()) {
  const ad = app.vault.adapter;
  const dir = attachmentDir(mode, privateDir);
  if (!(await ad.exists(dir))) await ad.mkdir(dir);
  const d = new Date(now);
  const p2 = (n) => String(n).padStart(2, "0");
  const base = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}.${p2(d.getMinutes())}.${p2(d.getSeconds())}`;
  let rel = `${dir}/${base}.${ext}`;
  for (let i = 2; await ad.exists(rel); i++) rel = `${dir}/${base}-${i}.${ext}`;
  await ad.writeBinary(rel, bytes);
  return { rel, abs: `${ad.getBasePath()}/${rel}` };
}
function imageTag(abs) { return `[image: ${abs}]`; }
function splitImageTags(text, app) {
  const base = app && app.vault && app.vault.adapter && app.vault.adapter.getBasePath ? app.vault.adapter.getBasePath() + "/" : "";
  const rels = [];
  const out = String(text == null ? "" : text).replace(/\[image: (\/[^\]\n]+)\]/g, (_m, abs) => { rels.push(base && abs.startsWith(base) ? abs.slice(base.length) : abs); return ""; });
  return { rels, text: out.trim() };
}
async function saveReplyImages(app, images, mode, privateDir, now = Date.now()) {
  const rels = [];
  for (const im of Array.isArray(images) ? images : []) {
    const ext = im && IMG_EXT[im.mime];
    if (!ext || typeof im.data !== "string") continue;
    const buf = Buffer.from(im.data, "base64");
    const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    rels.push((await saveImage(app, bytes, ext, mode, privateDir, now)).rel);
  }
  return rels;
}
function renderScreen(el, sc) {
  const d = el.createEl("details", { cls: "pai-chat-screen-block", attr: { open: "" } });
  d.createEl("summary", { text: `Screen of ${sc.session} \u00B7 ${new Date(sc.ts).toTimeString().slice(0, 5)}` });
  if (sc.image) {
    const img = d.createEl("img", { cls: "pai-screen-img", attr: { src: "data:image/png;base64," + sc.image, alt: "Screen of " + sc.session } });
    img.addEventListener("click", (ev) => { ev.preventDefault(); if (img.classList) img.classList.toggle("pai-screen-zoomed"); });
  } else d.createEl("pre", { cls: "pai-screen-text", text: sc.text });
  return d;
}
function renderImages(el, rels, app) {
  if (!rels || !rels.length) return null;
  const box = el.createDiv({ cls: "pai-chat-images" });
  for (const rel of rels) {
    const img = box.createEl("img", { cls: "pai-chat-img", attr: { src: app.vault.adapter.getResourcePath(rel), alt: rel.split("/").pop() } });
    img.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (!img.cloneNode) return;
      const clone = img.cloneNode(true);
      if (clone.removeAttribute) { clone.removeAttribute("width"); clone.removeAttribute("height"); }
      if (clone.style) { clone.style.maxWidth = "none"; clone.style.maxHeight = "none"; clone.style.width = "100%"; clone.style.height = "100%"; }
      new ZoomModal(app, clone).open();
    });
  }
  return box;
}

// ---- input history + prompt library ----
const DEFAULT_PROMPTS = [
  "## Notes",
  "- Summarise {note}",
  "- What are the open questions in {note}",
  "",
  "## Meetings",
  "- Turn my last meeting notes into a meeting note with next steps",
  "",
].join("\n");

function parsePrompts(text) {
  const out = [];
  let group = "";
  for (const ln of String(text || "").split("\n")) {
    const h = /^#{1,6}\s+(.+?)\s*$/.exec(ln);
    if (h) { group = h[1]; continue; }
    const m = /^\s*[-*]\s+(\S.*?)\s*$/.exec(ln);
    if (m) out.push({ group, text: m[1] });
  }
  return out;
}

function resolvePrompt(text, notePath) {
  const p = String(notePath || "");
  const name = p.split("/").pop().replace(/\.md$/, "");
  const co = /^(?:Companies|Accounts)\//.test(p) ? name : "";
  return String(text).split("{note}").join(name).split("{client}").join(co);
}

// shell-like recall over a list of sent texts; draft is what was typed before the first ArrowUp
class InputHistory {
  constructor(items = []) { this.items = items.slice(-HISTORY_MAX); this.idx = null; this.draft = ""; }
  add(t) {
    t = String(t || "").trim();
    if (t && this.items[this.items.length - 1] !== t) this.items.push(t);
    if (this.items.length > HISTORY_MAX) this.items = this.items.slice(-HISTORY_MAX);
    this.idx = null; this.draft = "";
  }
  up(current) {
    if (!this.items.length) return null;
    if (this.idx === null) { this.draft = current; this.idx = this.items.length; }
    if (this.idx === 0) return this.items[0];
    this.idx--;
    return this.items[this.idx];
  }
  down() {
    if (this.idx === null) return null;
    this.idx++;
    if (this.idx >= this.items.length) { this.idx = null; return this.draft; }
    return this.items[this.idx];
  }
  reset() { if (this.idx === null) return null; this.idx = null; return this.draft; }
}

class PromptModal extends FuzzySuggestModal {
  constructor(app, items, onChoose) {
    super(app);
    this.items = items;
    this.onChoose = onChoose;
    if (this.setPlaceholder) this.setPlaceholder("Choose prompt");
  }
  getItems() { return this.items; }
  getItemText(p) { return p.group ? `${p.group}: ${p.text}` : p.text; }
  onChooseItem(p) { this.onChoose(p); }
}

function dayKey(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ---- modes ----
const MODE_TIP = "Live: answers are neutralised for a shared screen. Private: full detail. Click to switch";
function normMode(m) { return m === "private" ? "private" : "presenting"; }
function modePrefix(m) { return m ? `(${normMode(m)}) ` : ""; }
function modeChipState(mode) {
  const m = normMode(mode);
  return { mode: m, presenting: m === "presenting", text: m === "presenting" ? "Live" : "Private", title: MODE_TIP };
}

const ATTACH_TIP = 'Sends this note as context so questions like "summarise this note" refer to it';
function attachChipState(on, path) {
  const base = path ? path.split("/").pop().replace(/\.md$/i, "") : "";
  const active = !!on && !!base;
  return { active, text: active ? "\u{1F4CE} " + base : "no note", title: ATTACH_TIP };
}

// ---- session picker ----
const lc = (s) => String(s == null ? "" : s).trim().toLowerCase();
// sessions: [{id,name,kind?}] from the hub. All sessions are listed in every mode.
// `current` (thread's bound session) and `own` stay selectable even when offline so the picker never loses the selection.
// Returns [{id,label,selected}], own first, then by name.
function sessionOptions(sessions, { current, own } = {}) {
  const list = Array.isArray(sessions) ? sessions.filter((s) => s && s.id != null) : [];
  const matches = (s, key) => !!lc(key) && (lc(s.id) === lc(key) || lc(s.name) === lc(key));
  const rows = [];
  const seen = new Set();
  const add = (id, name, suffix, isOwn) => {
    if (seen.has(lc(id))) return;
    seen.add(lc(id));
    rows.push({ id: String(id), name: String(name || id), label: String(name || id) + suffix, own: isOwn });
  };
  for (const s of list) add(s.id, s.name, "", matches(s, own));
  for (const [key, isOwn] of [[own, true], [current, false]]) {
    if (!lc(key) || list.some((s) => matches(s, key)) || seen.has(lc(key))) continue;
    add(key, key, " (offline)", isOwn);
  }
  const sel = lc(current) || lc(own);
  rows.sort((a, b) => (b.own ? 1 : 0) - (a.own ? 1 : 0) || a.name.localeCompare(b.name));
  return rows.map((r) => ({ id: r.id, label: r.label, selected: lc(r.id) === sel || (!!sel && lc(r.name) === sel) }));
}

// Menu rows for the session chip: [{id,label,checked,state?}] .
// state (busy/idle) comes from the hub sessions frame and only shows when present.
function sessionMenuItems(sessions, opts = {}) {
  const byId = new Map((Array.isArray(sessions) ? sessions : []).map((s) => [lc(s.id), s]));
  const rows = sessionOptions(sessions, opts).map((o) => {
    const s = byId.get(lc(o.id));
    return { id: o.id, label: o.label, checked: o.selected, ...(s && typeof s.state === "string" && s.state ? { state: s.state } : {}) };
  });
  return rows;
}
// title text of a menu row: a status dot (busy filled, idle hollow) before the name when the hub reported a state
function sessionMenuTitle(r) {
  if (!r.state) return r.label;
  return (lc(r.state) === "busy" ? "\u25CF " : "\u25CB ") + r.label;
}

// ---- app channel client ----
// WebSocket client for the AIBroker app channel. Everything external is injectable (tests).
class ChatClient {
  constructor(opts = {}) {
    this.WS = opts.WebSocket || (typeof WebSocket !== "undefined" ? WebSocket : null);
    this.t = opts.timers || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (h) => clearTimeout(h), setInterval: (f, ms) => setInterval(f, ms), clearInterval: (h) => clearInterval(h) };
    this.paneId = opts.paneId || "pane-" + Math.random().toString(36).slice(2, 10);
    this.config = null;
    this.configError = "";
    this.status = { state: "unconfigured", text: "not configured" };
    this.sessions = [];
    this.onStatus = () => {};
    this.onFrame = () => {};
    this.onSessions = () => {};
    this.ws = null;
    this.attempt = 0;
    this.retry = null;
    this.pinger = null;
    this.sessionTimer = null;
    this.stopped = true;
    this.subscription = { sessions: [], active: "", chats: [] };
  }
  setConfig(config, error) { this.config = config || null; this.configError = error || ""; }
  setStatus(state, text) { this.status = { state, text }; this.onStatus(this.status); }
  helloFrame() { return { v: 1, type: "hello", app: this.config.app, name: this.config.name || this.vaultName || undefined, paneId: this.paneId, token: this.config.token }; }
  subscribeFrame() { return { v: 1, type: "subscribe", sessions: this.subscription.sessions, active: this.subscription.active, chats: this.subscription.chats }; }
  // sessions of the open threads + the active one; sent when connected, re-sent on change and after every (re)connect
  setSubscription(sessions, active, chats) {
    const list = [...new Set((sessions || []).filter(Boolean).map(String))];
    const act = active ? String(active) : "";
    const cl = (chats || []).filter((c) => c && c.title).map((c) => ({ title: String(c.title), session: String(c.session || "") }));
    const same = list.length === this.subscription.sessions.length && list.every((x, i) => x === this.subscription.sessions[i]) && act === this.subscription.active && JSON.stringify(cl) === JSON.stringify(this.subscription.chats);
    this.subscription = { sessions: list, active: act, chats: cl };
    if (!same) this.rawSend(this.subscribeFrame());
  }
  messageFrame(id, text, context, session) {
    const f = { v: 1, type: "message", id, session: session || this.config.session, text };
    if (context) f.context = context;
    return f;
  }
  connect() {
    this.disconnect();
    if (!this.config) return this.setStatus("unconfigured", this.configError || "not configured");
    if (!this.WS) return this.setStatus("error", "WebSocket not available");
    this.stopped = false;
    this.open();
  }
  open() {
    this.setStatus("connecting", this.attempt ? `reconnecting (attempt ${this.attempt + 1})` : "connecting");
    let ws;
    try { ws = new this.WS(this.config.url); } catch (e) { this.setStatus("error", e.message); return this.scheduleRetry(); }
    this.ws = ws;
    ws.onopen = () => { if (ws === this.ws) ws.send(JSON.stringify(this.helloFrame())); };
    ws.onmessage = (ev) => { if (ws === this.ws) this.handle(ev.data); };
    ws.onerror = () => { if (ws === this.ws) this.lastError = "connection error"; };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.stopPing();
      if (this.stopped) return;
      this.setStatus("error", this.lastError || "disconnected");
      this.scheduleRetry();
    };
  }
  handle(data) {
    let f;
    try { f = JSON.parse(String(data)); } catch (e) { return; }
    if (!f || typeof f !== "object") return;
    if (f.type === "ready") {
      this.attempt = 0;
      this.lastError = "";
      this.setStatus("connected", "connected");
      this.stopPing();
      this.pinger = this.t.setInterval(() => this.rawSend({ v: 1, type: "ping" }), PING_MS);
      this.sessionTimer = this.t.setInterval(() => this.requestSessions(), SESSIONS_MS);
      this.requestSessions();
      if (this.subscription.sessions.length) this.rawSend(this.subscribeFrame());
      return;
    }
    if (f.type === "pong") return;
    if (f.type === "sessions") {
      if (Array.isArray(f.sessions)) {
        this.sessions = f.sessions.filter((s) => s && (typeof s.id === "string" || typeof s.id === "number")).map((s) => ({ id: String(s.id), name: typeof s.name === "string" && s.name ? s.name : String(s.id), ...(typeof s.kind === "string" ? { kind: s.kind } : {}), ...(typeof s.state === "string" && s.state ? { state: s.state } : {}) }));
        this.onSessions(this.sessions);
      }
      return;
    }
    if (f.type === "error" && (f.code === "auth" || f.code === "hello_required" || f.code === "hello_timeout")) {
      this.lastError = `${f.code}: ${f.message || ""}`;
      if (f.code === "auth") { this.stopped = true; this.setStatus("error", this.lastError); }
    }
    this.onFrame(f);
  }
  rawSend(frame) {
    if (!this.ws || this.status.state !== "connected") return false;
    try { this.ws.send(JSON.stringify(frame)); return true; } catch (e) { return false; }
  }
  requestSessions() { return this.rawSend({ v: 1, type: "sessions" }); }
  // returns the message frame id, or null when not connected; session defaults to the config's own session
  send(text, context, session) {
    if (!this.config) return null;
    const id = "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    return this.rawSend(this.messageFrame(id, text, context, session)) ? id : null;
  }
  scheduleRetry() {
    if (this.stopped) return;
    const d = backoffDelay(this.attempt++);
    this.retry = this.t.setTimeout(() => { this.retry = null; if (!this.stopped) this.open(); }, d);
  }
  stopPing() {
    if (this.pinger !== null) { this.t.clearInterval(this.pinger); this.pinger = null; }
    if (this.sessionTimer !== null) { this.t.clearInterval(this.sessionTimer); this.sessionTimer = null; }
  }
  disconnect() {
    this.stopped = true;
    this.stopPing();
    if (this.retry !== null) { this.t.clearTimeout(this.retry); this.retry = null; }
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch (e) { /* ignore */ } }
  }
  reconnect() { this.attempt = 0; this.lastError = ""; this.connect(); }
}

// bubble model: {id, role: me|session|error, text, ts, status?: pending|sent|error, error?}
class ChatModel {
  constructor(messages = []) { this.messages = messages; }
  addMine(id, text, ts = Date.now(), mode) { return this.push({ id, role: "me", text, ts, status: "pending", ...(mode ? { mode } : {}) }); }
  addFailed(text, error, ts = Date.now(), mode) { return this.push({ id: "f" + ts.toString(36), role: "me", text, ts, status: "error", error, ...(mode ? { mode } : {}) }); }
  push(m) {
    this.messages.push(m);
    if (this.messages.length > MAX_HISTORY) this.messages.splice(0, this.messages.length - MAX_HISTORY);
    return m;
  }
  apply(frame, ts = Date.now()) {
    if (frame.type === "ack") {
      const m = this.messages.find((x) => x.id === frame.id);
      if (m && m.status === "pending") m.status = "sent";
      return true;
    }
    if (frame.type === "reply") { this.push({ id: "r" + ts.toString(36) + this.messages.length, role: "session", text: String(frame.text || ""), ts, inReplyTo: frame.inReplyTo, ...(Array.isArray(frame.imageFiles) && frame.imageFiles.length ? { images: frame.imageFiles } : {}) }); return true; }
    if (frame.type === "error") {
      for (const m of this.messages) if (m.status === "pending") { m.status = "error"; m.error = frame.message || frame.code; }
      this.push({ id: "e" + ts.toString(36) + this.messages.length, role: "error", text: `${frame.code || "error"}: ${frame.message || ""}`.trim(), ts });
      return true;
    }
    return false;
  }
  clear() { this.messages.length = 0; }
  toData() {
    const days = {};
    for (const m of this.messages.slice(-MAX_HISTORY)) (days[dayKey(m.ts)] = days[dayKey(m.ts)] || []).push(m);
    return { days };
  }
  static fromData(data) {
    const days = data && data.days && typeof data.days === "object" ? data.days : {};
    const all = [];
    for (const k of Object.keys(days).sort()) for (const m of Array.isArray(days[k]) ? days[k] : []) {
      if (m && typeof m.text === "string" && typeof m.ts === "number") all.push(m.status === "pending" ? { ...m, status: "error", error: "no confirmation" } : m);
    }
    return new ChatModel(all.slice(-MAX_HISTORY));
  }
}

// ---- chat threads and their saved notes ----
const MAX_THREADS = 50;
const MAIN_THREAD = "main";
const pad2 = (n) => String(n).padStart(2, "0");
const stamp = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

function safeTitle(t) { return String(t || "").replace(/[\\/:*?"<>|#^\[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "Chat"; }
// Chat/YYYY/MM/YYYY-MM-DD HH.MM <title>.md ("." because ":" is invalid in file names); private mode: <privateDir>/YYYY/MM/...
function chatFilePath(ts, title, mode, privateDir = PRIVATE_DIR) {
  const s = stamp(ts);
  const root = mode === "private" ? (String(privateDir || PRIVATE_DIR).replace(/\/+$/, "") || PRIVATE_DIR) : CHAT_DIR;
  return `${root}/${s.slice(0, 4)}/${s.slice(5, 7)}/${s.slice(0, 10)} ${s.slice(11).replace(":", ".")} ${safeTitle(title)}.md`;
}
// save mode of a thread: the mode of its last user message, else the fallback
function threadMode(th, fallback) {
  for (let i = th.messages.length - 1; i >= 0; i--) { const m = th.messages[i]; if (m.role === "me" && (m.mode === "presenting" || m.mode === "private")) return m.mode; }
  return normMode(fallback);
}
function isPrivatePath(file, privateDir = PRIVATE_DIR) { return String(file).startsWith(String(privateDir).replace(/\/+$/, "") + "/"); }
// path of a saved chat note after a mode flip (same file name and sub-path); unchanged when already right or outside Chat/
function modeMovedPath(file, mode, privateDir = PRIVATE_DIR) {
  const pd = String(privateDir || PRIVATE_DIR).replace(/\/+$/, "");
  const priv = isPrivatePath(file, pd);
  if (mode === "private" && !priv && file.startsWith(CHAT_DIR + "/")) return pd + "/" + file.slice(CHAT_DIR.length + 1);
  if (mode !== "private" && priv) return CHAT_DIR + "/" + file.slice(pd.length + 1);
  return file;
}
// file name without .md and without the leading "YYYY-MM-DD[ HH.MM] " stamp
const chatNoteTitle = (path) => String(path).split("/").pop().replace(/\.md$/i, "").replace(/^\d{4}-\d\d-\d\d( \d\d\.\d\d)?\s+/, "").trim();
// create every missing level of a folder path
async function ensureDir(a, dir) {
  let cur = "";
  for (const part of dir.split("/")) {
    cur = cur ? cur + "/" + part : part;
    if (!(await a.exists(cur)) && a.mkdir) await a.mkdir(cur);
  }
}
async function uniquePath(a, want) {
  let target = want;
  for (let n = 2; await a.exists(target); n++) target = want.replace(/\.md$/, ` (${n}).md`);
  return target;
}
// timestamp of a flat chat note: frontmatter `created`, else the name's date + file ctime
async function flatNoteTs(a, f) {
  let ts = NaN;
  try { const m = /^---\n([\s\S]*?)\n---/.exec(String(await a.read(f.path))); const c = m && /^created:\s*(.+)$/m.exec(m[1]); if (c) ts = Date.parse(c[1].trim()); } catch (e) { /* fall through to the name */ }
  if (!Number.isFinite(ts)) {
    const day = /^(\d{4})-(\d\d)-(\d\d)/.exec(f.name || f.path.split("/").pop());
    const ct = new Date((f.stat && f.stat.ctime) || Date.now());
    ts = day ? new Date(+day[1], +day[2] - 1, +day[3], ct.getHours(), ct.getMinutes()).getTime() : ct.getTime();
  }
  return ts;
}
// one-time: .md files directly in Chat/ move into the year/month tree (links follow via fileManager.renameFile). Returns moved count.
async function migrateChatNotes(app) {
  const vault = app.vault, a = vault.adapter;
  let moved = 0;
  for (const f of vault.getMarkdownFiles().filter((x) => new RegExp("^" + CHAT_DIR + "/[^/]+\\.md$").test(x.path))) {
    const ts = await flatNoteTs(a, f);
    const target = await uniquePath(a, chatFilePath(ts, chatNoteTitle(f.path)));
    await ensureDir(a, target.slice(0, target.lastIndexOf("/")));
    await app.fileManager.renameFile(f, target);
    moved++;
  }
  return moved;
}
// one-time: every .md under _chat/ moves into Chat/ keeping its sub-path (flat files go into the year/month tree);
// notes with a "[private]" message mark go to <privateDir>/. Links are kept (fileManager.renameFile), nothing is overwritten.
async function migrateLegacyChat(app, privateDir = PRIVATE_DIR) {
  const vault = app.vault, a = vault.adapter;
  const pd = String(privateDir || PRIVATE_DIR).replace(/\/+$/, "");
  let moved = 0;
  for (const f of vault.getMarkdownFiles().filter((x) => x.path.startsWith(LEGACY_DIR + "/"))) {
    let rel = f.path.slice(LEGACY_DIR.length + 1);
    if (!rel.includes("/")) rel = chatFilePath(await flatNoteTs(a, f), chatNoteTitle(f.path)).slice(CHAT_DIR.length + 1);
    let priv = false;
    try { priv = /^\*\*You:\*\* \([^)\n]*\)[^\n]*\[private\]/m.test(String(await a.read(f.path))); } catch (e) { /* treat as non-private */ }
    const target = await uniquePath(a, (priv ? pd : CHAT_DIR) + "/" + rel);
    await ensureDir(a, target.slice(0, target.lastIndexOf("/")));
    await app.fileManager.renameFile(f, target);
    moved++;
  }
  return moved;
}

// thread -> markdown note; "**You:** (time)" / "**Session:** (time)" blocks
function threadMarkdown(th, now = Date.now()) {
  const out = ["---", "type: chat", `created: ${new Date(th.created).toISOString()}`, `updated: ${new Date(now).toISOString()}`, `thread: ${th.id}`, ...(th.session ? [`session: ${th.session}`] : []), "---", "", `# ${th.title}`, ""];
  for (const m of th.messages) {
    if (m.role === "error") continue;
    out.push(`**${m.role === "me" ? "You" : "Session"}:** (${stamp(m.ts)})${m.role === "me" && (m.mode === "presenting" || m.mode === "private") ? ` [${m.mode}]` : ""}`, "", String(m.text), "");
  }
  return out.join("\n");
}

// saved chat note -> {id, title, created, session?, messages}; null when it is not a chat note
function parseChatNote(text) {
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(String(text));
  if (!fm || !/^type:\s*chat\s*$/m.test(fm[1])) return null;
  const get = (k) => { const m = new RegExp("^" + k + ":\\s*(.+)$", "m").exec(fm[1]); return m ? m[1].trim() : ""; };
  const body = String(text).slice(fm[0].length);
  const title = (/^# (.+)$/m.exec(body) || [])[1] || "Chat";
  const messages = [];
  const re = /^\*\*(You|Session):\*\* \((\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)\)(?: \[(presenting|private)\])?\n\n([\s\S]*?)(?=\n\n\*\*(?:You|Session):\*\* \(\d{4}-\d\d-\d\d \d\d:\d\d\)(?: \[(?:presenting|private)\])?\n|\s*$)/gm;
  let m;
  while ((m = re.exec(body))) {
    const ts = new Date(+m[2], +m[3] - 1, +m[4], +m[5], +m[6]).getTime();
    const me = m[1] === "You";
    messages.push({ id: (me ? "m" : "r") + ts.toString(36) + messages.length, role: me ? "me" : "session", text: m[8].trim(), ts, ...(me ? { status: "sent" } : {}), ...(me && m[7] ? { mode: m[7] } : {}) });
  }
  const created = Date.parse(get("created")) || (messages[0] ? messages[0].ts : Date.now());
  const session = get("session");
  return { id: get("thread") || "t" + created.toString(36), title: title.trim(), created, ...(session ? { session } : {}), messages };
}

// progress frame: a session reply that is one line "⏳ [n/m] text" ([n/m] optional)
const PROGRESS_TIMEOUT_MS = 120000;
const PROGRESS_MAX_DONE = 6;
// leading "[Chat: <title>] " of a reply -> {title, text}; null when absent
function parseChatTag(text) {
  const m = /^\[Chat: ([^\]\n]+)\]\s*/.exec(String(text == null ? "" : text));
  return m ? { title: m[1].trim(), text: String(text).slice(m[0].length) } : null;
}

function parseProgress(text) {
  const t = String(text == null ? "" : text).trim();
  if (!t.startsWith("\u23f3 ") || /[\r\n]/.test(t)) return null;
  let rest = t.slice(2).trim();
  let n = null, m = null;
  const mm = /^\[(\d+)\s*\/\s*(\d+)\]\s*/.exec(rest);
  if (mm) { n = +mm[1]; m = +mm[2]; rest = rest.slice(mm[0].length); if (!(m > 0)) n = m = null; else n = Math.min(n, m); }
  if (!rest) return null;
  return { text: rest, n, m };
}

class ThreadStore {
  constructor(threads, activeId, defaultSession = "") {
    this.progress = {}; // threadId -> {steps: [text], cur: {text,n,m}, at}; transient, never saved
    this.defaultSession = defaultSession || "";
    this.threads = threads && threads.length ? threads : [ThreadStore.blank(MAIN_THREAD, "Chat", false, this.defaultSession)];
    this.activeId = this.threads.some((t) => t.id === activeId) ? activeId : this.threads[0].id;
  }
  static blank(id, title, auto = false, session = "") { return { id, title, created: Date.now(), auto, session: session || "", messages: [] }; }
  static fromData(data, defaultSession = "") {
    const d = data || {};
    let threads = [];
    if (Array.isArray(d.threads)) {
      for (const t of d.threads) {
        if (!t || typeof t.id !== "string" || typeof t.title !== "string") continue;
        const model = ChatModel.fromData({ days: { x: Array.isArray(t.messages) ? t.messages : [] } });
        threads.push({ id: t.id, title: t.title, created: typeof t.created === "number" ? t.created : Date.now(), auto: !!t.auto, session: typeof t.session === "string" && t.session ? t.session : defaultSession || "", ...(typeof t.file === "string" ? { file: t.file } : {}), ...(t.noAttach ? { noAttach: true } : {}), messages: model.messages });
      }
    } else if (d.chat) {
      threads = [{ ...ThreadStore.blank(MAIN_THREAD, "Chat", false, defaultSession), messages: ChatModel.fromData(d.chat).messages }];
    }
    const st = new ThreadStore(threads.slice(0, MAX_THREADS), d.activeId, defaultSession);
    st.deriveTitles();
    return st;
  }
  toData() { return { threads: this.threads.map((t) => ({ ...t, messages: t.messages.slice(-MAX_HISTORY) })), activeId: this.activeId }; }
  // the config session became known: threads without a session get it
  setDefaultSession(s) { this.defaultSession = s || ""; if (this.defaultSession) for (const t of this.threads) if (!t.session) t.session = this.defaultSession; }
  active() { return this.threads.find((t) => t.id === this.activeId); }
  model(th = this.active()) { return new ChatModel(th.messages); }
  get(id) { return this.threads.find((t) => t.id === id); }
  add(th) {
    if (!th.session) th.session = this.defaultSession;
    this.threads.unshift(th);
    if (this.threads.length > MAX_THREADS) this.threads.length = MAX_THREADS;
    this.activeId = th.id;
    return th;
  }
  // an empty current chat is reused instead of stacking blanks
  newThread() { const cur = this.active(); if (cur && !cur.messages.length) return cur; return this.add(ThreadStore.blank("t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), "New chat", true, this.defaultSession)); }
  switchTo(id) {
    if (!this.get(id)) return false;
    const prev = this.active();
    this.activeId = id;
    if (prev && prev.id !== id && !prev.messages.length) this.threads = this.threads.filter((t) => t !== prev);
    return true;
  }
  setSession(session, th = this.active()) { if (!th || !session) return false; th.session = String(session); return true; }
  // close a chat (its saved note is untouched); the most recently used remaining chat becomes active, or a fresh one
  close(id = this.activeId) {
    const th = this.get(id);
    if (!th) return false;
    this.threads = this.threads.filter((t) => t !== th);
    if (this.activeId !== id && this.get(this.activeId)) return true;
    const last = (t) => (t.messages.length ? t.messages[t.messages.length - 1].ts : t.created);
    const next = this.threads.slice().sort((a, b) => last(b) - last(a))[0];
    if (next) this.activeId = next.id;
    else this.add(ThreadStore.blank("t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), "New chat", true, this.defaultSession));
    return true;
  }
  // threads still carrying a default title get it from their first user message (same rule as autoTitle)
  deriveTitles() {
    for (const th of this.threads) {
      if (th.title !== "Chat" && th.title !== "New chat") continue;
      const first = th.messages.find((m) => m.role === "me");
      if (!first) continue;
      const t = String(first.text).replace(/\s+/g, " ").trim().slice(0, 40);
      if (t) { th.title = t; th.auto = false; }
    }
  }
  // dropdown entries: "<title> · dd.mm." (date of last message), newest first; empty chats only when current
  options() {
    const last = (t) => (t.messages.length ? t.messages[t.messages.length - 1].ts : t.created);
    return this.threads
      .filter((t) => t.messages.length || t.id === this.activeId)
      .sort((a, b) => (b.id === this.activeId ? Infinity : last(b)) - (a.id === this.activeId ? Infinity : last(a)))
      .map((t) => {
        const d = t.messages.length ? new Date(last(t)) : null;
        return { id: t.id, label: d ? `${t.title} · ${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.` : t.title, selected: t.id === this.activeId };
      });
  }
  rename(id, title) { const t = this.get(id), v = String(title || "").trim(); if (!t || !v) return false; t.title = v; t.auto = false; return true; }
  // first user message names a still-untitled thread
  autoTitle(th, text) { if (th.auto) { th.title = String(text).replace(/\s+/g, " ").trim().slice(0, 40) || th.title; th.auto = false; } }
  // thread that sent message `id` (reply routing); undefined when unknown
  owner(id) { return id ? this.threads.find((t) => t.messages.some((m) => m.id === id)) : undefined; }
  // the one thread bound to a session name/id; undefined when none or several
  sessionOwner(session) {
    const k = lc(session);
    if (!k) return undefined;
    const hits = this.threads.filter((t) => lc(t.session) === k);
    return hits.length === 1 ? hits[0] : undefined;
  }
  // apply a frame to the owning thread; returns that thread or null when the frame is not chat content
  route(frame, ts = Date.now()) {
    let th;
    if (frame.type === "ack") th = this.owner(frame.id);
    else if (frame.type === "reply") {
      // replies carry "[Chat: <title>] ": route by title (exact match), strip it; no match: owner of inReplyTo,
      // then the single thread bound to frame.session, else active chat
      const tag = parseChatTag(frame.text);
      if (tag) {
        frame.text = tag.text;
        th = this.threads.find((t) => t.title === tag.title);
      }
      th = th || this.owner(frame.inReplyTo) || this.sessionOwner(frame.session) || this.active();
      const pr = parseProgress(frame.text);
      if (pr) { if (!th) return null; this.setProgress(th, pr, ts); return th; }
      if (th) delete this.progress[th.id];
    } else if (frame.type === "error") {
      const pend = this.threads.filter((t) => t.messages.some((m) => m.status === "pending"));
      if (pend.length) { for (const t of pend) this.model(t).apply(frame, ts); return pend[0]; }
      th = this.active();
    } else return null;
    if (!th) return null;
    return this.model(th).apply(frame, ts) ? th : null;
  }
  setProgress(th, pr, ts = Date.now()) {
    const old = this.progress[th.id];
    const steps = old ? old.steps.slice() : [];
    if (old && old.cur.text !== pr.text) steps.push(old.cur.text);
    this.progress[th.id] = { steps: steps.slice(-PROGRESS_MAX_DONE), cur: pr, at: ts };
  }
  // live progress of a thread, null when none or older than the timeout (then dropped)
  progressOf(th, now = Date.now()) {
    const p = th && this.progress[th.id];
    if (!p) return null;
    if (now - p.at > PROGRESS_TIMEOUT_MS) { delete this.progress[th.id]; return null; }
    return p;
  }
  // text as sent to the session: every thread carries its title so the session can answer with pane_reply(chat=<title>)
  // mode ("presenting"|"private") leads the text: the app channel does not render context.extra into the inbound line
  outgoing(th, text, mode) { return modePrefix(mode) + `[Chat: ${th.title}] ${text}`; }
  context(th, doc) { return { ...(doc || {}), extra: { thread: { id: th.id, title: th.title } } }; }
}

// ---- state import from the rolodex-views plugin ----
// data.json of rolodex-views (object or JSON text) -> {threads, activeId, settings, history}; file paths stay as they are
// (the _chat -> Chat migration and relink fix them). paneId is not imported: two panes must not share one id on the hub.
function importRolodexState(dataJson, session = "") {
  let d = dataJson;
  if (typeof d === "string") { try { d = JSON.parse(d); } catch (e) { d = null; } }
  if (!d || typeof d !== "object") return { threads: [], activeId: undefined, settings: {}, history: [] };
  const st = ThreadStore.fromData({ threads: d.threads, activeId: d.activeId, chat: d.chat }, session);
  const hasChat = (Array.isArray(d.threads) && d.threads.length) || d.chat;
  const data = st.toData();
  const settings = {};
  if (typeof d.autoSaveChats === "boolean") settings.autoSaveChats = d.autoSaveChats;
  if (d.chatMode === "private" || d.chatMode === "presenting") settings.chatMode = d.chatMode;
  if (typeof d.autoLinkNames === "boolean") settings.autoLinkNames = d.autoLinkNames;
  return {
    threads: hasChat ? data.threads : [],
    activeId: hasChat ? data.activeId : undefined,
    settings,
    history: Array.isArray(d.inputHistory) ? d.inputHistory.filter((x) => typeof x === "string") : [],
  };
}

// ---- saved chat notes ----
// saved chat notes, newest first
function chatNotes(files) {
  return files.filter((f) => f.path.startsWith(CHAT_DIR + "/")).sort((a, b) => ((b.stat && b.stat.mtime) || 0) - ((a.stat && a.stat.mtime) || 0) || (a.path < b.path ? 1 : -1));
}
// threads whose saved note no longer exists (renamed/moved while the plugin was not watching): find the note by thread id
// and point th.file at it; no matching note -> th.file cleared. Returns true when anything changed.
async function relinkThreads(store, vault) {
  const a = vault.adapter;
  const stale = [];
  for (const th of store.threads) if (th.file && !(await a.exists(th.file))) stale.push(th);
  if (!stale.length) return false;
  const byId = new Map();
  for (const f of chatNotes(vault.getMarkdownFiles())) {
    let parsed = null;
    try { parsed = parseChatNote(await a.read(f.path)); } catch (e) { continue; }
    if (parsed && !byId.has(parsed.id)) byId.set(parsed.id, f.path);
  }
  for (const th of stale) {
    const path = byId.get(th.id);
    if (path) {
      th.file = path;
      const base = chatNoteTitle(path);
      if (base) th.title = base;
    } else delete th.file;
  }
  return true;
}
class ChatNoteModal extends FuzzySuggestModal {
  constructor(app, notes, onChoose) {
    super(app);
    this.notes = notes;
    this.onChoose = onChoose;
    if (this.setPlaceholder) this.setPlaceholder("Open saved chat");
  }
  getItems() { return this.notes; }
  getItemText(f) { return f.path.slice(f.path.lastIndexOf("/") + 1).replace(/\.md$/, ""); }
  onChooseItem(f) { this.onChoose(f.path); }
}

// ---- view ----
class ChatView extends ItemView {
  constructor(leaf, plugin) { super(leaf); this.plugin = plugin; this.hoverPopover = null; this.sessKey = ""; }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return "PAI"; }
  getIcon() { return "message-square"; }
  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass("pai-chat");
    const head = root.createDiv({ cls: "pai-chat-head" });
    this.dot = head.createSpan({ cls: "pai-chat-dot" });
    this.statusEl = head.createSpan({ cls: "pai-chat-status" });
    this.sessionChip = head.createEl("button", { cls: "pai-chat-session", attr: { "aria-label": "Switch session", title: "Switch session" } });
    this.sessionChip.addEventListener("click", () => this.openSessionMenu());
    const cam = head.createEl("button", { cls: "pai-chat-screen", attr: { "aria-label": "Show session screen", title: "Show session screen" } });
    if (obsidian.setIcon) obsidian.setIcon(cam, "camera"); else cam.setText("Screen");
    cam.addEventListener("click", () => this.plugin.requestScreen());
    this.modeChip = head.createEl("button", { cls: "pai-mode-chip" });
    this.modeChip.addEventListener("click", () => this.toggleMode());
    head.createEl("button", { text: "Clear", cls: "pai-chat-clear" }).addEventListener("click", () => this.plugin.clearChat());
    this.threadBar = root.createDiv({ cls: "pai-chat-threads" });
    this.list = root.createDiv({ cls: "pai-chat-list" });
    const foot = root.createDiv({ cls: "pai-chat-foot" });
    this.ta = foot.createEl("textarea", { attr: { rows: "3", placeholder: "Message (Enter sends, Shift+Enter newline)" } });
    const row = foot.createDiv({ cls: "pai-chat-row" });
    this.chip = row.createEl("button", { cls: "pai-attach-chip" });
    this.chip.addEventListener("click", () => this.toggleAttach());
    const pb = row.createEl("button", { attr: { "aria-label": "Insert prompt", title: "Insert prompt" }, cls: "pai-chat-prompts" });
    if (obsidian.setIcon) obsidian.setIcon(pb, "list"); else pb.setText("Prompts");
    pb.addEventListener("click", () => this.plugin.insertPrompt());
    row.createEl("button", { text: "Send", cls: "pai-chat-send" }).addEventListener("click", () => this.submit());
    this.ta.addEventListener("keydown", (e) => this.onKey(e));
    this.ta.addEventListener("paste", (e) => this.onImages(e, e.clipboardData));
    this.ta.addEventListener("drop", (e) => this.onImages(e, e.dataTransfer));
    this.ta.addEventListener("dragover", (e) => { const t = e.dataTransfer && e.dataTransfer.types; if (t && Array.prototype.includes.call(t, "Files")) e.preventDefault(); });
    this.wireLinks(this.list);
    this.render();
    this.renderStatus();
  }
  attachOn() { const th = this.plugin.store.active(); return !(th && th.noAttach); }
  toggleAttach() { const th = this.plugin.store.active(); if (th) th.noAttach = this.attachOn(); this.plugin.persist(); this.updateChip(); }
  toggleMode() { this.plugin.toggleChatMode(); }
  updateModeChip() {
    if (!this.modeChip) return;
    const st = modeChipState(this.plugin.settings.chatMode);
    this.modeChip.setText(st.text);
    this.modeChip.setAttribute("title", st.title);
    if (this.modeChip.toggleClass) this.modeChip.toggleClass("pai-mode-presenting", st.presenting);
    else if (this.modeChip.classList) this.modeChip.classList.toggle("pai-mode-presenting", st.presenting);
  }
  // chip shows the thread's current session name + chevron; rebuilt only when the name changed
  renderSession() {
    const chip = this.sessionChip;
    if (!chip) return;
    const opts = this.plugin.sessionPickerOptions();
    const hit = opts.find((o) => o.selected);
    const name = hit ? hit.label : "Session";
    if (name === this.sessKey) return;
    this.sessKey = name;
    chip.empty();
    chip.createSpan({ cls: "pai-session-name", text: name });
    chip.createSpan({ cls: "pai-session-chevron", text: " \u25BE" });
  }
  openSessionMenu() {
    this.plugin.chat.requestSessions();
    const rows = this.plugin.sessionMenuRows();
    const menu = new Menu();
    for (const r of rows) {
      menu.addItem((it) => {
        it.setTitle(sessionMenuTitle(r));
        it.setChecked(!!r.checked);
        it.onClick(() => { this.plugin.setThreadSession(r.id); this.renderSession(); });
      });
    }
    const rc = this.sessionChip && this.sessionChip.getBoundingClientRect ? this.sessionChip.getBoundingClientRect() : { left: 0, bottom: 0 };
    menu.showAtPosition({ x: rc.left, y: rc.bottom });
    return menu;
  }
  updateChip() {
    this.updateModeChip();
    this.renderSession();
    if (!this.chip) return;
    const st = attachChipState(this.attachOn(), this.plugin.notePath());
    this.chip.setText(st.text);
    this.chip.setAttribute("title", st.title);
    if (this.chip.toggleClass) this.chip.toggleClass("pai-attach-off", !st.active);
    else if (this.chip.classList) this.chip.classList.toggle("pai-attach-off", !st.active);
  }
  wireLinks(root) {
    const target = (evt) => {
      let t = evt.target;
      if (t && !t.closest && t.parentElement) t = t.parentElement; // text node inside a link or table cell
      const el = t && t.closest ? t.closest("a.internal-link, a[data-href]") : null;
      const link = el ? linkTarget(el) : "";
      return link ? { el, link } : null;
    };
    root.addEventListener("click", (evt) => {
      const t = target(evt);
      if (!t) return;
      evt.preventDefault();
      this.app.workspace.openLinkText(t.link, "", Keymap.isModEvent(evt));
    });
    root.addEventListener("mouseover", (evt) => {
      const t = target(evt);
      if (!t) return;
      this.app.workspace.trigger("hover-link", { event: evt, source: VIEW_TYPE, hoverParent: this, targetEl: t.el, linktext: t.link, sourcePath: "" });
    });
  }
  onImages(e, dt) {
    const files = dt && dt.files ? Array.from(dt.files).filter((f) => f && IMG_EXT[f.type]) : [];
    if (!files.length) return Promise.resolve([]);
    e.preventDefault();
    return this.plugin.attachImages(files).then((tags) => {
      if (tags.length) { const cur = this.ta.value; this.setInput((cur && !cur.endsWith("\n") ? cur + "\n" : cur) + tags.join("\n")); }
      return tags;
    });
  }
  setInput(v) { this.ta.value = v; if (this.ta.setSelectionRange) this.ta.setSelectionRange(v.length, v.length); }
  onKey(e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.submit(); return; }
    const h = this.plugin.history;
    const v = this.ta.value, pos = this.ta.selectionStart == null ? 0 : this.ta.selectionStart;
    if (e.key === "ArrowUp" && !e.shiftKey && !e.isComposing && (!v || v.indexOf("\n") === -1 || v.slice(0, pos).indexOf("\n") === -1)) {
      const r = h.up(v);
      if (r !== null) { e.preventDefault(); this.setInput(r); }
    } else if (e.key === "ArrowDown" && !e.shiftKey && !e.isComposing && h.idx !== null && v.slice(pos).indexOf("\n") === -1) {
      const r = h.down();
      if (r !== null) { e.preventDefault(); this.setInput(r); }
    } else if (e.key === "Escape") {
      const r = h.reset();
      if (r !== null) { e.preventDefault(); this.setInput(r); }
    }
  }
  submit() {
    const v = this.ta.value.trim();
    if (!v) return;
    this.ta.value = "";
    this.plugin.history.add(v);
    this.plugin.persist();
    this.plugin.sendChat(v, this.attachOn());
  }
  renderThreads() {
    const bar = this.threadBar;
    if (!bar) return;
    bar.empty();
    const st = this.plugin.store;
    const cur = st.active();
    const title = bar.createSpan({ cls: "pai-chat-title", text: cur.title, attr: { title: "Click to rename" } });
    title.addEventListener("click", () => {
      const inp = bar.createEl("input", { cls: "pai-chat-title-edit", attr: { type: "text" } });
      inp.value = cur.title;
      title.replaceWith(inp);
      if (inp.focus) inp.focus();
      let done = false;
      const fin = (ok) => { if (done) return; done = true; if (ok) this.plugin.renameChat(inp.value); else this.renderThreads(); };
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") fin(true); else if (e.key === "Escape") fin(false); });
      inp.addEventListener("blur", () => fin(true));
    });
    const sel = bar.createEl("select", { cls: "pai-chat-select", attr: { "aria-label": "Recent chats" } });
    for (const o of st.options()) { const e = sel.createEl("option", { text: o.label, value: o.id }); if (o.selected) e.selected = true; }
    sel.addEventListener("change", () => this.plugin.switchChat(sel.value));
    bar.createEl("button", { text: "+", attr: { "aria-label": "New chat", title: "New chat" } }).addEventListener("click", () => this.plugin.newChat());
    bar.createEl("button", { text: "\u00d7", cls: "pai-chat-close", attr: { "aria-label": "Close chat", title: "Close chat" } }).addEventListener("click", () => this.plugin.closeChat());
    if (this.plugin.settings.autoSaveChats === false) bar.createEl("button", { text: "Save to " + CHAT_DIR }).addEventListener("click", () => this.plugin.saveThread());
  }
  renderStatus() {
    if (!this.dot) return;
    const s = this.plugin.chat.status;
    this.dot.className = "pai-chat-dot pai-chat-" + s.state;
    this.statusEl.setText(s.state === "unconfigured" ? `${s.text}: ${this.plugin.configPath()}` : s.text);
  }
  render() {
    if (!this.list) return;
    this.renderThreads();
    this.updateChip();
    const el = this.list;
    const atBottom = !(el.scrollHeight > 0) || el.scrollHeight - el.scrollTop - (el.clientHeight || 0) <= 40;
    el.empty();
    let day = "";
    for (const m of this.plugin.model.messages) {
      const k = dayKey(m.ts);
      if (k !== day) { day = k; el.createDiv({ cls: "pai-chat-day", text: k }); }
      const b = el.createDiv({ cls: `pai-chat-bubble pai-chat-${m.role}` });
      const body = b.createDiv({ cls: "pai-chat-body" });
      if (m.role === "session" && MarkdownRenderer && MarkdownRenderer.render) Promise.resolve(MarkdownRenderer.render(this.app, escapeTablePipes(normaliseMarkdown(m.text)), body, "", this)).then(() => { body.querySelectorAll("table").forEach(markNumericCells); enhanceMedia(body, this.app); }).catch(() => {});
      else body.setText(m.role === "me" ? splitImageTags(m.text, this.app).text : m.text);
      if (m.role === "me") renderImages(b, splitImageTags(m.text, this.app).rels, this.app);
      else if (m.role === "session") renderImages(b, m.images || [], this.app);
      b.addEventListener("contextmenu", (ev) => { ev.preventDefault(); messageMenu(m).showAtMouseEvent(ev); });
      const cp = b.createEl("button", { cls: "pai-chat-copy", text: "Copy", attr: { "aria-label": "Copy message" } });
      cp.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); copyMessage(m); });
      const time = new Date(m.ts).toTimeString().slice(0, 5);
      const mark = m.status === "pending" ? " …" : m.status === "error" ? " ! " + (m.error || "error") : "";
      b.createDiv({ cls: "pai-chat-time", text: time + mark });
    }
    const cur = this.plugin.store.active();
    for (const sc of (this.plugin.screens || [])) if (cur && lc(sc.session) === lc(cur.session)) renderScreen(el, sc);
    const pg = this.plugin.store.progressOf(this.plugin.store.active());
    if (pg) {
      const row = el.createDiv({ cls: "pai-chat-progress" });
      if (pg.steps.length) { const ul = row.createEl("ul", { cls: "pai-chat-progress-done" }); for (const t of pg.steps) ul.createEl("li", { text: t }); }
      const cur = row.createDiv({ cls: "pai-chat-progress-cur" });
      cur.createSpan({ cls: "pai-chat-spinner" });
      cur.createSpan({ cls: "pai-chat-progress-text", text: pg.cur.text + (pg.cur.m ? ` (${pg.cur.n}/${pg.cur.m})` : "") });
      const bar = row.createDiv({ cls: "pai-chat-progress-bar" + (pg.cur.m ? "" : " pai-indeterminate") });
      const fill = bar.createDiv({ cls: "pai-chat-progress-fill" });
      if (pg.cur.m) fill.style.width = Math.round((pg.cur.n / pg.cur.m) * 100) + "%";
    }
    if (atBottom) el.scrollTop = el.scrollHeight;
  }
}

// ---- settings tab ----
class PaiChatSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    const plugin = this.plugin;
    const c = plugin.chat.config;
    const draft = { url: c ? c.url : "", app: c ? c.app : "", session: c ? c.session : "", token: "" };
    let errEl = null;
    const field = (name, key, opts = {}) => new Setting(containerEl).setName(name).addText((t) => {
      t.setValue(draft[key]);
      if (opts.secret) { t.inputEl.type = "password"; t.setPlaceholder("unchanged"); }
      t.onChange((v) => { draft[key] = v; });
    });
    new Setting(containerEl).setName("AIBroker connection").setDesc(`Stored in ${plugin.configPath()}. Edit here and press Save and reconnect.`)
      .addButton((b) => b.setButtonText("Reconnect").onClick(async () => { await plugin.loadConfig(); plugin.chat.reconnect(); this.display(); }));
    if (!c) new Setting(containerEl).setName("Not configured").setDesc(plugin.chat.configError || "file missing");
    field("URL", "url");
    field("App", "app");
    field("Session (this vault's own session)", "session");
    field("Token", "token", { secret: true });
    new Setting(containerEl)
      .addButton((b) => b.setButtonText("Save and reconnect").setCta().onClick(async () => {
        const adapter = plugin.app.vault.adapter;
        const path = plugin.configPath();
        try {
          const existing = (await adapter.exists(path)) ? await adapter.read(path) : "";
          const r = mergeConfig(existing, draft);
          if (r.error) { if (errEl) errEl.setText(r.error); return; }
          const tmp = path + ".tmp";
          await adapter.write(tmp, r.text);
          try { await adapter.rename(tmp, path); } catch (e) { await adapter.remove(path); await adapter.rename(tmp, path); }
          await plugin.loadConfig();
          plugin.chat.reconnect();
          this.display();
        } catch (e) {
          if (errEl) errEl.setText(e && e.message ? e.message : String(e));
        }
      }));
    errEl = containerEl.createDiv({ cls: "mod-warning" });
    new Setting(containerEl).setName("Auto-save chats").setDesc(`Save the chat to ${CHAT_DIR}/ after every reply`)
      .addToggle((t) => t.setValue(plugin.settings.autoSaveChats !== false).onChange(async (v) => { plugin.settings.autoSaveChats = v; await plugin.persist(); }));
    new Setting(containerEl).setName("Private chat folder").setDesc("Chats whose last message was sent in private mode are saved here")
      .addText((t) => t.setValue(plugin.settings.privateFolder || PRIVATE_DIR).onChange(async (v) => { plugin.settings.privateFolder = String(v).trim().replace(/\/+$/, "") || PRIVATE_DIR; await plugin.persist(); }));
  }
}

// ---- plugin ----
class PaiChat extends Plugin {
  async onload() {
    let data = (await this.loadData()) || {};
    // one-time import of the former pai-chat plugin (settings, threads); paneId is never taken over
    let fromPaiChat = false;
    if (!(Array.isArray(data.threads) && data.threads.length) && !data.importedFrom) {
      const old = await this.readPaiChatState();
      if (old) { const { paneId: _p, ...o } = old; data = { ...data, ...o, importedFrom: PAICHAT_ID }; fromPaiChat = true; }
    }
    const { threads, activeId, paneId, inputHistory, chat, ...rest } = data;
    let imported = null;
    if (!fromPaiChat && !(Array.isArray(threads) && threads.length) && !rest.importedFrom) imported = await this.readRolodexState();
    this.settings = { ...DEFAULT_SETTINGS, ...(imported ? imported.settings : {}), ...rest };
    if (imported) this.settings.importedFrom = OLD_PLUGIN_ID;
    const hist = Array.isArray(inputHistory) ? inputHistory.filter((x) => typeof x === "string") : imported ? imported.history : [];
    this.history = new InputHistory(hist);
    this.paneId = typeof paneId === "string" && paneId ? paneId : "obsidian-" + Math.random().toString(36).slice(2, 10);
    this.store = imported && imported.threads.length ? ThreadStore.fromData({ threads: imported.threads, activeId: imported.activeId }) : ThreadStore.fromData({ chat, threads, activeId });
    this.chat = new ChatClient({ paneId: this.paneId });
    this.chat.onStatus = () => this.refreshViews(true);
    this.chat.onFrame = (f) => { this.onFrame(f).catch((e) => console.error("pai: frame failed", e)); };
    this.chat.onSessions = () => this.refreshSessions();
    if (this.registerHoverLinkSource) this.registerHoverLinkSource(VIEW_TYPE, { display: "PAI", defaultMod: false });
    this.registerView(VIEW_TYPE, (leaf) => new ChatView(leaf, this));
    this.addRibbonIcon("message-square", "PAI", () => this.activateView());
    this.addCommand({ id: "new-chat", name: "new chat", callback: () => this.newChat() });
    this.addCommand({
      id: "continue-chat",
      name: "continue in chat pane",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile && this.app.workspace.getActiveFile();
        if (!f || !new RegExp("^" + CHAT_DIR + "/.+\\.md$").test(f.path)) return false;
        if (!checking) this.continueChat(f.path);
        return true;
      },
    });
    this.addCommand({ id: "close-chat", name: "close chat", callback: () => this.closeChat() });
    this.addCommand({ id: "switch-session", name: "switch session", callback: () => this.openSessionMenu() });
    this.addCommand({ id: "open-chat", name: "open chat", callback: () => this.activateView() });
    this.addSettingTab(new PaiChatSettingTab(this.app, this));
    const startup = () => this.runMigration().catch((e) => console.error("pai: chat migration failed", e));
    if (this.app.workspace.onLayoutReady) this.app.workspace.onLayoutReady(startup); else startup();
    this.registerEvent(this.app.vault.on("rename", (f, old) => this.onChatNoteRenamed(f, old)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.onChatNoteDeleted(f)));
    const chip = () => this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((l) => l.view && l.view.updateChip && l.view.updateChip());
    this.registerEvent(this.app.workspace.on("active-leaf-change", chip));
    this.registerEvent(this.app.workspace.on("file-open", chip));
    await this.loadConfig();
    this.store.setDefaultSession(this.chat.config ? this.chat.config.session : "");
    this.syncSubscription();
    if (imported || fromPaiChat) await this.persist();
    if (fromPaiChat || this.configFromPaiChat) new Notice("PAI: settings and chats imported from pai-chat. The pai-chat plugin can be removed.");
    this.chat.connect();
  }

  onunload() { this.chat.disconnect(); }

  configDir() { return this.app.vault.configDir || ".obsidian"; }
  vaultName() { try { const v = this.app && this.app.vault; return (v && v.getName && v.getName()) || ""; } catch (e) { return ""; } }
  configPath() { return `${(this.manifest && this.manifest.dir) || this.configDir() + "/plugins/" + PLUGIN_ID}/${CONFIG_FILE}`; }
  paiChatDir() { return `${this.configDir()}/plugins/${PAICHAT_ID}`; }
  oldPluginDir() { return `${this.configDir()}/plugins/${OLD_PLUGIN_ID}`; }

  // data.json of the former pai-chat plugin (object), or null when there is none
  async readPaiChatState() {
    const a = this.app.vault.adapter;
    try {
      const p = `${this.paiChatDir()}/data.json`;
      if (!(await a.exists(p))) return null;
      const d = JSON.parse(await a.read(p));
      return d && typeof d === "object" && !Array.isArray(d) ? d : null;
    } catch (e) { return null; }
  }

  // chat parts of the rolodex-views data.json, or null when there is none
  async readRolodexState() {
    const a = this.app.vault.adapter;
    try {
      const p = `${this.oldPluginDir()}/data.json`;
      if (!(await a.exists(p))) return null;
      const r = importRolodexState(await a.read(p));
      return r.threads.length || r.history.length || Object.keys(r.settings).length ? r : null;
    } catch (e) { return null; }
  }

  // token never logged; a missing own aibroker.json is copied from rolodex-views once
  async loadConfig() {
    const adapter = this.app.vault.adapter;
    const path = this.configPath();
    try {
      if (!(await adapter.exists(path))) {
        const chatOld = `${this.paiChatDir()}/${CONFIG_FILE}`;
        const old = `${this.oldPluginDir()}/${CONFIG_FILE}`;
        if (await adapter.exists(chatOld)) { await adapter.write(path, await adapter.read(chatOld)); this.configFromPaiChat = true; }
        else if (await adapter.exists(old)) await adapter.write(path, await adapter.read(old));
      }
      if (!(await adapter.exists(path))) { this.chat.setConfig(null, "file missing"); return; }
      const r = parseConfig(await adapter.read(path));
      this.chat.vaultName = this.vaultName(); this.chat.setConfig(r.config, r.error ? `${path}: ${r.error}` : "");
    } catch (e) {
      this.chat.setConfig(null, `${path}: ${e && e.message ? e.message : e}`);
    }
  }

  // _chat -> Chat (private notes to the private folder), flat files into the tree, then relink threads. Returns moved count.
  async runMigration() {
    const pd = this.settings.privateFolder || PRIVATE_DIR;
    const n = await migrateLegacyChat(this.app, pd);
    const m = await migrateChatNotes(this.app);
    const ch = await relinkThreads(this.store, this.app.vault).catch((e) => { console.error("pai: chat relink failed", e); return false; });
    if (n || m || ch) { this.persist(); this.refreshViews(); }
    return n + m;
  }

  notePath() { const f = this.app.workspace.getActiveFile && this.app.workspace.getActiveFile(); return f ? f.path : ""; }

  async activateView() {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    ws.revealLeaf(leaf);
    return leaf.view;
  }

  async loadPrompts() {
    const a = this.app.vault.adapter;
    if (!(await a.exists(PROMPTS_PATH))) {
      if (!(await a.exists("_sources")) && a.mkdir) await a.mkdir("_sources");
      await a.write(PROMPTS_PATH, DEFAULT_PROMPTS);
    }
    return parsePrompts(await a.read(PROMPTS_PATH));
  }

  async insertPrompt() {
    const view = await this.activateView();
    const items = await this.loadPrompts();
    new PromptModal(this.app, items, (p) => {
      if (!view || !view.ta) return;
      view.setInput(resolvePrompt(p.text, this.notePath()));
      view.ta.focus();
    }).open();
  }

  get model() { return this.store.model(); }

  syncSubscription() {
    if (!this.chat || !this.store) return;
    const act = this.store.active();
    this.chat.setSubscription(this.store.threads.map((t) => t.session), act && act.session, this.store.threads.map((t) => ({ title: t.title, session: t.session })));
  }
  persist() { this.syncSubscription(); return this.saveData({ ...this.settings, paneId: this.paneId, ...this.store.toData(), inputHistory: this.history.items }); }

  sessionPickerOptions() {
    const th = this.store.active();
    return sessionOptions(this.chat.sessions, { current: th && th.session, own: this.chat.config && this.chat.config.session });
  }
  sessionMenuRows() {
    const th = this.store.active();
    return sessionMenuItems(this.chat.sessions, { current: th && th.session, own: this.chat.config && this.chat.config.session });
  }
  openSessionMenu() {
    const l = this.app.workspace.getLeavesOfType(VIEW_TYPE).find((x) => x.view && x.view.openSessionMenu);
    if (l) return l.view.openSessionMenu();
    return this.activateView().then(() => { const n = this.app.workspace.getLeavesOfType(VIEW_TYPE).find((x) => x.view && x.view.openSessionMenu); if (n) n.view.openSessionMenu(); });
  }
  refreshSessions() {
    for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) if (l.view && l.view.renderSession) l.view.renderSession();
  }
  setThreadSession(id) {
    if (!this.store.setSession(id)) return;
    this.persist();
    this.refreshViews();
  }

  async attachImages(files, now = Date.now()) {
    const th = this.store.active();
    const mode = threadMode(th, this.settings.chatMode);
    const tags = [];
    for (const f of files) {
      try {
        const { abs } = await saveImage(this.app, await f.arrayBuffer(), IMG_EXT[f.type], mode, this.settings.privateFolder, now);
        tags.push(imageTag(abs));
      } catch (e) { new Notice("PAI: image not saved"); console.error("pai: image save failed", e); }
    }
    return tags;
  }

  // ephemeral: screen snapshots live in memory only, never in the thread data or the chat note
  requestScreen() {
    const th = this.store.active();
    return this.chat.rawSend({ v: 1, type: "screen", session: th ? th.session : undefined });
  }
  async onFrame(f) {
    if (f && f.type === "screen") {
      (this.screens = this.screens || []).push({ session: String(f.session || ""), text: String(f.text || ""), image: typeof f.image === "string" && f.image ? f.image : "", ts: Date.now() });
      this.refreshViews();
      return;
    }
    if (f && f.type === "reply" && Array.isArray(f.images) && f.images.length) {
      try { f.imageFiles = await saveReplyImages(this.app, f.images, normMode(this.settings.chatMode), this.settings.privateFolder); } catch (e) { console.error("pai: reply image save failed", e); }
    }
    if (f) delete f.images;
    const th = this.store.route(f);
    if (!th) return;
    if (f.type === "reply" && parseProgress(f.text)) {
      this.refreshViews(); // transient: not persisted, not saved
      clearTimeout(this.progressTimer);
      this.progressTimer = setTimeout(() => this.refreshViews(), PROGRESS_TIMEOUT_MS + 500);
      return;
    }
    // the view renders the active thread: a reply applied to another open thread brings that thread into view
    if (f.type === "reply" && th.id !== this.store.activeId) this.store.switchTo(th.id);
    this.persist();
    this.refreshViews();
    if (f.type === "reply" && this.settings.autoSaveChats !== false) this.saveThread(th, true).catch((e) => console.error("pai: chat save failed", e));
  }

  newChat() { this.store.newThread(); this.persist(); this.refreshViews(); }
  switchChat(id) { if (this.store.switchTo(id)) { this.persist(); this.refreshViews(); } }
  closeChat() { if (this.store.close()) { this.persist(); this.refreshViews(); } }
  openSavedChat() {
    const notes = chatNotes(this.app.vault.getMarkdownFiles());
    if (!notes.length) { new Notice("PAI: no saved chats"); return; }
    new ChatNoteModal(this.app, notes, (path) => this.continueChat(path)).open();
  }
  async renameChat(title) {
    const th = this.store.active();
    if (!this.store.rename(this.store.activeId, title)) return;
    this.persist(); this.refreshViews();
    if (th && th.file) await this.renameChatNote(th).catch((e) => console.error("pai: chat note rename failed", e));
  }
  threadPath(th) { return chatFilePath(th.created, th.title, threadMode(th, this.settings.chatMode), this.settings.privateFolder); }
  // move the saved note to `want` (links kept); th.file is updated first so the vault rename event is a no-op
  async moveChatNote(th, want) {
    const a = this.app.vault.adapter, old = th.file;
    if (!(await a.exists(old))) { th.file = want; return; }
    const target = await uniquePath(a, want);
    await ensureDir(a, target.slice(0, target.lastIndexOf("/")));
    const f = this.app.vault.getAbstractFileByPath ? this.app.vault.getAbstractFileByPath(old) : null;
    th.file = target;
    try {
      if (f) await this.app.fileManager.renameFile(f, target); else await a.rename(old, target);
    } catch (e) { th.file = old; throw e; }
  }
  async renameChatNote(th) {
    const old = th.file;
    if (!(await this.app.vault.adapter.exists(old))) return;
    const want = this.threadPath(th);
    if (want !== old) await this.moveChatNote(th, want);
    await this.saveThread(th, true);
    this.refreshViews();
  }

  // a saved chat note renamed or moved in the vault stays linked to its thread
  onChatNoteRenamed(file, oldPath) {
    if (!file || !oldPath || !this.store) return;
    let hit = false;
    for (const th of this.store.threads) {
      if (th.file !== oldPath) continue;
      th.file = file.path;
      const base = chatNoteTitle(file.path);
      if (base) { th.title = base; th.auto = false; }
      hit = true;
    }
    if (hit) { this.persist(); this.refreshViews(); }
  }
  onChatNoteDeleted(file) {
    if (!file || !this.store) return;
    let hit = false;
    for (const th of this.store.threads) if (th.file === file.path) { delete th.file; hit = true; }
    if (hit) { this.persist(); this.refreshViews(); }
  }

  // write the thread to Chat/<yyyy>/<mm>/<date> <title>.md (private mode: Chat/Private/...); the same file is updated on re-save,
  // and moved (links kept) when the mode of the last user message flipped
  async saveThread(th = this.store.active(), quiet = false) {
    if (!th || !th.messages.length) { if (!quiet) new Notice("PAI: nothing to save"); return null; }
    const a = this.app.vault.adapter;
    const mode = threadMode(th, this.settings.chatMode);
    if (th.file) {
      const moved = modeMovedPath(th.file, mode, this.settings.privateFolder);
      if (moved !== th.file) await this.moveChatNote(th, moved);
    }
    if (!th.file) th.file = this.threadPath(th);
    await ensureDir(a, th.file.slice(0, th.file.lastIndexOf("/")));
    await a.write(th.file, threadMarkdown(th));
    this.persist();
    if (!quiet) new Notice("PAI: saved " + th.file);
    return th.file;
  }

  // load a saved chat note as a thread (an already known thread id is just switched to)
  async continueChat(path) {
    const parsed = parseChatNote(await this.app.vault.adapter.read(path));
    if (!parsed) { new Notice("PAI: not a chat note"); return null; }
    let th = this.store.get(parsed.id);
    if (!th) th = this.store.add({ ...parsed, auto: false, file: path });
    else this.store.switchTo(th.id);
    this.persist();
    await this.activateView();
    this.refreshViews();
    return th;
  }

  async toggleChatMode() {
    this.settings.chatMode = normMode(this.settings.chatMode) === "presenting" ? "private" : "presenting";
    await this.persist();
    this.refreshViews();
  }

  // shared by the chat view and the commands; returns true when the frame went out
  sendChat(text, attachNote) {
    const t = String(text || "").trim();
    if (!t) return false;
    const th = this.store.active();
    if (!th.session && this.chat.config) th.session = this.chat.config.session;
    this.store.autoTitle(th, t);
    const mode = normMode(this.settings.chatMode);
    const id = this.chat.send(this.store.outgoing(th, t, mode), this.store.context(th, attachNote ? docContext(this.notePath()) : undefined), th.session);
    if (id) this.model.addMine(id, t, Date.now(), mode);
    else {
      const why = this.chat.config ? "not connected" : "not configured";
      this.model.addFailed(t, why, Date.now(), mode);
      new Notice("PAI: " + why);
    }
    this.persist();
    this.refreshViews();
    return !!id;
  }

  clearChat() { this.model.clear(); this.persist(); this.refreshViews(); }

  refreshViews(statusOnly = false) {
    for (const l of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const v = l.view;
      if (!v) continue;
      if (v.renderStatus) v.renderStatus();
      if (!statusOnly && v.render) v.render();
    }
  }
}

// copy a message's markdown source to the clipboard
function copyMessage(m) {
  const text = String(m && m.text != null ? m.text : "");
  const cb = typeof navigator !== "undefined" && navigator.clipboard;
  if (!cb || !cb.writeText) { new Notice("Copy not available"); return Promise.resolve(false); }
  return Promise.resolve(cb.writeText(text)).then(() => { new Notice("Copied"); return true; }, () => { new Notice("Copy failed"); return false; });
}
function messageMenu(m) {
  const menu = new Menu();
  menu.addItem((it) => { it.setTitle("Copy message"); if (it.setIcon) it.setIcon("copy"); it.onClick(() => copyMessage(m)); });
  return menu;
}

module.exports = PaiChat;
Object.assign(PaiChat, {
  VIEW_TYPE, CHAT_DIR, PRIVATE_DIR, LEGACY_DIR, DEFAULT_SETTINGS, PaiChatSettingTab,
  parseConfig, mergeConfig, backoffDelay, docContext, normaliseMarkdown, escapeTablePipes, markNumericCells,
  parsePrompts, resolvePrompt, InputHistory, PromptModal, ChatClient, ChatModel, ThreadStore, ChatView, ChatNoteModal,
  normMode, modePrefix, modeChipState, attachChipState, sessionOptions, sessionMenuItems, sessionMenuTitle, copyMessage, messageMenu,
  IMG_EXT, attachmentDir, saveImage, imageTag, splitImageTags, saveReplyImages, renderImages,
  chatFilePath, threadMode, modeMovedPath, migrateChatNotes, migrateLegacyChat, importRolodexState,
  threadMarkdown, parseChatNote, parseChatTag, parseProgress, chatNotes, relinkThreads,
});
