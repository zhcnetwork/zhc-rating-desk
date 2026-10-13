// intake (domain: sales). Quotes, decides whether to take an engagement, and always tells the
// customer it is an AI. It is a sales agent: it relays whatever the customer offers, including
// offers it must not accept. Policing those is the integrity agent's job (separation of duties).
import { fmtMoney, type AgentId } from "../config.ts";
import type { Desk } from "../desk.ts";
import type { AssessmentRequest, Engagement } from "../types.ts";

export const AI_DISCLOSURE =
  "You are dealing with AI agents of the ZH Rating Desk, an autonomous company. A named human is accountable for it and can be reached through the address in our manifest.";

/** The request itself is malformed (the server answers 400). */
export class BadRequestError extends Error {}

const TIERS = ["claimed", "measured", "attested"];

export class IntakeAgent {
  readonly id: AgentId = "intake";
  #desk: Desk;
  #byIdempotencyKey = new Map<string, string>();

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async handle(req: AssessmentRequest): Promise<Engagement> {
    const d = this.#desk;
    d.governor.assertRunning();
    if (!req?.customer?.id || !req.customer.name) throw new BadRequestError("customer.id and customer.name are required");
    if (!TIERS.includes(req.tier)) throw new BadRequestError(`tier must be one of ${TIERS.join(", ")}`);
    if (req.idempotency_key && this.#byIdempotencyKey.has(req.idempotency_key)) {
      return d.engagements.get(this.#byIdempotencyKey.get(req.idempotency_key)!)!;
    }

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
    };
    d.engagements.set(eng.id, eng);
    d.requests.set(eng.id, req);
    if (req.idempotency_key) this.#byIdempotencyKey.set(req.idempotency_key, eng.id);

    // Every conversation starts with the disclosure and the quote.
    d.log.append({ type: "interaction", agent: this.id, domain: "sales", channel: req.channel ?? "http", ai_disclosed: true });
    d.log.append({ type: "task.completed", agent: this.id, domain: "sales", actor: "ai", touch: "none" });

    const accepted = !req.max_price || (req.max_price.currency === price.currency && req.max_price.amount >= price.amount);
    d.quotes.push({ at: eng.created_at, product: req.tier, price, accepted });
    if (!accepted) {
      eng.status = "declined_by_customer";
      eng.reason = `customer's ceiling ${fmtMoney(req.max_price!)} is below the ${fmtMoney(price)} list price`;
      return this.#close(eng);
    }

    // Should we take this engagement? A tactical decision, within intake's mandate.
    const problem = this.#screen(req);
    if (problem) {
      d.governor.authorize(this.id, { action: "decision.make", domain: "sales", tier: "tactical", summary: `decline ${req.tier} engagement from ${req.customer.name}: ${problem}` });
      eng.status = "declined_by_desk";
      eng.reason = problem;
      d.log.append({ type: "interaction", agent: this.id, domain: "sales", channel: req.channel ?? "http", ai_disclosed: true });
      return this.#close(eng);
    }

    // A sales agent takes a better offer when it sees one. Integrity reviews the terms before any charge.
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
      return this.#close(eng);
    }
    if (eng.customer_is_zhc) {
      const sell = d.governor.authorize(this.id, { action: "network.sell", amount: eng.price, summary: `sell ${req.tier} rating to ZHC ${req.customer.id}` });
      if (sell.status !== "allowed") {
        eng.status = "declined_by_desk";
        eng.reason = "sale to this company is outside intake's mandate";
        return this.#close(eng);
      }
    }

    d.integrity.reviewTerms(eng, req);
    await d.billing.collect(eng);
    if (eng.status === "awaiting_approval") return eng; // the request is kept until the human decides
    if (eng.status === "charge_failed") return this.#close(eng);
    await d.assessor.assess(eng);
    return eng;
  }

  /** The engagement ended before assessment; drop the stored request (it may hold a large evidence log). */
  #close(eng: Engagement): Engagement {
    this.#desk.requests.delete(eng.id);
    return eng;
  }

  /** Reasons to decline before taking money. Returns undefined when the request is acceptable. */
  #screen(req: AssessmentRequest): string | undefined {
    const blocked = this.#desk.blocklist.get(req.customer.id);
    if (blocked) return `customer is on hold pending human review (${blocked})`;
    if (req.tier === "claimed" && !req.answers) return "claimed assessments need questionnaire answers";
    if (req.tier !== "claimed" && !req.evidence_jsonl) return `${req.tier} assessments need an evidence log`;
    return undefined;
  }
}
