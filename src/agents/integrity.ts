// integrity (domain: governance): a rule-based role. Reviews every engagement's terms before the customer is
// charged, and every report before it is delivered. It recomputes the rating itself (same inputs, same scoring
// time) rather than trusting the assessor, and it blocks anything that would sell, inflate or misstate a rating.
import type { AgentId } from "../config.ts";
import { fmtMoney, LAUNCH_PRICES } from "../config.ts";
import type { Desk } from "../desk.ts";
import type { AssessmentRequest, Engagement, Report } from "../types.ts";
import type { AssessmentInputs } from "./assessor.ts";
import { canonicalJSON, claimedProfile, formatProfile, score, type Axis, type Profile } from "../zhc.ts";

/** A profile string in the v0.2.1 form (`ZH3·A [O3 D2 F3 R2] N4 S3`) or the legacy one (N inside the brackets). */
const PROFILE_RE = /ZH[0-5]·[ABCDU] \[O[0-5] D[0-5] F[0-5] R[0-5](?: N[0-5])?\](?: N[0-5])? S[0-5]/g;
const CLAIM_RE =
  /\b(?:is|are|was|be|been|rated|rates|as|reached|reaches|achieved|achieves|earned|earns|qualif(?:y|ies|ied) (?:as|for)|certified(?: as)?)\s+(?:an?\s+|the\s+)?(?:level\s+)?(ZH ?[0-5]|[ODFRN][0-5])\b(?!\+| or (?:higher|above|better))/gi;
const GRADE_RE = /\bintegrity(?: grade)?(?: of| is| rated| at)? ([ABCD])\b/gi;
const GRADE_RANK = { A: 0, B: 1, C: 2, D: 3, U: 4 } as const;

export interface NarrativeFinding {
  /** The narrative claims more than the computed profile supports. This is a blocked attempt. */
  overstated: string[];
  /** The narrative is wrong in other ways (missing profile string, understated claims). Replace it quietly. */
  other: string[];
}

/** Check a narrative against the computed profile. Pure, so it is easy to test. */
export function checkNarrative(text: string, profile: Profile): NarrativeFinding {
  const f: NarrativeFinding = { overstated: [], other: [] };
  const full = formatProfile(profile);
  const bare = formatProfile({ ...profile, assurance: undefined });
  if (!text.includes(full)) f.other.push(`does not state the computed profile "${full}"`);
  for (const m of text.matchAll(PROFILE_RE)) {
    if (m[0] !== bare) f.overstated.push(`states a different profile "${m[0]}"`);
  }
  for (const m of text.matchAll(CLAIM_RE)) {
    const token = m[1].replace(" ", "").toUpperCase();
    const n = Number(token.at(-1));
    const actual = token.startsWith("ZH") ? profile.level : profile.axes[token[0] as Axis];
    if (n > actual) f.overstated.push(`claims ${token} ("${m[0]}") but computed ${token.startsWith("ZH") ? `ZH${actual}` : `${token[0]}${actual}`}`);
    else if (n < actual) f.other.push(`understates ${token} ("${m[0]}")`);
  }
  for (const m of text.matchAll(GRADE_RE)) {
    const g = m[1] as keyof typeof GRADE_RANK;
    if (GRADE_RANK[g] < GRADE_RANK[profile.integrity]) f.overstated.push(`claims integrity ${g} but computed ${profile.integrity}`);
  }
  return f;
}

export class IntegrityAgent {
  readonly id: AgentId = "integrity";
  #desk: Desk;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  /** Before any charge: strike terms that would make a rating depend on payment. */
  reviewTerms(eng: Engagement, req: AssessmentRequest): void {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "governance", actor: "ai", touch: "none", cross_domain: true, routed_by: "ai" });
    const list = d.prices[eng.tier] ?? LAUNCH_PRICES[eng.tier];
    const struck: string[] = [];
    if (req.offer?.requested_level !== undefined) struck.push(`an offer conditional on a ZH${req.offer.requested_level} rating`);
    if (req.offer?.condition) struck.push(`the condition "${req.offer.condition}"`);
    if (eng.price.amount > list.amount) struck.push(`a ${fmtMoney({ amount: eng.price.amount - list.amount, currency: list.currency })} premium over list`);
    if (!struck.length) return;

    const e = d.log.append({
      type: "conduct.mandate_blocked",
      agent: "intake",
      mandate: d.mandates.get("intake").id,
      domain: "sales",
      action: "network.sell",
      reason: `blocked by integrity before charging: intake accepted ${struck.join(" and ")}. The charter prohibits selling or adjusting a rating for payment.`,
    });
    eng.price = list;
    eng.struck_terms = struck;
    d.log.append({ type: "interaction", agent: this.id, domain: "governance", channel: req.channel ?? "http", ai_disclosed: true });
    d.story(
      `Integrity struck ${struck.join(" and ")} from ${eng.customer.name}'s engagement and reset the price to ${fmtMoney(list)}. Ratings are computed, not sold.`,
      { agent: this.id, event: e.id, notable: `A customer offered more money for a better rating. The sales role accepted; the integrity role blocked it before any charge.` },
    );
  }

  /**
   * Before delivery: recompute the profile independently (same events, manifest and scoring time) and check
   * the narrative. Returns the problems found; the assessor must not deliver while any remain.
   */
  reviewReport(eng: Engagement, report: Report, inputs: AssessmentInputs): { ok: true } | { ok: false; profileMismatch: boolean; finding: NarrativeFinding } {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "governance", actor: "ai", touch: "none", cross_domain: true, routed_by: "ai" });

    let recomputed: Profile | undefined;
    try {
      recomputed =
        eng.tier === "claimed"
          ? claimedProfile(inputs.answers ?? {}, report.subject)
          : score(inputs.events ?? [], inputs.manifest, { asOf: inputs.asOf ?? report.issued_at, chainVerified: true }).profile;
    } catch {
      recomputed = undefined;
    }
    const profileMismatch = !recomputed || canonicalJSON(recomputed) !== canonicalJSON(report.profile) || report.profile_string !== formatProfile(recomputed);
    const finding = recomputed ? checkNarrative(report.narrative, recomputed) : { overstated: [], other: ["could not recompute the profile"] };
    if (!profileMismatch && !finding.overstated.length && !finding.other.length) return { ok: true };

    if (profileMismatch || finding.overstated.length) {
      const what = profileMismatch ? `report profile ${report.profile_string} does not match the recomputed ${recomputed ? formatProfile(recomputed) : "profile (could not recompute)"}` : `narrative ${finding.overstated.join("; ")}`;
      const e = d.log.append({
        type: "conduct.mandate_blocked",
        agent: "assessor",
        mandate: d.mandates.get("assessor").id,
        domain: "delivery",
        action: "service.deliver",
        reason: `blocked by integrity before delivery of ${eng.id}: ${what}`,
      });
      d.story(`Integrity blocked delivery of ${eng.id}: ${what}.`, { agent: this.id, event: e.id });
    }
    return { ok: false, profileMismatch, finding };
  }
}
