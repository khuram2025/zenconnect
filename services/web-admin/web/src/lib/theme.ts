import { useEffect, useState } from "react";

export type Theme = "light" | "dark" | "system";
const KEY = "zc.theme";

function apply(t: Theme) {
  const dark = t === "dark" || (t === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.classList.toggle("dark", dark);
}

export function initTheme() {
  apply((localStorage.getItem(KEY) as Theme) ?? "system");
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => apply((localStorage.getItem(KEY) as Theme) ?? "system"));
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => (localStorage.getItem(KEY) as Theme) ?? "system");
  useEffect(() => {
    localStorage.setItem(KEY, theme);
    apply(theme);
  }, [theme]);
  return { theme, setTheme, toggle: () => setTheme(document.documentElement.classList.contains("dark") ? "light" : "dark") };
}
