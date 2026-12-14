// REGISTRY_LOOKUP checks (§6.3, §6.3a.3): sebi_register and rbi_alert_list.
// Registries are mirrored as versioned snapshots; the active snapshot id is
// read ONCE per check. No snapshot → ERROR (NO_ACTIVE_SNAPSHOT), never a guess.

import nameNorm from "../../../data/registries/name_normalisation.json";
import { EXTRACTOR_VERSION } from "../extract";
import type { CheckResult, Evidence, InputValue, ValidationFailure } from "../types";
import { makeEvidence, result, sourceRef } from "./common";

export const REGISTRY_VERSION = "registry-1.1.0";

/** Registry ids as stored in registry_snapshots.registry (spec §8.1). Each SEBI category is a separate published list. */
export type RegistryId = "sebi_ia" | "sebi_ra" | "sebi_broker" | "sebi_pms" | "rbi_alert";

/**
 * SEBI registration-number prefix → category registry (§6.2). The mapping is part of
 * V2 (NEEDS VERIFICATION against the ingested official lists).
 */
export const SEBI_PREFIX_REGISTRY: Record<string, RegistryId> = {
  INA: "sebi_ia",
  INH: "sebi_ra",
  INZ: "sebi_broker",
  INP: "sebi_pms",
};

export function sebiRegistryFor(regNo: string): RegistryId | null {
  return SEBI_PREFIX_REGISTRY[regNo.slice(0, 3).toUpperCase()] ?? null;
}

export interface RegistrySnapshot {
  id: string;
  registry: RegistryId;
  /** The URL the file was actually downloaded from. */
  sourceUrl: string;
  /** publisher_as_of ?? last_retrieved_at (§6.3a.3). */
  asOf: string;
  /** SEBI only: extractor version the snapshot was validated with. */
  validatedExtractorVersion?: string;
}

export interface SebiRow {
  regNo: string;
  name: string;
  category: string;
}

export interface RbiRow {
  entity: string;
  website?: string;
}

/** Storage boundary. Implemented by Supabase in production and in-memory in tests. */
export interface RegistryStore {
  activeSnapshot(registry: RegistryId): Promise<RegistrySnapshot | null>;
  sebiLookup(snapshotId: string, regNo: string): Promise<SebiRow | null>;
  rbiAlertMatch(snapshotId: string, query: { name?: string; domain?: string }): Promise<RbiRow | null>;
}

export const EMPTY_REGISTRY_STORE: RegistryStore = {
  activeSnapshot: async () => null,
  sebiLookup: async () => null,
  rbiAlertMatch: async () => null,
};

/**
 * Wrap a store so each registry's active snapshot is read ONCE for the lifetime of
 * the wrapper (§6.3a.3). analyze() wraps per call, so the model-adjusted and FLOOR₀
 * paths see the same snapshot even if an activation happens mid-request.
 */
export function onceSnapshotStore(store: RegistryStore): RegistryStore {
  const snaps = new Map<RegistryId, Promise<RegistrySnapshot | null>>();
  return {
    activeSnapshot: (registry) => {
      let p = snaps.get(registry);
      if (!p) {
        p = store.activeSnapshot(registry);
        snaps.set(registry, p);
      }
      return p;
    },
    sebiLookup: (id, regNo) => store.sebiLookup(id, regNo),
    rbiAlertMatch: (id, q) => store.rbiAlertMatch(id, q),
  };
}

// ---- Deterministic name comparison (§6.3a.7 rule 3) ----

export type NameComparison = "EXACT" | "PARTIAL" | "DISJOINT";

const SUFFIXES = nameNorm.legal_suffixes as Record<string, string>;
const GENERIC = new Set(nameNorm.generic_tokens);

export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s.&]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SUFFIXES[t] ?? t.replace(/\.$/, ""))
    .filter((t) => t && !GENERIC.has(t));
}

export function compareNames(claimed: string, registered: string): NameComparison {
  const a = nameTokens(claimed);
  const b = nameTokens(registered);
  if (a.length > 0 && a.join(" ") === b.join(" ")) return "EXACT";
  const shared = a.some((t) => b.includes(t));
  return shared ? "PARTIAL" : "DISJOINT";
}

/**
 * A broker number SEBI lists under different names on different exchanges is stored once, its names
 * joined by this separator (owner decision 2026-12-15; lib/registry/sebi.ts). Source names never
 * contain "|": the parser refuses a file where one does.
 */
export const SEBI_NAME_SEPARATOR = " | ";

export function registeredNames(stored: string): string[] {
  return stored.split("|").map((n) => n.trim()).filter(Boolean);
}

const RANK: Record<NameComparison, number> = { EXACT: 2, PARTIAL: 1, DISJOINT: 0 };

