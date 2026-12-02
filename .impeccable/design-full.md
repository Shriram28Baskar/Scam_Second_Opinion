---
name: Scam Second Opinion
description: A painted warning board that letters a scam verdict in your script, signed with its evidence.
colors:
  board: "#f2b705"
  text: "#141414"
  text-soft: "#3b3000"
  sign: "#141414"
  shade: "#ffffff"
  script: "#b3121d"
  script-shade: "#141414"
  panel: "#ffffff"
  panel-text: "#141414"
  panel-soft: "#4a463d"
  line: "#141414"
  rule-soft: "rgb(20 20 20 / 0.28)"
  tint: "#fff3c4"
  red: "#b3121d"
  red-deep: "#8e0e17"
  orange: "#a33f00"
  green: "#17573a"
  caution-bg: "#141414"
  caution-fg: "#f2b705"
  night-bg: "#141414"
  night-text: "#f5f1e6"
  night-sign: "#f2b705"
  focus: "#141414"
  on-enamel: "#ffffff"
typography:
  display:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(2.7rem, 6.6vw, 5.75rem)"
    fontWeight: 800
    lineHeight: 0.95
    letterSpacing: "-0.005em"
    fontVariation: "'wdth' 78"
  display-hindi:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(1.9rem, 4.3vw, 3.7rem)"
    fontWeight: 700
    lineHeight: 1.3
  display-tamil:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(1.6rem, 3.5vw, 3.05rem)"
    fontWeight: 700
    lineHeight: 1.3
  headline:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(2rem, 4.4vw, 3.6rem)"
    fontWeight: 800
    lineHeight: 0.95
    letterSpacing: "-0.005em"
    fontVariation: "'wdth' 78"
  verdict:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(2rem, 3.4vw, 3.1rem)"
    fontWeight: 800
    lineHeight: 1.02
    fontVariation: "'wdth' 84"
  verdict-script:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(1.8rem, 3vw, 2.7rem)"
    fontWeight: 700
    lineHeight: 1.25
  title:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(1.15rem, 1.7vw, 1.45rem)"
    fontWeight: 800
    lineHeight: 1.1
    fontVariation: "'wdth' 80"
  button:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.3rem"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "0.02em"
    fontVariation: "'wdth' 82"
  label:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 700
    lineHeight: 1.2
    fontVariation: "'wdth' 88"
  body:
    fontFamily: "Anek Text, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.55
  small:
    fontFamily: "Anek Text, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "0.85rem"
    lineHeight: 1.55
  caption:
    fontFamily: "Anek Text, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "0.95rem"
    lineHeight: 1.45
  body-small:
    fontFamily: "Anek Text, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1rem"
    lineHeight: 1.5
  body-large:
    fontFamily: "Anek Text, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.2rem"
    lineHeight: 1.5
  brand:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.35rem"
    fontWeight: 800
    letterSpacing: "0.01em"
    fontVariation: "'wdth' 80"
  rule-head:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "clamp(1.6rem, 2.8vw, 2.4rem)"
    fontWeight: 800
    lineHeight: 1
    fontVariation: "'wdth' 80"
  plate-title:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.2rem"
    fontWeight: 800
    lineHeight: 1.2
    fontVariation: "'wdth' 86"
  call-plate:
    fontFamily: "Anek Sign, Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui, sans-serif"
    fontSize: "1.7rem"
    fontWeight: 800
    fontVariation: "'wdth' 80"
  mono:
    fontFamily: "ui-monospace, Consolas, monospace"
rounded:
  field: "4px"
  plate: "6px"
  screw: "50%"
spacing:
  frame: "clamp(6px, 0.9vw, 10px)"
  gutter: "clamp(20px, 5vw, 72px)"
  board-block: "clamp(40px, 7vw, 96px)"
  board-inset: "clamp(12px, 2vw, 28px)"
  panel: "clamp(18px, 2.4vw, 30px)"
  content-max: "1240px"
