// Live-mode directory: find another company's manifest and published evidence over HTTPS.
// `did:web:example.com` resolves to https://example.com/.well-known/zhc.json; the evidence log is
// whatever the manifest's `evidence.uri` serves (JSONL, or this desk's own `{ events: [...] }` shape).
import type { Directory } from "./desk.ts";
import type { Manifest } from "./zhc.ts";

const MAX_BYTES = 20 * 1024 * 1024;

async function get(url: string): Promise<string | undefined> {
  try {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json, application/x-ndjson" } });
    if (!res.ok) return undefined;
    const text = await res.text();
    return text.length > MAX_BYTES ? undefined : text;
  } catch {
    return undefined;
  }
}

export const httpDirectory: Directory = async (companyId) => {
  // did:web percent-encodes a port as %3A; path-based did:web ids are not supported here.
  const m = /^did:web:([a-z0-9.-]+(?:%3A[0-9]+)?)$/i.exec(companyId);
  if (!m) return undefined;
  const host = decodeURIComponent(m[1]);
  // Company ids come from customers, so don't let one point us at internal addresses (SSRF):
  // public DNS names only, no IP literals, no localhost, no .local/.internal names.
  const name = host.split(":")[0].toLowerCase();
  if (!/\.[a-z]{2,}$/.test(name) || /^[0-9.]+$/.test(name) || /(^|\.)(localhost|local|internal|example)$/.test(name)) return undefined;
  const manifestText = await get(`https://${host}/.well-known/zhc.json`);
  if (!manifestText) return undefined;
  let manifest: Manifest;
  try {
    manifest = JSON.parse(manifestText) as Manifest;
  } catch {
    return undefined;
  }
  if (!manifest.evidence?.uri) return { manifest };
  const body = await get(manifest.evidence.uri);
  if (!body) return { manifest };
  const trimmed = body.trimStart();
  if (trimmed.startsWith("{") && trimmed.includes('"events"')) {
    try {
      const parsed = JSON.parse(trimmed) as { events?: unknown[] };
      return { manifest, evidence_jsonl: (parsed.events ?? []).map((e) => JSON.stringify(e)).join("\n") };
    } catch {
      return { manifest };
    }
  }
  return { manifest, evidence_jsonl: body };
};
