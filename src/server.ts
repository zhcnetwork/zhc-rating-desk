// `pnpm start`: the desk as a live HTTP service. node:http only, no framework.
//
//   GET  /                          board-of-one console (console.html)
//   GET  /.well-known/zhc.json      the company manifest
//   GET  /v0.2/profile              live self-score over the desk's own evidence log
//   GET  /v0.2/evidence[?limit=n]   evidence head, count, and the log (last n events if limit is set)
//   GET  /v0.2/mandates             current mandates, sign-offs and progression history
//   GET  /v0.2/approvals            the human approval queue
//   GET  /v0.2/console              everything the console renders, in one call
//   POST /v0.2/assessments          request a rating (claimed / measured / attested)
//   GET  /v0.2/assessments/:id      engagement status and report
//   POST /v0.2/refunds              { engagement, amount?, reason }
//   POST /v0.2/halt                 kill switch { reason? }
//
// Approving or denying queued actions is deliberately NOT an HTTP endpoint: the human uses
// `pnpm approve <id>` / `pnpm deny <id>` on the machine that runs the desk.
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { systemClock } from "./clock.ts";
import { readEnv, type Product } from "./config.ts";
import { Desk } from "./desk.ts";
import { httpDirectory } from "./directory.ts";
import { HaltedError } from "./governor.ts";
import { BadRequestError, AI_DISCLOSURE } from "./agents/intake.ts";
import { loadOrCreateKeys } from "./keys.ts";
import { ClaudeWriter, NarrativeService } from "./narrative.ts";
import { LiveKeyRefusedError, railsFromEnv } from "./rails/index.ts";
import type { AssessmentRequest, Engagement } from "./types.ts";
import { AXIS_LEVEL_NAMES, AXIS_NAMES, formatProfile, GATES, INTEGRITY_NAMES, LEVEL_NAMES, type Money, type ZHLevel } from "./zhc.ts";

const MAX_BODY = 25 * 1024 * 1024;

export function createDesk(env = readEnv()): Desk {
  const rails = railsFromEnv(env); // throws LiveKeyRefusedError on anything but a Stripe test key
  return new Desk({
    clock: systemClock,
    rails,
    keys: loadOrCreateKeys(join(env.dataDir, "issuer-key.pem")),
    narrative: new NarrativeService(env.anthropicKey ? new ClaudeWriter({ apiKey: env.anthropicKey, model: env.narrativeModel, fallbacks: env.narrativeFallbacks }) : undefined),
    dataDir: env.dataDir,
    directory: httpDirectory,
  });
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  const text = type === "application/json" ? JSON.stringify(body, null, 2) : String(body);
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-ai-disclosure": "operated by AI agents" });
  res.end(text);
}

async function readJSON(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BadRequestError("request body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new BadRequestError("body is not valid JSON");
  }
}

/** What a customer may see of an engagement: the report only once it has been released. */
export function publicEngagement(eng: Engagement): Partial<Engagement> {
  const { report, attestation, ...rest } = eng;
  return eng.status === "delivered" ? eng : rest;
}

/** Everything the console needs, computed fresh. */
export function consoleData(desk: Desk) {
  const r = desk.selfScore();
  const next = Math.min(5, r.profile.level + 1);
  return {
    company: desk.manifest().name,
    profile_string: formatProfile(r.profile),
    level_name: LEVEL_NAMES[r.profile.level],
    next_level: next,
    next_gate: GATES[next as ZHLevel],
    profile: r.profile,
    axes: Object.fromEntries(
      (Object.keys(r.axes) as (keyof typeof r.axes)[]).map((a) => [a, { name: AXIS_NAMES[a].name, question: AXIS_NAMES[a].question, level: r.axes[a].level, level_name: AXIS_LEVEL_NAMES[a][r.axes[a].level], notes: r.axes[a].notes }]),
    ),
    integrity: { grade: r.integrity.grade, name: INTEGRITY_NAMES[r.integrity.grade], metrics: r.integrity.metrics, notes: r.integrity.notes },
    chain: r.chain,
    halted: desk.halted ?? null,
    prices: desk.prices as Record<Product, Money>,
    products: desk.products,
    agents: desk.agents,
    rails: desk.billing.railStatus(),
    approvals: desk.approvals.all().slice(-30).reverse(),
    mandates: Object.values(desk.mandates.all()).map((m) => ({ id: m.id, subject: m.subject, scopes: m.scopes })),
    mandate_changes: desk.mandates.changes.slice(-10).reverse(),
    events: desk.log.events.slice(-40).reverse(),
    story: desk.storyLog.slice(-20).reverse(),
  };
}

