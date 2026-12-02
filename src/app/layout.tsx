import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AgentVerseOS",
  description: "AgentVerseOS - 企业级 Agents 构建引擎",
  icons: {
    icon: "/agentverse-logo.svg",
    shortcut: "/agentverse-logo.svg",
    apple: "/icon-192.png",
  },
  manifest: "/agentverse.webmanifest",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-gray-50 text-[14px] text-gray-900">{children}</body>
    </html>
  );
}
