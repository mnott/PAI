/**
 * run/report-nudge.ts — the short nudge sent to resume a run that ended narrating
 * instead of reporting (see endsWithoutReport in stream.ts). Kept separate so the
 * finalise/report tests can assert the text without pulling the whole fold.
 */

/** Sent as `-p` on `--resume <session>` when a run's last message has no R report and no tool_use. */
export const NO_REPORT_NUDGE_TEXT =
  "Continue with the next step using tools; do not narrate; finish with the R report.";

/**
 * The one local report-fix nudge of a local-first run whose AG2 report failed
 * validation (policy.ts: localFirstReportGuard): an invalid or missing report
 * never falls through to the cloud in that mode — the same session gets this
 * once, then the run ends failed carrying the validator's message.
 * `message` is the validator text; buildReportFixNudge fills it in.
 */
export const REPORT_FIX_NUDGE_TEMPLATE =
  "Your report is invalid: <MESSAGE>; rewrite the R report";

/** The nudge for one validation failure: template with the validator message substituted. */
export function buildReportFixNudge(message: string): string {
  return REPORT_FIX_NUDGE_TEMPLATE.replace("<MESSAGE>", message);
}
