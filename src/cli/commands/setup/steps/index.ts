/** Barrel re-export for all setup wizard step functions. */

export { stepWelcome } from "./01-welcome.js";
export { stepStorage } from "./02-storage.js";
export { stepEmbedding } from "./03-embedding.js";
export { stepClaudeMd } from "./04-claude-md.js";
export { stepPaiSkill } from "./05-pai-skill.js";
export { stepAiSteeringRules } from "./06-steering-rules.js";
export { stepSkillStubs } from "./07-skill-stubs.js";
export { stepHooks } from "./08-hooks.js";
export { stepTsHooks } from "./09-ts-hooks.js";
export { stepDaName, stepSettings } from "./10-settings.js";
export { stepDaemon } from "./11-daemon.js";
export { stepMcp } from "./12-mcp.js";
export { stepDirectories } from "./13-directories.js";
export { stepInitialIndex } from "./14-initial-index.js";
export { stepSummary } from "./15-verify.js";
export { stepTaskBus } from "./16-task-bus.js";
export { stepWorkers } from "./17-workers.js";
export { stepAibroker } from "./18-aibroker.js";
export type { AibrokerStatus } from "./18-aibroker.js";
export { stepRouter } from "./19-router.js";
export { stepDictation } from "./20-dictation.js";
export { stepPower } from "./21-power.js";
