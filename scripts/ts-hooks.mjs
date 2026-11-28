// Lets plain Node (>= 26, native type stripping) run repo TypeScript scripts that import
// lib/ modules the way Next.js and Vitest do: extensionless relative specifiers and JSON
// imports without import attributes. No dependency. Usage:
//   node --import ./scripts/ts-hooks.mjs scripts/ingest-registry.ts ...
/* global URL */
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative && context.parentURL?.startsWith("file:") && !/\.[cm]?[jt]s$|\.json$/.test(specifier)) {
      for (const ext of [".ts", ".tsx", "/index.ts"]) {
        const url = new URL(specifier + ext, context.parentURL);
        if (existsSync(fileURLToPath(url))) return nextResolve(url.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".json")) {
      const json = readFileSync(fileURLToPath(url), "utf8");
      JSON.parse(json); // fail loudly on invalid JSON
      return { format: "module", source: `export default ${json};`, shortCircuit: true };
    }
    // Repo TypeScript is ESM (package.json has no "type"), so say so instead of letting Node re-parse.
    if (url.startsWith("file:") && /\.m?ts$/.test(url)) return nextLoad(url, { ...context, format: "module-typescript" });
    return nextLoad(url, context);
  },
});
