#!/usr/bin/env node
// vm-shot.mjs — runs INSIDE the vmac guest: screenshot a URL headlessly (scripts/swift-shot.swift, WKWebView,
// never a window) and write a DOM check JSON next to it. Args (positional, from `pai vm shot` via the vmac TASK):
//   <url> <out-prefix> <width> <height> [selector ...]
// Writes <out-prefix>.png and <out-prefix>.dom.json = { url, ok, checks: [{ selector, present, count, text }] }.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const [url, prefix, width = "1280", height = "800", ...selectors] = process.argv.slice(2);
if (!url || !prefix) {
  console.error("usage: vm-shot.mjs <url> <out-prefix> [width] [height] [selector...]");
  process.exit(2);
}
const swiftShot = new URL("./swift-shot", import.meta.url).pathname;
execFileSync(swiftShot, [url, `${prefix}.png`, width, height], { stdio: "inherit" });

const checks = [];
let ok = true;
let html = "";
try {
  const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
  html = await r.text();
} catch (e) {
  ok = false;
  console.error(`dom fetch failed: ${e.message}`);
}
// Static DOM check on the served HTML: element count by tag/#id/.class simple selectors, text snippet of the first hit.
for (const selector of selectors) {
  const m = /^([a-z][a-z0-9-]*)?(?:#([\w-]+))?(?:\.([\w-]+))?$/i.exec(selector);
  let count = 0;
  let text = "";
  if (m) {
    const tag = m[1] ?? "[a-z][a-z0-9-]*";
    const attr = m[2] ? `(?=[^>]*\\bid=["']${m[2]}["'])` : m[3] ? `(?=[^>]*\\bclass=["'][^"']*\\b${m[3]}\\b)` : "";
    const re = new RegExp(`<(${tag})\\b${attr}[^>]*>([\\s\\S]*?)(?=<|$)`, "gi");
    for (const hit of html.matchAll(re)) {
      count++;
      if (!text) text = hit[2].replace(/\s+/g, " ").trim().slice(0, 120);
    }
  }
  checks.push({ selector, present: count > 0, count, text });
  if (count === 0) ok = false;
}
writeFileSync(`${prefix}.dom.json`, JSON.stringify({ url, ok, checks }, null, 2) + "\n");
console.log(`${ok ? "OK" : "FAIL"} vm-shot ${prefix}.png ${checks.length} dom check(s)`);
process.exit(ok ? 0 : 1);
