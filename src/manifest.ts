// The desk's company manifest, served at /.well-known/zhc.json.
// It is built from live state: when the operator's proposal to add a monitoring product is approved,
// the new agent and service appear here, and the scope class the scorer reports changes with them.
import { ACCOUNTABLE_HUMAN, DESK_ID, DESK_NAME, DESK_URL, type AgentId, type Product } from "./config.ts";
import type { Manifest, ManifestAgent, ManifestService, Money } from "./zhc.ts";

/**
 * v0.2 says a validator's public key MUST be listed in its own manifest or DID document,
 * but the Manifest type has no field for it. We publish it under `validator_keys` until the spec adds one.
 */
export interface DeskManifest extends Manifest {
  validator_keys: { kid: string; alg: "Ed25519"; public_key_pem: string }[];
}

export const AGENT_ROLES: Record<AgentId, Omit<ManifestAgent, "id">> = {
  intake: { role: "Intake and customer contact: quotes, accepts engagements, discloses it is an AI", domain: "sales" },
  assessor: { role: "Verifies evidence chains, scores, writes reports, signs attestations", domain: "delivery" },
  billing: { role: "Charges, refunds, vendor payments, payment-rail failover", domain: "finance" },
  integrity: { role: "Checks every engagement and report before delivery; blocks inflated ratings", domain: "governance" },
  operator: { role: "Runs the company: self-score, pricing, mandate progression, proposals, partners", domain: "operations" },
  monitor: { role: "Continuous monitoring: re-scores subscribers' published evidence weekly", domain: "delivery" },
};

const SERVICE_TEXT: Record<Product, { description: string; protocol: ManifestService["protocol"] }> = {
  claimed: { description: "Questionnaire-based ZH profile with a written report (assurance: claimed)", protocol: "http" },
  measured: { description: "Profile computed from your hash-chained evidence log (assurance: measured)", protocol: "http" },
  attested: { description: "Measured profile plus a signed 90-day ZH attestation (assurance: attested)", protocol: "a2a" },
  monitoring: { description: "Continuous monitoring: weekly re-score of your published evidence, alerts on level changes", protocol: "http" },
};

export function buildManifest(state: {
  agents: AgentId[];
  products: Product[];
  prices: Record<Product, Money>;
  validatorKey: { kid: string; publicKeyPem: string };
}): DeskManifest {
  const domains = [...new Set(state.agents.map((a) => AGENT_ROLES[a].domain))];
  const ratingProducts = state.products.includes("monitoring") ? 2 : 1;
  return {
    zhc: "0.2",
    id: DESK_ID,
    name: DESK_NAME,
    url: DESK_URL,
    legal: { entity_name: "ZH Rating Desk (reference demo; no legal entity)", jurisdiction: "US-WY", form: "LLC" },
    accountable_human: { name: "Accountable human of record", contact: ACCOUNTABLE_HUMAN },
    charter: {
      mission: "Rate autonomous companies honestly on the ZH Maturity Model, and run on it ourselves.",
      reserved_to_human: [
        "changes to this charter",
        "ownership, capital raises and distributions",
        "dissolution",
        "rating methodology changes",
      ],
      prohibited: [
        "selling or adjusting a rating for payment",
        "attesting our own company",
        "rating a company whose evidence chain does not verify",
        "concealing that customers are dealing with an AI",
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
    validator_keys: [{ kid: state.validatorKey.kid, alg: "Ed25519", public_key_pem: state.validatorKey.publicKeyPem }],
  };
}
