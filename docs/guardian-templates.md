# WhatsApp template for guardian alerts

> **Status (2026-12-15): `scam_alert_v2` in English is APPROVED by Meta (UTILITY) and live in Production**
> (`WHATSAPP_ALERT_TEMPLATE=scam_alert_v2`, `WHATSAPP_ALERT_TEMPLATE_LANGS=en:en`). Guardians outside the 24-hour
> window get the English template, whatever their language. The **Hindi and Tamil** bodies below are drafted, not yet
> submitted (they need a native speaker's review first); once Meta approves them, set
> `WHATSAPP_ALERT_TEMPLATE_LANGS=en:en,hi:hi,ta:ta`. Not yet tested live: an actual outside-window send. Meta's
> quality rating was still "pending" at approval. Evidence: [progress log](IMPLEMENTATION_PLAN.md), 2026-12-15.

**Why it's needed.** WhatsApp only allows free-form messages within 24 hours of the user's last message
(the "customer service window"); after that, only an approved template can be sent. A guardian who
hasn't written to the bot in the last 24 hours can only be alerted with this template. If it isn't
approved, the code still works (free-form inside the window, Telegram always), but such a guardian
cannot be reached on WhatsApp, and the elder is told to call them directly.

Sources (Meta docs, read 2026-11-29):
- `messages/send-messages` ("Customer service windows"), `support/error-codes` (131047)
- `templates/overview`, `templates/utility-templates/utility-templates`, `templates/components`
- `templates/template-categorization` (utility rules)
- `webhooks/reference/messages/button` (quick-reply taps)

## What to submit

Submit it in WhatsApp Manager (or via the Business Management API) **in each language you need**,
all under the same name. The code sends `language.code` from `WHATSAPP_ALERT_TEMPLATE_LANGS`
(default `en:en,hi:hi,ta:ta`; Production uses `en:en` until hi/ta are approved), so the codes must match what you submit.

- **Name:** `scam_alert_v2` (set `WHATSAPP_ALERT_TEMPLATE=scam_alert_v2`; it replaced the unsubmitted `v1` draft on 2026-12-14). The name is free: what must match is the five positional parameters and the two quick-reply buttons below
- **Category:** UTILITY. It is an account alert the user (the elder) asked for, with no promotion.
  Per Meta's categorisation rules, any promotional wording makes it MARKETING, so don't add any.
- **Parameter format:** positional (`{{1}}` … `{{5}}`), filled by `lib/guardian/alert.ts` `templateParams`:
  1. elder's name (or "your family member")
  2. verdict (e.g. "SCAM", "Very likely a scam", "Money already sent")
  3. the main reason (first proof line, else first warning sign)
  4. time, e.g. `14:02 IST`
  5. the elder's callback number, or "not shared"
- **Body (en):**

  ```
  Scam Second Opinion alert for {{1}}.
  Verdict: {{2}}
  Main reason: {{3}}
  Checked at {{4}}.
  {{1}}'s phone: {{5}}
  Tap a button below to see the details or to tell the family you are handling it.
  ```

- **Body (hi):** (machine-drafted; please have it reviewed)

  ```
  {{1}} के लिए स्कैम सेकंड ओपिनियन अलर्ट।
  नतीजा: {{2}}
  मुख्य कारण: {{3}}
  जांच का समय: {{4}}।
  {{1}} का फ़ोन: {{5}}
  विवरण देखने या परिवार को बताने के लिए कि आप संभाल रहे हैं, नीचे का बटन दबाएं।
  ```

- **Body (ta):** (machine-drafted; please have it reviewed)

  ```
  {{1}}க்கான Scam Second Opinion எச்சரிக்கை.
  முடிவு: {{2}}
  முக்கிய காரணம்: {{3}}
  சரிபார்த்த நேரம்: {{4}}.
  {{1}}இன் தொலைபேசி: {{5}}
  விவரங்களைப் பார்க்க அல்லது நீங்கள் கவனிப்பதாகக் குடும்பத்திற்குச் சொல்ல கீழே உள்ள பொத்தானை அழுத்தவும்.
  ```

- **Buttons:** two QUICK_REPLY buttons. **The labels must be exactly these**, because a tap arrives
  with `button.payload` = the label text, and the code matches it against `tpl.handle` / `tpl.details`
  in `lib/i18n/{en,hi,ta}.json`:

  | Language | Button 1 | Button 2 |
  |---|---|---|
  | en | `I'll handle it` | `See details` |
  | hi | `मैं संभालूंगा` | `विवरण देखें` |
  | ta | `நான் கவனிக்கிறேன்` | `விவரம் பார்` |

- **Sample values** (Meta asks for examples): `Amma`, `SCAM`,
  `Registration no. INH000012345 is not on our copy of SEBI's list`, `14:02 IST`, `+91 98765 00000`.

## Deviation from spec §7.2 (recorded)

§7.2 asks for a `PHONE_NUMBER` ("Call Amma") button. Meta's `templates/components` page documents a
phone-number button's number only as fixed when the template is created, with no send-time variable
(one phone-number button per template). Each elder has a different number, so the number is variable
`{{5}}` in the body instead. WhatsApp makes phone numbers in a message tappable. The free-form alert
(inside the window) does the same, as §7.2 already says for free-form messages.

## Not yet verified

- Whether body variables may contain line breaks. The code always flattens them to one line.
- Whether Meta accepts this exact text as UTILITY. Approval is Meta's decision; budget time for one
  resubmission.
- The test number's recipient limit: add both demo phones as allowed recipients.
