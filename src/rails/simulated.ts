// A deterministic in-memory rail. The default: no network, no keys, no money.
import type { Money, Rail } from "../zhc.ts";
import { RailSettlementUnknownError, RailUnavailableError, type ChargeRequest, type PaymentRail, type RailReceipt } from "./types.ts";

export class SimulatedRail implements PaymentRail {
  readonly id: string;
  readonly kind = "simulated" as const;
  readonly rail: Rail = "other";
  readonly supportsPayouts = true;
  #seq = 0;
  #down = false;
  #acceptThenTimeout = 0;
  #seen = new Map<string, RailReceipt>();
  readonly ledger: { kind: "charge" | "refund" | "payout"; id: string; amount: Money; counterparty: string }[] = [];

  constructor(id: string) {
    this.id = id;
  }

  /** Simulation hook: take the rail down or bring it back. */
  setOutage(down: boolean): void {
    this.#down = down;
  }

  /**
   * Simulation hook: the next `n` requests are accepted and settled, but the caller sees a timeout. This is the
   * case that must not be "failed over": the money already moved here.
   */
  acceptThenTimeout(n = 1): void {
    this.#acceptThenTimeout = n;
  }

  get down(): boolean {
    return this.#down;
  }

  #record(kind: "charge" | "refund" | "payout", key: string, amount: Money, counterparty: string): RailReceipt {
    if (this.#down) throw new RailUnavailableError(`${this.id}: unavailable`);
    let receipt = this.#seen.get(key); // idempotent, like a real processor
    if (!receipt) {
      const id = `${this.id}:${kind}:${++this.#seq}`;
      receipt = { id, rail: this.rail, railId: this.id };
      this.#seen.set(key, receipt);
      this.ledger.push({ kind, id, amount, counterparty });
    }
    if (this.#acceptThenTimeout > 0) {
      this.#acceptThenTimeout--;
      throw new RailSettlementUnknownError(`${this.id}: timed out after the request was sent`);
    }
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
