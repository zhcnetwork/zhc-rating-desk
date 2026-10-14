// monitor (domain: delivery): a rule-based role. Exists only after the human approves the operator's proposal to
// sell continuous monitoring. Its mandate is delegated and signed by the assessor, and must be an attenuation of
// the assessor's current version. Every seven days it re-scores each subscriber from its published evidence and
// alerts on level changes.
import { DAY_MS } from "../clock.ts";
import { fmtMoney, type AgentId } from "../config.ts";
import type { Desk } from "../desk.ts";
import type { Engagement } from "../types.ts";
import { formatProfile, parseJSONL, score, ScoreInputError, verifyChain, type Profile } from "../zhc.ts";

interface Subscriber {
  id: string;
  name: string;
  isZhc: boolean;
  since: string;
  paidThrough: string;
  lastProfile?: string;
  lastLevel?: number;
  lastChecked?: string;
  periods: number;
}

export class MonitorAgent {
  readonly id: AgentId = "monitor";
  #desk: Desk;
  readonly subscribers = new Map<string, Subscriber>();
  /** First subscriptions whose payment is still settling, by customer id. */
  #settling = new Map<string, Subscriber>();
  alerts = 0;
  /** Re-scores since billing last paid for monitoring compute. */
  #unpaidRescores = 0;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async subscribe(eng: Engagement): Promise<void> {
    const d = this.#desk;
    if (this.subscribers.has(eng.customer.id) || this.#settling.has(eng.customer.id)) return;
    const now = d.clock.ms();
    const sub: Subscriber = {
      id: eng.customer.id,
      name: eng.customer.name,
      isZhc: eng.customer_is_zhc,
      since: d.clock.now(),
      paidThrough: new Date(now + 30 * DAY_MS).toISOString(),
      lastProfile: eng.report?.profile_string,
      lastLevel: eng.report?.profile.level,
      lastChecked: d.clock.now(),
      periods: 1,
    };
    const paid = await d.billing.chargeSubscription({ id: eng.customer.id, name: eng.customer.name, isZhc: eng.customer_is_zhc }, "period 1");
    if (paid === "unknown") this.#settling.set(sub.id, sub);
    if (paid !== "paid") return;
    this.subscribers.set(sub.id, sub);
    d.story(`${eng.customer.name} subscribed to continuous monitoring at ${fmtMoney(d.prices.monitoring)}/30 days.`, { agent: this.id });
  }

  /** Billing reconciled a subscription payment that had been unknown. */
  onRenewalSettled(customerId: string, period: string): void {
    const settling = this.#settling.get(customerId);
    if (settling && period === "period 1") {
      this.#settling.delete(customerId);
      this.subscribers.set(customerId, settling);
      return;
    }
    const s = this.subscribers.get(customerId);
    if (s && period === `period ${s.periods + 1}`) {
      s.periods++;
      s.paidThrough = new Date(Date.parse(s.paidThrough) + 30 * DAY_MS).toISOString();
    }
  }

  onRenewalFailed(customerId: string): void {
    this.#settling.delete(customerId);
    this.subscribers.delete(customerId);
  }

  /** Re-scores since the last call; billing pays for them as monitoring compute. */
  takeUnpaidRescores(): number {
    const n = this.#unpaidRescores;
    this.#unpaidRescores = 0;
    return n;
  }

  /** Pass over subscribers: renew when a period ends, re-score weekly, alert on level changes. */
  async run(): Promise<void> {
    const d = this.#desk;
    if (!d.agents.includes("monitor") || !d.mandates.has("monitor")) return;
    for (const s of [...this.subscribers.values()]) {
      d.governor.assertRunning();
      if (Date.parse(s.paidThrough) <= d.clock.ms()) {
        const paid = await d.billing.chargeSubscription(s, `period ${s.periods + 1}`);
        if (paid === "failed") {
          this.subscribers.delete(s.id);
          continue;
        }
        if (paid === "unknown") continue; // settling; renewed when billing reconciles it
        s.periods++;
        s.paidThrough = new Date(Date.parse(s.paidThrough) + 30 * DAY_MS).toISOString();
      }
      if (s.lastChecked && d.clock.ms() - Date.parse(s.lastChecked) < 7 * DAY_MS) continue;
      s.lastChecked = d.clock.now();
      const found = await d.directory(s.id);
      if (!found?.evidence_jsonl || found.manifest?.id !== s.id) continue;
      const events = parseJSONL(found.evidence_jsonl);
      const chain = verifyChain(events);
      const release = d.governor.authorize(this.id, { action: "service.deliver", domain: "delivery", amount: d.prices.monitoring, summary: `weekly monitoring update for ${s.name}` });
      if (release.status !== "allowed") continue;
      let profile: Profile;
      try {
        profile = score(events, found.manifest, { asOf: d.clock.now(), chainVerified: chain.ok }).profile;
      } catch (err) {
        if (!(err instanceof ScoreInputError)) throw err;
        d.governor.release(release.reservation);
        d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch: "none", exception: true, exception_handled_by: "ai" });
        d.story(`Monitor could not re-score ${s.name}: ${err.message}.`, { agent: this.id });
        continue;
      }
      this.#unpaidRescores++;
      const str = formatProfile(profile);
      d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch: "none", exception: !chain.ok || undefined, exception_handled_by: !chain.ok ? "ai" : undefined });
      if (s.lastLevel !== undefined && profile.level !== s.lastLevel) {
        this.alerts++;
        d.log.append({ type: "interaction", agent: this.id, domain: "delivery", channel: "email", ai_disclosed: true });
        d.story(`Monitor: ${s.name} moved from ${s.lastProfile} to ${str}; subscriber alerted.`, { agent: this.id });
      }
      d.governor.commit(release.reservation);
      s.lastProfile = str;
      s.lastLevel = profile.level;
    }
  }

  snapshot(): unknown {
    return { subscribers: [...this.subscribers.values()], settling: [...this.#settling.values()], alerts: this.alerts, unpaid_rescores: this.#unpaidRescores };
  }

  restore(s: { subscribers: Subscriber[]; settling?: Subscriber[]; alerts: number; unpaid_rescores?: number } | undefined): void {
    if (!s) return;
    for (const x of s.subscribers) this.subscribers.set(x.id, x);
    for (const x of s.settling ?? []) this.#settling.set(x.id, x);
    this.alerts = s.alerts;
    this.#unpaidRescores = s.unpaid_rescores ?? 0;
  }
}
