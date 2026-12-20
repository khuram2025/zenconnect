// Where a set-up QR code leads when a phone's own camera opens it instead of the ZenConnect app (migration 125).
// The code sits in the address's fragment, which the browser never sends, so nothing here reaches the server.
import { Smartphone } from "lucide-react";
import { Logo } from "@/components/Logo";

export function AppSetupPage() {
  const f = new URLSearchParams(window.location.hash.slice(1));
  const raw = (f.get("c") ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const code = raw.length === 12 ? `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}` : null;
  return (
    <main className="grid min-h-screen place-items-center bg-bg px-6 py-10 text-fg">
      <div className="w-full max-w-sm space-y-5 text-center">
        <div className="flex justify-center"><Logo /></div>
        <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-primary/10 text-primary"><Smartphone className="h-8 w-8" /></div>
        <h1 className="text-2xl font-semibold tracking-tight">Open this in the ZenConnect app</h1>
        <p className="text-[14px] text-muted-fg">This is a set-up code for the ZenConnect phone app. Open the app, tap <b className="text-fg">Scan QR code</b> and scan it again, or tap <b className="text-fg">Enter setup code</b>.</p>
        {code && (
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <div className="text-[12px] text-muted-fg">Set-up code</div>
            <div className="mt-1 font-mono text-xl font-semibold tracking-wider">{code}</div>
          </div>
        )}
        <p className="text-[12.5px] text-muted-fg">For the Android APK, open <a className="font-semibold text-primary" href="/account?mobile=1">Account → Mobile app</a> after signing in. The code works once and ends soon, so ask for a new one if it is refused.</p>
      </div>
    </main>
  );
}
