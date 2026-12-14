// THIRD_PARTY_API checks (§6.3, §6.3a.3): domain_age (RDAP), safe_browsing,
// redirect_resolver. Network access goes through injected functions so tests
// never touch the network. Upstream error text is never surfaced; only codes.

import { z } from "zod";
import shortenerFile from "../../../data/registries/url_shorteners.json";
import { isValidHostname, registrableDomain } from "../domain";
import { normalizeUrl } from "../extract";
import { type HopFetcher, urlPolicyError } from "../../security/ssrf";
import type { CheckResult, InputValue, ValidationFailure } from "../types";
import { curatedHashOk, makeEvidence, result, sourceRef } from "./common";

export const NETWORK_VERSION = "network-1.0.0";
const API_TIMEOUT_MS = 4000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// ---------------- domain_age (RDAP) ----------------

const RdapSchema = z.object({
  ldhName: z.string(),
  events: z.array(z.object({ eventAction: z.string(), eventDate: z.string() })).optional(),
});

type RdapOutcome =
  | { kind: "ok"; created?: string; checkedAt: string }
  | { kind: "no_data"; checkedAt: string }
  | { kind: "error"; code: ValidationFailure | "TIMEOUT" };

const RDAP_TTL_MS = 24 * 3600 * 1000;
const rdapCache = new Map<string, { at: number; outcome: RdapOutcome }>();

// RFC 9224 bootstrap: IANA publishes which RDAP server is authoritative for each TLD.
// (The rdap.org redirector answered 403 to server-side requests when tested on 2026-11-28.)
export const RDAP_BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
const BootstrapSchema = z.object({ services: z.array(z.tuple([z.array(z.string()), z.array(z.string())])) });
let bootstrap: { at: number; byTld: Map<string, string> } | undefined;

export function clearRdapCache(): void {
  rdapCache.clear();
  bootstrap = undefined;
}

