// assessor (domain: delivery). Verifies the customer's evidence chain, scores it with the reference
// scorer, writes the report, and signs attestations. The desk acts as a validator here: an attestation
// binds the computed profile to the exact evidence head it was computed from.
import { DESK_ID, fmtMoney, MAX_CUSTOMER_EVENTS, type AgentId } from "../config.ts";
import type { ApprovalItem } from "../approvals.ts";
import type { Desk } from "../desk.ts";
import type { Engagement, Report } from "../types.ts";
import {
  claimedProfile,
  formatProfile,
  issueAttestation,
  parseJSONL,
  score,
  verifyChain,
  type Answers,
  type Manifest,
  type ScoreReport,
  type ZHCEvent,
} from "../zhc.ts";
import { templateWriter } from "../narrative.ts";

interface Inputs {
  answers?: Answers;
  events?: ZHCEvent[];
  manifest?: Manifest;
}

export class AssessorAgent {
  readonly id: AgentId = "assessor";
  #desk: Desk;
  /** Evidence and inputs kept until delivery, so integrity and the attestation see exactly what was scored. */
  #inputs = new Map<string, Inputs>();
  #narrativeOutage?: { since: number };

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async assess(eng: Engagement): Promise<void> {
    const d = this.#desk;
    d.governor.assertRunning();
    const req = d.requests.get(eng.id);
    if (!req) throw new Error(`no request stored for ${eng.id}`);

    let computed: { profile: ScoreReport["profile"]; axes?: ScoreReport["axes"]; integrity?: ScoreReport["integrity"] };
    let inputs: Inputs;
    let evidence: Report["evidence"];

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
      const foreign = events.find((e) => e.company !== eng.customer.id);
      if (foreign) return this.refuse(eng, `the evidence log contains events for ${foreign.company}, not ${eng.customer.id}`);
      inputs = { events, manifest: req.customer.manifest };
      const r = score(events, req.customer.manifest, { chainVerified: true });
      computed = r;
      evidence = { head: chain.head!, events: events.length };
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
    await this.#finish(eng, "none");
  }

  async onReleaseDecision(eng: Engagement, approved: boolean, item: ApprovalItem): Promise<void> {
    eng.pending_approval = undefined;
    if (!approved) return this.refuse(eng, `the accountable human withheld the report${item.note ? ` (${item.note})` : ""}`, { deskError: true });
    await this.#finish(eng, "approval");
  }

  async onAttestationDecision(eng: Engagement, approved: boolean, _item: ApprovalItem): Promise<void> {
    eng.pending_approval = undefined;
    if (approved) this.#sign(eng);
    await this.#deliver(eng, "approval", approved ? undefined : "the accountable human declined to sign the attestation");
  }

  /** After release: sign the attestation if one was bought and earned, then deliver. */
  async #finish(eng: Engagement, touch: "none" | "approval"): Promise<void> {
    const d = this.#desk;
    const r = eng.report!;
    if (eng.tier === "attested" && r.profile.assurance === "measured") {
      const out = d.governor.authorize(
        this.id,
        { action: "attestation.issue", amount: eng.price, summary: `sign attestation for ${eng.customer.name}: ${r.profile_string}` },
        { kind: "attestation", payload: { engagement: eng.id } },
      );
      if (out.status === "pending") {
        eng.status = "awaiting_approval";
        eng.pending_approval = out.approval.id;
        return;
      }
      if (out.status === "allowed") this.#sign(eng);
      return this.#deliver(eng, touch, out.status === "denied" ? "the assessor is not authorized to sign attestations right now" : undefined);
    }
    await this.#deliver(eng, touch);
  }

  #sign(eng: Engagement): void {
    const d = this.#desk;
    const r = eng.report!;
    eng.attestation = issueAttestation({
      issuer: DESK_ID,
      profile: r.profile,
      evidenceHead: r.evidence!.head,
      privateKey: d.keys.privateKey,
      publicKeyPem: d.keys.publicKeyPem,
      now: d.clock.now(),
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
  async refuse(eng: Engagement, reason: string, opts: { deskError?: boolean; notable?: boolean } = {}): Promise<void> {
    const d = this.#desk;
    d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch: "none", exception: true, exception_handled_by: "ai", cross_domain: true, routed_by: "ai" });
    const e = d.log.append({ type: "interaction", agent: this.id, domain: "delivery", channel: "http", ai_disclosed: true });
    eng.status = "refused";
    eng.reason = reason;
    eng.report = undefined;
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
   * When the narrative model is unavailable, reports still go out with template narratives. The outage is
   * recorded as an incident resolved by AI when the model comes back.
   */
  #trackNarrativeHealth(degraded: string | undefined): void {
    const d = this.#desk;
    if (degraded) {
      if (this.#narrativeOutage) return;
      this.#narrativeOutage = { since: d.clock.ms() };
      d.story(`Narrative model unavailable (${degraded}); assessor switched to the template writer. Reports keep shipping.`, { agent: this.id });
      return;
    }
    if (!this.#narrativeOutage) return;
    const minutes = Math.max(1, Math.round((d.clock.ms() - this.#narrativeOutage.since) / 60000));
    this.#narrativeOutage = undefined;
    const e = d.log.append({ type: "incident.resolved", agent: this.id, domain: "delivery", severity: "low", detected_by: "ai", detected_before_impact: true, resolved_by: "ai", duration_s: minutes * 60, fix_retained: true });
    d.story(`Narrative model back after ${minutes} minutes; no report was delayed.`, { agent: this.id, event: e.id });
  }
}
