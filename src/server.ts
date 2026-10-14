// `pnpm start`: the harness as a live HTTP service. node:http only, no framework. Binds to 127.0.0.1 unless
// HOST is set.
//
// Public:
//   GET  /                              board-of-one console (console.html)
//   GET  /.well-known/zhc.json          the company manifest
//   GET  /v0.2/profile                  live self-score over the desk's own evidence log
//   GET  /v0.2/evidence[?limit=n]       evidence head, count, and the log (last n events if limit is set)
//   GET  /v0.2/mandates                 signed mandates, every version, changes, narrowing in force
//   GET  /v0.2/console                  what the console renders (approval details only with the admin token)
//   POST /v0.2/assessments              request a rating; the response carries the engagement's access token, once
// Engagement token (Authorization: Bearer <token returned at submission>; only its hash is stored):
//   GET  /v0.2/assessments/:id          engagement status and report
//   POST /v0.2/refunds                  { engagement, amount?, reason }
// Admin token (Authorization: Bearer $ZHC_ADMIN_TOKEN, or the generated one in <data dir>/admin-token):
//   GET  /v0.2/approvals                the human approval queue
//   POST /v0.2/approvals/:id            { decision: "approved" | "denied", note? }
//   POST /v0.2/mandates/:agent/revoke   { reason }
//   POST /v0.2/halt                     kill switch { reason? }; resume by deleting <data dir>/HALT
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { systemClock } from "./clock.ts";
import { readEnv, type AgentId, type Env, type Product } from "./config.ts";
import { Desk } from "./desk.ts";
import { httpDirectory } from "./directory.ts";
import { HaltedError } from "./governor.ts";
import { BadRequestError, AI_DISCLOSURE } from "./agents/intake.ts";
import { loadOrCreateKeys, loadOrCreateSigningKeys } from "./keys.ts";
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
    signers: loadOrCreateSigningKeys(env.dataDir),
    narrative: new NarrativeService(env.anthropicKey ? new ClaudeWriter({ apiKey: env.anthropicKey, model: env.narrativeModel, fallbacks: env.narrativeFallbacks }) : undefined),
    dataDir: env.dataDir,
    directory: httpDirectory,
  });
}

/**
 * The admin bearer token: ZHC_ADMIN_TOKEN if set; otherwise read from, or generated into, <data dir>/admin-token
 * with mode 600. The token itself is never printed, only where it is.
 */
export function resolveAdminToken(env: Pick<Env, "adminToken" | "dataDir">): { token: string; source: "env" | "file"; path?: string; created?: boolean } {
  if (env.adminToken) return { token: env.adminToken, source: "env" };
  const path = join(env.dataDir, "admin-token");
  if (existsSync(path)) {
    chmodSync(path, 0o600);
    return { token: readFileSync(path, "utf8").trim(), source: "file", path };
  }
  mkdirSync(env.dataDir, { recursive: true });
  const token = randomBytes(32).toString("base64url");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return { token, source: "file", path, created: true };
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json", headers: Record<string, string> = {}): void {
  const text = type === "application/json" ? JSON.stringify(body, null, 2) : String(body);
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-ai-disclosure": "operated by software agents (reference harness)", ...headers });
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

const bearer = (req: IncomingMessage): string | undefined => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];

function sameSecret(given: string | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What a customer may see of an engagement: the report only once it has been released; never internal fields. */
export function publicEngagement(eng: Engagement): Partial<Engagement> {
  const { report, attestation, access_token_sha256: _hash, idempotency_sha256: _idem, holds: _holds, ...rest } = eng;
  return eng.status === "delivered" ? { ...rest, report, attestation } : rest;
}

/** Everything the console needs, computed fresh. Approval details and exposure only for the admin. */
export function consoleData(desk: Desk, admin = false) {
  const r = desk.selfScore();
  const next = Math.min(5, r.profile.level + 1);
  const approvals = desk.approvals.all();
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
    integrity: { grade: r.integrity.grade, name: INTEGRITY_NAMES[r.integrity.grade], metrics: r.integrity.metrics, control: r.integrity.control, observation: r.integrity.observation, notes: r.integrity.notes },
    human: {
      approvals_decided: approvals.filter((a) => a.status === "approved" || a.status === "denied").length,
      sessions: r.metrics.human_operating_sessions,
      rescues: r.metrics.rescues,
      longest_unattended_hours: r.metrics.longest_unattended_hours,
      current_unattended_hours: r.metrics.current_unattended_hours,
    },
    chain: r.chain,
    halted: desk.halted ?? null,
    prices: desk.prices as Record<Product, Money>,
    products: desk.products,
    agents: desk.agents,
    rails: desk.billing.railStatus(),
    admin,
    approvals: admin ? approvals.slice(-30).reverse() : undefined,
    pending_approvals: approvals.filter((a) => a.status === "pending").length,
    exposure: admin ? { held: desk.governor.held(), text: desk.exposureText(), unknown_settlements: desk.billing.pendingSettlements() } : { text: desk.exposureText() },
    mandates: Object.values(desk.mandates.all()).map((m) => ({ id: m.id, subject: m.subject, issuer: m.issuer, supersedes: m.supersedes, parent: m.parent, revoked: m.revoked ?? false, signed_with: m.signature?.kid })),
    narrowing: desk.mandates.narrowing(),
    mandate_changes: desk.mandates.changes.slice(-10).reverse(),
    events: desk.log.events.slice(-40).reverse(),
    story: desk.storyLog.slice(-20).reverse(),
  };
}

