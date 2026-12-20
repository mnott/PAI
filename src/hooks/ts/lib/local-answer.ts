/**
 * local-answer.ts — the daemon's cached local-model answer as one line, for
 * hooks. Reads <logDir>/local-status.json only; a hook never probes a port.
 */

import { readWorkersSection } from "../../../workers/config.js";
import { workersLogDir } from "../../../workers/paths.js";
import { readFreeze } from "../../../workers/freeze.js";
import { localBusyHint, localDownHint, localStatusLine, readLocalStatusWhy } from "../../../workers/local-status.js";

export const UNKNOWN_ANSWER = "unknown (the daemon is not reporting; run `pai worker local`)";

const unknownBecause = (why: string): string => `unknown — ${why} (the daemon is not reporting; run \`pai worker local\`)`;

export function cachedLocalAnswer(): string {
  try {
    const { status: st, reason } = readLocalStatusWhy(workersLogDir(readWorkersSection().workers));
    if (!st) return unknownBecause(reason);
    // only a fresh probe may say "none"; a hook never probes. The autostart
    // answer (starting X / gave up / off) is the daemon's own, so it may stand:
    // balanced mode reads this line and must know whether local work is coming up.
    if (st.running.length) {
      // a frozen model serves nothing during a freeze: it is not "running now"
      const frozen = (readFreeze()?.pids ?? []).filter((e) => e.kind === "model").map((e) => e.id);
      const live = st.running.filter((r) => !frozen.some((id) => id === r.provider || id.startsWith(`${r.provider}:`)));
      if (!live.length) return "";
      return localStatusLine({ ...st, running: live });
    }
    // a busy engine reads "busy", never "none running": the autostart hint must not stand next to it
    // (2026-11-18: gyro-l at 3 of 3 slots read "local model down: starting ollama" — a needless runtime start)
    const busy = localBusyHint(st.busy);
    if (busy) return `local: ${busy}`;
    const why = localDownHint(st.downInfo);
    return why ? `local: none running — ${why}` : unknownBecause("daemon's last probe found none running");
  } catch {
    return UNKNOWN_ANSWER;
  }
}
