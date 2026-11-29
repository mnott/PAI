/** `pai memory-recorder tail`: read the daemon's memory flight recorder (src/daemon/memory-recorder.ts). */

import { CliError, type CommandDef } from "../define.js";
import { formatSampleRow, MEMORY_TABLE_HEADER, memoryRecorderPath, readMemorySamples, windowSince } from "../../daemon/memory-recorder.js";

const out = (s: string): void => void process.stdout.write(s + "\n");

/** "--last 30m" / "2h" / "7d" → ms. */
export function parseLastDuration(v: unknown): number {
  const s = String(v ?? "").trim();
  const m = /^(\d+(?:\.\d+)?)([mhMdD])$/.exec(s);
  if (!m) throw new CliError(`--last: expected like "30m", "2h" or "7d", got "${s}"`);
  const n = Number(m[1]);
  const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase()]!;
  return n * unit;
}

export const memoryRecorderCommand: CommandDef = {
  name: "memory-recorder",
  summary: "Memory flight recorder: tail the daemon's per-minute samples (7 days)",
  description:
    "The daemon records one compact line a minute into <PAI home>/logs/memory-recorder.jsonl — load, vm_stat pages (free/active/inactive/wired/compressor/swapouts), swap usage, the GPU wired limit and ioreg's 'In use system memory'/'Alloc system memory', plus the footprint of the running local model servers. " +
    "It exists because the 2026-11-29 kernel panic (IOMFB_bics_daemon, allocate_buffer failed) could not be diagnosed after the fact: nothing recorded memory before it. " +
    "`tail` prints the recent samples as a table; all numbers are MB unless noted.",
  examples: ["pai memory-recorder tail", "pai memory-recorder tail --last 30m", "pai memory-recorder tail --last 7d"],
  seeAlso: ["pai daemon status"],
  subcommands: [
    {
      name: "tail",
      summary: "Print the recent samples as a table",
      description: "Reads <PAI home>/logs/memory-recorder.jsonl and prints the samples from the last --last window (default 30m), oldest first. Columns: TIME LOAD1/5 FREE ACT INACT WIRED COMP SWAPUSED/TOT GPU_LIMIT_GPUINUSE_GPUALLOC(MB) SERVERS_MB.",
      options: [{ name: "last", type: "string", value: "DURATION", default: "30m", summary: "Window to print, e.g. 30m, 2h, 7d" }],
      examples: ["pai memory-recorder tail", "pai memory-recorder tail --last 7d"],
      run: (ctx) => {
        const windowMs = parseLastDuration(ctx.opts.last ?? "30m");
        const samples = windowSince(readMemorySamples(memoryRecorderPath()), Date.now(), windowMs);
        if (!samples.length) {
          out(`No memory samples in the last ${String(ctx.opts.last ?? "30m")} (${memoryRecorderPath()}). The daemon records one a minute.`);
          return 0;
        }
        out(MEMORY_TABLE_HEADER);
        for (const s of samples) out(formatSampleRow(s));
        return 0;
      },
    },
  ],
};
