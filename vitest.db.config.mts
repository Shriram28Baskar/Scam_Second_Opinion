// Database test configuration (`npm run test:db`). Runs the spec §8.1 database
// tests against in-process Postgres 17 (PGlite) with every migration applied; no
// Docker or hosted database. Two-session concurrency tests are out of scope here.
import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/db/**/*.test.ts"],
    exclude: defaultExclude,
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