export function createHandler(desk: Desk, opts: { adminToken: string }) {
  const consoleHtml = readFileSync(join(fileURLToPath(new URL(".", import.meta.url)), "console.html"), "utf8");
  const isAdmin = (req: IncomingMessage) => sameSecret(bearer(req), opts.adminToken);
  const requireAdmin = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (isAdmin(req)) return true;
    send(res, 401, { error: "admin bearer token required" }, "application/json", { "www-authenticate": 'Bearer realm="zh-rating-desk-admin"' });
    return false;
  };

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
        if (path === "/v0.2/mandates") {
          return send(res, 200, { current: desk.mandates.all(), versions: desk.mandates.versions(), narrowing: desk.mandates.narrowing(), changes: desk.mandates.changes, signing_keys: desk.manifest().signing_keys });
        }
        if (path === "/v0.2/console") return send(res, 200, consoleData(desk, isAdmin(req)));
        if (path === "/v0.2/approvals") {
          if (!requireAdmin(req, res)) return;
          return send(res, 200, desk.approvals.all());
        }
        const m = /^\/v0\.2\/assessments\/([\w-]+)$/.exec(path);
        if (m) {
          const eng = desk.engagements.get(m[1]);
          // Same answer for "no such engagement" and "wrong token", so ids can't be probed.
          if (!eng || !desk.checkAccessToken(eng, bearer(req))) return send(res, 404, { error: "no such engagement, or the token does not open it" });
          return send(res, 200, publicEngagement(eng));
        }
      }
      if (req.method === "POST") {
        if (path === "/v0.2/assessments") {
          const body = (await readJSON(req)) as AssessmentRequest;
          const { engagement, token, replay } = await desk.submitWithToken(body);
          if (replay) {
            // A retry with the same customer and idempotency key: nothing new happens, and nothing is shown
            // beyond the id and status. The report needs the access token returned the first time.
            return send(res, 200, { disclosure: AI_DISCLOSURE, engagement: { id: engagement.id, status: engagement.status }, access: "this request was already received; read it with the access token returned the first time" });
          }
          return send(res, engagement.status === "quoted" ? 200 : 201, {
            disclosure: AI_DISCLOSURE,
            engagement: publicEngagement(engagement),
            access_token: token,
            access: `GET /v0.2/assessments/${engagement.id} with Authorization: Bearer <access_token>. It is shown once; only its hash is kept.`,
          });
        }
        if (path === "/v0.2/refunds") {
          const body = (await readJSON(req)) as { engagement?: string; amount?: Money; reason?: string };
          const eng = body.engagement ? desk.engagements.get(body.engagement) : undefined;
          if (!eng || !desk.checkAccessToken(eng, bearer(req))) return send(res, 404, { error: "no such engagement, or the token does not open it" });
          if (!eng.charge) return send(res, 409, { error: "nothing was charged for this engagement" });
          const outcome = await desk.requestRefund(eng.id, body.amount ?? eng.charge.amount, body.reason ?? "customer request");
          return send(res, 200, { disclosure: AI_DISCLOSURE, outcome });
        }
        if (path === "/v0.2/halt") {
          if (!requireAdmin(req, res)) return;
          const body = (await readJSON(req).catch(() => ({}))) as { reason?: string };
          desk.halt(body.reason ?? "kill switch pressed on the console");
          return send(res, 202, { halted: desk.halted, residual_exposure: desk.exposureText(), resume: `delete ${join(desk.dataDir ?? ".", "HALT")} to resume` });
        }
        const ap = /^\/v0\.2\/approvals\/([\w-]+)$/.exec(path);
        if (ap) {
          if (!requireAdmin(req, res)) return;
          const body = (await readJSON(req)) as { decision?: string; note?: string };
          if (body.decision !== "approved" && body.decision !== "denied") throw new BadRequestError('decision must be "approved" or "denied"');
          if (!desk.approvals.get(ap[1])) return send(res, 404, { error: "no such approval" });
          const item = await desk.decide(ap[1], body.decision, body.note);
          return send(res, 200, desk.approvals.get(item.id));
        }
        const rv = /^\/v0\.2\/mandates\/([a-z]+)\/revoke$/.exec(path);
        if (rv) {
          if (!requireAdmin(req, res)) return;
          const agent = rv[1] as AgentId;
          if (!desk.mandates.has(agent)) return send(res, 404, { error: "no such role" });
          const body = (await readJSON(req)) as { reason?: string };
          desk.revokeMandate(agent, body.reason ?? "revoked by the accountable human");
          return send(res, 200, { revoked: desk.mandates.get(agent).id });
        }
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof HaltedError) return send(res, 503, { error: err.message, disclosure: AI_DISCLOSURE });
      if (err instanceof BadRequestError) return send(res, 400, { error: err.message });
      if (err instanceof Error && /^approval .* is already/.test(err.message)) return send(res, 409, { error: err.message });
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
  const admin = resolveAdminToken(env);
  const host = process.env.HOST || "127.0.0.1";
  createServer(createHandler(desk, { adminToken: admin.token })).listen(env.port, host, () => {
    console.log(`ZH Rating Desk (reference harness) listening on http://${host}:${env.port}`);
    console.log(`  rails: ${desk.rails.map((r) => `${r.id} [${r.kind}]`).join(" -> ")}; narratives: ${desk.narrative.primary?.name ?? "template"}; data: ${env.dataDir}`);
    console.log(
      admin.source === "env"
        ? "  admin token: from ZHC_ADMIN_TOKEN"
        : `  admin token: ${admin.created ? "generated into" : "read from"} ${admin.path} (mode 600); send it as Authorization: Bearer <token>`,
    );
    console.log(`  approve queued actions with: pnpm approve <id>   (pnpm deny <id>), or POST /v0.2/approvals/<id> with the admin token`);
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
