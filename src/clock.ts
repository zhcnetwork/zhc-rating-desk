// Time source. The live server uses wall-clock time; the simulation moves time explicitly,
// which is what makes a 90-day run take seconds and come out identical every time.
export interface Clock {
  now(): string;
  ms(): number;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
  ms: () => Date.now(),
};

export class SimClock implements Clock {
  #ms: number;
  constructor(startIso: string) {
    this.#ms = Date.parse(startIso);
  }
  now(): string {
    return new Date(this.#ms).toISOString();
  }
  ms(): number {
    return this.#ms;
  }
  set(ms: number): void {
    // Time never runs backwards: evidence timestamps stay monotonic.
    this.#ms = Math.max(this.#ms, ms);
  }
  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

export const DAY_MS = 86_400_000;
export const dayKey = (iso: string) => iso.slice(0, 10);
export const monthKey = (iso: string) => iso.slice(0, 7);
