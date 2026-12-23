import { isPhoneApp, preparePhone } from "@/lib/phone-app";
import { lazy, Suspense, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { Toaster } from "sonner";
import { DirectionProvider } from "@radix-ui/react-direction";
import { direction } from "@/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";
import { initTheme } from "@/lib/theme";
import { setUnauthorizedHandler } from "@/lib/api";
import { App } from "./App";
import "./styles.css";
import "./ds.css";
import "./enterprise.css";
import "./studio.css";
// Arabic in the same font on every computer (transcripts, names, the Arabic UI to come); loaded only for Arabic glyphs.
import "@fontsource-variable/noto-sans-arabic";
import "@fontsource-variable/jetbrains-mono";

const pairing = isPhoneApp ? preparePhone() : "";
const PhoneApp = lazy(() => import("@/pages/PhoneApp"));
initTheme();
const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } });
setUnauthorizedHandler(() => qc.setQueryData(["me"], null));

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <DirectionProvider dir={direction()}>
        <TooltipProvider>
          {isPhoneApp ? <Suspense fallback={<p className="p-8">Opening your phone…</p>}><PhoneApp pairing={pairing} /></Suspense> : <App />}
          <Toaster dir={direction()} position={direction() === "rtl" ? "bottom-left" : "bottom-right"} toastOptions={{ className: "!rounded-xl !border-border !bg-card !text-fg !shadow-pop !text-[13px]" }} />
        </TooltipProvider>
        </DirectionProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
