// Company constants and policies. Everything a reader needs to know about how the desk
// prices, refunds and governs itself lives here or in mandates.ts.
import type { Money } from "./zhc.ts";

export const DESK_ID = "did:web:ratingdesk.zhc.network";
export const DESK_NAME = "ZH Rating Desk";
export const DESK_URL = "https://ratingdesk.zhc.network";
/** The natural person who holds the charter and the kill switch. Pseudonymous in evidence. */
export const ACCOUNTABLE_HUMAN = "human:accountable";

/**
 * What this repository is, in one paragraph. Printed at the top of the story, carried in the site snapshot,
 * and repeated in the README, so no output of the desk can be read as a real company or a real validator.
 */
export const HARNESS_NOTICE =
  "The ZH Rating Desk is the reference implementation and test harness of the ZHC Protocol. It is not a real company and not a real validator. " +
  "Its business model, where the rated company pays for its own rating, is an issuer-pays conflict of interest: a real validator would have to be paid by the relying party, " +
  "or assigned from a pool with fees that do not depend on the outcome. The desk exists to exercise every protocol rule under adversarial scenarios. " +
  "Its agents are governed software roles (rule-based), not AI officers making judgments; Claude-written report narratives are optional prose and never change a rating. " +
  "Customers, money, payment rails and the clock are simulated.";

export type AgentId = "intake" | "assessor" | "billing" | "integrity" | "operator" | "monitor";

/** The three rating products. Prices are list prices at launch; the operator moves them within its mandate. */
export type Tier = "claimed" | "measured" | "attested";
export type Product = Tier | "monitoring";

export const usd = (dollars: number): Money => ({ amount: Math.round(dollars * 100), currency: "USD" });
export const fmtMoney = (m: Money): string =>
  `$${(m.amount / 100).toLocaleString("en-US", { minimumFractionDigits: m.amount % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;

export const LAUNCH_PRICES: Record<Product, Money> = {
  claimed: usd(49),
  measured: usd(499),
  attested: usd(1499),
  monitoring: usd(199), // per 30 days; only exists once the "continuous monitoring" proposal is approved
};

/**
 * Refund policy, applied mechanically by the billing role:
 *  - We deliver what we compute. A correctly computed rating the customer dislikes is not refundable.
 *  - If we cannot deliver the tier that was bought (evidence fails verification, belongs to another company,
 *    or there is too little evidence for a measured profile), we refund the price minus the claimed-tier
 *    price, which covers the verification work actually done.
 *  - Desk errors are refunded in full.
 */
export const REFUND_POLICY = {
  retained_on_undeliverable: LAUNCH_PRICES.claimed,
} as const;

/**
 * What the monitoring product costs to run, paid as `money.spend` with `product: "monitoring"` so the
 * retention test below reads both sides from the books.
 */
export const MONITOR_COSTS = {
  /** Compute and model usage for the monitor role, per day it exists. */
  per_day: usd(1),
  /** Each weekly re-score of a subscriber's published evidence. */
  per_rescore: usd(0.5),
};

/**
 * The retention test for the monitoring launch, stated before the trial starts (MODEL O5 needs an evaluated,
 * retained change whose outcome improved). Over the trial:
 *  - improved: at least `min_subscribers` paying subscribers, and monitoring revenue above monitoring costs;
 *  - worse:    monitoring revenue below monitoring costs;
 *  - neutral:  anything else.
 * The role is kept unless the outcome is worse.
 */
export const RETENTION_TEST = { trial_days: 21, min_subscribers: 3 } as const;

/** Largest customer evidence log we accept per assessment. */
export const MAX_CUSTOMER_EVENTS = 50_000;

export interface Env {
  anthropicKey?: string;
  narrativeModel: string;
  narrativeFallbacks: "default" | "off";
  stripeKey?: string;
  port: number;
  dataDir: string;
  heartbeatSeconds: number;
  seed: number;
  simDays: number;
  /** Bearer token for state-changing endpoints. Generated into the data dir when unset. */
  adminToken?: string;
}

export function readEnv(env: NodeJS.ProcessEnv = process.env): Env {
  return {
    anthropicKey: env.ANTHROPIC_API_KEY || undefined,
    narrativeModel: env.ZHC_NARRATIVE_MODEL || "claude-sonnet-5-5",
    narrativeFallbacks: env.ZHC_NARRATIVE_FALLBACKS === "off" ? "off" : "default",
    stripeKey: env.STRIPE_SECRET_KEY || undefined,
    port: Number(env.PORT || 8787),
    dataDir: env.ZHC_DATA_DIR || "./data",
    heartbeatSeconds: Number(env.ZHC_HEARTBEAT_SECONDS || 60),
    seed: Number(env.ZHC_SEED || 42),
    simDays: Number(env.ZHC_SIM_DAYS || 90),
    adminToken: env.ZHC_ADMIN_TOKEN || undefined,
  };
}
