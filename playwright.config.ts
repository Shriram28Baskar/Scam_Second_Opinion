// Browser tests (`npm run test:e2e`): automated WCAG 2.2 AA checks (axe) on the production build.
// Needs `npm run build` first and Chromium (`npx playwright install chromium`).
//
// The server runs with every external integration blanked out, so the checks never call Gemini,
// Safe Browsing, Supabase or Sarvam: verdicts come from the deterministic rules only. Variables set
// here take precedence over .env.local (Next.js never overrides an existing process.env value).
import { defineConfig, devices } from "@playwright/test";

const PORT = 3117;
const OFF = ["GEMINI_API_KEY", "SAFE_BROWSING_API_KEY", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SARVAM_API_KEY", "GEMINI_EMBED_MODEL", "USER_ID_HMAC_KEY"];

export default defineConfig({
  testDir: "tests/e2e",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, ...devices["Desktop Chrome"] },
  webServer: {
    command: `npx next start -p ${PORT} -H 127.0.0.1`,
    url: `http://127.0.0.1:${PORT}/api/status`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: Object.fromEntries(OFF.map((k) => [k, ""])),
  },
});
