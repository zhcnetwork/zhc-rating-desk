// x402 on a TESTNET: a documented stub, not an implementation.
//
// x402 revives HTTP 402 Payment Required for agent payments. The flow a real implementation follows:
//   1. The payer requests a resource; the seller answers 402 with its payment requirements
//      (scheme, network, asset, amount, pay-to address).
//   2. The payer signs a stablecoin transfer authorization for exactly that amount and retries
//      the request with the signed payload in the X-PAYMENT header.
//   3. The seller (or a facilitator service it trusts) verifies and settles the payment on-chain,
//      then serves the resource.
// For the desk, a rating request would be the "resource": POST /v0.2/assessments answers 402 until paid.
//
// To implement: use a testnet (this stub only accepts "base-sepolia"), a testnet facilitator, and a
// wallet funded from a faucet. Never point this at mainnet; the constructor refuses anything else.
// Mandate binding: compile the billing mandate's limits into the facilitator's max_amount
// (see `bindings.x402` in the mandate schema) so the rail enforces the same cap as evaluate().
import type { Rail } from "../zhc.ts";
import { RailUnavailableError, type PaymentRail, type RailReceipt } from "./types.ts";

export class X402TestnetRail implements PaymentRail {
  readonly id = "x402-testnet";
  readonly kind = "x402-testnet" as const;
  readonly rail: Rail = "x402";
  readonly supportsPayouts = false;
  readonly network: string;

  constructor(opts: { network: string }) {
    if (opts.network !== "base-sepolia") throw new Error(`x402 stub only allows the base-sepolia testnet, not ${opts.network}`);
    this.network = opts.network;
  }

  async ping(): Promise<void> {
    throw new RailUnavailableError("x402-testnet: not implemented");
  }
  async charge(): Promise<RailReceipt> {
    throw new RailUnavailableError("x402-testnet: not implemented in the reference demo (see comments in src/rails/x402-stub.ts)");
  }
  async refund(): Promise<RailReceipt> {
    throw new RailUnavailableError("x402-testnet: not implemented");
  }
  async payout(): Promise<RailReceipt> {
    throw new RailUnavailableError("x402-testnet: not implemented");
  }
}
