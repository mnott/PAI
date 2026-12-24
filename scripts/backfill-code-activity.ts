/**
 * Backfill code_activity from `merge worker <id> (<label>)` commits of one repo (default: cwd).
 * Idempotent; run twice and the second run writes 0 rows.  Usage: npx tsx scripts/backfill-code-activity.ts [repo]
 */
import { backfillFromMergeCommits } from "../src/codegraph/activity.js";
import { graphRoot } from "../src/codegraph/api.js";
import { getStorageBackend } from "../src/storage/factory.js";
import { loadStatus } from "../src/workers/status.js";
import { workersLogDir } from "../src/workers/paths.js";
import { readWorkersSection } from "../src/workers/config.js";

const root = await graphRoot(process.argv[2]);
const logDir = workersLogDir(readWorkersSection().workers);
const store = (await getStorageBackend()).codeGraph();
const n = await backfillFromMergeCommits(store, root, root, (id) => loadStatus(logDir, id)?.updated);
console.log(`code_activity backfill ${root}: ${n} rows written`);
process.exit(0);
