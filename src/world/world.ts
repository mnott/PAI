/**
 * world.ts — per-repo world model core.
 *
 * Stores a small, deterministic, model-free "world model" of a repo under
 * <repo>/.pai/world/ (gitignored): map.md, conventions.md, recipes.md, traps.md.
 * Workers' prompts and `pai world` depend on the file format and the prompt
 * block contract exported here.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const WORLD_FILES = ["map.md", "conventions.md", "recipes.md", "traps.md"] as const;
export const CAP_LINES = 150;

/**
 * Read-side repo for the world model: the run dir when it has .pai/world, else the
 * main checkout of the same repo (worktrees do not carry the gitignored world dir).
 */
export function resolveWorldRepo(repo: string): string {
  if (existsSync(join(repo, ".pai", "world"))) return repo;
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (common) {
      const main = dirname(common);
      if (main !== repo && existsSync(join(main, ".pai", "world"))) return main;
    }
  } catch {
    /* not a git repo */
  }
  return repo;
}

export const worldDir = (repo: string): string => join(repo, ".pai", "world");

export interface WorldDeps {
  git?: (repo: string, args: string[]) => string;
  now?: () => Date;
  graphModules?: (repo: string) => { dir: string; summary?: string }[];
}

export interface GrowInput {
  touched: string[];
  commands?: { cmd: string; exit: number }[];
  traps?: string[];
}

const defaultGit = (repo: string, args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

const SKIP_DIRS = new Set(["node_modules", ".git", "dist"]);

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function readWorldFile(repo: string, name: string): string {
  const p = join(worldDir(repo), name);
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function writeWorldFile(repo: string, name: string, content: string): void {
  writeFileSync(join(worldDir(repo), name), content, "utf8");
}

function mostTouchedFiles(repo: string, git: (repo: string, args: string[]) => string): { path: string; count: number }[] {
  let out = "";
  try {
    out = git(repo, ["log", "--no-merges", "--name-only", "--pretty=format:@@%s"]);
  } catch {
    return [];
  }
  const counts = new Map<string, number>();
  let skip = false;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("@@")) {
      skip = /^@@chore: release/.test(line);
      continue;
    }
    if (skip) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const files: { path: string; count: number }[] = [];
  for (const [path, count] of counts) {
    if (existsSync(join(repo, path))) files.push({ path, count });
  }
  files.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));
  return files.slice(0, 30);
}

function topLevelEntries(repo: string, deps?: WorldDeps): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(repo, { withFileTypes: true })
      .filter((e) => !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const modules = deps?.graphModules?.(repo) ?? [];
  const byDir = new Map(modules.map((m) => [m.dir, m.summary]));
  const lines: string[] = [];
  for (const name of entries) {
    const isDir = (() => {
      try {
        return statSync(join(repo, name)).isDirectory();
      } catch {
        return false;
      }
    })();
    if (isDir) {
      const summary = byDir.get(name);
      lines.push(`- ${name}/${summary ? ` — ${summary}` : ""}`);
    } else {
      lines.push(`- ${name}`);
    }
  }
  return lines;
}

function countFiles(dir: string): number {
  let n = 0;
  let ents;
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
    if (e.isDirectory()) n += countFiles(join(dir, e.name));
    else n++;
  }
  return n;
}

function firstCommentLine(dir: string): string | null {
  for (const name of ["index.ts", "index.mts", "index.js", "README.md"]) {
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split(/\r?\n/).slice(0, 15)) {
      const l = raw.trim();
      if (!l || l === "/**" || l === "/*" || l === "*/" || /^-{3,}$/.test(l) || l.startsWith("#!")) continue;
      if (name === "README.md") {
        const t = l.replace(/^#+\s*/, "").trim();
        if (t) return t.slice(0, 120);
        continue;
      }
      const m = l.match(/^(?:\/\*\*?|\/\/|\*)\s*(.+?)\s*(?:\*\/)?$/);
      if (m && m[1]) return m[1].slice(0, 120);
      break; // first code line reached without a comment
    }
  }
  return null;
}

function sourceAreas(repo: string, deps?: WorldDeps): string[] {
  const src = join(repo, "src");
  let names: string[] = [];
  try {
    names = readdirSync(src, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith("."))
      .map((e) => `src/${e.name}`)
      .sort();
  } catch {
    return [];
  }
  for (const extra of ["src/workers/run", "src/hooks/ts/lib"]) {
    if (existsSync(join(repo, extra)) && !names.includes(extra)) names.push(extra);
  }
  names.sort();
  const byDir = new Map((deps?.graphModules?.(repo) ?? []).map((m) => [m.dir.replace(/\/$/, ""), m.summary]));
  const lines: string[] = [];
  for (const d of names.slice(0, 40)) {
    const purpose = byDir.get(d) || firstCommentLine(join(repo, d));
    lines.push(`- ${d}/ (${countFiles(join(repo, d))} files)${purpose ? ` — ${purpose}` : ""}`);
  }
  return lines;
}

