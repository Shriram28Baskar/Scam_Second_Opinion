// Unit test configuration (`npm test`). Database and integration suites need
// a running local stack or server, so they have their own configs and scripts.
import { defaultExclude, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: [...defaultExclude, "tests/db/**", "tests/integration/**"],
  },
});
