import localFont from "next/font/local";

export const bodyFont = localFont({
  src: "./fonts/AtkinsonHyperlegibleNext-latin-wght.woff2",
  weight: "400 700",
  style: "normal",
  display: "swap",
  variable: "--font-body-face",
  fallback: ["Atkinson Hyperlegible", "Segoe UI", "system-ui", "sans-serif"],
});

export const monoFont = localFont({
  src: "./fonts/AtkinsonHyperlegibleMono-latin-wght.woff2",
  weight: "200 800",
  style: "normal",
  display: "swap",
  variable: "--font-mono-face",
  fallback: [
    "ui-monospace",
    "Cascadia Code",
    "JetBrains Mono",
    "Consolas",
    "Menlo",
    "monospace",
  ],
});

export const fontVariableClasses = `${bodyFont.variable} ${monoFont.variable}`;