function entryPoints(repo: string): string[] {
  const pkg = readJson(join(repo, "package.json"));
  if (!pkg) return [];
  const lines: string[] = [];
  if (pkg.bin) {
    const bins = typeof pkg.bin === "string" ? [pkg.bin] : Object.values(pkg.bin);
    for (const b of bins) if (typeof b === "string") lines.push(`- bin: ${b}`);
  }
  if (typeof pkg.main === "string") lines.push(`- main: ${pkg.main}`);
  return lines;
}

function conventionsContent(repo: string, git: (repo: string, args: string[]) => string): string {
  const pkg = readJson(join(repo, "package.json"));
  const lines: string[] = ["# Conventions", ""];
  const scripts = pkg?.scripts ?? {};
  const interesting = Object.entries(scripts).filter(([k]) => /test|typecheck|tsc|build|lint/i.test(k));
  if (interesting.length) {
    lines.push("## Scripts");
    for (const [k, v] of interesting) lines.push(`- ${k}: ${v}`);
    lines.push("");
  }
  const devDeps = { ...(pkg?.devDependencies ?? {}), ...(pkg?.dependencies ?? {}) };
  const runner = devDeps.vitest ? "vitest" : devDeps.jest ? "jest" : null;
  if (runner) lines.push(`- Test runner: ${runner}`);
  let conventional = false;
  try {
    const subjects = git(repo, ["log", "--pretty=format:%s", "-20"]).split(/\r?\n/).filter(Boolean);
    if (subjects.length) {
      const match = subjects.filter((s) => /^(feat|fix|chore|docs|refactor)/.test(s)).length;
      conventional = match > subjects.length / 2;
    }
  } catch {
    conventional = false;
  }
  if (conventional) lines.push("- Commit style: conventional commits");
  if (existsSync(join(repo, "tests", "KEPT.md"))) {
    lines.push("- tests/KEPT.md rule: every committed test file needs an entry in tests/KEPT.md with evidence");
  }
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

export function initWorld(repo: string, deps?: WorldDeps): { written: string[] } {
  const git = deps?.git ?? defaultGit;
  const dir = worldDir(repo);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];

  const mapLines: string[] = ["# Repo map", "", "## Top-level entries"];
  const entries = topLevelEntries(repo, deps);
  mapLines.push(...(entries.length ? entries : ["- (none)"]));
  const areas = sourceAreas(repo, deps);
  if (areas.length) mapLines.push("", "## Source areas", ...areas);
  mapLines.push("", "## Entry points");
  const eps = entryPoints(repo);
  mapLines.push(...(eps.length ? eps : ["- (none)"]));
  mapLines.push("", "## Most touched files");
  const touched = mostTouchedFiles(repo, git);
  mapLines.push(...(touched.length ? touched.map((t) => `- ${t.path} (${t.count})`) : ["- (none)"]));
  writeWorldFile(repo, "map.md", mapLines.join("\n") + "\n");
  written.push("map.md");

  writeWorldFile(repo, "conventions.md", conventionsContent(repo, git));
  written.push("conventions.md");

  const recipesPath = join(dir, "recipes.md");
  if (!existsSync(recipesPath)) {
    writeWorldFile(repo, "recipes.md", "# Recipes\n");
    written.push("recipes.md");
  } else {
    written.push("recipes.md");
  }

  const trapsPath = join(dir, "traps.md");
  if (!existsSync(trapsPath)) {
    writeWorldFile(repo, "traps.md", "# Traps\n");
    written.push("traps.md");
  } else {
    written.push("traps.md");
  }

  return { written };
}

const RECIPE_RE = /\b(vitest|jest|tsc|npm (run )?(test|build|typecheck|lint)|pnpm|bun test|node --test)\b/;

function normaliseCmd(cmd: string): string {
  let c = cmd.trim().replace(/\s+/g, " ");
  c = c.replace(/^cd\s+\S+\s*&&\s*/, "");
  return c;
}

function parseMostTouchedSection(content: string): { path: string; count: number }[] {
  const m = content.match(/## Most touched files\n([\s\S]*?)(?:\n## |$)/);
  if (!m) return [];
  const out: { path: string; count: number }[] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^- (.+?) \((\d+)\)\s*$/);
    if (mm) out.push({ path: mm[1], count: Number(mm[2]) });
  }
  return out;
}

function recipesFromContent(content: string): string[] {
  const lines = content.split(/\r?\n/).filter((l) => l.startsWith("- `"));
  const out: string[] = [];
  for (const l of lines) {
    const m = l.match(/^- `(.+)`\s*$/);
    if (m) out.push(m[1]);
  }
  return out;
}

