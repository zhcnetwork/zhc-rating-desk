// Stripe in TEST MODE ONLY, over Stripe's REST API with fetch (no SDK dependency).
// The constructor refuses any key that is not a secret test key, so this class cannot move real money.
// Charges use Stripe's documented test payment method `pm_card_visa`, which only exists in test mode.
import type { Money, Rail } from "../zhc.ts";
import { RailDeclinedError, RailUnavailableError, type ChargeRequest, type PaymentRail, type RailReceipt } from "./types.ts";

export class LiveKeyRefusedError extends Error {}

export function assertStripeTestKey(key: string | undefined): asserts key is string {
  if (!key) throw new LiveKeyRefusedError("STRIPE_SECRET_KEY is not set");
  if (!key.startsWith("sk_test_")) {
    const kind = key.startsWith("sk_live_") || key.startsWith("rk_live_") ? "a LIVE key" : "not a Stripe secret test key";
    throw new LiveKeyRefusedError(`Refusing to start: STRIPE_SECRET_KEY is ${kind}. The rating desk only runs Stripe in test mode (sk_test_...).`);
  }
}

export class StripeTestRail implements PaymentRail {
  readonly id = "stripe-test";
  readonly rail: Rail = "stripe";
  #key: string;
  #base: string;

  constructor(secretKey: string | undefined, baseUrl = "https://api.stripe.com/v1") {
    assertStripeTestKey(secretKey);
    this.#key = secretKey;
    this.#base = baseUrl;
  }

  async #post(path: string, form: Record<string, string>, idempotencyKey: string): Promise<{ id: string }> {
    let res: Response;
    try {
      res = await fetch(`${this.#base}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#key}`,
          "Content-Type": "application/x-www-form-urlencoded",
          "Idempotency-Key": idempotencyKey,
        },
        body: new URLSearchParams(form),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new RailUnavailableError(`stripe-test: ${(err as Error).message}`);
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string; livemode?: boolean; error?: { message?: string } };
    if (res.status >= 500 || res.status === 429) throw new RailUnavailableError(`stripe-test: HTTP ${res.status}`);
    if (!res.ok || !body.id) throw new RailDeclinedError(`stripe-test: ${body.error?.message ?? `HTTP ${res.status}`}`);
    if (body.livemode) throw new LiveKeyRefusedError("stripe-test: Stripe reported livemode=true; aborting");
    return { id: body.id };
  }

  async ping(): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.#base}/balance`, { headers: { Authorization: `Bearer ${this.#key}` }, signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      throw new RailUnavailableError(`stripe-test: ${(err as Error).message}`);
    }
    if (!res.ok) throw new RailUnavailableError(`stripe-test: health check HTTP ${res.status}`);
    const body = (await res.json().catch(() => ({}))) as { livemode?: boolean };
    if (body.livemode) throw new LiveKeyRefusedError("stripe-test: Stripe reported livemode=true; aborting");
  }

  async charge(req: ChargeRequest): Promise<RailReceipt> {
    const pi = await this.#post(
      "/payment_intents",
      {
        amount: String(req.amount.amount),
        currency: req.amount.currency.toLowerCase(),
        payment_method: "pm_card_visa",
        confirm: "true",
        "automatic_payment_methods[enabled]": "true",
        "automatic_payment_methods[allow_redirects]": "never",
        description: req.description,
        "metadata[customer]": req.customer,
      },
      req.idempotencyKey,
    );
    return { id: pi.id, rail: this.rail, railId: this.id };
  }

  async refund(chargeId: string, amount: Money, idempotencyKey: string): Promise<RailReceipt> {
    const r = await this.#post("/refunds", { payment_intent: chargeId, amount: String(amount.amount) }, idempotencyKey);
    return { id: r.id, rail: this.rail, railId: this.id };
  }

  async payout(): Promise<RailReceipt> {
    // Paying vendors through Stripe needs Connect accounts; out of scope for the demo.
    throw new RailDeclinedError("stripe-test: vendor payouts are not supported; billing pays vendors on the simulated rail");
  }
}
