import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono, Instrument_Serif } from "next/font/google";
import { ThemeScript } from "@/components/theme/theme-script";
import { BRAND_HEX } from "@/lib/brand/identity";
import { cn } from "@/lib/utils";
import "./globals.css";

// The three faces of the brand, downloaded from Google Fonts at `next build` and served from this
// origin. Each sets a CSS variable that app/globals.css's font tokens read.
// Instrument Serif has one weight and sets only a page's title.
const instrumentSerif = Instrument_Serif({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-instrument-serif",
});
const geist = Geist({ subsets: ["latin"], variable: "--font-geist" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Clavis",
  description: "Wikis generated from your GitHub repositories, every page cited to the code.",
  applicationName: "Clavis",
};

export const viewport: Viewport = {
  colorScheme: "light dark",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: BRAND_HEX.light.background },
    { media: "(prefers-color-scheme: dark)", color: BRAND_HEX.dark.background },
  ],
};

/**
 * Every page. The theme script sets the reader's mode on <html> before the body is parsed, so
 * the server's markup and the browser's differ there by design: suppressHydrationWarning covers
 * that one element's attributes, not its children.
 */
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={cn(instrumentSerif.variable, geist.variable, geistMono.variable)}
    >
      <head>
        <ThemeScript />
      </head>
      <body>{children}</body>
    </html>
  );
}