function trapsFromContent(content: string): string[] {
  const lines = content.split(/\r?\n/).filter((l) => l.startsWith("- "));
  return lines.map((l) => l.slice(2).trim()).filter(Boolean);
}

export function growWorld(repo: string, input: GrowInput, deps?: WorldDeps): void {
  const dir = worldDir(repo);
  if (!existsSync(dir)) return;
  const now = deps?.now?.() ?? new Date();
  const iso = now.toISOString().slice(0, 10);

  // map.md
  const mapPath = join(dir, "map.md");
  if (existsSync(mapPath)) {
    const content = readFileSync(mapPath, "utf8");
    const touched = parseMostTouchedSection(content);
    const byPath = new Map(touched.map((t) => [t.path, t.count]));
    for (const p of input.touched) {
      byPath.set(p, (byPath.get(p) ?? 0) + 1);
    }
    const sorted = [...byPath.entries()]
      .map(([path, count]) => ({ path, count }))
      .sort((a, b) => b.count - a.count || a.path.localeCompare(b.path))
      .slice(0, 30);
    const section = "## Most touched files\n" + (sorted.length ? sorted.map((t) => `- ${t.path} (${t.count})`).join("\n") : "- (none)") + "\n";
    let newContent: string;
    if (/## Most touched files/.test(content)) {
      newContent = content.replace(/## Most touched files\n[\s\S]*?(?=\n## |$)/, section);
    } else {
      newContent = content.replace(/\s*$/, "\n\n" + section);
    }
    writeFileSync(mapPath, newContent, "utf8");
  }

  // recipes.md
  if (input.commands && input.commands.length) {
    const recipesPath = join(dir, "recipes.md");
    const existing = existsSync(recipesPath) ? recipesFromContent(readFileSync(recipesPath, "utf8")) : [];
    const kept: string[] = [];
    for (const cmd of existing) {
      const norm = normaliseCmd(cmd);
      if (RECIPE_RE.test(norm)) kept.push(norm);
    }
    for (const c of input.commands) {
      if (c.exit !== 0) continue;
      const norm = normaliseCmd(c.cmd);
      if (!RECIPE_RE.test(norm)) continue;
      // move to end (recurrence)
      const idx = kept.indexOf(norm);
      if (idx >= 0) kept.splice(idx, 1);
      kept.push(norm);
    }
    // dedupe (keep last occurrence position)
    const deduped: string[] = [];
    for (const c of kept) {
      const i = deduped.indexOf(c);
      if (i >= 0) deduped.splice(i, 1);
      deduped.push(c);
    }
    // cap: drop oldest (top)
    const maxBody = CAP_LINES - 1; // header line
    const capped = deduped.slice(-maxBody);
    const content = "# Recipes\n" + capped.map((c) => `- \`${c}\``).join("\n") + (capped.length ? "\n" : "");
    writeFileSync(recipesPath, content, "utf8");
  }

  // traps.md
  if (input.traps && input.traps.length) {
    const trapsPath = join(dir, "traps.md");
    const existing = existsSync(trapsPath) ? trapsFromContent(readFileSync(trapsPath, "utf8")) : [];
    const newTraps: string[] = [];
    for (const t of input.traps) {
      const text = t.replace(/\s+/g, " ").trim().slice(0, 200);
      if (!text) continue;
      newTraps.push(`- ${iso} ${text}`);
    }
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const line of [...newTraps, ...existing]) {
      const key = line.replace(/^- \d{4}-\d{2}-\d{2} /, "");
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(line);
    }
    const maxBody = CAP_LINES - 1;
    const capped = merged.slice(0, maxBody);
    const content = "# Traps\n" + (capped.length ? capped.join("\n") + "\n" : "");
    writeFileSync(trapsPath, content, "utf8");
  }
}

export function extractCommands(transcriptJsonl: string): { cmd: string; exit: number }[] {
  const toolUseById = new Map<string, string>();
  const results: { tool_use_id: string; is_error: boolean; text: string }[] = [];
  for (const rawLine of transcriptJsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      continue;
    }
    if (evt?.type === "assistant") {
      const content = evt?.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_use" && block?.name === "Bash" && typeof block?.input?.command === "string") {
            toolUseById.set(block.id, block.input.command);
          }
        }
      }
    } else if (evt?.type === "user") {
      const content = evt?.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_result" && typeof block?.tool_use_id === "string") {
            const text = typeof block?.content === "string"
              ? block.content
              : Array.isArray(block?.content)
                ? block.content.map((b: any) => (typeof b === "string" ? b : b?.text ?? "")).join("")
                : "";
            results.push({ tool_use_id: block.tool_use_id, is_error: !!block?.is_error, text });
          }
        }
      }
    }
  }
  const out: { cmd: string; exit: number }[] = [];
  for (const r of results) {
    const cmd = toolUseById.get(r.tool_use_id);
    if (!cmd) continue;
    let exit = 0;
    const m = r.text.match(/Exit code (\d+)/);
    if (r.is_error) {
      exit = m ? Number(m[1]) : 1;
    } else if (m && Number(m[1]) !== 0) {
      exit = Number(m[1]);
    }
    out.push({ cmd, exit });
  }
  return out;
}

