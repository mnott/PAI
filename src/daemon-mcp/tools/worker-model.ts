/**
 * worker_model — the MCP tool behind model selection.
 *
 * Extracted from index.ts (which starts its transport on import, so its
 * inline handlers cannot be imported by tests): this module holds only the
 * handler, index.ts registers it. The mutations themselves live in
 * src/workers/providers.ts, shared with the `pai worker model` CLI.
 */

import { getProviderOrNative, readWorkersSection, type ModelCapability } from "../../workers/config.js";
import {
  describeModels,
  modelPrefsText,
  resolveProviderName,
  setProviderModel,
} from "../../workers/providers.js";
import { useLocalProvider } from "../../workers/workers-config.js";
import { error, text, type WorkerToolResult } from "./tool-result.js";

export type { WorkerToolResult };

export interface WorkerModelArgs {
  action?: "get" | "set";
  provider?: string;
  /** Which model capability to set (default, fast, image, …). */
  capability?: ModelCapability;
  /** Deprecated pre-capability spelling of `capability` (default | fast). */
  slot?: string;
  model?: string;
}

/**
 * get: the model ids of one provider (default: the active one), or of every
 * provider when no provider is given. set: write a provider's model id for a
 * capability and report the change.
 */
export function workerModel(args: WorkerModelArgs, configPath?: string): WorkerToolResult {
  try {
    const action = args.action ?? "get";
    if (action !== "get" && action !== "set") {
      return error(new Error(`unknown action "${String(action)}" (expected: get, set)`));
    }
    if (args.capability !== undefined && args.slot !== undefined && args.capability !== args.slot) {
      return error(new Error(`capability "${args.capability}" and slot "${args.slot}" disagree — pass one`));
    }
    const capability = args.capability ?? (args.slot as ModelCapability | undefined) ?? "default";
    const { workers } = readWorkersSection(configPath);
    if (action === "get") {
      if (args.provider) {
        const name = resolveProviderName(workers, args.provider);
        return text(`${name}  ${modelPrefsText(getProviderOrNative(workers, name)!)}`);
      }
      return text(describeModels(workers).join("\n"));
    }
    if (!args.model || !args.model.trim()) {
      return error(new Error("set needs a non-empty model id"));
    }
    const name = resolveProviderName(workers, args.provider);
    const fresh = setProviderModel(name, capability, args.model, configPath);
    const p = getProviderOrNative(fresh, name);
    return text(`${name} ${capability} model: ${p?.models[capability] ?? "?"}`);
  } catch (e) {
    return error(e);
  }
}

/** worker_local_use: `pai worker local use` for MCP callers. */
export function workerLocalUse(args: { provider: string }, yamlPath?: string): WorkerToolResult {
  try {
    const r = useLocalProvider(args.provider, yamlPath);
    return text(`local: ${r.provider}${r.previous && r.previous !== r.provider ? ` (was ${r.previous}); tiers updated: ${r.tiers.join(", ") || "none"}` : ""}`);
  } catch (e) {
    return error(e);
  }
}