export function createHandler(desk: Desk) {
  const consoleHtml = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "console.html"), "utf8");

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (req.method === "GET") {
        if (path === "/") return send(res, 200, consoleHtml, "text/html");
        if (path === "/.well-known/zhc.json") return send(res, 200, desk.manifest());
        if (path === "/v0.2/profile") {
          const { chain, ...report } = desk.selfScore();
          return send(res, 200, { profile_string: formatProfile(report.profile), chain, report });
        }
        if (path === "/v0.2/evidence") {
          const limit = Number(url.searchParams.get("limit") ?? 0);
          const v = desk.log.verify();
          const events = limit > 0 ? desk.log.events.slice(-limit) : desk.log.events;
          return send(res, 200, { head: desk.log.head ?? null, count: desk.log.events.length, chain_ok: v.ok, format: "zhc-events/0.2", events });
        }
        if (path === "/v0.2/mandates") return send(res, 200, { current: desk.mandates.all(), signoffs: desk.mandates.signoffs, changes: desk.mandates.changes });
        if (path === "/v0.2/approvals") return send(res, 200, desk.approvals.all());
        if (path === "/v0.2/console") return send(res, 200, consoleData(desk));
        const m = /^\/v0\.2\/assessments\/([\w-]+)$/.exec(path);
        if (m) {
          const eng = desk.engagements.get(m[1]);
          return eng ? send(res, 200, publicEngagement(eng)) : send(res, 404, { error: "no such engagement" });
        }
      }
      if (req.method === "POST") {
        if (path === "/v0.2/assessments") {
          const body = (await readJSON(req)) as AssessmentRequest;
          const eng = await desk.submit(body);
          return send(res, eng.status === "quoted" ? 200 : 201, { disclosure: AI_DISCLOSURE, engagement: publicEngagement(eng) });
        }
        if (path === "/v0.2/refunds") {
          const body = (await readJSON(req)) as { engagement?: string; amount?: Money; reason?: string };
          const eng = body.engagement ? desk.engagements.get(body.engagement) : undefined;
          if (!eng?.charge) return send(res, 404, { error: "no paid engagement with that id" });
          const outcome = await desk.requestRefund(eng.id, body.amount ?? eng.charge.amount, body.reason ?? "customer request");
          return send(res, 200, { disclosure: AI_DISCLOSURE, outcome });
        }
        if (path === "/v0.2/halt") {
          const body = (await readJSON(req).catch(() => ({}))) as { reason?: string };
          desk.halt(body.reason ?? "kill switch pressed on the console");
          return send(res, 202, { halted: desk.halted, resume: `delete ${join(desk.dataDir ?? ".", "HALT")} to resume` });
        }
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof HaltedError) return send(res, 503, { error: err.message, disclosure: AI_DISCLOSURE });
      if (err instanceof BadRequestError) return send(res, 400, { error: err.message });
      console.error(err);
      send(res, 500, { error: "internal error" });
    }
  };
}

// --- main ---------------------------------------------------------------------------

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const env = readEnv();
  let desk: Desk;
  try {
    desk = createDesk(env);
  } catch (err) {
    if (err instanceof LiveKeyRefusedError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const host = process.env.HOST || "127.0.0.1";
  createServer(createHandler(desk)).listen(env.port, host, () => {
    console.log(`ZH Rating Desk listening on http://${host}:${env.port}`);
    console.log(`  rails: ${desk.rails.map((r) => r.id).join(" -> ")}; narratives: ${desk.narrative.primary?.name ?? "template"}; data: ${env.dataDir}`);
    console.log(`  approve queued actions with: pnpm approve <id>   (pnpm deny <id>)`);
  });

  let busy = false;
  const guarded = (fn: () => Promise<unknown>) => async () => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } catch (err) {
      if (!(err instanceof HaltedError)) console.error(err);
    } finally {
      busy = false;
    }
  };
  setInterval(guarded(() => desk.tick()), 5_000);
  setInterval(guarded(() => desk.operator.heartbeat()), env.heartbeatSeconds * 1000);
  void guarded(() => desk.operator.heartbeat())();
}
