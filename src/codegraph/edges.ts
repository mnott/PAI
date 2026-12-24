/**
 * Edge identity shared by both stores: an edge that survives a re-index keeps
 * its first_seen; one that vanishes moves to code_refs_withdrawn.
 * Identity = (from symbol, to name, kind) + occurrence order, so a line shift
 * from an edit above does not make every edge look new.
 */
import type { RefSource } from "./store.js";

export interface OldEdge {
  fromFile: string;
  fromSymbol: string | null;
  toName: string;
  kind: string;
  line: number;
  source: RefSource;
  confidence: number;
  firstSeen: number;
  lastSeen: number;
}

const key = (fromSymbol: string | null, toName: string, kind: string): string => `${fromSymbol ?? ""}\u0000${toName}\u0000${kind}`;

export class EdgeCarry {
  private q = new Map<string, OldEdge[]>();
  constructor(old: OldEdge[]) {
    for (const e of old) {
      const k = key(e.fromSymbol, e.toName, e.kind);
      const l = this.q.get(k);
      if (l) l.push(e); else this.q.set(k, [e]);
    }
  }
  /** the previous version of this edge, consumed (each old edge matches one new edge) */
  take(fromSymbol: string | null, toName: string, kind: string): OldEdge | undefined {
    return this.q.get(key(fromSymbol, toName, kind))?.shift();
  }
  /** old edges no new edge matched: withdrawn */
  leftover(): OldEdge[] {
    return [...this.q.values()].flat();
  }
}
