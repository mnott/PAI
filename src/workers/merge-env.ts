/** Drop every merge-control override (PAI_MERGE_ALLOW_TEST_LOSS, PAI_MERGE_ALLOW_DUPLICATES,
 *  PAI_MERGE_KEEP_ON_FAIL, any PAI_MERGE_*) from `env` in place and return it. Those flags steer
 *  the merge decision only; a test run or smoke start the gate spawns must never see them, or the
 *  tests that assert the gate's failures pass through. Leaf module (no imports). */
export function stripMergeOverrides<T extends NodeJS.ProcessEnv>(env: T): T {
  for (const k of Object.keys(env)) if (k.startsWith("PAI_MERGE_")) delete env[k];
  return env;
}
