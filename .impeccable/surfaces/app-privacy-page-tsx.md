---
version: 1
slug: "app-privacy-page-tsx"
primary_target: "app/privacy/page.tsx"
related_targets: ["app/globals.css","app/page.tsx"]
---

# Surface: /privacy, plain-language privacy notice (spec §11, DPDP Act 2023 aligned)

Mode: Read. Audience: an elder or their adult child deciding whether to forward a private message; judges checking the privacy story. Job: answer "what happens to my message, who sees it, how long is it kept, how do I stop it" in under a minute. Proof: only facts true in code (store:false, redaction before the model, 30-day retention, consented alerts, delete my data). Constraints: WCAG 2.2 AA; single column, mobile first; en copy (hi/ta later with native review); contact email from the owner, placeholder until given.

## Direction contract

THESIS: Privacy as a trace, not a legal wall: one forwarded message is followed down the board, stop by stop, to its deletion. It refuses the grey terms-of-service column and the cookie-banner tone.

OWN-WORLD: The home page's yellow enamel board and black frame own the masthead and stop plates; the reading column is a white enamel panel with Anek Text at a 65ch measure. Stops are numbered black plates on a vertical painted keyline; provider names set as bold labels; red only for "call 1930" (the home page's call plate). The delete command stays a black-on-tint key chip: DESIGN.md reserves red for danger and the primary action, and deleting your data is neither (amended after finish review, 2026-12-14).

STORY: The reader sees the two-line promise, follows their message through checking, outside services and storage to automatic deletion, then finds family alerts, retention, their commands and the contact.

FIRST VIEWPORT: Black-framed yellow masthead: back link to the checker, title "What happens to your message", the two-line notice plate in white. Below, the first trace stop begins in the white column; an inline contents list jumps to the anchored sections.

FORM: Follow your message (candidate 2 of 7 on my ordered list; owner-chosen over the dealt lead, with the notice plate on top and anchored sections); seed:4d2e2919f810ccd0. Signature interaction: none beyond native anchor jumps; no motion.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
