/**
 * flow-shot.ts — renders the cockpit flow page for a given flow.json fixture to
 * a PNG through WebKit, via a small Swift command-line helper (scripts/swift-shot.swift):
 * headless WKWebView, no window ever shown. Chosen over safaridriver because that
 * needs a running Safari instance and a login session; WKWebView renders offscreen.
 *
 * The page HTML comes from src/router/cockpit-flow-page.ts and the fixture is served
 * from a local file server on 127.0.0.1 inside the VM — never the host router.
 *
 * Usage: npx tsx scripts/flow-shot.ts --fixture <flow.json> [--window 24h]
 *        [--open all|none|<comma,separated,lanes>] [--width 1920] [--height 1080]
 *        [--out <png>]   (default out: flow-shot.png next to the fixture)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { flowPageHtml } from "../src/router/cockpit-flow-page.js";

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return def;
}

const fixturePath = arg("fixture");
if (!fixturePath) {
  console.error("usage: flow-shot --fixture <flow.json> [--window 24h] [--open all|none|lanes] [--width N] [--height N] [--out png]");
  process.exit(2);
}
const window = arg("window", "24h")!;
const openArg = arg("open", "all")!;
const width = Number(arg("width", "1920"));
const height = Number(arg("height", "1080"));
let outPath = arg("out");

// fold state: the page reads it from the URL hash, so bake it into the served HTML
function openHash(open: string): string {
  if (open === "all") return "#open=all&closed=none";
  if (open === "none") return "#open=none&closed=all";
  return `#open=${encodeURIComponent(open)}&closed=none`;
}

// serve the fixture + page from a local server so fetch("/cockpit/flow.json?...") works as-is
const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
let html = flowPageHtml();
html = html.replace("</body>", `<script>location.hash="${openHash(openArg)}";</script></body>`);

const server = createServer((req, res) => {
  if (req.url?.startsWith("/cockpit/flow.json")) {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(fixture));
  } else {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  }
});

async function main(): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  // write the served page to a temp file the Swift helper can load by URL
  const tmpDir = join(process.cwd(), ".pai-scratch");
  mkdirSync(tmpDir, { recursive: true });
  const pageFile = join(tmpDir, `flow-page-${process.pid}.html`);
  // rewrite the absolute fetch to our server so it works when loaded as a file URL too
  writeFileSync(pageFile, html.replace('fetch(url', `fetch("http://127.0.0.1:${port}/cockpit/flow.json?window=${window}"`));

  if (!outPath) outPath = join(dirname(fixturePath), `${window}.png`);
  mkdirSync(dirname(outPath), { recursive: true });

  const helper = join(process.cwd(), "scripts", "swift-shot");
  if (!existsSync(helper)) {
    console.error(`missing ${helper} — build it: swiftc -O -o scripts/swift-shot scripts/swift-shot.swift`);
    process.exit(1);
  }

  const r = spawnSync(helper, [pageFile, outPath, String(width), String(height)], { stdio: "inherit" });
  server.close();
  if (r.status !== 0) { console.error(`swift-shot failed (${r.status})`); process.exit(r.status ?? 1); }
  console.log(`rendered ${outPath} from ${fixturePath} (window=${window}, open=${openArg}, ${width}x${height})`);
}

main().catch((e) => { console.error(e.message); server.close(); process.exit(1); });
