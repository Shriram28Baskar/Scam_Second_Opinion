// Automated WCAG 2.2 AA checks (axe-core) on the real pages, in light and dark, in en/hi/ta, and in
// each state a user reaches without a model: the empty form, a SCAM verdict with "Tell me more" open,
// and the emergency banner. axe finds only part of WCAG; a screen-reader pass is still needed.
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
// Synthetic messages that the deterministic rules alone decide (no links, so no network lookups).
const OTP = "Dear customer, share the OTP sent to your phone to keep your SBI account active.";
const REMOTE = "Install AnyDesk so our bank team can fix your account today.";

async function expectNoViolations(page: Page, label: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const summary = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(" | ")}`);
  expect(summary, label).toEqual([]);
}

async function check(page: Page, text: string, language: "en" | "hi" | "ta") {
  await page.getByRole("textbox").first().fill(text);
  await page.locator("select").selectOption(language);
  await page.getByRole("button", { name: "Check it", exact: true }).click();
  await expect(page.locator("article.verdict")).toBeVisible({ timeout: 15_000 });
}

test("the test server has no integrations (verdicts come from rules only)", async ({ request }) => {
  const s = (await (await request.get("/api/status")).json()) as Record<string, boolean>;
  expect({ llm: s.llm, safeBrowsing: s.safeBrowsing, registries: s.registries, stt: s.stt }).toEqual({ llm: false, safeBrowsing: false, registries: false, stt: false });
});

test("canary: the harness reports a real violation (an image with no alt text)", async ({ page }) => {
  // A static document: injecting into the app's React-owned DOM races hydration.
  await page.setContent('<!doctype html><html lang="en"><head><title>canary</title></head><body><main><h1>Canary</h1><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></main></body></html>');
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  expect(violations.map((v) => v.id)).toContain("image-alt");
});

for (const scheme of ["light", "dark"] as const) {
  test.describe(`${scheme} mode`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
    });

    test("home page, empty form", async ({ page }) => {
      await page.goto("/");
      await expectNoViolations(page, `home ${scheme}`);
    });

    for (const language of ["en", "hi", "ta"] as const) {
      test(`SCAM verdict with "Tell me more" open (${language})`, async ({ page }) => {
        await page.goto("/");
        await check(page, OTP, language);
        await expect(page.locator("article.verdict")).toHaveAttribute("lang", language);
        await page.locator("details.more > summary").click();
        await expectNoViolations(page, `verdict ${language} ${scheme}`);
      });
    }

    test("privacy page, and the home page links to it", async ({ page }) => {
      await page.goto("/");
      await page.getByRole("link", { name: "Privacy: what happens to your message" }).click();
      await expect(page).toHaveURL(/\/privacy$/);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("What happens to your message");
      for (const id of ["trace", "family", "retention", "rights", "contact"]) await expect(page.locator(`#${id}`)).toBeVisible();
      await expectNoViolations(page, `privacy ${scheme}`);
    });

    test("emergency banner", async ({ page }) => {
      await page.goto("/");
      await check(page, REMOTE, "en");
      await expect(page.locator(".emergency")).toBeVisible();
      await expect(page.locator(".emergency")).not.toContainText(/video call/i);
      await expectNoViolations(page, `emergency ${scheme}`);
    });
  });
}
