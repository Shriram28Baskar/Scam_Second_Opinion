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
      const notExact = entries.filter(
        ([, version]) => typeof version !== "string" || !EXACT_SEMVER.test(version),
      );
      expect(notExact).toEqual([]);
    },
  );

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
