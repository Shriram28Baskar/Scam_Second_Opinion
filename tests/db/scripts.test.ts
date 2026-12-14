// 0006_scripts.sql on PGlite with pgvector (@electric-sql/pglite/vector): the §8 scam_scripts table with
// the §8.1 section-4 provenance columns, the HNSW cosine index and the match_scripts RPC (§6.3).
import { describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { asRole, freshDb } from "./pg";

const DIMS = 768;
/** A unit vector at cosine `c` from e0 (in the e0/e1 plane), as pgvector text. */
function vec(c: number): string {
  const v = new Array(DIMS).fill(0);
  v[0] = c;
  v[1] = Math.sqrt(1 - c * c);
  return `[${v.join(",")}]`;
}

async function insert(db: PGlite, over: Record<string, unknown> = {}) {
  const r = {
    script_id: "kyc_block-en-001",
    scam_type: "kyc_block",
    lang: "en",
    text: "Your account will be blocked, update KYC",
    tactics: ["KYC_BLOCK_THREAT"],
    source_url: "https://www.rbi.org.in/a",
    source_tier: "SYNTHETIC",
    source_group: "rbi_kyc",
    paraphrased: true,
    source_retrieved_at: "2026-12-11",
    licence: "project-authored",
    library_version: "scripts-0000000000000001",
    embedding: vec(1),
    embedding_model: "gemini-embedding-2",
    ...over,
  };
  const cols = Object.keys(r);
  await db.query(
    `insert into scam_scripts (${cols.join(",")}) values (${cols.map((c, i) => (c === "embedding" ? `$${i + 1}::extensions.vector` : `$${i + 1}`)).join(",")})`,
    Object.values(r),
  );
}

describe("0006_scripts.sql", () => {
  it("creates scam_scripts with the provenance columns NOT NULL (§8.1 section 4)", async () => {
    const db = await freshDb();
    await insert(db);
    for (const col of ["source_url", "source_tier", "source_group", "paraphrased", "source_retrieved_at", "library_version", "embedding", "embedding_model", "script_id"]) {
      await expect(insert(db, { script_id: `kyc_block-en-1${col.length}`, text: `t ${col}`, [col]: null })).rejects.toThrow();
    }
  });

  it("rejects an unknown tier and a SYNTHETIC row without a licence (scam_scripts_synthetic_licence)", async () => {
    const db = await freshDb();
    await expect(insert(db, { source_tier: "MODEL" })).rejects.toThrow();
    await expect(insert(db, { licence: null })).rejects.toThrow(/scam_scripts_synthetic_licence/);
    await insert(db, { source_tier: "PRIMARY_OFFICIAL", licence: null });
  });

  it("rejects a vector of the wrong dimension and duplicate script ids", async () => {
    const db = await freshDb();
    await expect(insert(db, { embedding: "[1,0,0]" })).rejects.toThrow();
    await insert(db);
    await expect(insert(db)).rejects.toThrow();
  });

  it("match_scripts returns the top k by cosine similarity, highest first, with provenance for the caller's checks", async () => {
    const db = await freshDb();
    const sims = [0.99, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4];
    for (const [i, c] of sims.entries()) await insert(db, { script_id: `kyc_block-en-00${i}`, text: `script ${i}`, embedding: vec(c) });
    const r = await db.query<{ id: string; similarity: number; source_tier: string; library_version: string; embedding_model: string; scam_type: string }>(
      "select * from match_scripts($1::extensions.vector, 5)",
      [vec(1)],
    );
    expect(r.rows.map((x) => x.id)).toEqual(["kyc_block-en-000", "kyc_block-en-001", "kyc_block-en-002", "kyc_block-en-003", "kyc_block-en-004"]);
    r.rows.forEach((x, i) => expect(x.similarity).toBeCloseTo(sims[i], 4));
    expect(r.rows[0]).toMatchObject({ source_tier: "SYNTHETIC", library_version: "scripts-0000000000000001", embedding_model: "gemini-embedding-2", scam_type: "kyc_block" });
  });

  it("match_scripts caps k at 50 and rejects k < 1", async () => {
    const db = await freshDb();
    await insert(db);
    await expect(db.query("select * from match_scripts($1::extensions.vector, 0)", [vec(1)])).rejects.toThrow();
    expect((await db.query("select * from match_scripts($1::extensions.vector, 1000)", [vec(1)])).rows).toHaveLength(1);
  });

  it("least privilege: anon/authenticated can neither read the table nor call the RPC; service_role can call it", async () => {
    const db = await freshDb();
    await insert(db);
    for (const role of ["anon", "authenticated"]) {
      await expect(asRole(db, role, () => db.query("select * from scam_scripts"))).rejects.toThrow(/permission denied/);
      await expect(asRole(db, role, () => db.query("select * from match_scripts($1::extensions.vector, 5)", [vec(1)]))).rejects.toThrow(/permission denied/);
      // The function grant itself, not only the table behind it (security invoker would also stop them).
      const can = await db.query<{ ok: boolean }>(`select has_function_privilege('${role}', 'match_scripts(extensions.vector, int)', 'execute') as ok`);
      expect(can.rows[0].ok, role).toBe(false);
    }
    const rows = await asRole(db, "service_role", () => db.query("select * from match_scripts($1::extensions.vector, 5)", [vec(1)]));
    expect(rows.rows).toHaveLength(1);
  });

  it("has an HNSW cosine index on the embedding", async () => {
    const db = await freshDb();
    const r = await db.query<{ indexdef: string }>("select indexdef from pg_indexes where tablename = 'scam_scripts'");
    expect(r.rows.map((x) => x.indexdef).join("\n")).toMatch(/USING hnsw \(embedding extensions\.vector_cosine_ops\)/);
  });
});
