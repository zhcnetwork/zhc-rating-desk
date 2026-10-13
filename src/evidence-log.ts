// The desk's own evidence log: append-only, hash-chained, one JSON event per line.
// Every agent action ends here. The self-score is computed from nothing else.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Clock } from "./clock.ts";
import { hashEvent, parseJSONL, seal, verifyChain, type ZHCEvent } from "./zhc.ts";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What an agent supplies; the log fills in version, id, timestamp, company and the chain fields. */
export type EventDraft = DistributiveOmit<ZHCEvent, "v" | "id" | "ts" | "company" | "prev" | "hash">;

export class EvidenceLog {
  readonly company: string;
  readonly path?: string;
  #clock: Clock;
  #events: ZHCEvent[] = [];
  #verifiedUpTo = 0;
  #verifiedHead: string | undefined;
  #listeners: ((e: ZHCEvent) => void)[] = [];

  constructor(opts: { company: string; clock: Clock; path?: string }) {
    this.company = opts.company;
    this.#clock = opts.clock;
    this.path = opts.path;
    if (opts.path && existsSync(opts.path)) {
      this.#events = parseJSONL(readFileSync(opts.path, "utf8"));
      const v = verifyChain(this.#events);
      if (!v.ok) throw new Error(`Evidence log ${opts.path} is broken at line ${v.brokenAt! + 1}: ${v.reason}. Refusing to start.`);
      this.#verifiedUpTo = this.#events.length;
      this.#verifiedHead = v.head;
    } else if (opts.path) {
      mkdirSync(dirname(opts.path), { recursive: true });
    }
  }

  append<D extends EventDraft>(draft: D): ZHCEvent {
    const n = this.#events.length + 1;
    const base = { v: "0.2" as const, id: `rd-${String(n).padStart(6, "0")}`, ts: this.#clock.now(), company: this.company };
    const event = seal({ ...base, ...draft } as ZHCEvent, this.head);
    this.#events.push(event);
    if (this.path) appendFileSync(this.path, JSON.stringify(event) + "\n");
    for (const l of this.#listeners) l(event);
    return event;
  }

  onAppend(listener: (e: ZHCEvent) => void): void {
    this.#listeners.push(listener);
  }

  get events(): readonly ZHCEvent[] {
    return this.#events;
  }

  get head(): string | undefined {
    return this.#events.at(-1)?.hash;
  }

  /**
   * Verify the chain. Incremental: events already verified are not re-hashed, but the link
   * between the last verified event and the next one is always checked.
   */
  verify(): { ok: boolean; head?: string; brokenAt?: number; reason?: string } {
    let prev = this.#verifiedHead;
    for (let i = this.#verifiedUpTo; i < this.#events.length; i++) {
      const e = this.#events[i];
      if (e.prev !== prev) return { ok: false, brokenAt: i, reason: "prev hash mismatch" };
      if (e.hash !== hashEvent(e)) return { ok: false, brokenAt: i, reason: "event hash mismatch" };
      prev = e.hash;
    }
    this.#verifiedUpTo = this.#events.length;
    this.#verifiedHead = prev;
    return { ok: true, head: prev };
  }

  toJSONL(): string {
    return this.#events.map((e) => JSON.stringify(e)).join("\n") + (this.#events.length ? "\n" : "");
  }
}
