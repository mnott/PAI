/**
 * `pai vm shot`: screenshot + DOM check of a URL rendered inside a vmac guest.
 * The guest side is scripts/vm-shot.mjs (TASK vm-shot in the Vmacfile); the
 * pure helpers here (URL rewriting, name/paths, selector check) are unit-tested.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { CliError, type CommandDef, type RunContext } from "../define.js";
import { readOrCreateCockpitToken, vmBridgeAddress } from "../../router/cockpit-auth.js";
import { routerPort } from "../../router/router.js";

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * The URL as the guest must open it: a loopback host becomes the host's VM
 * bridge address (the guest's own loopback is the guest), and when it is the
 * cockpit (port `cockpitPort`) the cockpit token is appended as ?token=.
 */
export function rewriteForGuest(raw: string, bridge: string, cockpitPort: number, token?: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError(`not a URL: ${raw}`, "pai vm shot http://127.0.0.1:8790/cockpit");
  }
  if (!/^https?:$/.test(u.protocol)) throw new CliError(`only http(s) URLs: ${raw}`);
  if (!LOOPBACK_NAMES.has(u.hostname)) return u.toString();
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  u.hostname = bridge;
  if (port === cockpitPort && token && !u.searchParams.has("token")) u.searchParams.set("token", token);
  return u.toString();
}