export function trapsFromLedger(lines: string[], sinceIso?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (!/MERGE REVERTED|DENY|denied/i.test(line)) continue;
    if (sinceIso) {
      // ledger lines may carry an ISO timestamp; if present and before since, skip
      const m = line.match(/(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/);
      if (m && m[1] < sinceIso) continue;
    }
    const text = line.slice(0, 160);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function worldPromptBlock(repo: string, maxChars = 8000): string | null {
  repo = resolveWorldRepo(repo);
  const dir = worldDir(repo);
  if (!existsSync(dir)) return null;
  const files = ["conventions.md", "recipes.md", "traps.md", "map.md"];
  const sections: { name: string; content: string }[] = [];
  let any = false;
  for (const name of files) {
    const content = readWorldFile(repo, name);
    const body = content.split(/\r?\n/).filter((l) => l.trim() && !/^#+\s*$/.test(l.trim())).join("\n").trim();
    // header-only means only the "# Name" line remains
    const nonHeader = content.split(/\r?\n/).filter((l) => l.trim() && !/^#\s*(Repo map|Conventions|Recipes|Traps)\s*$/.test(l.trim()));
    if (nonHeader.length === 0) continue;
    any = true;
    sections.push({ name, content: content.trimEnd() });
  }
  if (!any) return null;
  const header = "Repo world model (read first; do not re-explore what it answers):\n";
  const render = (secs: { name: string; content: string }[]): string =>
    header + secs.map((s) => `### ${s.name}\n${s.content}`).join("\n");
  let total = render(sections);
  if (total.length <= maxChars) return total;
  // truncate the map section first
  const mapIdx = sections.findIndex((s) => s.name === "map.md");
  if (mapIdx >= 0) {
    const map = sections[mapIdx];
    const others = sections.filter((_, i) => i !== mapIdx);
    const othersText = others.map((s) => `### ${s.name}\n${s.content}`).join("\n");
    const budget = maxChars - header.length - othersText.length - 2;
    if (budget > 0) {
      const truncated = map.content.slice(0, budget);
      total = header + othersText + `\n### map.md\n${truncated}`;
      if (total.length <= maxChars) return total;
    }
    // drop map entirely
    total = header + othersText;
    if (total.length <= maxChars) return total;
  }
  // drop trailing lines of others
  const others = sections.filter((s) => s.name !== "map.md");
  for (let i = others.length - 1; i >= 0; i--) {
    const kept = others.slice(0, i + 1);
    const t = header + kept.map((s) => `### ${s.name}\n${s.content}`).join("\n");
    if (t.length <= maxChars) return t;
  }
  return null;
}

export function withWorld(prompt: string, repo: string, opts?: { noWorld?: boolean; maxChars?: number }): string {
  if (opts?.noWorld) return prompt;
  const block = worldPromptBlock(repo, opts?.maxChars);
  if (!block) return prompt;
  return block + "\n\n" + prompt;
}

export function worldStats(repo: string): { file: string; lines: number; bytes: number; mtime: string | null }[] {
  repo = resolveWorldRepo(repo);
  const dir = worldDir(repo);
  const out: { file: string; lines: number; bytes: number; mtime: string | null }[] = [];
  for (const name of WORLD_FILES) {
    const p = join(dir, name);
    if (!existsSync(p)) {
      out.push({ file: name, lines: 0, bytes: 0, mtime: null });
      continue;
    }
    const content = readFileSync(p, "utf8");
    const st = statSync(p);
    out.push({
      file: name,
      lines: content.split(/\r?\n/).length,
      bytes: Buffer.byteLength(content, "utf8"),
      mtime: st.mtime.toISOString(),
    });
  }
  return out;
}

export function showWorld(repo: string): string {
  repo = resolveWorldRepo(repo);
  const dir = worldDir(repo);
  if (!existsSync(dir)) return "no world model: run pai world init";
  const parts: string[] = [];
  let any = false;
  for (const name of WORLD_FILES) {
    const content = readWorldFile(repo, name);
    if (!content.trim()) continue;
    any = true;
    parts.push(`== ${name} ==\n${content.trimEnd()}`);
  }
  if (!any) return "no world model: run pai world init";
  return parts.join("\n\n");
}
