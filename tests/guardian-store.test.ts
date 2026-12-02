import { describe, expect, it } from "vitest";
import { GuardianStoreError, MemoryGuardianStore, RpcGuardianStore } from "../lib/guardian/store";
import { guardianStoreContract } from "./guardian-store.contract";

guardianStoreContract("memory", async () => new MemoryGuardianStore());

describe("RpcGuardianStore error handling", () => {
  it("a PostgREST error or a thrown transport error becomes GuardianStoreError naming only the function", async () => {
    const errored = new RpcGuardianStore(async () => ({ data: null, error: { message: "secret detail" } }));
    await expect(errored.findUser("whatsapp", "a".repeat(64))).rejects.toThrow(new GuardianStoreError("g_find_user"));
    const thrown = new RpcGuardianStore(async () => {
      throw new Error("ECONNRESET with token=abc");
    });
    await expect(thrown.circleForElder("x")).rejects.toThrow(/^guardian store: g_circle_for_elder failed$/);
  });
  it("a malformed circle payload is 'no circle', never a half-built object", async () => {
    const s = new RpcGuardianStore(async () => ({ data: { alert_policy: "ALWAYS_HIGH" }, error: null }));
    expect(await s.circleForElder("x")).toBeNull();
  });
});

describe("insertAlert stays compatible with 0004 (review finding 6)", () => {
  it("sends p_case only when there is a case, so a database with 0001–0004 but not 0005 still stores alerts", async () => {
    const seen: Record<string, unknown>[] = [];
    const s = new RpcGuardianStore(async (_fn, args) => (seen.push(args), { data: "id", error: null }));
    const base = { id: "a", incidentId: "i", circleId: "c", guardianId: "g", level: "URGENT" as const, attempt: 1, channel: "whatsapp" as const, mode: "freeform" as const, sentAt: 1, latencyMs: 1, content: {} };
    await s.insertAlert(base);
    await s.insertAlert({ ...base, caseId: "k" });
    expect("p_case" in seen[0]).toBe(false);
    expect(seen[1].p_case).toBe("k");
  });
});