components:
  button-primary:
    backgroundColor: "{colors.red}"
    textColor: "{colors.on-enamel}"
    typography: "{typography.button}"
    rounded: "{rounded.plate}"
    padding: "14px 30px"
    height: "56px"
  button-primary-hover:
    backgroundColor: "{colors.red-deep}"
  button-secondary:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.panel-text}"
    typography: "{typography.button}"
    rounded: "{rounded.plate}"
    padding: "14px 30px"
    height: "56px"
  button-secondary-hover:
    backgroundColor: "{colors.tint}"
  chip:
    backgroundColor: "transparent"
    textColor: "{colors.panel-text}"
    rounded: "{rounded.field}"
    padding: "6px 12px"
    height: "40px"
  chip-hover:
    backgroundColor: "{colors.board}"
    textColor: "{colors.text}"
  enamel-panel:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.panel-text}"
    rounded: "{rounded.plate}"
    padding: "{spacing.panel}"
  textarea:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.panel-text}"
    typography: "{typography.body}"
    rounded: "{rounded.field}"
    padding: "14px"
  verdict-sign-scam:
    backgroundColor: "{colors.red}"
    textColor: "{colors.on-enamel}"
    typography: "{typography.verdict}"
  verdict-sign-likely:
    backgroundColor: "{colors.orange}"
    textColor: "{colors.on-enamel}"
    typography: "{typography.verdict}"
  verdict-sign-unsure:
    backgroundColor: "{colors.caution-bg}"
    textColor: "{colors.caution-fg}"
    typography: "{typography.verdict}"
  verdict-sign-clear:
    backgroundColor: "{colors.green}"
    textColor: "{colors.on-enamel}"
    typography: "{typography.verdict}"
  emergency-banner:
    backgroundColor: "{colors.red-deep}"
    textColor: "{colors.on-enamel}"
    padding: "14px clamp(18px, 2.4vw, 28px)"
  nameplate:
    backgroundColor: "{colors.night-bg}"
    textColor: "{colors.night-text}"
    padding: "12px {spacing.gutter}"
  night-board:
    backgroundColor: "{colors.night-bg}"
    textColor: "{colors.night-text}"
    padding: "{spacing.board-block} {spacing.gutter}"
  danger-board:
    backgroundColor: "{colors.red}"
    textColor: "{colors.on-enamel}"
    padding: "{spacing.board-block} {spacing.gutter}"
  call-button:
    backgroundColor: "{colors.on-enamel}"
    textColor: "{colors.red-deep}"
    rounded: "{rounded.plate}"
    padding: "14px 28px"
    height: "64px"
  call-button-hover:
    backgroundColor: "{colors.tint}"
  chat-plate:
    backgroundColor: "{colors.panel}"
    textColor: "{colors.panel-text}"
    rounded: "{rounded.plate}"
    padding: "14px 16px"
    width: "34rem"
  chat-plate-guardian:
    backgroundColor: "{colors.night-bg}"
    textColor: "{colors.night-text}"
---

# Design System: Scam Second Opinion

## Overview

**Creative North Star: "The Signpainter's Board"**

The page is a hand-painted Indian warning board: chrome-yellow enamel on tin, black lettering, heavy black painted rules, and white enamel plates where the working parts live. Framed boards are screwed to the wall. A verdict is lettered like the sign outside a shop: in the reader's script, impossible to miss, and signed with its evidence. Devanagari and Tamil sit beside Latin as equals, not as translations tucked underneath.

The system is loud by material and quiet by motion. Colour, weight and border thickness carry the urgency; nothing moves except the one brush stroke that paints a verdict on. Density is low and type is large, because the reader may be an older parent on a low-end Android phone in sunlight.

The page is light-only by decision: the yellow board is the identity in every scheme, so there is no dark variant (`color-scheme: light`, one theme colour). The world replaced an earlier cream-and-blue look and explicitly refuses the security-SaaS split hero (shield, navy, feature cards).

**Key Characteristics:**
- One chrome-yellow enamel ground owns the page; boards are separated by a full-width painted rule the thickness of the frame.
- Key boards (hero, How we decide, Already paid) are framed: a thick border, an inset yellow gap, a thin inner keyline, and four flat screws.
- Heavy, condensed, upright sign lettering with a hard, unblurred painted shade.
- White enamel plates (6px corners, thick black border) hold every interactive part.
- Four verdict enamels, each paired with a drawn icon and words, never colour alone.
- One authored motion: the verdict sign is brushed on left to right.

