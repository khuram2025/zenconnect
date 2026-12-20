/** Design tokens live in src/styles.css as CSS variables (light + dark). */
const v = (name) => `hsl(var(--${name}) / <alpha-value>)`;
module.exports = {
  darkMode: ["class"],
  content: [__dirname + "/index.html", __dirname + "/src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      fontFamily: { sans: ["'Inter Variable'", "'Noto Sans Arabic Variable'", "ui-sans-serif", "system-ui", "sans-serif"], mono: ["ui-monospace", "SFMono-Regular", "Menlo", "monospace"] },
      colors: {
        bg: v("bg"), fg: v("fg"), muted: v("muted"), "muted-fg": v("muted-fg"), subtle: v("subtle"),
        card: v("card"), border: v("border"), ring: v("ring"), input: v("input"),
        primary: v("primary"), "primary-fg": v("primary-fg"), accent: v("accent"),
        ai: v("ai"), "ai-fg": v("ai-fg"), live: v("live"), demo: v("demo"),
        danger: v("danger"), success: v("success"), warning: v("warning"), info: v("info"),
        sidebar: v("sidebar"), "sidebar-fg": v("sidebar-fg"), "sidebar-muted": v("sidebar-muted"), "sidebar-active": v("sidebar-active"),
        st: { available: v("st-available"), ringing: v("st-ringing"), busy: v("st-busy"), wrap: v("st-wrap"), away: v("st-away"), offline: v("st-offline") },
      },
      borderRadius: { lg: "10px", xl: "14px", "2xl": "18px" },
      boxShadow: { card: "0 1px 2px 0 rgb(0 0 0 / 0.04), 0 1px 3px 0 rgb(0 0 0 / 0.04)", pop: "0 10px 38px -10px rgb(15 23 42 / 0.35), 0 10px 20px -15px rgb(15 23 42 / 0.2)" },
      keyframes: {
        "fade-in": { from: { opacity: 0 }, to: { opacity: 1 } },
        "zoom-in": { from: { opacity: 0, transform: "translate(-50%, -48%) scale(0.97)" }, to: { opacity: 1, transform: "translate(-50%, -50%) scale(1)" } },
        "slide-up": { from: { opacity: 0, transform: "translateY(4px)" }, to: { opacity: 1, transform: "translateY(0)" } },
        "float-up": { "0%": { opacity: 0, transform: "translateY(0) scale(0.6)" }, "10%": { opacity: 1, transform: "translateY(-20px) scale(1)" }, "100%": { opacity: 0, transform: "translateY(-320px) scale(1.1)" } },
        pulse_ring: { "0%": { boxShadow: "0 0 0 0 hsl(var(--st-ringing) / 0.55)" }, "100%": { boxShadow: "0 0 0 12px hsl(var(--st-ringing) / 0)" } },
      },
      animation: { "fade-in": "fade-in 150ms ease-out", "zoom-in": "zoom-in 160ms ease-out", "slide-up": "slide-up 180ms ease-out", ring: "pulse_ring 1.4s ease-out infinite", "float-up": "float-up 4s ease-out forwards" },
    },
  },
  plugins: [],
};
