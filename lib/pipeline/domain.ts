// Domain helpers: hostname validation, registrable domain, Levenshtein,
// homoglyph skeletons. Pure functions; no network.

import { domainToUnicode } from "node:url";

// Multi-label public suffixes we expect in Indian scam traffic. A full Public
// Suffix List would be more exact; this list covers the common cases and is
// conservative (an unknown suffix falls back to the last two labels). bank.in is RBI's domain for banks
// (seven listed banks redirected there by 2026-12-15); without it every bank's site reduced to "bank.in".
const MULTI_LABEL_SUFFIXES = new Set([
  "co.in", "gov.in", "nic.in", "org.in", "net.in", "ac.in", "edu.in", "res.in", "firm.in", "gen.in", "ind.in", "bank.in",
  "co.uk", "org.uk", "gov.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz", "com.sg", "com.my",
  "com.br", "co.za", "com.cn", "com.hk", "co.jp", "com.pk", "com.bd", "com.np", "com.lk",
]);

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export function isValidHostname(host: string): boolean {
  return HOSTNAME.test(host);
}

export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_LABEL_SUFFIXES.has(lastTwo)) return labels.slice(-3).join(".");
  return lastTwo;
}

/** The label before the public suffix, e.g. "sbi" for "sbi.co.in", "hdfcbank" for "hdfcbank.com". */
export function brandLabel(registrable: string): string {
  const labels = registrable.split(".");
  if (labels.length >= 3 && MULTI_LABEL_SUFFIXES.has(labels.slice(-2).join("."))) return labels[labels.length - 3];
  return labels[0];
}

export function isGovernmentDomain(host: string): boolean {
  const h = host.toLowerCase();
  return h === "gov.in" || h.endsWith(".gov.in") || h === "nic.in" || h.endsWith(".nic.in");
}

export function toUnicodeHost(asciiHost: string): string {
  const u = domainToUnicode(asciiHost);
  return u === "" ? asciiHost : u;
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// Confusable characters mapped to a common skeleton. Covers digit/letter swaps
// and the most common Cyrillic/Greek lookalikes used in IDN homograph attacks.
const CONFUSABLES: Record<string, string> = {
  "0": "o", "1": "l", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g",
  "i": "l", "|": "l",
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "l", "ј": "j", "ԁ": "d", "ѕ": "s", "ʟ": "l",
  "α": "a", "ο": "o", "ρ": "p", "ν": "v", "τ": "t",
};

/** Skeleton for homoglyph comparison: confusables mapped, "rn"→"m", "vv"→"w", hyphens dropped. */
export function skeleton(label: string): string {
  let s = "";
  for (const ch of label.toLowerCase()) s += CONFUSABLES[ch] ?? ch;
  return s.replace(/rn/g, "m").replace(/vv/g, "w").replace(/-/g, "");
}
