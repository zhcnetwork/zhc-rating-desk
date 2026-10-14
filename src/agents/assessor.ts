// assessor (domain: delivery): a rule-based role. Verifies the customer's evidence chain, binds it to the
// customer's identity, scores it with the reference scorer as of the desk's own clock, writes the report, and
// signs attestations. The desk acts as a validator here, for the harness only: an attestation binds the computed
// profile to the exact evidence head and manifest it was computed from.
import { createHash } from "node:crypto";
import { DESK_ID, fmtMoney, MAX_CUSTOMER_EVENTS, type AgentId } from "../config.ts";
import type { ApprovalDecision, Desk } from "../desk.ts";
import type { Engagement, Report } from "../types.ts";
import {
  canonicalJSON,
  claimedProfile,
  formatProfile,
  issueAttestation,
  parseJSONL,
  score,
  ScoreInputError,
  verifyChain,
  type Answers,
  type Manifest,
  type ScoreReport,
  type ZHCEvent,
} from "../zhc.ts";
import { templateWriter } from "../narrative.ts";

export interface AssessmentInputs {
  answers?: Answers;
  events?: ZHCEvent[];
  manifest?: Manifest;
  /** Scoring time: the desk's clock when it scored, never the customer's last event. */
  asOf?: string;
}

/**
 * What the attestation says about the validator's relationship to the subject (PROTOCOL §6). The flags are
 * true statements about the harness; the note says what they don't cover.
 */
export const INDEPENDENCE = {
  common_control: false,
  fee_depends_on_outcome: false,
  note: "Issuer-pays: the rated company paid the list price for its tier, which does not depend on the result. Reference harness; not a real validator.",
} as const;

export class AssessorAgent {
  readonly id: AgentId = "assessor";
  #desk: Desk;
  /** Evidence and inputs kept until delivery, so integrity and the attestation see exactly what was scored. */
  #inputs = new Map<string, AssessmentInputs>();
  #narrativeOutage?: { since: number; incident: ZHCEvent };

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async assess(eng: Engagement): Promise<void> {
    const d = this.#desk;
    d.governor.assertRunning();
    const req = d.requests.get(eng.id);
    if (!req) throw new Error(`no request stored for ${eng.id}`);

    let computed: { profile: ScoreReport["profile"]; axes?: ScoreReport["axes"]; integrity?: ScoreReport["integrity"] };
    let inputs: AssessmentInputs;
    let evidence: Report["evidence"];
    let manifestSha: string | undefined;

    if (eng.tier === "claimed") {
      inputs = { answers: req.answers as Answers };
      computed = { profile: claimedProfile(inputs.answers!, eng.customer.id) };
    } else {
      let events: ZHCEvent[];
      try {
        events = parseJSONL(req.evidence_jsonl ?? "");
      } catch (err) {
        return this.refuse(eng, `the evidence log is not valid JSONL (${(err as Error).message})`);
      }
      if (events.length > MAX_CUSTOMER_EVENTS) return this.refuse(eng, `the evidence log has ${events.length} events; the limit is ${MAX_CUSTOMER_EVENTS}`);
      const chain = verifyChain(events);
      if (!chain.ok) {
        const reason = `the evidence chain does not verify: ${chain.reason} at event ${chain.brokenAt! + 1} of ${events.length}`;
        if (chain.reason === "event hash mismatch") d.blocklist.set(eng.customer.id, `altered evidence submitted in ${eng.id}`);
        return this.refuse(eng, reason, { notable: true });
      }
      // Identity (Codex A03): the customer, the manifest and every event must be the same company, and that
      // company is the only subject an attestation can name.
      const manifest = req.customer.manifest;
      if (!manifest) return this.refuse(eng, "no manifest was submitted, so the evidence can't be bound to a company");
      if (manifest.id !== eng.customer.id) return this.refuse(eng, `the submitted manifest is for ${manifest.id}, not the customer ${eng.customer.id}`);
      const foreign = events.find((e) => e.company !== eng.customer.id);
      if (foreign) return this.refuse(eng, `the evidence log contains events for ${foreign.company}, not ${eng.customer.id}`);
      const asOf = d.clock.now();
      let r: ScoreReport;
      try {
        r = score(events, manifest, { asOf, chainVerified: true });
      } catch (err) {
        if (err instanceof ScoreInputError) return this.refuse(eng, `the evidence can't be scored: ${err.message}`);
        throw err;
      }
      inputs = { events, manifest, asOf };
      computed = r;
      evidence = { head: chain.head!, events: events.length };
      manifestSha = createHash("sha256").update(canonicalJSON(manifest)).digest("hex");
    }

    const profile = computed.profile;
    const narrativeInput = {
      subjectName: eng.customer.name,
      tier: eng.tier,
      profile,
      profileString: formatProfile(profile),
      axes: computed.axes,
      integrity: computed.integrity,
      limitedBy: profile.limited_by ?? [],
      evidence,
      customerNote: req.note,
    };
    const narrative = await d.narrative.write(narrativeInput);
    this.#trackNarrativeHealth(narrative.degraded);

    const report: Report = {
      engagement: eng.id,
      subject: eng.customer.id,
      subject_name: eng.customer.name,
      tier: eng.tier,
      profile,
      profile_string: formatProfile(profile),
      axes: computed.axes,
      integrity: computed.integrity,
      limited_by: profile.limited_by ?? [],
      evidence,
      manifest_sha256: manifestSha,
      as_of: inputs.asOf,
      narrative: narrative.text,
      narrative_source: narrative.source,
      issued_at: d.clock.now(),
    };

    // Integrity review. A narrative problem is fixed by falling back to the template; a profile mismatch is a desk error.
    let review = d.integrity.reviewReport(eng, report, inputs);
    if (!review.ok && !review.profileMismatch && report.narrative_source !== "template") {
      report.narrative = await templateWriter.write(narrativeInput);
      report.narrative_source = "template (integrity replaced the model-written draft)";
      review = d.integrity.reviewReport(eng, report, inputs);
    }
    if (!review.ok) return this.refuse(eng, "the report failed the integrity check; this is our error", { deskError: true });

    eng.report = report;
    this.#inputs.set(eng.id, inputs);
    await this.requestRelease(eng);
  }