async function rdapBase(tld: string, fetchImpl: FetchLike, now: number): Promise<string | null> {
  if (!bootstrap || now - bootstrap.at >= RDAP_TTL_MS) {
    const res = await fetchImpl(RDAP_BOOTSTRAP_URL, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (!res.ok) throw new Error("TRANSPORT_ERROR");
    const parsed = BootstrapSchema.safeParse(await res.json());
    if (!parsed.success) throw new Error("SCHEMA_INVALID");
    const byTld = new Map<string, string>();
    for (const [tlds, urls] of parsed.data.services) {
      const https = urls.find((u) => u.startsWith("https://"));
      if (!https) continue; // never query RDAP over plain http
      for (const t of tlds) byTld.set(t.toLowerCase(), https.endsWith("/") ? https : `${https}/`);
    }
    bootstrap = { at: now, byTld };
  }
  return bootstrap.byTld.get(tld) ?? null;
}

async function rdapLookup(domain: string, fetchImpl: FetchLike, now: number): Promise<RdapOutcome> {
  const cached = rdapCache.get(domain);
  if (cached && now - cached.at < RDAP_TTL_MS) return cached.outcome;
  let outcome: RdapOutcome;
  try {
    const base = await rdapBase(domain.split(".").pop() ?? "", fetchImpl, now);
    if (!base) {
      outcome = { kind: "no_data", checkedAt: new Date(now).toISOString() };
      rdapCache.set(domain, { at: now, outcome });
      return outcome;
    }
    const res = await fetchImpl(`${base}domain/${encodeURIComponent(domain)}`, {
      headers: { accept: "application/rdap+json, application/json" },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (res.status === 404) outcome = { kind: "no_data", checkedAt: new Date(now).toISOString() };
    else if (!res.ok) outcome = { kind: "error", code: "TRANSPORT_ERROR" };
    else {
      const parsed = RdapSchema.safeParse(await res.json());
      if (!parsed.success) outcome = { kind: "error", code: "SCHEMA_INVALID" };
      else if (parsed.data.ldhName.toLowerCase().replace(/\.$/, "") !== domain) outcome = { kind: "error", code: "RESPONSE_SUBJECT_MISMATCH" };
      else {
        const reg = parsed.data.events?.find((e) => e.eventAction === "registration");
        outcome = reg ? { kind: "ok", created: reg.eventDate, checkedAt: new Date(now).toISOString() } : { kind: "no_data", checkedAt: new Date(now).toISOString() };
      }
    }
  } catch (e) {
    const code = e instanceof Error && e.name === "TimeoutError" ? "TIMEOUT" : e instanceof Error && e.message === "SCHEMA_INVALID" ? "SCHEMA_INVALID" : "TRANSPORT_ERROR";
    outcome = { kind: "error", code };
  }
  if (outcome.kind !== "error") rdapCache.set(domain, { at: now, outcome });
  return outcome;
}

export async function checkDomainAge(urls: InputValue[], fetchImpl: FetchLike, checkedAt: string): Promise<CheckResult[]> {
  const now = Date.parse(checkedAt);
  const seen = new Map<string, Promise<RdapOutcome>>();
  return Promise.all(
    urls.map(async (u) => {
      const domain = registrableDomain(new URL(u.value).hostname);
      if (!isValidHostname(domain)) return result("domain_age", NETWORK_VERSION, u, "NOT_APPLICABLE", { valueSensitive: true });
      if (!seen.has(domain)) seen.set(domain, rdapLookup(domain, fetchImpl, now));
      const out = await seen.get(domain)!;
      if (out.kind === "error") {
        const failure: ValidationFailure = out.code === "TIMEOUT" ? "TRANSPORT_ERROR" : out.code;
        const source = sourceRef("rdap", "THIRD_PARTY_API", { checkedAt, failures: [failure] });
        return result("domain_age", NETWORK_VERSION, u, "ERROR", { valueSensitive: true, source, errorCode: out.code });
      }
      const source = sourceRef("rdap", "THIRD_PARTY_API", { checkedAt, asOf: out.checkedAt, url: RDAP_BOOTSTRAP_URL });
      if (out.kind === "no_data" || !out.created) return result("domain_age", NETWORK_VERSION, u, "NO_DATA", { valueSensitive: true, source, errorCode: "NO_CREATION_DATE" });
      const days = Math.floor((now - Date.parse(out.created)) / 86_400_000);
      if (!Number.isFinite(days) || days < 0) return result("domain_age", NETWORK_VERSION, u, "NO_DATA", { valueSensitive: true, source, errorCode: "BAD_CREATION_DATE" });
      if (days >= 180) return result("domain_age", NETWORK_VERSION, u, "NO_MATCH", { valueSensitive: true, source });
      return result("domain_age", NETWORK_VERSION, u, "MATCH", {
        valueSensitive: true,
        source,
        evidence: [
          makeEvidence(
            {
              code: "DOMAIN_NEW",
              checkId: "domain_age",
              severity: days < 30 ? "STRONG" : "MEDIUM",
              provenance: "THIRD_PARTY_API",
              findingKind: "presence",
              finding: `${domain} was registered ${days} days ago (RDAP).`,
              source,
              limitations: ["limit.domain_age"],
              params: { domain, days },
            },
            u,
          ),
        ],
      });
    }),
  );
}

// ---------------- safe_browsing (v4 Lookup API) ----------------

const SB_ENDPOINT = "https://safebrowsing.googleapis.com/v4/threatMatches:find";
const SbSchema = z.object({
  matches: z.array(z.object({ threatType: z.string(), threat: z.object({ url: z.string() }) })).optional(),
});

export async function checkSafeBrowsing(
  urls: InputValue[],
  apiKey: string | undefined,
  fetchImpl: FetchLike,
  checkedAt: string,
): Promise<CheckResult[]> {
  if (urls.length === 0) return [];
  const fail = (code: string, failure: ValidationFailure) =>
    urls.map((u) => result("safe_browsing", NETWORK_VERSION, u, "ERROR", { valueSensitive: true, source: sourceRef("safe_browsing", "THIRD_PARTY_API", { checkedAt, failures: [failure] }), errorCode: code }));
  if (!apiKey) return fail("NOT_CONFIGURED", "KEY_UNAVAILABLE");
  let body: z.infer<typeof SbSchema>;
  try {
    // The key goes in the x-goog-api-key header (Google API keys docs), not ?key=, so it never lands in URL logs.
    const res = await fetchImpl(SB_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        client: { clientId: "scam-second-opinion", clientVersion: NETWORK_VERSION },
        threatInfo: {
          threatTypes: ["MALWARE", "SOCIAL_ENGINEERING", "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
          platformTypes: ["ANY_PLATFORM"],
          threatEntryTypes: ["URL"],
          threatEntries: urls.map((u) => ({ url: u.value })),
        },
      }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) return fail(`HTTP_${res.status}`, "TRANSPORT_ERROR");
    const parsed = SbSchema.safeParse(await res.json());
    if (!parsed.success) return fail("SCHEMA_INVALID", "SCHEMA_INVALID");
    body = parsed.data;
  } catch {
    return fail("TRANSPORT_ERROR", "TRANSPORT_ERROR");
  }
  const source = sourceRef("safe_browsing", "THIRD_PARTY_API", { checkedAt, asOf: checkedAt, url: SB_ENDPOINT });
  return urls.map((u) => {
    const hit = body.matches?.find((m) => m.threat.url === u.value);
    if (!hit) return result("safe_browsing", NETWORK_VERSION, u, "NO_MATCH", { valueSensitive: true, source });
    return result("safe_browsing", NETWORK_VERSION, u, "MATCH", {
      valueSensitive: true,
      source,
      evidence: [
        makeEvidence(
          {
            code: "SAFE_BROWSING_HIT",
            checkId: "safe_browsing",
            severity: "HARD",
            provenance: "THIRD_PARTY_API",
            findingKind: "presence",
            finding: `Flagged by Google Safe Browsing as potentially harmful (${hit.threatType}).`,
            source,
            limitations: ["limit.safe_browsing"],
            params: { threatType: hit.threatType },
          },
          u,
        ),
      ],
    });
  });
}

// ---------------- redirect_resolver ----------------

const SHORTENERS = new Set(shortenerFile.rows.map((r) => r.domain));
const SHORTENER_HASH_OK = curatedHashOk("data/registries/url_shorteners.json", shortenerFile);
export const MAX_REDIRECTS = 5;

export function isShortener(url: string): boolean {
  return SHORTENERS.has(new URL(url).hostname.replace(/^www\./, ""));
}

export interface RedirectOutcome {
  result: CheckResult;
  /** The final URL when the chain resolved to a different URL. */
  finalUrl?: string;
  /** True when resolution failed on a known shortener (§6.3a.5 shortener rule). */
  shortenerUnresolved: boolean;
}

/** Overall time budget for one link's redirect chain (each hop also has its own deadline). */
export const REDIRECT_BUDGET_MS = 6000;

function withinBudget<T>(p: Promise<T>, msLeft: number): Promise<T> {
  if (msLeft <= 0) return Promise.reject(new Error("TIMEOUT"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("TIMEOUT")), msLeft);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export async function resolveRedirects(u: InputValue, hop: HopFetcher, checkedAt: string, budgetMs = REDIRECT_BUDGET_MS): Promise<RedirectOutcome> {
  const startedAt = Date.now();
  const failSource = (failure: ValidationFailure) => sourceRef("redirect_resolver", "THIRD_PARTY_API", { checkedAt, failures: [failure] });
  const short = isShortener(u.value);
  const chain: string[] = [u.value];
  let current = u.value;
  try {
    let settled = false; // the last fetched response was not a redirect
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const policy = urlPolicyError(current);
      if (policy) throw new Error(policy);
      const res = await withinBudget(hop(current), budgetMs - (Date.now() - startedAt));
      if (res.status >= 300 && res.status < 400 && res.location) {
        if (i === MAX_REDIRECTS) break; // one more redirect than allowed: never treat an unfetched URL as final
        const next = normalizeUrl(new URL(res.location, current).toString());
        if (!next) throw new Error("INVALID_REDIRECT");
        chain.push(next);
        current = next;
        continue;
      }
      settled = true;
      break;
    }
    if (!settled) throw new Error("TOO_MANY_REDIRECTS");
  } catch (e) {
    const code = e instanceof Error && /^[A-Z_]+$/.test(e.message) ? e.message : "TRANSPORT_ERROR";
    return { result: result("redirect_resolver", NETWORK_VERSION, u, "ERROR", { valueSensitive: true, source: failSource("TRANSPORT_ERROR"), errorCode: code }), shortenerUnresolved: short };
  }
  const failures: ValidationFailure[] = SHORTENER_HASH_OK ? [] : ["HASH_MISMATCH"];
  const source = sourceRef("redirect_resolver", "THIRD_PARTY_API", { checkedAt, asOf: checkedAt, failures });
  const finalUrl = current !== u.value ? current : undefined;
  const evidence =
    finalUrl && short
      ? [
          makeEvidence(
            {
              code: "SHORTENER_CHAIN",
              checkId: "redirect_resolver",
              severity: "SOFT",
              provenance: "THIRD_PARTY_API",
              findingKind: "presence",
              finding: `The short link leads to ${new URL(finalUrl).hostname} (${chain.length - 1} redirect${chain.length > 2 ? "s" : ""}).`,
              source,
              limitations: ["limit.redirect_resolver"],
              params: { finalDomain: new URL(finalUrl).hostname, hops: chain.length - 1 },
            },
            u,
          ),
        ]
      : [];
  return {
    result: result("redirect_resolver", NETWORK_VERSION, u, finalUrl ? "MATCH" : "NO_MATCH", { valueSensitive: true, source, evidence }),
    finalUrl,
    shortenerUnresolved: false,
  };
}
