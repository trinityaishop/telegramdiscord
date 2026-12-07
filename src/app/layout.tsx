import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Shop",
  description: "Instant digital goods, delivered to Telegram.",
  robots: { index: false }, // account pages and one-time login links must not be indexed
};

export const viewport: Viewport = { themeColor: "#07070c", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