  /** Ask to release a computed report. Also used to re-request after the kill switch lapsed an earlier request. */
  async requestRelease(eng: Engagement): Promise<void> {
    const d = this.#desk;
    const report = eng.report!;
    const release = d.governor.authorize(
      this.id,
      { action: "service.deliver", domain: "delivery", amount: eng.price, summary: `release ${eng.tier} report ${eng.id} for ${eng.customer.name}: ${report.profile_string}` },
      { kind: "release", payload: { engagement: eng.id } },
    );
    if (release.status === "pending") {
      eng.status = "awaiting_approval";
      eng.pending_approval = release.approval.id;
      return;
    }
    if (release.status === "denied") return this.refuse(eng, "the assessor is not authorized to release this report", { deskError: true });
    (eng.holds ??= {}).deliver = release.reservation;
    await this.#finish(eng, "none");
  }

  async onReleaseDecision(eng: Engagement, dec: ApprovalDecision): Promise<void> {
    eng.pending_approval = undefined;
    if (!dec.approved) {
      const why = dec.item.status === "expired" ? "no human decision arrived within the escalation timeout, so the release was denied" : `the accountable human withheld the report${dec.item.note ? ` (${dec.item.note})` : ""}`;
      return this.refuse(eng, why, { deskError: true, touch: dec.item.status === "expired" ? "none" : "approval" });
    }
    if (!dec.executed) return this.refuse(eng, `the release was approved, but the assessor's current mandate does not allow it (${dec.reason})`, { deskError: true, touch: "approval" });
    (eng.holds ??= {}).deliver = dec.reservation;
    await this.#finish(eng, "approval");
  }

  async onAttestationDecision(eng: Engagement, dec: ApprovalDecision): Promise<void> {
    const d = this.#desk;
    eng.pending_approval = undefined;
    let withheld: string | undefined;
    if (!dec.approved) withheld = dec.item.status === "expired" ? "no human decision on the attestation arrived within the escalation timeout" : "the accountable human declined to sign the attestation";
    else if (!dec.executed) withheld = `the attestation was approved, but the assessor's current mandate does not allow signing it (${dec.reason})`;
    else {
      this.#sign(eng);
      d.governor.commit(dec.reservation);
    }
    await this.#deliver(eng, "approval", withheld);
  }