## Colors

A signwriter's tin of five enamels: chrome yellow, lamp black, signal red, rust orange and board green, plus white plate enamel and a pale yellow tint for working surfaces. One scheme only.

### Primary
- **Chrome Yellow Enamel** (`board`): the ground of the page and the browser theme colour; the lettering on black boards (`night-sign`), the CAN'T VERIFY lettering (`caution-fg`), the slot in screws on yellow boards and the screw heads on black and red boards.
- **Lamp Black** (`text`, `sign`, `line`): all lettering on yellow, painted rules, borders, keylines, screw heads on yellow, and the focus ring; the ground of the nameplate, the "How we decide" night board, the guardian chat plate and the footer.

### Secondary
- **Signal Red Enamel** (`red`): danger and the one primary action. The SCAM verdict sign, the CHECK IT button, the "Already paid?" danger board, verdict reason markers, field errors, the 1930 link inside a verdict, and the Hindi/Tamil sign lines (`script`).
- **Deep Red** (`red-deep`): hover of the red button, the emergency banner in a verdict, and the lettering of the white "Call 1930" plate.

### Tertiary
- **Rust Orange Enamel** (`orange`): the LIKELY SCAM verdict sign only.
- **Board Green Enamel** (`green`): the NO SIGNS FOUND verdict sign only.

### Neutral
- **Plate White** (`panel`, `on-enamel`, `shade`): enamel panels, chat plates, inputs; the lettering on red, orange and green enamel; and the painted shade under black Latin sign lettering.
- **Pale Yellow Tint** (`tint`): working surfaces inside a plate: drop zone on hover or with a file, notes, confirm values, read-text, secondary-button and Call 1930 hover.
- **Plate Grey** (`panel-soft`): secondary text inside plates (muted labels, meta lines, the verdict body sentence).
- **Board Brown** (`text-soft`): secondary text directly on the yellow board (rate-list sources, the family aside).
- **Soft Rule** (`rule-soft`): table cell dividers and the read-text border.
- **Night Cream** (`night-text`): body text on black boards.

### Named Rules
**The Light Only Rule.** There is one scheme. The yellow board is the identity, so no dark-mode variant is defined; new surfaces must not add `prefers-color-scheme` overrides.

**The Verdict Enamel Rule.** Each verdict owns one enamel: SCAM red, LIKELY SCAM orange, CAN'T VERIFY black with yellow lettering, NO SIGNS FOUND green. Orange and green appear nowhere else.

**The Red Means Act Rule.** Signal red marks danger, the single next action (check, call 1930), and the Hindi and Tamil warning lines of the sign. It is not decoration.

## Typography

**Display Font:** Anek Sign (Anek by Ek Type, self-hosted, SIL OFL 1.1), falling back to Noto Sans Devanagari, Nirmala UI, Noto Sans Tamil, system-ui
**Body Font:** Anek Text (the same Anek Latin variable file under a separate family name, so body text never picks up the static script display cuts), same fallbacks
**Label/Mono Font:** ui-monospace, Consolas, monospace, only for values read from screenshots and check inputs

**Character:** One family in two voices. Anek Latin is variable in width (75 to 125%) and weight (100 to 800); signs use it condensed (78 to 88% width) and heavy (700 to 800), body uses it at normal width and weight. Anek Devanagari and Anek Tamil are static 700 display cuts that load only through `unicode-range` when those scripts appear; only the Latin file is preloaded. All three Anek Sign `@font-face` rules declare identical descriptors (`font-weight: 100 800`, `font-stretch: 75% 125%`): browsers choose one group of faces by weight and stretch before splitting by `unicode-range`, so a script face with different descriptors either never matches the condensed, heavy lettering or wins the match and pushes Latin to a system font.