/** Compare against each registered name; the best match wins, and EXACT must hold for one name alone. */
function compareRegistered(claimed: string, names: string[]): { cmp: NameComparison; name: string } {
  let best: { cmp: NameComparison; name: string } = { cmp: "DISJOINT", name: names.join(" / ") };
  for (const name of names) {
    const cmp = compareNames(claimed, name);
    if (RANK[cmp] > RANK[best.cmp]) best = { cmp, name: cmp === "EXACT" ? name : names.join(" / ") };
  }
  return best;
}

// ---- store failures ----

/** A store call that may fail (network, database). Failure → the check is ERROR, never a crash or a guess. */
async function attempt<T>(p: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await p() };
  } catch {
    return { ok: false }; // the error itself is not surfaced: it may contain connection details
  }
}

function transportError(checkId: "sebi_register" | "rbi_alert_list", input: InputValue, checkedAt: string): CheckResult {
  const source = sourceRef(checkId, "REGISTRY_LOOKUP", { checkedAt, failures: ["TRANSPORT_ERROR"] });
  return result(checkId, REGISTRY_VERSION, input, "ERROR", { valueSensitive: true, source, errorCode: "TRANSPORT_ERROR" });
}

// ---- sebi_register ----

const SEBI_LIMITS = ["limit.sebi_register.lag", "limit.sebi_register.impersonation", "limit.sebi_register.publisher"];

export async function checkSebiRegister(
  regNos: InputValue[],
  claimedNames: InputValue[],
  store: RegistryStore,
  checkedAt: string,
): Promise<CheckResult[]> {
  if (regNos.length === 0) return [];
  const out: CheckResult[] = [];
  for (const reg of regNos) {
    const registry = sebiRegistryFor(reg.value);
    // Read once per registry per request when the store is wrapped with onceSnapshotStore.
    const got = registry ? await attempt(() => store.activeSnapshot(registry)) : { ok: true as const, value: null };
    if (!got.ok) {
      out.push(transportError("sebi_register", reg, checkedAt));
      continue;
    }
    const snap = got.value;
    if (!snap) {
      const source = sourceRef("sebi_register", "REGISTRY_LOOKUP", { checkedAt, failures: ["NO_ACTIVE_SNAPSHOT"] });
      out.push(result("sebi_register", REGISTRY_VERSION, reg, "ERROR", { valueSensitive: true, source, errorCode: "NO_ACTIVE_SNAPSHOT" }));
      continue;
    }
    const failures: ValidationFailure[] = [];
    if (snap.validatedExtractorVersion !== EXTRACTOR_VERSION) failures.push("EXTRACTOR_VERSION_MISMATCH");
    const source = sourceRef("sebi_register", "REGISTRY_LOOKUP", { checkedAt, asOf: snap.asOf, url: snap.sourceUrl, snapshotId: snap.id, failures });
    const looked = await attempt(() => store.sebiLookup(snap.id, reg.value));
    if (!looked.ok) {
      out.push(transportError("sebi_register", reg, checkedAt));
      continue;
    }
    const row = looked.value;
    const asOfDate = snap.asOf.slice(0, 10);
    if (!row) {
      out.push(
        result("sebi_register", REGISTRY_VERSION, reg, "NO_MATCH", {
          valueSensitive: true,
          source,
          evidence: [
            makeEvidence(
              {
                code: "SEBI_REG_NOT_FOUND",
                checkId: "sebi_register",
                severity: "HARD",
                provenance: "REGISTRY_LOOKUP",
                findingKind: "absence",
                claim: { text: "presents a SEBI registration number", quote: reg.value, quoteVerified: true, establishedBy: "deterministic_extractor" },
                finding: `${reg.value} is not present in our copy of SEBI's register dated ${asOfDate}.`,
                source,
                limitations: SEBI_LIMITS,
                params: { regNo: reg.value, asOfDate },
              },
              reg,
            ),
          ],
        }),
      );
      continue;
    }
    const names = registeredNames(row.name);
    const shownName = names.join(" / ");
    const evidence: Evidence[] = [];
    let identityUnresolved = false;
    const base = { checkId: "sebi_register", provenance: "REGISTRY_LOOKUP" as const, source, limitations: SEBI_LIMITS };
    if (claimedNames.length === 0) {
      evidence.push(
        makeEvidence(
          { ...base, code: "SEBI_REG_FOUND_NAME_UNCLAIMED", severity: "SOFT", informational: true, findingKind: "presence", finding: `${reg.value} is on SEBI's register (as ${shownName}); the message names no adviser to compare.`, params: { regNo: reg.value, asOfDate, registeredName: shownName } },
          reg,
        ),
      );
    }
    for (const claimed of claimedNames) {
      const { cmp, name: registeredName } = compareRegistered(claimed.value, names);
      const params = { regNo: reg.value, asOfDate, registeredName, claimedName: claimed.value };
      if (cmp === "EXACT") {
        evidence.push(makeEvidence({ ...base, code: "SEBI_REG_FOUND", severity: "REASSURING", findingKind: "presence", finding: `${reg.value} is registered to ${registeredName}, matching the claimed name.`, params }, reg));
      } else if (cmp === "DISJOINT") {
        evidence.push(
          makeEvidence(
            {
              ...base,
              code: "SEBI_NAME_MISMATCH",
              severity: "HARD",
              findingKind: "presence",
              claim: { text: "claimed adviser name", quote: claimed.value, quoteVerified: true, origin: claimed.origin, establishedBy: claimed.origin === "llm_extracted" ? "llm_only" : "deterministic_extractor" },
              finding: `${reg.value} belongs to ${registeredName}, not ${claimed.value}.`,
              params,
            },
            claimed,
          ),
        );
      } else {
        identityUnresolved = true;
        evidence.push(makeEvidence({ ...base, code: "SEBI_NAME_UNVERIFIED", severity: "SOFT", informational: true, findingKind: "presence", finding: `${reg.value} is registered to ${registeredName}, which only partly matches ${claimed.value}.`, params }, claimed));
      }
    }
    out.push(result("sebi_register", REGISTRY_VERSION, reg, "MATCH", { valueSensitive: true, source, evidence, identityUnresolved }));
  }
  return out;
}

