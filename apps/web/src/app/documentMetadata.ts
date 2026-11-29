import type { Metadata, Viewport } from "next";

export const metadata: Metadata = {
  title: "Nentaf: Expense budget tracker",
  description: "Personal finance tracker",
};

// Keep the mobile keyboard from covering the chat composer.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
};
