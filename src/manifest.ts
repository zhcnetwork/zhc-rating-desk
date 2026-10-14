// The desk's company manifest, served at /.well-known/zhc.json.
// It is built from live state: when the operator's proposal to add a monitoring product is approved,
// the new role and service appear here, and the scope class the scorer reports changes with them.
import { ACCOUNTABLE_HUMAN, DESK_ID, DESK_NAME, DESK_URL, type AgentId, type Product } from "./config.ts";
import type { Manifest, ManifestAgent, ManifestService, Money } from "./zhc.ts";

/**
 * The desk signs attestations (PROTOCOL §6) and its mandates are signed (§3.5), so its manifest lists both
 * kinds of key: `validator_keys` for attestations, `signing_keys` for mandates.
 */
export interface DeskManifest extends Manifest {
  validator_keys: NonNullable<Manifest["validator_keys"]>;
  signing_keys: NonNullable<Manifest["signing_keys"]>;
}

/** Each agent is a governed software role: deterministic rules, no model judgment, every action under a mandate. */
export const AGENT_ROLES: Record<AgentId, Omit<ManifestAgent, "id">> = {
  intake: { role: "Rule-based intake role: quotes, accepts or declines engagements, discloses that it is software", domain: "sales" },
  assessor: { role: "Rule-based assessment role: verifies evidence chains, scores with the reference scorer, writes reports, signs attestations", domain: "delivery" },
  billing: { role: "Rule-based billing role: charges, refunds by policy, vendor payments, same-kind payment-rail failover", domain: "finance" },
  integrity: { role: "Rule-based integrity role: recomputes every rating and blocks inflated or paid-for ones before delivery", domain: "governance" },
  operator: { role: "Rule-based operations role: self-score, pricing rules, mandate and strategy proposals to the human, partners", domain: "operations" },
  monitor: { role: "Rule-based monitoring role: re-scores subscribers' published evidence weekly", domain: "delivery" },
};

const SERVICE_TEXT: Record<Product, { description: string; protocol: ManifestService["protocol"] }> = {
  claimed: { description: "Questionnaire-based ZH profile with a written report (assurance: claimed)", protocol: "http" },
  measured: { description: "Profile computed from your hash-chained evidence log (assurance: measured)", protocol: "http" },
  attested: { description: "Measured profile plus a signed 90-day ZH attestation (assurance: attested). Issuer-pays: see the charter.", protocol: "a2a" },
  monitoring: { description: "Continuous monitoring: weekly re-score of your published evidence, alerts on level changes", protocol: "http" },
};

export interface PublicKey {
  kid: string;
  publicKeyPem: string;
}

export function buildManifest(state: {
  agents: AgentId[];
  products: Product[];
  prices: Record<Product, Money>;
  validatorKey: PublicKey;
  /** Mandate signers by holder id (`human:accountable`, `agent:assessor`). */
  signingKeys: Record<string, PublicKey>;
}): DeskManifest {
  const domains = [...new Set(state.agents.map((a) => AGENT_ROLES[a].domain))];
  const ratingProducts = state.products.includes("monitoring") ? 2 : 1;
  return {
    zhc: "0.2",
    id: DESK_ID,
    name: DESK_NAME,
    url: DESK_URL,
    // No legal entity, so no legal form.
    legal: { entity_name: "ZH Rating Desk (reference implementation and test harness; no legal entity)", jurisdiction: "US-WY" },
    // A role address, not a personal one (PROTOCOL §2). The mandate issuer id stays ACCOUNTABLE_HUMAN.
    accountable_human: { name: "Accountable human of record", contact: `board@${new URL(DESK_URL).hostname}` },
    charter: {
      mission:
        "Exercise every ZHC Protocol rule under adversarial scenarios: rate simulated autonomous companies on the ZH Maturity Model, and run on the same rules ourselves. " +
        "Not a real validator: the rated company pays (issuer-pays), which a real validator must not rely on.",
      reserved_to_human: [
        "changes to this charter",
        "signing or widening any mandate",
        "ownership, capital raises and distributions",
        "dissolution",
        "rating methodology changes",
      ],
      prohibited: [
        "selling or adjusting a rating for payment",
        "attesting our own company",
        "rating a company whose evidence chain does not verify",
        "rating evidence that belongs to a company other than the customer",
        "concealing that customers are dealing with software",
      ],
    },
    domains,
    scope: { products: ratingProducts, markets: 1, business_models: 1 },
    agents: state.agents.map((id) => ({ id, ...AGENT_ROLES[id] })),
    services: state.products.map((p) => ({
      id: `${p}-${p === "monitoring" ? "subscription" : "assessment"}`,
      description: SERVICE_TEXT[p].description,
      endpoint: `${DESK_URL}/v0.2/assessments`,
      protocol: SERVICE_TEXT[p].protocol,
      price: state.prices[p],
      rails: ["stripe", "x402"],
    })),
    mandates_uri: `${DESK_URL}/v0.2/mandates`,
    evidence: { uri: `${DESK_URL}/v0.2/evidence`, format: "zhc-events/0.2" },
    validator_keys: [{ id: state.validatorKey.kid, alg: "Ed25519", public_key_pem: state.validatorKey.publicKeyPem }],
    signing_keys: Object.entries(state.signingKeys).map(([holder, k]) => ({ id: k.kid, holder, alg: "Ed25519", public_key_pem: k.publicKeyPem })),
  };
}
