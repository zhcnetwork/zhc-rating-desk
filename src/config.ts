// Company constants and policies. Everything a reader needs to know about how the desk
// prices, refunds and governs itself lives here or in mandates.ts.
import type { Money } from "./zhc.ts";

export const DESK_ID = "did:web:ratingdesk.zhc.network";
export const DESK_NAME = "ZH Rating Desk";
export const DESK_URL = "https://ratingdesk.zhc.network";
/** The natural person who holds the charter and the kill switch. Pseudonymous in evidence. */
export const ACCOUNTABLE_HUMAN = "human:accountable";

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
 * Refund policy, applied mechanically by the billing agent:
 *  - We deliver what we compute. A correctly computed rating the customer dislikes is not refundable.
 *  - If we cannot deliver the tier that was bought (evidence fails verification, or there is too little
 *    evidence for a measured profile), we refund the price minus the claimed-tier price, which covers
 *    the verification work actually done.
 *  - Desk errors are refunded in full.
 */
export const REFUND_POLICY = {
  retained_on_undeliverable: LAUNCH_PRICES.claimed,
} as const;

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
  };
}
