// Rail selection for the live server. The simulation builds its own rails.
import type { Env } from "../config.ts";
import { SimulatedRail } from "./simulated.ts";
import { StripeTestRail } from "./stripe-test.ts";
import type { PaymentRail } from "./types.ts";

export * from "./types.ts";
export { SimulatedRail } from "./simulated.ts";
export { StripeTestRail, LiveKeyRefusedError, assertStripeTestKey } from "./stripe-test.ts";
export { X402TestnetRail } from "./x402-stub.ts";

/**
 * The first rail takes customer payments; later rails of the same kind are its failover. With
 * STRIPE_SECRET_KEY set, Stripe test mode takes every payment and has no failover: a Stripe outage fails the
 * payment rather than moving it to a simulated rail. A simulated "payables" rail pays vendors, because Stripe
 * test mode cannot. A non-test key throws and the server refuses to start. Without a key, two simulated rails.
 */
export function railsFromEnv(env: Env): PaymentRail[] {
  if (env.stripeKey !== undefined) return [new StripeTestRail(env.stripeKey), new SimulatedRail("simulated-payables")];
  return [new SimulatedRail("simulated-primary"), new SimulatedRail("simulated-backup")];
}
