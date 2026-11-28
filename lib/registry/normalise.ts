// Deterministic normalisation shared by registry ingest (stored *_normalised columns)
// and registry lookups. Both sides MUST use these functions, or lookups silently miss.

/** Lowercase, NFKC, punctuation → space, collapsed whitespace. "Ava Trade Ltd." → "ava trade ltd". */
export function normaliseEntityName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Registrable-ish host for a URL or bare domain: lowercase ASCII (punycode via URL),
 * no "www.", no trailing dot. Returns null when the input is not a domain
 * (e.g. the RBI list's "Mobile Application").
 */
export function normaliseDomain(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  if (!URL.canParse(withScheme)) return null;
  const host = new URL(withScheme).hostname.toLowerCase().replace(/\.$/, "");
  if (!host.includes(".") || !/^[a-z0-9.-]+$/.test(host)) return null;
  return host.replace(/^www\./, "");
}

/**
 * Every suffix of a host with at least two labels, most specific first:
 * "a.b.alpari.com" → ["a.b.alpari.com", "b.alpari.com", "alpari.com"].
 * A listed domain matches a queried host when it is one of these candidates.
 */
export function domainCandidates(host: string): string[] {
  const d = normaliseDomain(host);
  if (!d) return [];
  const labels = d.split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
  return out;
}
