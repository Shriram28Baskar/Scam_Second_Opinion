// D11: package.json manifest invariants. This is a configuration guard, not an
// application unit test. It reads the manifest with Node built-ins only.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type DevEngine = { name?: unknown; version?: unknown; onFail?: unknown };

function readManifest(): Record<string, unknown> {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("package.json must contain a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

const EXACT_SEMVER = /^\d+\.\d+\.\d+$/;

// Named exceptions: packages whose maintained build ships only as a versioned tarball. The URL must carry
// one exact x.y.z in both the directory and the file name, on the allowlisted https host, and the lockfile
// must resolve that same URL with a sha512 integrity hash (checked below). Nothing floats.
const PINNED_TARBALLS: Record<string, RegExp> = {
  // SheetJS: the npm registry is stuck at 0.18.5; cdn.sheetjs.com is the authoritative source.
  xlsx: /^https:\/\/cdn\.sheetjs\.com\/xlsx-(\d+\.\d+\.\d+)\/xlsx-\1\.tgz$/,
};

export function isExactPin(name: string, version: unknown): boolean {
  if (typeof version !== "string") return false;
  return EXACT_SEMVER.test(version) || (PINNED_TARBALLS[name]?.test(version) ?? false);
}

function readLock(): { packages: Record<string, { resolved?: string; integrity?: string; version?: string }> } {
  return JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
}

const manifest = readManifest();
const devEngines = asRecord(manifest.devEngines, "devEngines");
const runtime = asRecord(devEngines.runtime, "devEngines.runtime") as DevEngine;
const packageManager = asRecord(
  devEngines.packageManager,
  "devEngines.packageManager",
) as DevEngine;

describe("package.json manifest invariants (D11)", () => {
  it.each(["dependencies", "devDependencies"])(
    "pins every %s entry to an exact x.y.z version",
    (field) => {
      const deps = asRecord(manifest[field], field);
      const entries = Object.entries(deps);
      expect(entries.length).toBeGreaterThan(0);
      const notExact = entries.filter(([name, version]) => !isExactPin(name, version));
      expect(notExact).toEqual([]);
    },
  );

  it("a tarball pin is narrow: exact version, allowlisted host, same version twice", () => {
    expect(isExactPin("xlsx", "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz")).toBe(true);
    for (const bad of [
      "https://cdn.sheetjs.com/xlsx-latest/xlsx-latest.tgz",
      "http://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz",
      "https://evil.example/xlsx-0.20.3/xlsx-0.20.3.tgz",
      "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.4.tgz",
      "^0.20.3",
    ]) expect(isExactPin("xlsx", bad), bad).toBe(false);
    expect(isExactPin("other", "https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz")).toBe(false);
  });

  it("every tarball pin is resolved in package-lock.json to the same URL with a sha512 integrity hash", () => {
    const lock = readLock();
    for (const field of ["dependencies", "devDependencies"]) {
      for (const [name, version] of Object.entries(asRecord(manifest[field], field))) {
        if (typeof version !== "string" || EXACT_SEMVER.test(version)) continue;
        const entry = lock.packages[`node_modules/${name}`];
        expect(entry?.resolved, name).toBe(version);
        expect(entry?.integrity ?? "", name).toMatch(/^sha512-[A-Za-z0-9+/=]{80,}$/);
        expect(version).toContain(`-${entry?.version}.tgz`);
      }
    }
  });

  it("keeps engines.node equal to devEngines.runtime.version", () => {
    const engines = asRecord(manifest.engines, "engines");
    expect(typeof engines.node).toBe("string");
    expect(engines.node).toBe(runtime.version);
  });

  it('sets onFail: "error" on both devEngines entries', () => {
    expect(runtime.onFail).toBe("error");
    expect(packageManager.onFail).toBe("error");
  });

  it("runs on Node.js major version 26", () => {
    const major = Number(process.versions.node.split(".")[0]);
    expect(major).toBe(26);
  });
});
