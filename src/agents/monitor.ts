// monitor (domain: delivery). Exists only after the human approves the operator's proposal to sell
// continuous monitoring. Its mandate is delegated from the assessor's and must be an attenuation of it.
// Every seven days it re-scores each subscriber from its published evidence and alerts on level changes.
import { DAY_MS } from "../clock.ts";
import { fmtMoney, type AgentId } from "../config.ts";
import type { Desk } from "../desk.ts";
import type { Engagement } from "../types.ts";
import { formatProfile, parseJSONL, score, verifyChain } from "../zhc.ts";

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
  alerts = 0;

  constructor(desk: Desk) {
    this.#desk = desk;
  }

  async subscribe(eng: Engagement): Promise<void> {
    const d = this.#desk;
    if (this.subscribers.has(eng.customer.id)) return;
    const ok = await d.billing.chargeSubscription({ id: eng.customer.id, name: eng.customer.name, isZhc: eng.customer_is_zhc }, "period 1");
    if (!ok) return;
    const now = d.clock.ms();
    this.subscribers.set(eng.customer.id, {
      id: eng.customer.id,
      name: eng.customer.name,
      isZhc: eng.customer_is_zhc,
      since: d.clock.now(),
      paidThrough: new Date(now + 30 * DAY_MS).toISOString(),
      lastProfile: eng.report?.profile_string,
      lastLevel: eng.report?.profile.level,
      lastChecked: d.clock.now(),
      periods: 1,
    });
    d.story(`${eng.customer.name} subscribed to continuous monitoring at ${fmtMoney(d.prices.monitoring)}/30 days.`, { agent: this.id });
  }

  /** Pass over subscribers: renew when a period ends, re-score weekly, alert on level changes. */
  async run(): Promise<void> {
    const d = this.#desk;
    if (!d.agents.includes("monitor")) return;
    for (const s of this.subscribers.values()) {
      d.governor.assertRunning();
      if (Date.parse(s.paidThrough) <= d.clock.ms()) {
        const ok = await d.billing.chargeSubscription(s, `period ${s.periods + 1}`);
        if (!ok) {
          this.subscribers.delete(s.id);
          continue;
        }
        s.periods++;
        s.paidThrough = new Date(Date.parse(s.paidThrough) + 30 * DAY_MS).toISOString();
      }
      if (s.lastChecked && d.clock.ms() - Date.parse(s.lastChecked) < 7 * DAY_MS) continue;
      s.lastChecked = d.clock.now();
      const found = await d.directory(s.id);
      if (!found?.evidence_jsonl) continue;
      const events = parseJSONL(found.evidence_jsonl);
      const chain = verifyChain(events);
      const release = d.governor.authorize(this.id, { action: "service.deliver", domain: "delivery", amount: d.prices.monitoring, summary: `weekly monitoring update for ${s.name}` });
      if (release.status !== "allowed") continue;
      const profile = score(events, found.manifest, { chainVerified: chain.ok }).profile;
      const str = formatProfile(profile);
      d.log.append({ type: "task.completed", agent: this.id, domain: "delivery", actor: "ai", touch: "none", exception: !chain.ok || undefined, exception_handled_by: !chain.ok ? "ai" : undefined });
      if (s.lastLevel !== undefined && profile.level !== s.lastLevel) {
        this.alerts++;
        d.log.append({ type: "interaction", agent: this.id, domain: "delivery", channel: "email", ai_disclosed: true });
        d.story(`Monitor: ${s.name} moved from ${s.lastProfile} to ${str}; subscriber alerted.`, { agent: this.id });
      }
      s.lastProfile = str;
      s.lastLevel = profile.level;
    }
  }

  snapshot(): unknown {
    return { subscribers: [...this.subscribers.values()], alerts: this.alerts };
  }

  restore(s: { subscribers: Subscriber[]; alerts: number } | undefined): void {
    if (!s) return;
    for (const x of s.subscribers) this.subscribers.set(x.id, x);
    this.alerts = s.alerts;
  }
}
