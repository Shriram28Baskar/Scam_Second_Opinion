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
