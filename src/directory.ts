// Live-mode directory: find another company's manifest and published evidence over HTTPS.
// `did:web:example.com` resolves to https://example.com/.well-known/zhc.json; the evidence log is whatever the
// manifest's `evidence.uri` serves (JSONL, or this desk's own `{ events: [...] }` shape).
//
// Company ids and manifests come from strangers, so every fetch is treated as hostile (Codex H01):
//  - https only, port 443 only, no IP-literal hosts, no localhost or internal names;
//  - the host is resolved first, and private, loopback, link-local, ULA and other non-public addresses refuse it;
//  - the evidence URI must be on the manifest's host or a subdomain of it;
//  - no redirects (`redirect: "manual"`; any 3xx is an error);
//  - 10 seconds per fetch, and at most 5 MB of body, read with a streaming limit.
// Residual risk: the address is checked before fetch() resolves the name again, so DNS rebinding in between is
// not prevented here. A deployment should also enforce egress at the network layer.
import { isIP } from "node:net";
import { promises as dnsPromises } from "node:dns";
import type { Directory } from "./desk.ts";
import type { Manifest } from "./zhc.ts";

export const FETCH_LIMITS = { timeoutMs: 10_000, maxBytes: 5 * 1024 * 1024 };

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

/** Looks the name up through the dns module at call time (so a test or probe can substitute it). */
const systemLookup: Lookup = (host) => dnsPromises.lookup(host, { all: true, verbatim: true });

export class FetchRefusedError extends Error {}

const v4 = (a: string) => a.split(".").map(Number);

/** The 16 bytes of an IPv6 address (with an optional embedded dotted IPv4 tail), or undefined if malformed. */
function bytes6(address: string): number[] | undefined {
  let s = address.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  let tail4: number[] = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    if (isIP(m[2]) !== 4) return undefined;
    tail4 = v4(m[2]);
    s = `${m[1]}0:0`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const words = (h: string) => (h ? h.split(":").map((x) => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)) : []);
  const head = words(halves[0]);
  const tail = halves.length === 2 ? words(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return undefined;
  const all = [...head, ...new Array(halves.length === 2 ? fill : 0).fill(0), ...tail];
  if (all.length !== 8 || all.some((w) => !Number.isFinite(w))) return undefined;
  const out = all.flatMap((w) => [w >> 8, w & 0xff]);
  if (tail4.length) out.splice(12, 4, ...tail4);
  return out;
}

/** True for any address that is not ordinary public unicast: private, loopback, link-local, ULA, and the rest. */
export function isNonPublicAddress(address: string): boolean {
  const fam = isIP(address.replace(/^\[|\]$/g, "").split("%")[0]);
  if (fam === 4) {
    const [a, b, c] = v4(address);
    return (
      a === 0 || // "this network"
      a === 10 || // private
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local
      (a === 172 && b >= 16 && b <= 31) || // private
      (a === 192 && b === 168) || // private
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF protocol assignments, TEST-NET-1
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) || // TEST-NET-3
      a >= 224 // multicast, reserved, broadcast
    );
  }
  if (fam !== 6) return true; // not an address at all
  const b = bytes6(address);
  if (!b) return true;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const embedded = (at: number) => isNonPublicAddress(b.slice(at, at + 4).join("."));
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return embedded(12); // ::ffff:a.b.c.d, IPv4-mapped
  if (zero(0, 12)) return true; // ::, ::1 and the deprecated IPv4-compatible block
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return zero(4, 12) ? embedded(12) : true; // NAT64 well-known / local-use
  if (b[0] === 0x20 && b[1] === 0x02) return embedded(2); // 6to4 embeds an IPv4 address
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true; // Teredo tunnelling
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true; // documentation
  if ((b[0] & 0xfe) === 0xfc) return true; // fc00::/7 unique local (ULA)
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true; // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true; // fec0::/10 site-local (deprecated)
  if (b[0] === 0xff) return true; // multicast
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true; // 100::/64 discard
  return false;
}

/** Public DNS names only: a dot, a letter TLD, not localhost or an internal/reserved suffix, not an IP literal. */
function checkHostName(host: string): void {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(name)) throw new FetchRefusedError(`IP-literal host ${host} is not allowed`);
  if (!/^[a-z0-9.-]+$/.test(name) || !/\.[a-z]{2,}$/.test(name)) throw new FetchRefusedError(`${host} is not a public DNS name`);
  if (/(^|\.)(localhost|local|internal|example|invalid|test|home\.arpa)$/.test(name)) throw new FetchRefusedError(`${host} is a local or reserved name`);
}

