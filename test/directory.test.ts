// Codex H01: the live directory treats company ids, manifests and evidence URIs as hostile. Every test here
// uses a fake fetch and a fake DNS resolver; nothing touches the network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkUrl, createHttpDirectory, FetchRefusedError, isNonPublicAddress, type Lookup } from "../src/directory.ts";

const COMPANY = "did:web:public.example.org";
const PUBLIC_IP = [{ address: "93.184.215.14", family: 4 }];
const manifestWith = (evidenceUri?: string) =>
  JSON.stringify({ zhc: "0.2", id: COMPANY, name: "Public", domains: [], agents: [], ...(evidenceUri ? { evidence: { uri: evidenceUri, format: "zhc-events/0.2" } } : {}) });

/** A fake fetch serving `routes` by URL, recording what was requested and with which options. */
function fakeFetch(routes: Record<string, () => Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const route = routes[String(url)];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}

function directory(routes: Record<string, () => Response>, dns: Record<string, { address: string; family: number }[]> = {}, opts: { maxBytes?: number; timeoutMs?: number } = {}) {
  const { f, calls } = fakeFetch(routes);
  const lookups: string[] = [];
  const lookup: Lookup = async (host) => {
    lookups.push(host);
    const answer = dns[host] ?? (host.endsWith("example.org") ? PUBLIC_IP : undefined);
    if (!answer) throw new Error(`ENOTFOUND ${host}`);
    return answer;
  };
  const refusals: string[] = [];
  const dir = createHttpDirectory({ fetch: f, lookup, onRefused: (r) => refusals.push(r), ...opts });
  return { dir, calls, lookups, refusals };
}

