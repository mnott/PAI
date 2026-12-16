#!/usr/bin/env node
/**
 * activity-feed hook — announce noticeable actions to the AIBroker activity
 * feed (pre = "next", post = "done"/"failed"). One script handles every
 * phase by hook_event_name. Always exits 0 with no stdout: it never emits a
 * permission decision and never fails a tool call.
 */

import { readHookInput } from "../lib/read-stdin.js";
import { activityFeedMain, runActivity, spawnActivity } from "../lib/activity-feed.js";

async function main(): Promise<void> {
  const input = await readHookInput<Record<string, unknown>>();
  if (input === null) return;
  // The detached child carries one event over a private temp file.
  if (process.env.__PAI_ACTIVITY_FILE) {
    await runActivity();
    return;
  }
  await activityFeedMain(input, (ev) => spawnActivity(ev));
}

// Background mode: this process is the detached child spawned by main() to
// carry one activity event. Send it and exit before anything else.
if (process.env.__PAI_ACTIVITY_FILE) {
  runActivity().finally(() => process.exit(0));
} else {
  main()
    .catch(() => { /* fail silently; the tool call stands on its own */ })
    .finally(() => process.exit(0));
}