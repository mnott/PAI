/**
 * run/report-nudge.ts — the short nudge sent to resume a run that ended narrating
 * instead of reporting (see endsWithoutReport in stream.ts). Kept separate so the
 * finalise/report tests can assert the text without pulling the whole fold.
 */

/** Sent as `-p` on `--resume <session>` when a run's last message has no R report and no tool_use. */
export const NO_REPORT_NUDGE_TEXT =
  "Continue with the next step using tools; do not narrate; finish with the R report.";