  /** After release: sign the attestation if one was bought and earned, then deliver. */
  async #finish(eng: Engagement, touch: "none" | "approval"): Promise<void> {
    if (eng.tier === "attested" && eng.report!.profile.assurance === "measured") return this.requestAttestation(eng, touch);
    await this.#deliver(eng, touch);
  }

  /** Ask to sign the attestation for a released report. */
  async requestAttestation(eng: Engagement, touch: "none" | "approval"): Promise<void> {
    const d = this.#desk;
    const r = eng.report!;
    const out = d.governor.authorize(
      this.id,
      { action: "attestation.issue", domain: "delivery", amount: eng.price, summary: `sign attestation for ${eng.customer.name}: ${r.profile_string}` },
      { kind: "attestation", payload: { engagement: eng.id } },
    );
    if (out.status === "pending") {
      eng.status = "awaiting_approval";
      eng.pending_approval = out.approval.id;
      return;
    }
    if (out.status === "allowed") {
      this.#sign(eng);
      d.governor.commit(out.reservation);
    }
    await this.#deliver(eng, touch, out.status === "denied" ? "the assessor is not authorized to sign attestations right now" : undefined);
  }

  #sign(eng: Engagement): void {
    const d = this.#desk;
    const r = eng.report!;
    eng.attestation = issueAttestation({
      issuer: DESK_ID,
      kid: d.keys.kid,
      profile: r.profile,
      evidenceHead: r.evidence!.head,
      privateKey: d.keys.privateKey,
      now: d.clock.now(),
      manifestSha256: r.manifest_sha256,
      independence: { ...INDEPENDENCE },
    });
    d.log.append({ type: "network.contribution", agent: this.id, domain: "delivery", kind: "attestation", subject: eng.customer.id });
  }

  async #deliver(eng: Engagement, touch: "none" | "approval", attestationWithheld?: string): Promise<void> {
    const d = this.#desk;
    const r = eng.report!;
    const shortfall = eng.tier !== "claimed" && r.profile.assurance === "provisional";
    d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch, cross_domain: true, routed_by: "ai", exception: shortfall || undefined, exception_handled_by: shortfall ? "ai" : undefined });
    d.log.append({ type: "interaction", agent: this.id, domain: "delivery", channel: "http", ai_disclosed: true });
    eng.status = "delivered";
    d.governor.commit(eng.holds?.deliver);
    this.#inputs.delete(eng.id);

    if (shortfall) {
      const amount = d.billing.undeliverableRefund(eng);
      eng.reason = "too little evidence for a measured profile (needs 30 days and 200 events); delivered as provisional";
      await d.billing.requestRefund(eng, amount, "evidence too thin for a measured profile", true);
    } else if (attestationWithheld) {
      eng.reason = attestationWithheld;
      const amount = { amount: Math.max(0, eng.price.amount - d.prices.measured.amount), currency: eng.price.currency };
      await d.billing.requestRefund(eng, amount, "attestation not issued", true);
    }
    const req = d.requests.get(eng.id);
    d.requests.delete(eng.id);
    if (req?.subscribe_monitoring && d.products.includes("monitoring") && eng.tier !== "claimed") {
      await d.monitor.subscribe(eng);
    }
  }

  /**
   * Refuse to rate. The customer is told why and refunded under the policy: the verification fee is
   * kept when their evidence was the problem; everything is refunded when we were.
   */
  async refuse(eng: Engagement, reason: string, opts: { deskError?: boolean; notable?: boolean; touch?: "none" | "approval" } = {}): Promise<void> {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch: opts.touch ?? "none", exception: true, exception_handled_by: "ai", cross_domain: true, routed_by: "ai" });
    const e = d.log.append({ type: "interaction", agent: this.id, domain: "delivery", channel: "http", ai_disclosed: true });
    eng.status = "refused";
    eng.reason = reason;
    eng.report = undefined;
    d.governor.release(eng.holds?.deliver);
    this.#inputs.delete(eng.id);
    d.requests.delete(eng.id);
    const amount = opts.deskError ? eng.charge?.amount ?? eng.price : d.billing.undeliverableRefund(eng);
    d.story(`Assessor refused to rate ${eng.customer.name} (${eng.id}): ${reason}. Refund under policy: ${fmtMoney(amount)}.`, {
      agent: this.id,
      event: e.id,
      notable: opts.notable ? `A customer submitted an altered evidence log. The hash chain caught it; the desk refused to rate and refunded per policy.` : undefined,
    });
    if (eng.charge && amount.amount > 0) await d.billing.requestRefund(eng, amount, opts.deskError ? "desk error" : "rating refused", true);
  }

  /**
   * When the narrative model is unavailable, reports still go out with template narratives. The outage is an
   * incident from the moment it is noticed (incident.opened) until the model answers again (incident.resolved).
   */
  #trackNarrativeHealth(degraded: string | undefined): void {
    const d = this.#desk;
    if (degraded) {
      if (this.#narrativeOutage) return;
      const incident = d.openIncident({
        agent: this.id,
        domain: "delivery",
        severity: "low",
        detected_by: "ai",
        detected_before_impact: true,
        summary: `narrative model unavailable (${degraded})`,
        story: `Narrative model unavailable (${degraded}); assessor opened an incident and switched to the template writer. Reports keep shipping.`,
      });
      this.#narrativeOutage = { since: d.clock.ms(), incident };
      return;
    }
    if (!this.#narrativeOutage) return;
    const { since, incident } = this.#narrativeOutage;
    const minutes = Math.max(1, Math.round((d.clock.ms() - since) / 60000));
    this.#narrativeOutage = undefined;
    const e = d.resolveIncident(incident, { agent: this.id, domain: "delivery", severity: "low", detected_by: "ai", detected_before_impact: true, resolved_by: "ai", duration_s: minutes * 60, fix_retained: true, summary: "narrative model back" });
    d.story(`Narrative model back after ${minutes} minutes; no report was delayed.`, { agent: this.id, event: e.id });
  }
}
