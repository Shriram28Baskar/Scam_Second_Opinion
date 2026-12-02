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

<!-- impeccable:design-map -->
Name: Scam Second Opinion
Colors: primary: board #f2b705; secondary: red #b3121d; tertiary: orange #a33f00; neutral: panel #ffffff; primary: text #141414; secondary: red-deep #8e0e17; tertiary: green #17573a (+6 more in the sidecar)
Fonts: Anek Sign (display, display-hindi, display-tamil, headline, verdict, verdict-script, title, button, label, brand, rule-head, plate-title, call-plate); Anek Text (body, small, caption, body-small, body-large); ui-monospace (mono)
Spacing: frame clamp(6px, 0.9vw, 10px), gutter clamp(20px, 5vw, 72px), board-block clamp(40px, 7vw, 96px), board-inset clamp(12px, 2vw, 28px), panel clamp(18px, 2.4vw, 30px), content-max 1240px
Radius: field 4px, plate 6px, screw 50%
North Star: "The Signpainter's Board"
Rules:
- The Light Only Rule. There is one scheme.
- The Verdict Enamel Rule. Each verdict owns one enamel: SCAM red, LIKELY SCAM orange, CAN'T VERIFY black with yellow lettering, NO SIGNS FOUND green.
- The Red Means Act Rule. Signal red marks danger, the single next action (check, call 1930), and the Hindi and Tamil warning lines of the sign.
- The Painted Shade Rule. Sign lettering carries a hard, unblurred drop shade offset down-right: 0.045em in white under black Latin display and headlines, 0.035em in black under the red Devanagari and Tamil lines.
- The Equal Scripts Rule. Hindi and Tamil are lettered in the display face, in colour, inside the same heading as the Latin line, never as grey subtitles, and are never uppercased.
- The No Synthetic Bold Rule. `font-synthesis-weight: none`: the static 700 script cuts are never fake-bolded to 800.
- The Enamel Not Elevation Rule. A surface is distinguished by its enamel colour and a thick line-coloured border, never by a cast shadow.
Don't:
- Don't add a dark scheme or `prefers-color-scheme` overrides; the page is light-only.
- Don't use cast shadows, gradient fills, or blurred text shadows; depth is enamel, border and keyline.
- Don't use emoji or icon fonts on the web page.
- Don't use orange or green outside their verdict signs, or red for anything other than danger, the primary action and the script sign lines.
- Don't add ambient or looping motion.
- Don't use the security-SaaS split hero: shields, navy, feature-card grids.
- Don't let the static script cuts be synthesised to a heavier weight.
Full: .impeccable/design-full.md (read a section when you need its detail)
