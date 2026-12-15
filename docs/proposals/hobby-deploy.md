# Proposal: free-tier deploy settings (Vercel Hobby, Supabase free): for owner review

Status: **APPROVED by the owner 2026-12-15**: §1 external pinger (no `vercel.json`, no Vercel schedule); §2 as
proposed (Mumbai `bom1`, Node 26.x, secrets in Production only, Deployment Protection on Preview; the owner sets
`PRIVACY_CONTACT` in Vercel before deploying); §3 sign-ups off. Applied so far: `supabase/config.jsonc`
`enable_signup: false` (local CLI), and the hosted project's "Allow new users to sign up" turned off by the owner in
the dashboard (2026-12-15). §2 **applied 2026-12-15** at the first production deploy (`bom1`, Node 26.x, 34 Production-only env vars incl.
`PRIVACY_CONTACT`, Standard Protection; 35 once `WHATSAPP_ALERT_TEMPLATE` was added after Meta's approval) and §1 is live (cron-job.org, every 2 minutes); see the plan log, 2026-12-15.

Original proposal follows.
Drafted 2026-12-15 overnight, from your note of 2026-12-14 (free tiers only; no per-minute cron on Hobby; webhooks
tick opportunistically, and a free external pinger calls `POST /api/guardian/tick`). Each change below is
production config, so it waits for your go-ahead.

## 1. Re-alerts and retention: who calls `POST /api/guardian/tick`

The route (`app/api/guardian/tick/route.ts` → `lib/server/guardianTick.ts`) accepts only
`POST` with `Authorization: Bearer <GUARDIAN_TICK_SECRET>`, compared in constant time. It runs due re-alerts (§7.2,
10 minutes after an unacted emergency) and the retention purge (§11, at most once an hour). It answers:

| Status | Meaning |
|---|---|
| 200 `{"ok":true,"realerts":n,"retention":"ran\|skipped"}` | Done |
| 401 | Wrong or missing bearer |
| 500 | The guardian loop failed (retention still ran; see the `retention` field) |
| 503 | `GUARDIAN_TICK_SECRET` unset, or neither the guardian service nor retention is configured |

**Recommended on Hobby: an external pinger, every 1–5 minutes.** Any free HTTP scheduler that can send a POST with a
custom header works. Configure it with:

```
Method:  POST
URL:     https://<your-production-domain>/api/guardian/tick
Header:  Authorization: Bearer <GUARDIAN_TICK_SECRET>   (paste into the pinger's secret/header field, never into a URL)
Body:    none
Alert:   on any status other than 200
```

Before you choose a pinger, check that it stores headers as secrets and sends no query-string credentials, and keep
its run log private (the URL is not secret, but the header is). Rotating the secret means a new value in Vercel env
**and** in the pinger at the same time (README runbook).

Without a pinger, a re-alert waits for the next incoming WhatsApp/Telegram message (the webhooks tick at most once
a minute per instance), and retention runs only when something ticks.

**Option B: Vercel Schedules (not recommended yet).** I could not confirm Hobby's minimum schedule interval from the
docs tonight. Cron Jobs on Hobby have historically been limited to once a day, which is too slow for a 10-minute
re-alert. A daily schedule would still be a useful **retention safety net**. It would need a small code change
first: Vercel's scheduler calls with its own secret (`CRON_SECRET`) and, by default, `GET`, so the route would need
a second, separately tested entry point. Proposed `vercel.json` if you want that later (not created):

```diff
+{
+  "$schema": "https://openapi.vercel.sh/vercel.json",
+  "schedules": {
+    "retention-daily": {
+      "schedule": "30 21 * * *",
+      "timezone": "UTC",
+      "path": "/api/guardian/tick",
+      "requestMethod": "POST"
+    }
+  }
+}
```

(03:00 IST. Check the current Hobby limits on Vercel's Schedules pricing page before adding it.)

## 2. Vercel project settings (dashboard, no file needed)

| Setting | Proposed value | Why |
|---|---|---|
| Function region | Mumbai (`bom1`) | Same region as the Supabase project (ap-south-1); every check makes several DB round trips |
| Node.js version | 26.x | `package.json` engines `>=26.13.1 <27` |
| Environment variables | Production only for secrets; Preview gets none of the WhatsApp/Telegram tokens | A preview build must never answer real webhooks |
| `PRIVACY_CONTACT` | Your grievance email | `/privacy` shows it; unset, it says one will be added before launch. Read when the page is built, so redeploy after setting it |
| Deployment Protection | On for Preview | Previews have no reason to be public |

## 3. `supabase/config.jsonc` (drives the local CLI only)

The app never uses Supabase Auth: every query runs server-side with the secret key, and `anon`/`authenticated`
have no table grants (verified on the hosted project 2026-12-14). Turning sign-ups off removes an unused way in.

```diff
   "auth": {
     "enabled": true,
-    "site_url": "http://127.0.0.1:3000",
+    "site_url": "http://127.0.0.1:3000",   // local only; the hosted value is set in the dashboard
     ...
-    "enable_signup": true,
+    // The app does not use Supabase Auth (service-role only; anon/authenticated have no grants).
+    "enable_signup": false,
```

The same setting on the hosted project (Dashboard → Authentication → Sign In / Providers → "Allow new users to sign
up" off) is a hosted change: say the word and I'll do it via the dashboard steps or `supabase config push`. It is
not done.

## 4. Free-tier limits that affect the demo

- **Gemini free tier**: daily request quota (the eval hit it at 190/392). Free-tier inputs may be used by Google to
  improve its products, which is why `/privacy` and the README say "test messages only". Paid tier before real traffic (B4).
- **Supabase free**: projects pause after a period of inactivity; a paused project makes every registry check
  ERROR (verdict can only go up, never a false "no signs"). The pinger's ticks read the database, which should count as activity (not verified against Supabase's rule).
- **Vercel Hobby**: non-commercial use only under Vercel's terms. A public launch with real users needs Pro.
