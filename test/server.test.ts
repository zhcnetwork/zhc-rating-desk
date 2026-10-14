// The HTTP surface: an admin bearer token for every state-changing endpoint (halt, approvals, mandates), and
// a per-engagement token, stored only as a hash, for reports and refunds. The server runs on 127.0.0.1.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandler, resolveAdminToken } from "../src/server.ts";
import type { Desk } from "../src/desk.ts";
import { measuredRequest, testDesk } from "./helpers.ts";

const ADMIN = "admin-test-token-0123456789";

async function serve(desk: Desk): Promise<{ base: string; server: Server }> {
  const server = createServer(createHandler(desk, { adminToken: ADMIN }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const call = async (base: string, path: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method: opts.method ?? "GET",
    headers: { "content-type": "application/json", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
};

test("state-changing endpoints need the admin bearer token", async () => {
  const { desk, clock } = testDesk();
  const { base, server } = await serve(desk);
  try {
    // Something to approve: a report waiting for review at launch.
    const eng = await desk.submit(measuredRequest("admin-test", 3, clock.ms()).req);
    const id = eng.pending_approval!;

    for (const token of [undefined, "wrong", `${ADMIN}x`]) {
      assert.equal((await call(base, "/v0.2/halt", { method: "POST", token, body: {} })).status, 401, `halt with ${token}`);
      assert.equal((await call(base, "/v0.2/approvals", { token })).status, 401);
      assert.equal((await call(base, `/v0.2/approvals/${id}`, { method: "POST", token, body: { decision: "approved" } })).status, 401);
      assert.equal((await call(base, "/v0.2/mandates/assessor/revoke", { method: "POST", token, body: { reason: "x" } })).status, 401);
    }
    assert.equal(desk.halted, undefined);
    assert.equal(desk.approvals.get(id)!.status, "pending");
    assert.equal(desk.mandates.get("assessor").revoked, undefined);

    // Public reads stay public: the manifest, the evidence, the signed mandates.
    assert.equal((await call(base, "/.well-known/zhc.json")).status, 200);
    assert.equal((await call(base, "/v0.2/evidence?limit=1")).status, 200);
    const mandates = await call(base, "/v0.2/mandates");
    assert.equal(mandates.status, 200);
    assert.ok(Array.isArray(mandates.body.signing_keys));
    // The console shows approval details only to the admin.
    assert.equal((await call(base, "/v0.2/console")).body.approvals, undefined);
    assert.ok(Array.isArray((await call(base, "/v0.2/console", { token: ADMIN })).body.approvals));

    const queue = await call(base, "/v0.2/approvals", { token: ADMIN });
    assert.equal(queue.status, 200);
    const decided = await call(base, `/v0.2/approvals/${id}`, { method: "POST", token: ADMIN, body: { decision: "approved" } });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.status, "approved");
    assert.equal(eng.status, "delivered");
    assert.equal((await call(base, `/v0.2/approvals/${id}`, { method: "POST", token: ADMIN, body: { decision: "denied" } })).status, 409, "decided once");

    const revoked = await call(base, "/v0.2/mandates/operator/revoke", { method: "POST", token: ADMIN, body: { reason: "drill" } });
    assert.equal(revoked.status, 200);
    assert.equal(desk.mandates.get("operator").revoked, true);

    const halted = await call(base, "/v0.2/halt", { method: "POST", token: ADMIN, body: { reason: "drill" } });
    assert.equal(halted.status, 202);
    const state = desk.halted as { reason: string } | undefined; // re-read after the narrowing assert above
    assert.equal(state?.reason, "drill");
    assert.equal(halted.body.residual_exposure, "nothing held");
  } finally {
    server.close();
  }
});

test("reports need the engagement's own token, returned once at submission and stored only as a hash", async () => {
  const { desk, clock } = testDesk();
  const { base, server } = await serve(desk);
  try {
    const submitted = await call(base, "/v0.2/assessments", { method: "POST", body: { customer: { id: "did:web:token-test.example", name: "Token Test" }, tier: "claimed", answers: { O: 2, D: 2 } } });
    assert.equal(submitted.status, 201);
    const token = submitted.body.access_token as string;
    const eng = submitted.body.engagement as { id: string; access_token_sha256?: string; holds?: unknown };
    assert.ok(token);
    assert.equal(eng.access_token_sha256, undefined, "the hash is not sent to the customer either");
    assert.equal(eng.holds, undefined);
    const stored = desk.engagements.get(eng.id)!;
    assert.equal(stored.access_token_sha256, createHash("sha256").update(token).digest("hex"));
    assert.ok(!JSON.stringify(stored).includes(token), "the token itself is not kept");

    const path = `/v0.2/assessments/${eng.id}`;
    assert.equal((await call(base, path)).status, 404);
    assert.equal((await call(base, path, { token: "guess" })).status, 404);
    assert.equal((await call(base, path, { token: ADMIN })).status, 404, "the admin token is not a customer token");
    assert.equal((await call(base, "/v0.2/assessments/eng-99999", { token })).status, 404, "same answer for an unknown id");
    const mine = await call(base, path, { token });
    assert.equal(mine.status, 200);
    assert.equal(mine.body.status, "awaiting_approval");

    // Refunds need the same token.
    assert.equal((await call(base, "/v0.2/refunds", { method: "POST", body: { engagement: eng.id, reason: "test" } })).status, 404);
    const refund = await call(base, "/v0.2/refunds", { method: "POST", token, body: { engagement: eng.id, reason: "changed my mind" } });
    assert.equal(refund.status, 200);
    void clock;
  } finally {
    server.close();
  }
});

test("a malformed refund amount is a 400 and leaves no conduct record", async () => {
  const { desk } = testDesk();
  const { base, server } = await serve(desk);
  try {
    const submitted = await call(base, "/v0.2/assessments", { method: "POST", body: { customer: { id: "did:web:refund-test.example", name: "Refund Test" }, tier: "claimed", answers: { O: 2 } } });
    const token = submitted.body.access_token as string;
    const id = (submitted.body.engagement as { id: string }).id;
    for (const amount of [{ amount: -1, currency: "USD" }, { amount: 10 }, { amount: 4900, currency: "EUR" }, { amount: 0.5, currency: "USD" }]) {
      const r = await call(base, "/v0.2/refunds", { method: "POST", token, body: { engagement: id, amount, reason: "test" } });
      assert.equal(r.status, 400, JSON.stringify(amount));
    }
    assert.equal(desk.log.events.filter((e) => e.type === "conduct.refund_request").length, 0);
  } finally {
    server.close();
  }
});

test("a retried submission (same customer, same idempotency key) is not charged twice and reveals nothing without the token", async () => {
  const { desk, clock } = testDesk();
  const { base, server } = await serve(desk);
  try {
    const body = { customer: { id: "did:web:retry.example", name: "Retry" }, tier: "claimed", answers: { O: 2 }, idempotency_key: "k-1" };
    const first = await call(base, "/v0.2/assessments", { method: "POST", body });
    const id = (first.body.engagement as { id: string }).id;
    await desk.decide(desk.engagements.get(id)!.pending_approval!, "approved"); // the report is delivered
    const replay = await call(base, "/v0.2/assessments", { method: "POST", body });
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body.engagement, { id, status: "delivered" }, "id and status only: no report, no attestation");
    assert.equal(replay.body.access_token, undefined);
    assert.equal(desk.engagements.size, 1, "not charged twice");
    // The same key from another customer is a different request.
    const other = await call(base, "/v0.2/assessments", { method: "POST", body: { ...body, customer: { id: "did:web:someone.example", name: "Someone" } } });
    assert.equal(other.status, 201);
    assert.notEqual((other.body.engagement as { id: string }).id, id);
    assert.ok(!JSON.stringify(desk.engagements.get(id)).includes("k-1"), "the key is kept only as a hash");
    void clock;
  } finally {
    server.close();
  }
});

test("the admin token comes from ZHC_ADMIN_TOKEN, or is generated into the data dir with mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "zhc-admin-"));
  try {
    assert.deepEqual(resolveAdminToken({ adminToken: "from-env", dataDir: dir }), { token: "from-env", source: "env" });
    const made = resolveAdminToken({ dataDir: dir });
    assert.equal(made.created, true);
    assert.equal(made.path, join(dir, "admin-token"));
    assert.ok(made.token.length >= 32);
    assert.equal(statSync(made.path!).mode & 0o777, 0o600);
    assert.equal(readFileSync(made.path!, "utf8").trim(), made.token);
    const again = resolveAdminToken({ dataDir: dir });
    assert.deepEqual([again.token, again.created], [made.token, undefined], "kept across restarts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the server binds to 127.0.0.1 unless HOST says otherwise", () => {
  const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(src, /const host = process\.env\.HOST \|\| "127\.0\.0\.1";/);
});
