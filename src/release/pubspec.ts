/**
 * pubspec.yaml (Flutter/Dart) projects: the release flow is bump + changelog +
 * commit + annotated tag + push, no npm pack and no GitHub Release. The version
 * line is `x.y.z+build`; a patch release bumps both parts together
 * (1.1.24+42 -> 1.1.25+43).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface PubspecFacts {
  name: string;
  /** The full `x.y.z+build` line value. */
  raw: string;
}

/** Parse the `version:` line of a pubspec.yaml file; null when absent or malformed. */
export function parsePubspecVersion(content: string): { version: string; build?: number } | null {
  const m = content.match(/^version:\s*["']?([0-9]+\.[0-9]+\.[0-9]+)(\+([0-9]+))?["']?\s*$/m);
  if (!m) return null;
  return { version: m[1], build: m[3] !== undefined ? Number(m[3]) : undefined };
}

/** Read the repo's pubspec facts; null when there is no readable pubspec.yaml with a name and version line. */
export function readPubspec(repo: string): PubspecFacts | null {
  const f = join(repo, "pubspec.yaml");
  if (!existsSync(f)) return null;
  let content: string;
  try {
    content = readFileSync(f, "utf8");
  } catch {
    return null;
  }
  const nameMatch = content.match(/^name:\s*["']?([A-Za-z0-9_-]+)["']?\s*$/m);
  const v = parsePubspecVersion(content);
  if (!v || !nameMatch) return null;
  return { name: nameMatch[1], raw: `${v.version}${v.build !== undefined ? `+${v.build}` : ""}` };
}

/** Next pubspec version for patch|minor|major or an explicit x.y.z: the build number moves with the bump (1.1.24+42 -> 1.1.25+43). */
export function bumpPubspec(current: string, bump: string): string {
  const m = current.match(/^(\d+)\.(\d+)\.(\d+)(\+(\d+))?$/);
  if (!m) throw new Error(`current pubspec version is not x.y.z(+build): ${current}`);
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const build = m[5] !== undefined ? Number(m[5]) : undefined;
  let next: string;
  if (bump === "major") next = `${major + 1}.0.0`;
  else if (bump === "minor") next = `${major}.${minor + 1}.0`;
  else if (bump === "patch") next = `${major}.${minor}.${patch + 1}`;
  else if (/^\d+\.\d+\.\d+$/.test(bump)) next = bump;
  else throw new Error(`--bump must be patch, minor, major or x.y.z (got "${bump}")`);
  return build !== undefined ? `${next}+${build + 1}` : next;
}

/** Write the new version back into pubspec.yaml, preserving everything else. */
export function writePubspecVersion(content: string, newRaw: string): string {
  if (!/^version:\s*.*$/m.test(content)) throw new Error("pubspec.yaml has no version: line");
  return content.replace(/^version:\s*.*$/m, `version: ${newRaw}`);
}

/** The CHANGELOG.md entry for a release: `## <x.y.z> (<build>) — <body>`; prepended below the `# Changelog` header. */
export function changelogEntry(rawVersion: string, body: string): string {
  const m = rawVersion.match(/^(\d+\.\d+\.\d+)(\+(\d+))?$/);
  if (!m) throw new Error(`not a pubspec version: ${rawVersion}`);
  return `## ${m[1]}${m[3] !== undefined ? ` (${m[3]})` : ""} — ${body}`;
}

/** Prepend an entry to CHANGELOG.md, keeping the leading `# Changelog` header if present. */
export function prependChangelog(changelog: string, entry: string): string {
  const lines = changelog.split("\n");
  if (lines[0]?.startsWith("# ")) return [lines[0], "", entry, ...lines.slice(1)].join("\n");
  return `# Changelog\n\n${entry}\n\n${changelog}`;
}

/** True when the changelog already has a heading for this version: "## x.y.z (build)", "## x.y.z+build" or "## x.y.z". */
export function hasChangelogSection(changelog: string, rawVersion: string): boolean {
  const [x, b] = rawVersion.split("+");
  const esc = (t: string): string => t.replace(/[.+]/g, "\\$&");
  const alt = b !== undefined ? `(?:\\s*\\(${esc(b)}\\)|\\+${esc(b)})` : "";
  return new RegExp(`^##\\s+v?${esc(x)}${alt}(?![\\w.+])`, "m").test(changelog);
}