/** Keyword-only (or llm_only) SEBI claim with no number: required + SKIPPED (§6.3a.4). */
export function sebiClaimWithoutNumber(input: InputValue, quote: string, checkedAt: string): CheckResult {
  const source = sourceRef("sebi_register", "REGISTRY_LOOKUP", { checkedAt });
  const r = result("sebi_register", REGISTRY_VERSION, input, "SKIPPED", { valueSensitive: false, source, errorCode: "NO_REG_NUMBER_IN_MESSAGE" });
  r.evidence = [
    makeEvidence(
      {
        code: "SEBI_CLAIM_WITHOUT_NUMBER",
        checkId: "sebi_register",
        severity: "SOFT",
        informational: true,
        provenance: "DETERMINISTIC_RULE",
        findingKind: "presence",
        claim: { text: "claims SEBI registration without a number", quote, quoteVerified: true },
        finding: "The message claims SEBI registration but gives no registration number.",
        source,
        limitations: SEBI_LIMITS,
      },
      input,
    ),
  ];
  return r;
}

// ---- rbi_alert_list ----

export async function checkRbiAlertList(queries: InputValue[], store: RegistryStore, checkedAt: string): Promise<CheckResult[]> {
  if (queries.length === 0) return [];
  const got = await attempt(() => store.activeSnapshot("rbi_alert"));
  const snap = got.ok ? got.value : null;
  const out: CheckResult[] = [];
  for (const q of queries) {
    if (!got.ok) {
      out.push(transportError("rbi_alert_list", q, checkedAt));
      continue;
    }
    if (!snap) {
      const source = sourceRef("rbi_alert_list", "REGISTRY_LOOKUP", { checkedAt, failures: ["NO_ACTIVE_SNAPSHOT"] });
      out.push(result("rbi_alert_list", REGISTRY_VERSION, q, "ERROR", { valueSensitive: true, source, errorCode: "NO_ACTIVE_SNAPSHOT" }));
      continue;
    }
    const source = sourceRef("rbi_alert_list", "REGISTRY_LOOKUP", { checkedAt, asOf: snap.asOf, url: snap.sourceUrl, snapshotId: snap.id });
    const domain = q.kind === "url" ? new URL(q.value).hostname : undefined;
    const looked = await attempt(() => store.rbiAlertMatch(snap.id, domain ? { domain } : { name: q.value }));
    if (!looked.ok) {
      out.push(transportError("rbi_alert_list", q, checkedAt));
      continue;
    }
    const row = looked.value;
    if (!row) {
      out.push(result("rbi_alert_list", REGISTRY_VERSION, q, "NO_MATCH", { valueSensitive: true, source }));
      continue;
    }
    const asOfDate = snap.asOf.slice(0, 10);
    out.push(
      result("rbi_alert_list", REGISTRY_VERSION, q, "MATCH", {
        valueSensitive: true,
        source,
        evidence: [
          makeEvidence(
            {
              code: "RBI_ALERT_LIST_HIT",
              checkId: "rbi_alert_list",
              severity: "HARD",
              provenance: "REGISTRY_LOOKUP",
              findingKind: "presence",
              finding: `${row.entity} is on our copy of RBI's Alert List of unauthorised forex platforms dated ${asOfDate}.`,
              source,
              limitations: ["limit.rbi_alert_list"],
              params: { entity: row.entity, asOfDate },
            },
            q,
          ),
        ],
      }),
    );
  }
  return out;
}
