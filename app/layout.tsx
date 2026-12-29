import type { Metadata } from "next";
import { Sora } from "next/font/google";
import "./globals.css";

const sora = Sora({ variable: "--font-sora", subsets: ["latin"], display: "swap" });

export const metadata: Metadata = {
  title: "Aplify | Private Prospecting",
  description: "Private business prospecting and outreach workspace.",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return <html lang="en" className={`${sora.variable} h-full antialiased`}><body className="min-h-full bg-canvas text-ink">{children}</body></html>;
}