test("H01, as Codex probed it: an evidence URI pointing at a loopback address is never fetched", async () => {
  const { dir, calls, refusals } = directory({ "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith("http://127.0.0.1:12345/private")) });
  const found = await dir(COMPANY);
  assert.deepEqual(calls.map((c) => c.url), ["https://public.example.org/.well-known/zhc.json"], "only the manifest was requested");
  assert.equal(found?.evidence_jsonl, undefined);
  assert.match(refusals.join("\n"), /only https is allowed/);
});

test("evidence URIs must be https, port 443, on the manifest's host or a subdomain, and not an IP literal", async () => {
  const cases: [string, RegExp][] = [
    ["https://public.example.org:8443/evidence", /only port 443/],
    ["https://127.0.0.1/evidence", /IP-literal host/],
    ["https://[::1]/evidence", /IP-literal host/],
    ["https://0x7f.0.0.1/evidence", /IP-literal host/],
    ["https://localhost/evidence", /not a public DNS name|local or reserved/],
    ["https://evil.example.net/evidence", /is not public\.example\.org or a subdomain/],
    ["https://notpublic.example.org/evidence", /is not public\.example\.org or a subdomain/],
    ["https://user:pw@public.example.org/evidence", /credentials/],
    ["file:///etc/passwd", /only https/],
  ];
  for (const [uri, why] of cases) {
    const { dir, calls, refusals } = directory({ "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith(uri)) });
    const found = await dir(COMPANY);
    assert.equal(found?.evidence_jsonl, undefined, uri);
    assert.equal(calls.length, 1, `${uri}: nothing but the manifest was fetched`);
    assert.match(refusals.join("\n"), why, uri);
  }
});

test("a same-host or subdomain https evidence URI is fetched, with redirects off and a timeout", async () => {
  const { dir, calls, lookups } = directory({
    "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith("https://evidence.public.example.org/v0.2/evidence")),
    "https://evidence.public.example.org/v0.2/evidence": () => new Response(JSON.stringify({ events: [{ id: "e1" }, { id: "e2" }] })),
  });
  const found = await dir(COMPANY);
  assert.equal(found?.evidence_jsonl, '{"id":"e1"}\n{"id":"e2"}');
  assert.deepEqual(lookups, ["public.example.org", "evidence.public.example.org"], "every host is resolved and checked first");
  for (const c of calls) {
    assert.equal(c.init?.redirect, "manual");
    assert.ok(c.init?.signal instanceof AbortSignal);
  }
});

test("a host that resolves to a private, loopback, link-local or ULA address is refused before any request", async () => {
  for (const address of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.10", "172.20.0.1", "100.64.1.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
    const { dir, calls, refusals } = directory({ "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith()) }, { "public.example.org": [{ address, family: address.includes(":") ? 6 : 4 }] });
    assert.equal(await dir(COMPANY), undefined, address);
    assert.equal(calls.length, 0, `${address}: no request was made`);
    assert.match(refusals.join("\n"), /resolves to a non-public address/, address);
  }
  // A name with one public and one private answer is refused too.
  const { dir, calls } = directory({}, { "public.example.org": [...PUBLIC_IP, { address: "10.1.1.1", family: 4 }] });
  assert.equal(await dir(COMPANY), undefined);
  assert.equal(calls.length, 0);
  // And so is an evidence host that resolves privately, even on a subdomain of the manifest's host.
  const sub = directory(
    { "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith("https://internal.public.example.org/evidence")) },
    { "internal.public.example.org": [{ address: "10.9.9.9", family: 4 }] },
  );
  const found = await sub.dir(COMPANY);
  assert.equal(found?.evidence_jsonl, undefined);
  assert.equal(sub.calls.length, 1);
});

test("redirects are errors, not followed", async () => {
  const { dir, calls, refusals } = directory({
    "https://public.example.org/.well-known/zhc.json": () => new Response(manifestWith("https://public.example.org/evidence")),
    "https://public.example.org/evidence": () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/private" } }),
  });
  const found = await dir(COMPANY);
  assert.equal(found?.evidence_jsonl, undefined);
  assert.equal(calls.length, 2, "the redirect target was not requested");
  assert.match(refusals.join("\n"), /redirects are not followed \(HTTP 302/);
});

test("bodies over 5 MB are refused while streaming, whether or not they declare a length", async () => {
  const { dir: d1, refusals: r1 } = directory(
    { "https://public.example.org/.well-known/zhc.json": () => new Response("x", { headers: { "content-length": String(6 * 1024 * 1024) } }) },
  );
  assert.equal(await d1(COMPANY), undefined);
  assert.match(r1.join("\n"), /the limit is 5242880/);

  let pulled = 0;
  const endless = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
    );
  const { dir: d2, refusals: r2 } = directory({ "https://public.example.org/.well-known/zhc.json": endless });
  assert.equal(await d2(COMPANY), undefined);
  assert.match(r2.join("\n"), /exceeds the 5242880-byte limit/);
  assert.ok(pulled <= 8, `stopped reading early (${pulled} chunks)`);
});

test("a fetch that hangs is cut off by the timeout", async () => {
  const hang = (async (_url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const refusals: string[] = [];
  const dir = createHttpDirectory({ fetch: hang, lookup: async () => PUBLIC_IP, timeoutMs: 50, onRefused: (r) => refusals.push(r) });
  // AbortSignal.timeout's timer doesn't keep Node's event loop alive (a server does); this test must.
  const keepAlive = setInterval(() => undefined, 1000);
  const t0 = Date.now();
  try {
    assert.equal(await dir(COMPANY), undefined);
  } finally {
    clearInterval(keepAlive);
  }
  assert.ok(Date.now() - t0 < 2000);
  assert.match(refusals.join("\n"), /timed out|abort/i);
});

test("ids and manifests are bound: a manifest for another company is not used", async () => {
  const { dir, refusals } = directory({ "https://public.example.org/.well-known/zhc.json": () => new Response(JSON.stringify({ zhc: "0.2", id: "did:web:someone-else.example.org" })) });
  assert.equal(await dir(COMPANY), undefined);
  assert.match(refusals.join("\n"), /is for did:web:someone-else\.example\.org, not did:web:public\.example\.org/);
  // Company ids that aren't public did:web names never reach DNS.
  const probe = directory({});
  for (const id of ["did:web:localhost", "did:web:127.0.0.1", "did:web:intranet.internal", "did:web:ledgerloop.example", "did:web:public.example.org%3A8443", "https://public.example.org"]) {
    assert.equal(await probe.dir(id), undefined, id);
  }
  assert.deepEqual(probe.lookups, []);
});

test("address and URL checks", () => {
  assert.equal(isNonPublicAddress("8.8.8.8"), false);
  assert.equal(isNonPublicAddress("2606:4700:4700::1111"), false);
  for (const a of ["0.0.0.0", "127.0.0.53", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:c0a8:101::1", "ff02::1", "not-an-ip"]) assert.equal(isNonPublicAddress(a), true, a);
  assert.throws(() => checkUrl("http://public.example.org/x"), FetchRefusedError);
  assert.equal(checkUrl("https://public.example.org:443/x").port, "");
});
