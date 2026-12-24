import type { Metadata, Viewport } from "next";
import { BASE_PATH } from "@/lib/base-path";
import DemoBar from "./components/DemoBar";
import "./globals.css";

export const metadata: Metadata = {
  title: "USCC – Trọng tài",
  description: "Cập nhật kết quả giải cờ vua USCC",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#38bdf8" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="vi">
      <body className="font-sans antialiased">{BASE_PATH && <DemoBar />}{children}</body>
    </html>
  );
}