/** The URL is https on port 443 with a public DNS name. Returns the parsed URL. */
export function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new FetchRefusedError(`not a URL: ${raw}`);
  }
  if (u.protocol !== "https:") throw new FetchRefusedError(`only https is allowed (got ${u.protocol})`);
  if (u.port !== "" && u.port !== "443") throw new FetchRefusedError(`only port 443 is allowed (got ${u.port})`);
  if (u.username || u.password) throw new FetchRefusedError("credentials in URLs are not allowed");
  checkHostName(u.hostname);
  return u;
}

/** True when `host` is `base` or a subdomain of it. */
export const sameSite = (host: string, base: string) => host === base || host.endsWith(`.${base}`);

export interface HttpDirectoryOptions {
  fetch?: typeof fetch;
  lookup?: Lookup;
  timeoutMs?: number;
  maxBytes?: number;
  /** Called with the reason whenever something is refused (for logs and tests). */
  onRefused?: (reason: string) => void;
}

export function createHttpDirectory(opts: HttpDirectoryOptions = {}): Directory {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const lookup = opts.lookup ?? systemLookup;
  const timeoutMs = opts.timeoutMs ?? FETCH_LIMITS.timeoutMs;
  const maxBytes = opts.maxBytes ?? FETCH_LIMITS.maxBytes;

  async function resolvePublic(host: string): Promise<void> {
    let answers: { address: string }[];
    try {
      answers = await lookup(host);
    } catch (err) {
      throw new FetchRefusedError(`${host} does not resolve (${(err as Error).message})`);
    }
    if (!answers.length) throw new FetchRefusedError(`${host} does not resolve`);
    const bad = answers.find((a) => isNonPublicAddress(a.address));
    if (bad) throw new FetchRefusedError(`${host} resolves to a non-public address (${bad.address})`);
  }

  async function readCapped(res: Response): Promise<string> {
    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > maxBytes) throw new FetchRefusedError(`body is ${declared} bytes; the limit is ${maxBytes}`);
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new FetchRefusedError(`body exceeds the ${maxBytes}-byte limit`);
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }

  async function get(raw: string): Promise<string> {
    const u = checkUrl(raw);
    await resolvePublic(u.hostname);
    const res = await doFetch(u.toString(), {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json, application/x-ndjson" },
    });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => undefined);
      throw new FetchRefusedError(`redirects are not followed (HTTP ${res.status} from ${u.host})`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new FetchRefusedError(`HTTP ${res.status} from ${u.host}`);
    }
    return readCapped(res);
  }

  const refused = (reason: string) => {
    opts.onRefused?.(reason);
    return reason;
  };

  return async (companyId) => {
    // did:web; a percent-encoded port is accepted by the syntax but refused unless it is 443.
    const m = /^did:web:([a-z0-9.-]+(?:%3A[0-9]+)?)$/i.exec(companyId);
    if (!m) return undefined;
    const host = decodeURIComponent(m[1]).toLowerCase();
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await get(`https://${host}/.well-known/zhc.json`)) as Manifest;
    } catch (err) {
      refused(`manifest for ${companyId}: ${(err as Error).message}`);
      return undefined;
    }
    if (!manifest || manifest.id !== companyId) {
      refused(`manifest at ${host} is for ${manifest?.id ?? "nobody"}, not ${companyId}`);
      return undefined;
    }
    if (!manifest.evidence?.uri) return { manifest };
    let body: string;
    try {
      const ev = checkUrl(manifest.evidence.uri);
      const base = new URL(`https://${host}`).hostname;
      if (!sameSite(ev.hostname, base)) throw new FetchRefusedError(`evidence URI host ${ev.hostname} is not ${base} or a subdomain of it`);
      body = await get(ev.toString());
    } catch (err) {
      return { manifest, refused: refused(`evidence for ${companyId}: ${(err as Error).message}`) };
    }
    const trimmed = body.trimStart();
    if (trimmed.startsWith("{") && trimmed.includes('"events"')) {
      try {
        const parsed = JSON.parse(trimmed) as { events?: unknown[] };
        return { manifest, evidence_jsonl: (parsed.events ?? []).map((e) => JSON.stringify(e)).join("\n") };
      } catch {
        return { manifest, refused: refused(`evidence for ${companyId} is not valid JSON`) };
      }
    }
    return { manifest, evidence_jsonl: body };
  };
}

/** The live directory: global fetch, system DNS. */
export const httpDirectory: Directory = createHttpDirectory();
