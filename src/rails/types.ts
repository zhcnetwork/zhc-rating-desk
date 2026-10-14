// Payment rails. Billing talks to an ordered list of rails and fails over down the list, but only between
// rails of the same kind: a simulated rail can stand in for another simulated rail, and a Stripe test-mode
// rail for another Stripe test-mode rail, never one for the other.
// Mandates are checked by the governor *before* a rail is called; a rail never decides whether money may
// move, only whether it did.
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

/** Which processor a rail talks to. Failover never crosses kinds. */
export type RailKind = "simulated" | "stripe-test" | "x402-testnet";

export interface PaymentRail {
  /** Instance name, e.g. "simulated-primary" or "stripe-test". */
  readonly id: string;
  readonly kind: RailKind;
  /** Rail family recorded on money.moved evidence. Simulated rails record "other". */
  readonly rail: Rail;
  /** Whether payout() can pay a vendor. */
  readonly supportsPayouts: boolean;
  charge(req: ChargeRequest): Promise<RailReceipt>;
  refund(chargeId: string, amount: Money, idempotencyKey: string): Promise<RailReceipt>;
  payout(to: string, amount: Money, description: string, idempotencyKey: string): Promise<RailReceipt>;
  /** Cheap health check. Throws RailUnavailableError when the rail is down. */
  ping(): Promise<void>;
}

/** The rail could not be reached and did not accept the request. Billing may retry on the next rail of the same kind. */
export class RailUnavailableError extends Error {}
/** The rail refused this request (bad card, invalid amount). Retrying elsewhere will not help. */
export class RailDeclinedError extends Error {}
/**
 * The request may have been accepted (it timed out, or the processor answered with a server error after
 * receiving it). The settlement is unknown: billing must not charge another rail. It records the case, holds the
 * reservation, and reconciles later by repeating the same request with the same idempotency key on the same rail.
 */
export class RailSettlementUnknownError extends Error {}
