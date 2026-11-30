/**
 * engine-label.ts — how an instance reads: "Signal 2 · gyro-s · Strata".
 *
 * The config name is what a provider is *supposed* to run; the served id from
 * GET /v1/models is what it runs now. A quant suffix (gyro-s, EXL3) is a
 * format, not a model, so the label keeps the model family first and puts the
 * quant second. workers.yaml `instances[].label` ("Signal 2 · gyro-s · Strata")
 * wins when set — it names things the id cannot (the engine vendor).
 */

/** Trailing quant tail of a served id: all-caps (EXL3, Q4_K_M) or a Strata format (gyro-s, gyro-l). */
const QUANT = /^(?:[A-Z][A-Z0-9_]*|gyro-[a-z])$/;

/** Split a served id into {family, quant}; the family is everything before a trailing quant tail. */
export function splitServed(id: string): { family: string; quant: string | null } {
  const parts = id.split("-");
  for (let tail = 1; tail <= 2 && tail < parts.length; tail++) {
    const q = parts.slice(-tail).join("-");
    if (QUANT.test(q)) return { family: parts.slice(0, -tail).join("-"), quant: q };
  }
  return { family: id, quant: null };
}

/** Title-case a model family for display: "signal-2-flash-next" → "Signal 2 Flash Next". */
function titleFamily(family: string): string {
  return family.split(/[-_]+/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ");
}

/** The display label of an instance: config label wins, else "Family · quant" from the served id, else the raw id. */
export function engineLabel(served: string | null | undefined, cfgLabel?: string | null): string {
  if (cfgLabel) return cfgLabel;
  if (!served) return "";
  const { family, quant } = splitServed(served);
  return quant ? `${titleFamily(family)} · ${quant}` : titleFamily(family);
}
