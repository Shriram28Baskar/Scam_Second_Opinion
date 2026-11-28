// SSRF-safe single-hop fetcher for the redirect resolver (§10).
// - http/https only, default ports only, no credentials, no auth headers.
// - Every resolved address is checked AT CONNECT TIME via a custom `lookup`,
//   so DNS rebinding between "check" and "connect" cannot reach a private IP.
// - HEAD first (GET fallback when HEAD is refused); the body is never read.
// - Fetched content is never rendered or executed.

import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

export const HOP_TIMEOUT_MS = 3000;

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function v4Blocked(ip: string): boolean {
  const n = ipv4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) === (ipv4ToInt(base) & mask);
  });
}

/** Expand a hex-only IPv6 address to 8 groups; null for anything else (dotted forms included). */
function expandV6(ip: string): number[] | null {
  const s = ip.toLowerCase();
  if (s.includes(".") || (s.match(/::/g)?.length ?? 0) > 1) return null;
  const [head, rest] = s.split("::");
  const h = head ? head.split(":") : [];
  const r = rest ? rest.split(":") : [];
  const fill = rest === undefined ? 0 : 8 - h.length - r.length;
  if (fill < 0) return null;
  const groups = [...h, ...Array(fill).fill("0"), ...r];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

const MAPPED_DOTTED = /^(?:::ffff:|64:ff9b::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;

function v6Blocked(raw: string): boolean {
  const ip = raw.split("%")[0];
  const dotted = MAPPED_DOTTED.exec(ip);
  if (dotted) return isIP(dotted[1]) !== 4 || v4Blocked(dotted[1]);
  const g = expandV6(ip);
  if (!g) return true; // unparseable → block
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::/96 IPv4-compatible (deprecated): embeds IPv4, never needed
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard-only
  if (g[0] === 0x2001 && g[1] === 0x0000) return true; // 2001::/32 Teredo: obfuscated IPv4 inside
  if (g[0] === 0x2002) return v4Blocked(`${g[1] >>> 8}.${g[1] & 0xff}.${g[2] >>> 8}.${g[2] & 0xff}`); // 2002::/16 6to4
  const mapped = g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff; // ::ffff:a.b.c.d
  const nat64 = g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0); // 64:ff9b::/96
  if (mapped || nat64) {
    const v4 = `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
    return v4Blocked(v4);
  }
  return false;
}

/** True only for globally routable unicast addresses. */
export function isPublicAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return !v4Blocked(ip);
  if (fam === 6) return !v6Blocked(ip);
  return false;
}

export class BlockedAddressError extends Error {
  constructor() {
    super("BLOCKED_ADDRESS");
  }
}

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup replacement that refuses any non-public address. */
export function safeLookup(hostname: string, options: object, callback: LookupCb): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const list = addresses as LookupAddress[];
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) {
      return callback(new BlockedAddressError() as NodeJS.ErrnoException, "");
    }
    const wantsAll = (options as { all?: boolean }).all === true;
    if (wantsAll) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

export interface HopResult {
  status: number;
  location?: string;
}

export type HopFetcher = (url: string) => Promise<HopResult>;

/** Validate a URL before any network use. Returns an error code or null. */
export function urlPolicyError(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "INVALID_URL";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "SCHEME_NOT_ALLOWED";
  if (u.username || u.password) return "CREDENTIALS_IN_URL";
  if (u.port && u.port !== "80" && u.port !== "443") return "PORT_NOT_ALLOWED";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host)) return "BLOCKED_ADDRESS";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return "BLOCKED_ADDRESS";
  return null;
}

function requestOnce(url: string, method: "HEAD" | "GET"): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      {
        method,
        lookup: safeLookup as unknown as typeof dnsLookup,
        timeout: HOP_TIMEOUT_MS,
        headers: { "user-agent": "ScamSecondOpinion-LinkChecker/1.0", accept: "*/*" },
      },
      (res) => {
        clearTimeout(deadline);
        const loc = res.headers.location;
        resolve({ status: res.statusCode ?? 0, location: Array.isArray(loc) ? loc[0] : loc });
        res.destroy(); // never read the body
      },
    );
    // `timeout` above is an IDLE timeout; a server trickling bytes could hold it open forever.
    // This is the TOTAL deadline for the hop.
    const deadline = setTimeout(() => req.destroy(new Error("TIMEOUT")), HOP_TIMEOUT_MS);
    req.on("timeout", () => req.destroy(new Error("TIMEOUT")));
    req.on("error", (e) => {
      clearTimeout(deadline);
      reject(e);
    });
    req.end();
  });
}

/** Default hop fetcher: HEAD, falling back to GET for servers that refuse HEAD. */
export const safeHop: HopFetcher = async (url) => {
  const policy = urlPolicyError(url);
  if (policy) throw new Error(policy);
  const head = await requestOnce(url, "HEAD");
  if (head.status === 405 || head.status === 501 || head.status === 403) return requestOnce(url, "GET");
  return head;
};
