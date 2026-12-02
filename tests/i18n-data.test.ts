import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DICTIONARIES, LANGUAGES } from "../lib/i18n";
import { TACTIC_CODES } from "../lib/pipeline/prompts";
import { buildManifest } from "../scripts/build-manifest.mjs";

const en = DICTIONARIES.en;
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("i18n completeness (§12.4)", () => {
  it.each(LANGUAGES)("%s has exactly the English keys and the same placeholders", (lang) => {
    const d = DICTIONARIES[lang];
    expect(Object.keys(d).sort()).toEqual(Object.keys(en).sort());
    for (const k of Object.keys(en)) expect(placeholders(d[k])).toEqual(placeholders(en[k]));
  });

  it("every tactic code and every evidence code emitted by checks has text", () => {
    for (const c of TACTIC_CODES) if (c !== "NONE") expect(en[`tactic.${c}`]).toBeTruthy();
    const emitted = new Set<string>();
    for (const file of ["rules", "lookalike", "registry", "network"]) {
      const src = readFileSync(new URL(`../lib/pipeline/checks/${file}.ts`, import.meta.url), "utf8");
      for (const m of src.matchAll(/code: "([A-Z_]+)",\s*checkId:/g)) emitted.add(m[1]);
    }
    expect(emitted.size).toBeGreaterThan(10);
    for (const code of emitted) expect(en[`evidence.${code}`], code).toBeTruthy();
  });

  it("chat button labels fit WhatsApp's 20-character reply-button title limit in every language", () => {
    for (const lang of LANGUAGES) {
      for (const [k, v] of Object.entries(DICTIONARIES[lang])) {
        // Count code points and UTF-16 units; both must fit (Meta does not say which it counts).
        if (k.startsWith("btn.")) expect(Math.max([...v].length, v.length), `${lang}:${k} = ${v}`).toBeLessThanOrEqual(20);
      }
    }
  });

  it("user-visible source names and web UI copy never say 'safe' (spec §6.5)", () => {
    const sources = JSON.parse(readFileSync(new URL("../data/registries/sources.json", import.meta.url), "utf8")).sources as Record<string, { name: string }>;
    for (const [id, s] of Object.entries(sources)) expect(s.name.replace(/Safe Browsing/g, ""), id).not.toMatch(/\bsafe\b/i);
    for (const f of ["../app/Checker.tsx", "../app/page.tsx", "../app/layout.tsx", "../app/icons.tsx"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8").replace(/Safe Browsing/g, "");
      expect(src, f).not.toMatch(/\bsafe\b/i);
    }
  });

  it("never uses the word 'safe' (except the product name Google Safe Browsing)", () => {
    for (const lang of LANGUAGES) {
      for (const [k, v] of Object.entries(DICTIONARIES[lang])) {
        if (k === "_review") continue;
        expect(v.replace(/Safe Browsing/g, ""), `${lang}:${k}`).not.toMatch(/\bsafe\b/i);
      }
    }
  });
});

describe("data integrity", () => {
  it("data/manifest.json matches the current curated and keyword files (run `npm run manifest`)", () => {
    const current = JSON.parse(readFileSync(new URL("../data/manifest.json", import.meta.url), "utf8"));
    expect(current.files).toEqual(buildManifest().files);
  });

  it("every curated row has a source_url; nothing claims verification without verified_at", () => {
    for (const f of ["brand_domains", "url_shorteners"]) {
      const rows = JSON.parse(readFileSync(new URL(`../data/registries/${f}.json`, import.meta.url), "utf8")).rows as { source_url: string | null }[];
      for (const r of rows) expect(r.source_url).toMatch(/^https:\/\//);
    }
    const sources = JSON.parse(readFileSync(new URL("../data/registries/sources.json", import.meta.url), "utf8")).sources as Record<string, { verification_status: string; verified_by: string | null; verified_at: string | null; max_age_days: number }>;
    for (const [id, s] of Object.entries(sources)) {
      expect(typeof s.max_age_days, id).toBe("number");
      if (s.verification_status === "verified") {
        expect(s.verified_by, id).toBeTruthy();
        expect(s.verified_at, id).toBeTruthy();
      }
    }
  });
});
