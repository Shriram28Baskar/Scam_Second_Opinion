# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Primary for the website (confirmed): hackathon judges and Indian families together.** On demo day a judge must understand the product and see it work on one page; the same page must still serve a real parent, or their adult child, pasting a suspicious message.
- **The product's protected user (spec §3):** an elder ("Amma", "Papa") who forwards things to check. Low tech confidence, may prefer voice; Hindi, Tamil, English and code-mixed Hinglish/Tanglish.
- **Guardian:** a trusted family member who gets alerted with context, in the way the elder agreed to.

## Product Purpose

Scam Second Opinion is a WhatsApp-first scam checker for Indian families. A parent forwards a suspicious message, screenshot, link or voice note and gets a plain verdict in their own language within seconds, backed by evidence the bot can show (SEBI register, RBI alert list, domain age, Safe Browsing, sideloaded APKs, known scam tactics). High risk or uncertainty alerts a guardian; money already gone starts a golden-hour flow (call 1930, a ready complaint, guardians paged).

Success on the website: a judge can repeat the one-sentence demo ("Mom forwarded a fake SEBI stock group in Tamil, the bot proved the registration number was fake, and her daughter got an alert 5 seconds later"), and a family member gets a trustworthy verdict for a pasted message.

## Positioning

Evidence first, never a bare AI score: "this is a scam" only when a hard, checkable fact proves it; the AI can raise the alarm but never talk the evidence down; every gap is named ("couldn't check"), so the bot never answers "no warning signs" it can't stand behind. Plus the family loop (consented guardian alerts) and India-specific registries, which general scam chatbots lack.

## Operating Context

- Channels: WhatsApp (primary), Telegram mirror, and this web paste-checker (`/`, POST `/api/check`, screenshot upload with a one-question confirm step).
- Replies in en / hi / ta; the web page lets the user choose the reply language.
- Demo day: shown live to judges, likely on a laptop or projector, and on phones.

## Capabilities and Constraints

- Verdicts: SCAM, LIKELY_SCAM, CANT_VERIFY, NO_SIGNS_FOUND, plus an emergency banner (e.g. digital arrest). "Tell me more" lists proof, warning signs, what couldn't be checked, conflicting signals, and every check run with its source.
- Screenshot input (PNG/JPEG/WebP ≤ 4 MB) reads text with a vision model and asks the user to confirm values it read before they count.
- Helpline 1930 and cybercrime.gov.in are real and may be named.
- Not built yet: callback verification (§7.4). The WhatsApp bot is not yet on a public number: the page must not promise a number to message.

## Brand Commitments

- Name: **Scam Second Opinion**.
- Tone (spec P10): never "you were foolish"; "these scams fool doctors and judges too". Plain words, one action.
- Independent tool: "Not affiliated with SEBI, RBI, police or Meta" stays on the page.

## Evidence on Hand

- Real: the working checker and its four sample messages (synthetic), the check list and sources, the guardian and golden-hour flows (implemented, not yet tested on real phones).
- **Do not show:** the problem statistics in the spec (I4C losses, 1930 call counts, recovery rates, survey figures) until verified against primary sources (owner decision, 2026-12-02). No testimonials, user counts, partner logos or accuracy figures exist; none may be invented.

## Product Principles

1. Evidence before opinion: show the source behind every claim.
2. Honest about gaps: what we couldn't check is part of the answer.
3. One clear next action, especially when money is at risk (1930 first).
4. The elder stays in control of who is told and when.
5. Speak the user's language, literally (en/hi/ta).

## Accessibility & Inclusion

WCAG 2.2 AA. Older, low-vision and low-tech users: large readable text, high contrast, big targets, no reliance on colour alone for verdicts, Devanagari and Tamil scripts rendered well, works on low-end Android phones.
