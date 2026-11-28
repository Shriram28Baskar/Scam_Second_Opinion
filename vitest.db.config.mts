// Database test configuration (`npm run test:db`). Runs against the local
// Supabase stack. Files run one at a time because tests share one database.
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
