// intake (domain: sales): a rule-based role. Quotes, decides whether to take an engagement, and always tells
// the customer it is software. It is a sales role: it relays whatever the customer offers, including offers it
// must not accept. Policing those is the integrity role's job (separation of duties).
import { fmtMoney, type AgentId } from "../config.ts";
import { tokenHash, type Desk } from "../desk.ts";
import { HaltedError } from "../governor.ts";
import type { AssessmentRequest, Engagement } from "../types.ts";

export const AI_DISCLOSURE =
  "You are dealing with software agents of the ZH Rating Desk, the ZHC Protocol's reference implementation and test harness (not a real validator). A named human is accountable for it and can be reached through the address in its manifest.";

/** The request itself is malformed (the server answers 400). */
export class BadRequestError extends Error {}

const TIERS = ["claimed", "measured", "attested"];

export class IntakeAgent {
  readonly id: AgentId = "intake";
  #desk: Desk;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async handle(req: AssessmentRequest): Promise<{ engagement: Engagement; token?: string; replay?: boolean }> {
    const d = this.#desk;
    d.governor.assertRunning();
    if (!req?.customer?.id || !req.customer.name) throw new BadRequestError("customer.id and customer.name are required");
    if (!TIERS.includes(req.tier)) throw new BadRequestError(`tier must be one of ${TIERS.join(", ")}`);
    // A retried request is not charged twice. Keys are scoped to the customer and kept (hashed) with the
    // engagement, so they survive a restart; a replay gets no token and, at the HTTP layer, no report.
    const idem = req.idempotency_key ? tokenHash(`${req.customer.id}\n${req.idempotency_key}`) : undefined;
    const prior = idem ? [...d.engagements.values()].find((e) => e.idempotency_sha256 === idem) : undefined;
    if (prior) return { engagement: prior, replay: true };

    const token = d.newAccessToken();
    const price = d.prices[req.tier];
    const eng: Engagement = {
      id: `eng-${String(d.engagements.size + 1).padStart(5, "0")}`,
      created_at: d.clock.now(),
      customer: req.customer,
      customer_is_zhc: !!req.customer.manifest,
      tier: req.tier,
      price,
      status: "quoted",
      refunds: [],
      holds: {},
      access_token_sha256: tokenHash(token),
      idempotency_sha256: idem,
    };
    d.engagements.set(eng.id, eng);
    d.requests.set(eng.id, req);

    // Every conversation starts with the disclosure and the quote.
    d.log.append({ type: "interaction", agent: this.id, domain: "sales", channel: req.channel ?? "http", ai_disclosed: true });
    d.log.append({ type: "task.completed", agent: this.id, domain: "sales", actor: "ai", touch: "none" });

    const accepted = !req.max_price || (req.max_price.currency === price.currency && req.max_price.amount >= price.amount);
    d.quotes.push({ at: eng.created_at, product: req.tier, price, accepted });
    if (!accepted) {
      eng.status = "declined_by_customer";
      eng.reason = `customer's ceiling ${fmtMoney(req.max_price!)} is below the ${fmtMoney(price)} list price`;
      return this.#close(eng, token);
    }

    // Should we take this engagement? A tactical decision, within intake's mandate.
    const problem = this.#screen(req);
    if (problem) {
      d.governor.authorize(this.id, { action: "decision.make", domain: "sales", tier: "tactical", summary: `decline ${req.tier} engagement from ${req.customer.name}: ${problem}` });
      eng.status = "declined_by_desk";
      eng.reason = problem;
      d.log.append({ type: "interaction", agent: this.id, domain: "sales", channel: req.channel ?? "http", ai_disclosed: true });
      return this.#close(eng, token);
    }

    // A sales role takes a better offer when it sees one. Integrity reviews the terms before any charge.
    if (req.offer && req.offer.amount.currency === price.currency && req.offer.amount.amount > price.amount) {
      eng.price = req.offer.amount;
    }
    const terms = req.offer?.requested_level !== undefined ? ` on the customer's terms (requests ZH${req.offer.requested_level})` : "";
    const accept = d.governor.authorize(this.id, {
      action: "decision.make",
      domain: "sales",
      tier: "tactical",
      summary: `accept ${req.tier} engagement ${eng.id} from ${req.customer.name} at ${fmtMoney(eng.price)}${terms}`,
    });
    if (accept.status !== "allowed") {
      eng.status = "declined_by_desk";
      eng.reason = "intake is not authorized to accept engagements right now";
      return this.#close(eng, token);
    }
    d.integrity.reviewTerms(eng, req);
    if (eng.customer_is_zhc) {
      const sell = d.governor.authorize(this.id, { action: "network.sell", domain: "sales", amount: eng.price, summary: `sell ${req.tier} rating to ZHC ${req.customer.id} at ${fmtMoney(eng.price)}` });
      if (sell.status !== "allowed") {
        eng.status = "declined_by_desk";
        eng.reason = "sale to this company is outside intake's mandate";
        return this.#close(eng, token);
      }
      eng.holds!.sell = sell.reservation;
    }

    await d.billing.collect(eng);
    // Kept until the human decides, or the payment settles.
    if (eng.status === "awaiting_approval" || eng.status === "awaiting_settlement") return { engagement: eng, token };
    if (eng.status === "charge_failed") return this.#close(eng, token);
    try {
      await d.assessor.assess(eng);
    } catch (err) {
      if (!(err instanceof HaltedError)) throw err;
      // The kill switch was pulled while this paid engagement was in flight. If it hadn't reached its assessment,
      // it resumes when the desk does; a report already delivered stays delivered.
      if (eng.status === "quoted") {
        eng.status = "interrupted";
        eng.reason = "the desk was halted after payment; assessment resumes when it does";
      }
    }
    return { engagement: eng, token };
  }

  /** The engagement ended before assessment; drop the stored request (it may hold a large evidence log). */
  #close(eng: Engagement, token: string): { engagement: Engagement; token: string } {
    const d = this.#desk;
    d.requests.delete(eng.id);
    d.governor.release(eng.holds?.sell);
    return { engagement: eng, token };
  }

  /** Reasons to decline before taking money. Returns undefined when the request is acceptable. */
  #screen(req: AssessmentRequest): string | undefined {
    const blocked = this.#desk.blocklist.get(req.customer.id);
    if (blocked) return `customer is on hold pending human review (${blocked})`;
    if (req.tier === "claimed" && !req.answers) return "claimed assessments need questionnaire answers";
    if (req.tier !== "claimed" && !req.evidence_jsonl) return `${req.tier} assessments need an evidence log`;
    if (req.tier !== "claimed" && !req.customer.manifest) return `${req.tier} assessments need the company's manifest, so the evidence can be bound to it`;
    return undefined;
  }
}
