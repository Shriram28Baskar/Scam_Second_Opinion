# ADR 0003: Guardian loop and golden hour (spec §7, M5)

> **Status note (2026-12-15, added later; the decision text below is unchanged):** the guardian loop is built as decided here and deployed; the WhatsApp alert template `scam_alert_v2` (`en`) is approved and live. A formal "Accepted"
> from the owner is not recorded, so the status line stays as written. Current state: [STATUS.md](../STATUS.md).

- Status: Proposed (awaiting owner review)
- Date: 2026-11-29
- Scope: onboarding, alert policy, alert dispatch and tracking, re-alerts, "I already paid"

## Decisions

1. **Invite by link and code, not by contact card.** Spec §7.1 step 3 has the elder share a contact,
   after which the bot messages the guardian. A Telegram bot cannot message a user who hasn't started
   it, and on WhatsApp a cold message would need a second approved template. So the elder gets a
   single-use code (8 characters, 24 h, stored only as HMAC) and two links (`wa.me/<number>?text=JOIN
   <code>`, `t.me/<bot>?start=g_<code>`) to forward. The guardian's own first message also opens their
   24-hour window. The elder does at most 3 steps: add guardian, then (after the guardian taps Accept)
   pick the policy, then optionally share their number.
2. **Every store operation is a SQL function** (`0004_guardian.sql`, security invoker, executable by
   `service_role` only). `RpcGuardianStore` calls them through supabase-js `.rpc`; the PGlite DB tests
   call the same functions through a PostgREST-like shim, and one contract suite runs against both
   that and `MemoryGuardianStore`. Atomic rules (single-use invites, one re-alert claim per
   incident under a per-incident advisory lock, alert authorization including active membership) live in SQL.
3. **Policy is a pure function** (`lib/guardian/policy.ts`). Nothing goes out without `consent_at`,
   except the elder's own [Tell <guardian>] tap. The emergency override only changes ASK_ME_FIRST,
   because the other policies already alert on an emergency. "I already paid" pages every guardian
   URGENT under every policy while consent stands.
4. **Alerts never hold the elder's reply.** The core defers them; the webhook starts them as soon as
   the core returns, alongside sending the reply. An emergency alert leaves from the same
   `finish()` that answers first, with no question (§13 beat 4). If no guardian could be reached,
   the elder is told to call them.
5. **Alert content = the elder's Report**, so §6.3a.11 holds in one place: Proof = DIRECT HARD only;
   Couldn't check (every incomplete check) and Conflicting signals are omitted when empty; no
   benign_explanation, scores or raw text (unless `share_raw_content`, then redacted and clipped). The
   rendered content is stored per alert (`alerts.content`), so re-alerts and [See details] need no
   original message.
6. **WhatsApp window.** Free-form inside 24 h minus a 10-minute margin, otherwise the approved template;
   error 131047 on a free-form send retries once as the template. Template quick-reply taps are mapped
   through `context.id` (the template message id), and the label text is matched in en/hi/ta.
7. **"Call Amma" is text, not a button.** Template phone buttons are fixed when the template is created
   (docs/guardian-templates.md), and Telegram inline buttons accept only http(s)/tg:// URLs. The
   number is shared only by the elder's tap, from the webhook's wa_id or typed by them; it is never
   guessed.
8. **Re-alerts:** one extra round per URGENT incident after `GUARDIAN_REALERT_MINUTES` (10), to the
   guardians already alerted (marked as a reminder) plus the next guardian. Run by
   `POST /api/guardian/tick` (bearer secret) and opportunistically from the webhooks (at most once a
   minute per instance). Choosing a scheduler for production is an owner decision.
9. **Delivery tracking:** `sent_at` when the provider accepts; `delivered_at` from WhatsApp status
   webhooks (`read` implies delivered); `acted_at` on [I'll handle it] (incident-wide);
   `latency_ms` = sent − webhook received. Telegram has no delivery receipts, so `delivered_at`
   stays null there; we don't invent one.

## Consequences

- Without Supabase, the guardian store is per-instance memory. That's fine for a single dev server,
  but not durable on serverless. Production needs migration 0004 applied (owner approval).
- Golden-hour answers live in the chat session (server-side, 24 h expiry, deleted by "delete my data").
  PIN/OTP/password-like answers are dropped before storage.
- Callback verification (§7.4, P1) is not built yet.