/** A selector the guest DOM check understands: tag, #id, .class or tag#id / tag.class. */
export function validSelector(s: string): boolean {
  return /^[a-z][a-z0-9-]*?(?:#[\w-]+|\.[\w-]+)?$|^[#.][\w-]+$/i.test(s);
}

/** Output PNG path: --out, else <dir or TMPDIR>/vm-shot-<stamp>.png; the DOM JSON sits next to it. */
export function shotPaths(out: string | undefined, env: NodeJS.ProcessEnv, now: Date = new Date()): { png: string; json: string; name: string } {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  let png = out ? resolve(out) : join(env.TMPDIR || tmpdir(), `vm-shot-${stamp}.png`);
  if (!/\.png$/i.test(png)) png = join(png, `vm-shot-${stamp}.png`);
  const base = png.replace(/\.png$/i, "");
  return { png, json: `${base}.dom.json`, name: basename(base).replace(/[^\w.-]/g, "_") };
}

/** Argument list handed to `vmac run pai vm-shot`: url, result name, size, selectors. */
export function vmacArgs(guestUrl: string, name: string, width: number, height: number, selectors: string[]): string[] {
  return ["run", "pai", "vm-shot", guestUrl, name, String(width), String(height), ...selectors];
}

async function shotCmd(ctx: RunContext): Promise<number> {
  const raw = ctx.args.URL as string | undefined;
  if (!raw) throw new CliError("URL required", "pai vm shot http://127.0.0.1:8790/cockpit");
  const width = Number(ctx.opts.width ?? 1280);
  const height = Number(ctx.opts.height ?? 800);
  if (!(width > 0 && height > 0)) throw new CliError("--width/--height must be positive numbers");
  const selectors = ctx.multi?.dom ?? [];
  for (const s of selectors) if (!validSelector(s)) throw new CliError(`unsupported selector "${s}"`, "use a tag, #id, .class, tag#id or tag.class");
  const bridge = vmBridgeAddress();
  if (!bridge) {
    throw new CliError(
      "no VM bridge interface (bridge100/vmnet) on this host: no VM is running, or the cockpit is not bound to it",
      "start a VM (vmac up pai), set PAI_COCKPIT_BIND=vmbridge or router.bind: vmbridge, then pai router restart"
    );
  }
  const port = routerPort();
  const guestUrl = rewriteForGuest(raw, bridge, port, readOrCreateCockpitToken());
  const paths = shotPaths(ctx.opts.out as string | undefined, process.env);
  const argv = vmacArgs(guestUrl, paths.name, width, height, selectors);
  if (ctx.dryRun) {
    // the token is not echoed
    console.log(`vmac ${argv.map((a) => a.replace(/token=[^&\s]+/, "token=…")).join(" ")}`);
    console.log(`-> ${paths.png}\n-> ${paths.json}`);
    return 0;
  }
  const r = spawnSync("vmac", argv, { stdio: ["ignore", "inherit", "inherit"], timeout: 600_000 });
  if (r.error) throw new CliError(`vmac failed: ${r.error.message}`, "vmac doctor");
  const results = join(process.env.VMAC_HOME || join(homedir(), ".vmac"), "projects", "pai", "results");
  mkdirSync(dirname(paths.png), { recursive: true });
  for (const [from, to] of [[`${paths.name}.png`, paths.png], [`${paths.name}.dom.json`, paths.json]] as const) {
    if (existsSync(join(results, from))) copyFileSync(join(results, from), to);
  }
  if (!existsSync(paths.png)) throw new CliError(`vm shot produced no PNG (vmac exit ${r.status})`, "vmac build . --project pai, then retry; see ~/.vmac/projects/pai/results/vm-shot.log");
  console.log(`png:  ${paths.png}`);
  if (existsSync(paths.json)) {
    console.log(`dom:  ${paths.json}`);
    const j = JSON.parse(readFileSync(paths.json, "utf8")) as { ok: boolean; checks: { selector: string; present: boolean; count: number; text: string }[] };
    for (const c of j.checks) console.log(`  ${c.present ? "+" : "-"} ${c.selector} x${c.count}${c.text ? ` "${c.text}"` : ""}`);
    if (!j.ok) return 1;
  }
  return r.status === 0 ? 0 : 1;
}

export const vmCommand: CommandDef = {
  name: "vm",
  summary: "Render and check a UI inside a vmac guest (never on the host screen)",
  description:
    "UI proof for workers: `pai vm shot <url>` loads the URL in the guest of the `pai` vmac project (headless WKWebView, no window) and writes a PNG plus a DOM check JSON (selector present, element count, text snippet). A loopback host in the URL is rewritten to the host's VM bridge address; for the cockpit the token is appended. The cockpit must listen on the bridge: set PAI_COCKPIT_BIND=vmbridge (or router.bind: vmbridge) and restart the router; non-loopback requests then need the cockpit token. Build the image once with `vmac build . --project pai`. The DOM check runs on the served HTML (tag, #id, .class selectors); script-built elements are visible in the PNG only.",
  examples: [
    "pai vm shot http://127.0.0.1:8790/cockpit",
    "pai vm shot http://127.0.0.1:8790/cockpit --dom '#lanes' --dom table --out $TMPDIR/cockpit.png",
    "pai vm shot http://127.0.0.1:8790/cockpit/flow --width 1920 --height 1080 --dry-run",
  ],
  subcommands: [
    {
      name: "shot",
      summary: "Screenshot a URL in a VM and check its DOM",
      description: "Rewrites loopback hosts to the VM bridge address (cockpit token appended), runs vmac task vm-shot, and copies <out>.png and <out>.dom.json to --out (default: the worker scratch dir, $TMPDIR). Exit 1 when a --dom selector is missing. --dry-run prints the vmac call without starting anything.",
      args: [{ name: "URL", summary: "http(s) URL; 127.0.0.1/localhost is rewritten to the bridge", required: true }],
      options: [
        { name: "out", type: "string", value: "FILE", summary: "PNG path (the DOM JSON goes next to it as .dom.json); default $TMPDIR/vm-shot-<time>.png" },
        { name: "width", type: "number", value: "N", default: 1280, summary: "Viewport width" },
        { name: "height", type: "number", value: "N", default: 800, summary: "Viewport height" },
        { name: "dom", type: "string", value: "SELECTOR", repeatable: true, summary: "Selector that must be present (tag, #id, .class); repeatable" },
      ],
      examples: ["pai vm shot http://127.0.0.1:8790/cockpit", "pai vm shot http://127.0.0.1:8790/cockpit --dom '#lanes' --dom table --out $TMPDIR/c.png"],
      run: shotCmd,
    },
  ],
};
