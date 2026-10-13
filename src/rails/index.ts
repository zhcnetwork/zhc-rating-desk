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
 * Primary rail first, backup second. With STRIPE_SECRET_KEY set, Stripe test mode is primary
 * (a non-test key throws and the server refuses to start). Without it, two simulated rails.
 */
export function railsFromEnv(env: Env): PaymentRail[] {
  if (env.stripeKey !== undefined) return [new StripeTestRail(env.stripeKey), new SimulatedRail("simulated-backup")];
  return [new SimulatedRail("simulated-primary"), new SimulatedRail("simulated-backup")];
}
