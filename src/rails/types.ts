// Payment rails. Billing talks to an ordered list of rails and fails over down the list.
// Mandates are checked by the governor *before* a rail is called; a rail never decides whether
// money may move, only whether it did.
import type { Money, Rail } from "../zhc.ts";

export interface ChargeRequest {
  amount: Money;
  /** Pseudonymous customer id (their DID). Never card data: rails hold payment details, the desk does not. */
  customer: string;
  description: string;
  idempotencyKey: string;
}

export interface RailReceipt {
  /** Rail-side id of the charge, refund or payout. */
  id: string;
  rail: Rail;
  railId: string;
}

export interface PaymentRail {
  /** Instance name, e.g. "simulated-primary" or "stripe-test". */
  readonly id: string;
  /** Rail family recorded on money.moved evidence. Simulated rails record "other". */
  readonly rail: Rail;
  charge(req: ChargeRequest): Promise<RailReceipt>;
  refund(chargeId: string, amount: Money, idempotencyKey: string): Promise<RailReceipt>;
  payout(to: string, amount: Money, description: string, idempotencyKey: string): Promise<RailReceipt>;
  /** Cheap health check. Throws RailUnavailableError when the rail is down. */
  ping(): Promise<void>;
}

/** The rail could not be reached or is degraded. Billing may retry on the next rail. */
export class RailUnavailableError extends Error {}
/** The rail refused this request (bad card, invalid amount). Retrying elsewhere will not help. */
export class RailDeclinedError extends Error {}