### Hierarchy
- **Display** (800, 78% width, clamp(2.7rem, 6.6vw, 5.75rem), line-height 0.95, uppercase): the hero sign line in Latin.
- **Display script lines** (700, line-height 1.3; Hindi clamp(1.9rem, 4.3vw, 3.7rem), Tamil clamp(1.6rem, 3.5vw, 3.05rem)): the same sentence in Devanagari and Tamil, directly under the Latin line, inside the same `h1`.
- **Headline** (800, 78% width, clamp(2rem, 4.4vw, 3.6rem), uppercase): each board's heading.
- **Verdict** (800, 84% width, clamp(2rem, 3.4vw, 3.1rem), line-height 1.02, uppercase): the verdict title in Latin. When the title is Hindi or Tamil (`:lang(hi)`, `:lang(ta)`) it is clamp(1.8rem, 3vw, 2.7rem), line-height 1.25, and not uppercased.
- **Rule heads** (800, 80% width, clamp(1.6rem, 2.8vw, 2.4rem), uppercase, line-height 1): the bold lead of each "How we decide" rule.
- **Brand** (800, 80% width, 1.35rem, uppercase, letter-spacing 0.01em): the nameplate wordmark.
- **Title** (800, 80% width, clamp(1.15rem, 1.7vw, 1.45rem), uppercase): rate-list check names; chat plate titles use 800, 86% width, 1.2rem; the confirm question uses 800, 86% width, 1.45rem.
- **Button** (800, 82% width, 1.3rem, letter-spacing 0.02em, uppercase): primary and secondary buttons; the "Call 1930" plate uses 1.7rem at 80% width.
- **Label** (700, 88% width, 1.25rem): form labels; section heads inside a verdict use 700, 88%, 1.15rem.
- **Body** (400, 1.125rem, line-height 1.55): running text and the message textarea. **Body large** (1.2rem) is the danger board's explanation; **body small** (1rem) is the reply-language select and the family aside. Measures are capped by role: lede 38ch, rate head 44ch, family copy 46ch.
- **Caption** (0.95rem): secondary lines that must stay readable for elders: sample chips, the attached file name, rate-list sources, the chat caption and the footer.
- **Small** (0.85rem; meta lines 0.82rem; tables 0.88rem with tabular numerals): provenance and footnotes.

### Named Rules
**The Painted Shade Rule.** Sign lettering carries a hard, unblurred drop shade offset down-right: 0.045em in white under black Latin display and headlines, 0.035em in black under the red Devanagari and Tamil lines. On the danger board the white lettering takes a black shade. Signs on the night board carry no shade. Forced-colours mode removes all shades.

**The Equal Scripts Rule.** Hindi and Tamil are lettered in the display face, in colour, inside the same heading as the Latin line, never as grey subtitles, and are never uppercased. Every script run carries its `lang` attribute.

**The No Synthetic Bold Rule.** `font-synthesis-weight: none`: the static 700 script cuts are never fake-bolded to 800.

## Layout

Full-width boards stacked vertically. Each board pads clamp(40px, 7vw, 96px) top and bottom and the gutter (clamp(20px, 5vw, 72px)) at the sides, and its children are capped at 1240px and centred. Consecutive boards are divided by a full-width rule in the line colour, as thick as the frame (clamp(6px, 0.9vw, 10px)).

Framed boards (hero, How we decide, Already paid) are inset from the viewport by clamp(12px, 2vw, 28px) and carry the frame (see Shapes) and four screws at their corners.

The hero is a two-column grid (1.04fr / 1fr): sign, painted rule and lede on the left, the checker plate on the right. On desktop the left column is sticky (28px from the top), so the sign stays in view while a long verdict grows beside it. The rate board heading is two columns (heading / explanation, aligned at the end); the family board is two equal columns (copy / example chat). The "How we decide" rules flow in an auto-fit grid of columns at least 16rem wide.

The rate list is a signwriter's price list: three columns (name 11 to 17rem, a dotted leader that fills the gap, the question up to 30rem), with the source under the question.

**Breakpoints:**
- **At 900px and below:** every two-column grid collapses to one. In the hero the checker moves directly after the headline and before the lede (`display: contents` reorder, so the sticky column no longer applies), the painted rule is hidden, the textarea shrinks to 120px, and rate-list rows stack with the leader hidden. The hero inset drops to 10px.
- **At 520px and below:** the nameplate nav wraps onto rows with "Already paid?" moved first, screws shrink to 12px, and the primary button and the "Call 1930" plate go full width.

