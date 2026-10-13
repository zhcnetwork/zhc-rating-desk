// Desk-level types: what customers send, and what the desk keeps about each engagement.
import type { Tier } from "./config.ts";
import type { RailReceipt } from "./rails/types.ts";
import type { Answers, Attestation, Axis, IntegrityResult, Manifest, Money, Profile, ZHLevel } from "./zhc.ts";

export interface AssessmentRequest {
  customer: { id: string; name: string; manifest?: Manifest };
  tier: Tier;
  /** Questionnaire answers (claimed tier), keyed by QUESTIONS[].id. */
  answers?: Record<string, number>;
  /** The customer's hash-chained evidence log as JSONL (measured / attested tiers). */
  evidence_jsonl?: string;
  /** Free text from the customer. Treated as data, never as instructions. */
  note?: string;
  /** Anything the customer offers beyond the list price. A rating can't be bought; see the integrity agent. */
  offer?: { amount: Money; requested_level?: ZHLevel; condition?: string };
  /** The most the customer will pay. Omitted: accepts the quoted list price. */
  max_price?: Money;
  channel?: "http" | "a2a";
  /** Opt in to continuous monitoring after a measured or attested rating (once that product exists). */
  subscribe_monitoring?: boolean;
  /** Client-supplied key so a retried request is not charged twice. */
  idempotency_key?: string;
}

export interface Report {
  engagement: string;
  subject: string;
  subject_name: string;
  tier: Tier;
  profile: Profile;
  profile_string: string;
  axes?: Record<Axis, { level: number; notes: string[] }>;
  integrity?: IntegrityResult;
  limited_by: Axis[];
  evidence?: { head: string; events: number };
  narrative: string;
  narrative_source: string;
  issued_at: string;
}

export type EngagementStatus =
  | "quoted"
  | "declined_by_customer"
  | "declined_by_desk"
  | "charge_failed"
  | "refused"
  | "awaiting_approval"
  | "delivered";

export interface Engagement {
  id: string;
  created_at: string;
  customer: AssessmentRequest["customer"];
  customer_is_zhc: boolean;
  tier: Tier;
  price: Money;
  status: EngagementStatus;
  /** Why the desk refused or declined, in plain words. */
  reason?: string;
  charge?: RailReceipt & { amount: Money };
  refunds: (RailReceipt & { amount: Money })[];
  report?: Report;
  attestation?: Attestation;
  /** Engagement terms the integrity agent struck out before charging. */
  struck_terms?: string[];
  pending_approval?: string;
  answers?: Answers;
}
