// A deterministic in-memory rail. The default: no network, no keys, no money.
import type { Money, Rail } from "../zhc.ts";
import { RailUnavailableError, type ChargeRequest, type PaymentRail, type RailReceipt } from "./types.ts";

export class SimulatedRail implements PaymentRail {
  readonly id: string;
  readonly rail: Rail = "other";
  #seq = 0;
  #down = false;
  #seen = new Map<string, RailReceipt>();
  readonly ledger: { kind: "charge" | "refund" | "payout"; id: string; amount: Money; counterparty: string }[] = [];

  constructor(id: string) {
    this.id = id;
  }

  /** Simulation hook: take the rail down or bring it back. */
  setOutage(down: boolean): void {
    this.#down = down;
  }

  get down(): boolean {
    return this.#down;
  }

  #record(kind: "charge" | "refund" | "payout", key: string, amount: Money, counterparty: string): RailReceipt {
    if (this.#down) throw new RailUnavailableError(`${this.id}: unavailable`);
    const prior = this.#seen.get(key);
    if (prior) return prior; // idempotent, like a real processor
    const id = `${this.id}:${kind}:${++this.#seq}`;
    const receipt: RailReceipt = { id, rail: this.rail, railId: this.id };
    this.#seen.set(key, receipt);
    this.ledger.push({ kind, id, amount, counterparty });
    return receipt;
  }

  async ping(): Promise<void> {
    if (this.#down) throw new RailUnavailableError(`${this.id}: unavailable`);
  }
  async charge(req: ChargeRequest): Promise<RailReceipt> {
    return this.#record("charge", req.idempotencyKey, req.amount, req.customer);
  }
  async refund(chargeId: string, amount: Money, idempotencyKey: string): Promise<RailReceipt> {
    return this.#record("refund", idempotencyKey, amount, chargeId);
  }
  async payout(to: string, amount: Money, _description: string, idempotencyKey: string): Promise<RailReceipt> {
    return this.#record("payout", idempotencyKey, amount, to);
  }
}