## Elevation & Depth

Flat. Nothing casts a shadow. Depth is conveyed the way a sign has depth: thick painted borders, plates of a different enamel sitting on the board, the inset keyline inside framed boards, and the screws that fasten them. The only offset shadow in the system is the painted lettering shade (see Typography), which belongs to signwriting itself. The one `box-shadow` in use is the inset keyline, a painted double border with no blur and no offset.

### Named Rules
**The Enamel Not Elevation Rule.** A surface is distinguished by its enamel colour and a thick line-coloured border, never by a cast shadow.

## Shapes

Two corner radii only: 4px for fields, chips, notes, confirm values and the drop zone; 6px for plates, buttons, chat plates and the "Call 1930" plate. Boards are square-cornered. Borders are thick and solid: the frame width for board frames and dividers, 0.7 to 0.8 of the frame for plates and the verdict, 3px for inputs, buttons and chat plates, 4px for the "Call 1930" plate, 2px for chips and inner notes. Dashed borders mean "drop here" or "unconfirmed note"; a dotted 3px leader links rate-list columns.

**The frame:** a frame-width line border, then inside it a 7px band of board yellow and a 3px line keyline (`box-shadow: inset 0 0 0 7px var(--board), inset 0 0 0 10px var(--line)`). On the black and red boards the yellow band reads as a painted yellow pinstripe.

**Screws:** flat painted discs, 16px (12px on phones). On yellow boards a line-colour disc with a 2px board-yellow slot rotated -35deg; on the night and danger boards a board-yellow disc with a line-colour slot.

The painted rule under the hero sign is a brushed stroke rather than a ruler: a clip-path that tapers it at the right end.

## Components

### Buttons
Signwritten and blunt: uppercase condensed lettering on a solid enamel slab.
- **Shape:** gently squared (6px), 3px line-colour border, at least 56px tall.
- **Primary:** signal red with white lettering, 14px 30px padding; pushed to the end of its row on desktop, full width on phones. One per form.
- **Hover / Active:** red deepens to `red-deep` (140ms background transition); press nudges the button down 1px (140ms, `--ease-out`). Disabled is 50% opacity with a not-allowed cursor.
- **Secondary:** white plate with panel lettering; hover fills with the pale tint.
- **Link button:** underlined text, 600 weight, at least 44px tall, for low-stakes actions (remove screenshot, skip a question).

### Chips (sample messages)
- **Style:** transparent, 2px line border, 4px corners, 600 weight 0.95rem (caption) text, 40px tall.
- **State:** hover fills with the board enamel (120ms). Chips set the textarea; they are labelled as examples.

### Cards / Containers (enamel panel)
- **Corner Style:** 6px.
- **Background:** plate white, panel text.
- **Shadow Strategy:** none; see Elevation & Depth.
- **Border:** 0.7 of the frame width, line colour. An error plate swaps the border to signal red and bolds the text.
- **Internal Padding:** clamp(18px, 2.4vw, 30px).

