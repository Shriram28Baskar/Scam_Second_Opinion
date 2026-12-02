import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Scam Second Opinion",
  description: "Check a suspicious message, link or number against real evidence before you pay.",
};

export const viewport: Viewport = {
  themeColor: "#f2b705",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        {/* The Latin display face is on every first paint; the Devanagari and Tamil cuts load by unicode-range. */}
        <link rel="preload" href="/fonts/anek-latin.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body>{children}</body>
    </html>
  );
}
