/**
 * served-instances.ts — the model each instance actually serves, read anywhere.
 *
 * One process-wide cache (served-cache.ts). The router's request path and the
 * cockpit's routing payload already probe every instance each interval; both
 * hand the same urls to `refreshServed`, and readers (`ps`, the scheduler line,
 * the status writer) call `servedModelOfInstance` synchronously.
 */

import { createServedModelCache, type ServedModelCache } from "./served-cache.js";
import { engineLabel } from "./engine-label.js";
import { instanceEngineKey, type LocalInstance } from "./local-instances.js";

let cache: ServedModelCache | null = null;

function shared(): ServedModelCache {
  if (!cache) cache = createServedModelCache();
  return cache;
}

/** Fire-and-forget: refresh the served model of every instance whose answer is older than the TTL. */
export function refreshServed(instances: LocalInstance[]): void {
  void shared().refresh(instances.map((i) => i.url));
}

/** The cached served model of an instance's url, null when it has never been learned. */
export function servedModelOfInstance(i: Pick<LocalInstance, "url">): string | null {
  return shared().get(i.url);
}

/** engine key (`signal-2`, `signal-2#2`) → the display label of the live instance behind it ("Signal 2 · gyro-s"),
 *  from its served model; engines with no live instance or nothing learned yet are left out. */
export function instanceLabels(instances: LocalInstance[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of instances) {
    const sm = servedModelOfInstance(i);
    if (!sm) continue;
    out[instanceEngineKey(i)] = engineLabel(sm);
  }
  return out;
}
