// One drawn icon set for the web page: 24-unit grid, 2.25 stroke, round joins. Decorative by default
// (aria-hidden); the text next to each icon carries the meaning, never the shape or colour alone.
import type { ReactNode, SVGProps } from "react";

/** The chat titles start with an emoji for WhatsApp; the web page draws its own icon instead. */
export const withoutLeadingEmoji = (s: string) => s.replace(/^\p{Extended_Pictographic}\u{FE0F}?\s*/u, "");

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 24, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

/** Stop sign: the SCAM verdict. */
export const StopIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8.2 2.8h7.6l5.4 5.4v7.6l-5.4 5.4H8.2l-5.4-5.4V8.2z" />
    <path d="M8 12h8" />
  </Icon>
);

/** Warning triangle: LIKELY_SCAM. */
export const WarnIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12 3.2 21.6 20H2.4z" />
    <path d="M12 9.5v4.5" />
    <path d="M12 17.2v.1" />
  </Icon>
);

/** Question in a circle: CANT_VERIFY. */
export const AskIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9.2" />
    <path d="M9.4 9.4a2.7 2.7 0 1 1 3.6 2.5c-.6.3-1 .8-1 1.5v.6" />
    <path d="M12 17v.1" />
  </Icon>
);

/** Tick in a circle: NO_SIGNS_FOUND. */
export const TickIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="9.2" />
    <path d="m7.8 12.3 2.8 2.8 5.6-6" />
  </Icon>
);

/** Handset: call 1930. */
export const PhoneIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 3.5h3.3l1.6 4.2-2.2 1.4a11 11 0 0 0 5.2 5.2l1.4-2.2 4.2 1.6V17a2 2 0 0 1-2.2 2A15.5 15.5 0 0 1 3 5.7 2 2 0 0 1 5 3.5z" />
  </Icon>
);

/** Siren: the emergency banner (e.g. digital arrest). */
export const SirenIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.5 18v-5.5a5.5 5.5 0 0 1 11 0V18" />
    <path d="M4 18h16v2.5H4z" />
    <path d="M12 2.5v2M4.2 5.6l1.5 1.4M19.8 5.6l-1.5 1.4" />
  </Icon>
);

/** Picture: the screenshot input. */
export const ImageIcon = (p: IconProps) => (
  <Icon {...p}>
    <rect x="3" y="4" width="18" height="16" rx="1.5" />
    <circle cx="9" cy="9.5" r="1.7" />
    <path d="m21 16-5-5-8.5 9" />
  </Icon>
);

/** The mark: a forwarded message held up for a second look. */
export const MarkIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 4.5h16v11H11l-4.5 4v-4H4z" />
    <path d="m8.6 10.2 2.3 2.3 4.6-4.8" />
  </Icon>
);