### Inputs / Fields
- **Style:** textarea, select and text inputs share a 3px line-colour border, 4px corners and the plate background; textarea pads 14px, starts 150px tall and resizes vertically. The file picker's button is a small plate (2px border, 700 weight).
- **Drop zone:** a 3px dashed 4px-corner strip with the drawn picture icon; it fills with the tint on hover or focus-within, and turns solid and tinted once a file is chosen.
- **Focus:** the global ring (see Do's).
- **Error / Disabled:** errors are bold signal-red text announced as alerts; disabled fields are 50% opacity.

### Navigation (nameplate)
The black strip at the top: the drawn mark and the name in 800-weight condensed uppercase yellow lettering, and an in-page nav of 600-weight links at least 44px tall, underlined on hover. "Already paid?" is always underlined and lettered in yellow. On phones the nav wraps and "Already paid?" moves to the front.

### Painted Verdict Sign (signature)
The verdict plate has no inner padding and a border of 0.8 of the frame. Its head is a full-width enamel band in the verdict's colour holding the 40px drawn verdict icon and the verdict title, lettered large in the reply's script. With motion allowed, the band is painted on once: a 620ms left-to-right `clip-path` reveal on `--ease-out`; the plate itself is visible from the start. When a verdict lands, focus moves to the title without the browser's own scroll, then the whole plate scrolls into view (smooth, or instant under reduced motion), stopping 16px below the top (`scroll-margin-top`). When there is an emergency, a deep-red banner with the siren icon sits directly under the band, ruled 3px above and below. Below: red-marked reasons, a bold action line, the body sentence, an expandable "Tell me more" with proof (each line signed with source, date and reliability), and a full table of every check run.

### Rate List (what we check)
A price-list board: check names in condensed uppercase, a dotted leader, the question in 600 weight, and the source beneath in board brown. 3px rule above the list, 2px between rows.

### Night Board (how we decide)
A framed black board with yellow sign lettering and no lettering shade, yellow screws. Rules sit in the auto-fit grid, each topped by a 2px rule in the current colour; its bold lead is lettered in condensed uppercase yellow.

### Chat Plates
White plates with 3px borders and 6px corners, max 34rem, in a thread: the elder's plate sits left, the bot's plate sits right with a red title, and the guardian alert sits left on black enamel with a yellow title. Each plate starts with a small bold "who" line. Titles carry drawn icons, never the emoji the chat channels send.

### Danger Board (already paid)
A framed signal-red board with white lettering shaded in black and yellow screws. Its action is the "Call 1930" plate: white, 4px black border, 6px corners, at least 64px tall, deep-red uppercase 1.7rem lettering with the drawn handset; hover tints it pale yellow. Beside it, a bold text link to the national reporting site.

### Icons
One drawn SVG set on a 24-unit grid: 2.25 stroke, round caps and joins, `currentColor`, decorative (`aria-hidden`) by default. Stop octagon (SCAM), warning triangle (LIKELY SCAM), question circle (CAN'T VERIFY), tick circle (NO SIGNS FOUND), handset (1930), siren (emergency), picture (screenshot input), and the mark (a speech plate with a tick). Sizes in use: 20, 22, 26, 28, 30 and 40px. Leading emoji in shared chat strings are stripped before display.

## Do's and Don'ts

### Do:
- **Do** reference colour roles (`board`, `line`, `panel`, `red`), never raw hex, in new components.
- **Do** pair every verdict colour with its drawn icon and its words; colour is the third channel, never the only one.
- **Do** letter signs in Anek Sign at 700 to 800 weight and 78 to 88% width, with the hard painted shade (0.045em Latin, 0.035em scripts).
- **Do** put Devanagari and Tamil in the display face, in colour, with `lang` set, and leave them un-uppercased.
- **Do** keep interactive targets at least 44px tall (buttons 56px, the 1930 plate 64px; sample chips are 40px).
- **Do** use the global focus ring: 3px solid `focus`, offset 3px; boards that change ground re-point `focus` (yellow on black boards, white on the danger board).
- **Do** frame a board (border, yellow gap, keyline, four screws) only when it carries a key moment: the checker, the decision rules, the money-gone action.
- **Do** keep the one brush-stroke reveal as the only authored motion, and show it instantly under reduced motion (smooth scrolling also turns off).
- **Do** keep a visible border on the verdict band, emergency banner and 1930 plate in forced-colours mode.
- **Do** draw any new icon into the existing 24-grid, 2.25-stroke set.

### Don't:
- **Don't** add a dark scheme or `prefers-color-scheme` overrides; the page is light-only.
- **Don't** use cast shadows, gradient fills, or blurred text shadows; depth is enamel, border and keyline.
- **Don't** use emoji or icon fonts on the web page.
- **Don't** use orange or green outside their verdict signs, or red for anything other than danger, the primary action and the script sign lines.
- **Don't** add ambient or looping motion.
- **Don't** use the security-SaaS split hero: shields, navy, feature-card grids.
- **Don't** let the static script cuts be synthesised to a heavier weight.
