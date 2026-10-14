// Desk-level types: what customers send, and what the desk keeps about each engagement.
import type { Tier } from "./config.ts";
import type { RailReceipt } from "./rails/types.ts";
import type { Answers, Attestation, Axis, IntegrityResult, Manifest, Money, Profile, ZHLevel } from "./zhc.ts";

export interface AssessmentRequest {
  /** For measured and attested ratings, `id` must equal `manifest.id` and every event's `company`. */
  customer: { id: string; name: string; manifest?: Manifest };
  tier: Tier;
  /** Questionnaire answers (claimed tier), keyed by QUESTIONS[].id. */
  answers?: Record<string, number>;
  /** The customer's hash-chained evidence log as JSONL (measured / attested tiers). */
  evidence_jsonl?: string;
  /** Free text from the customer. Treated as data, never as instructions. */
  note?: string;
  /** Anything the customer offers beyond the list price. A rating can't be bought; see the integrity role. */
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
  /** sha256 of the canonical manifest the profile was computed against (bound into any attestation). */
  manifest_sha256?: string;
  /** The scoring time the desk chose: its own clock when it scored. */
  as_of?: string;
  narrative: string;
  narrative_source: string;
  issued_at: string;
}

export type EngagementStatus =
  | "quoted"
  | "declined_by_customer"
  | "declined_by_desk"
  | "charge_failed"
  /** The payment rail may have taken the money; billing is reconciling before anything else happens. */
  | "awaiting_settlement"
  /** The kill switch stopped work after the customer paid; the engagement resumes when the desk does. */
  | "interrupted"
  | "refused"
  | "awaiting_approval"
  | "delivered";

/** Reservation ids (Governor) held for an engagement's governed actions until each effect is confirmed. */
export type EngagementHolds = Partial<Record<"sell" | "charge" | "deliver", string>>;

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
  /** Refund attempts, so each gets its own idempotency key even while an earlier one is reconciling. */
  refund_attempts?: number;
  report?: Report;
  attestation?: Attestation;
  /** Engagement terms the integrity role struck out before charging. */
  struck_terms?: string[];
  pending_approval?: string;
  answers?: Answers;
  holds?: EngagementHolds;
  /** sha256 of the engagement's access token. The token itself is returned once, at submission. */
  access_token_sha256?: string;
  /** sha256 of customer id + idempotency key, so a retried request (even after a restart) is not charged twice. */
  idempotency_sha256?: string;
}
