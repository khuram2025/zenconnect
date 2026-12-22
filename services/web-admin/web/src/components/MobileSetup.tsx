// The ZenConnect phone app in the console (migration 125, ADR 0036): a one-time set-up code shown as a QR code, the
// phones a person has set up (with their last call-quality test), and printed set-up sheets for a team.
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Printer, QrCode as QrIcon, RefreshCw, Smartphone, X } from "lucide-react";
import { api, del, errorText, post } from "@/lib/api";
import { relative } from "@/lib/format";
import { qrPath } from "@/lib/qr";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/misc";

export interface SetupCode {
  user_id: string;
  display_name: string;
  email: string;
  extension: string | null;
  code: string;
  expires_at: string;
  setup_url: string;
  server?: string;
  ca_fingerprint?: string | null;
  valid_minutes?: number;
}
interface MobileDevice {
  id: string;
  name: string;
  platform: "android" | "ios" | "web";
  app_version: string | null;
  os_version: string | null;
  set_up_by: "qr" | "code" | "password";
  created_at: string;
  last_seen_at: string;
  signed_out_at: string | null;
  signed_in: boolean;
  last_test: { score: number; rtt_ms?: number; jitter_ms?: number; loss_pct?: number; codec?: string } | null;
  last_test_at: string | null;
}

const SET_UP_BY = { qr: "set up by QR code", code: "set up with a typed code", password: "signed in with a password" } as const;

/** Words for a call-quality score (1-5, like a MOS). */
export function scoreWords(score: number): { text: string; tone: "success" | "warning" | "danger" } {
  if (score >= 4) return { text: "Good", tone: "success" };
  if (score >= 3.5) return { text: "Fair", tone: "warning" };
  return { text: "Poor", tone: "danger" };
}

export function Qr({ text, size = 200, label }: { text: string; size?: number; label: string }) {
  const q = useMemo(() => qrPath(text), [text]);
  if (!q) return null;
  return (
    <svg role="img" aria-label={label} viewBox={`-4 -4 ${q.size + 8} ${q.size + 8}`} shapeRendering="crispEdges" style={{ width: size, height: size }} className="rounded-lg border border-border bg-white">
      <path d={q.d} fill="#000" />
    </svg>
  );
}

/** Minutes and seconds left, ticking every second; "ended" once past. */
function useCountdown(until: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return null;
  const left = Math.max(0, Math.round((new Date(until).getTime() - now) / 1000));
  if (left === 0) return "ended";
  const m = Math.floor(left / 60);
  const s = left % 60;
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m}:${String(s).padStart(2, "0")}`;
}

/** Opens a print window with one page per person: name, extension, QR code, typed code, steps. */
export function printSheets(codes: SetupCode[], company: string) {
  const w = window.open("", "_blank", "width=820,height=1000");
  if (!w) {
    toast.error("Allow pop-ups for this site to print the sheets");
    return;
  }
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const pages = codes.map((c) => {
    const q = qrPath(c.setup_url);
    const svg = q ? `<svg viewBox="-2 -2 ${q.size + 4} ${q.size + 4}" shape-rendering="crispEdges" width="260" height="260"><path d="${q.d}" fill="#000"/></svg>` : "";
    return `<section><p class="co">${esc(company)}</p><h1>${esc(c.display_name)}</h1><p class="sub">${c.extension ? `Extension ${esc(c.extension)} · ` : ""}${esc(c.email)}</p>
      <div class="qr">${svg}</div><p class="code">${esc(c.code)}</p>
      ${c.server ? `<p class="srv">Server ${esc(c.server.replace(/^https:\/\//, ""))}${c.ca_fingerprint ? ` · certificate ${esc(c.ca_fingerprint.slice(0, 8).toUpperCase())}…${esc(c.ca_fingerprint.slice(-8).toUpperCase())}` : ""}</p>` : ""}
      <ol><li>Install the ZenConnect app on your phone.</li><li>Open it and tap <b>Scan QR code</b>, then point the camera at the code above. Or tap <b>Type the code</b>.</li><li>Make the test call when the app offers it.</li></ol>
      <p class="end">This code works once and ends ${esc(new Date(c.expires_at).toLocaleString())}. Keep this sheet private: anyone with it can set up a phone as you until then.</p></section>`;
  });
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>ZenConnect phone app set-up</title><style>
    body{font-family:system-ui,sans-serif;color:#101728;margin:0}section{page-break-after:always;padding:48px 56px;max-width:640px}
    .co{color:#56617a;margin:0}h1{margin:8px 0 2px;font-size:28px}.sub{color:#56617a;margin:0 0 24px}.qr{border:1px solid #d9e0ec;border-radius:12px;padding:16px;display:inline-block}
    .code{font:600 22px ui-monospace,Menlo,monospace;letter-spacing:2px}ol{line-height:1.7}.end{color:#56617a;font-size:13px;margin-top:24px}.srv{color:#56617a;font:13px ui-monospace,Menlo,monospace}</style></head><body>${pages.join("")}</body></html>`);
  w.document.close();
  w.focus();
  w.print();
}

/** Users > person > Mobile app. */
export function MobileAppTab({ tid, userId, name, extension, appsAllowed, canEdit, company }: {
  tid: string; userId: string; name: string; extension: string | null; appsAllowed: boolean | null; canEdit: boolean; company: string;
}) {
  const qc = useQueryClient();
  const [code, setCode] = useState<SetupCode | null>(null);
  const [busy, setBusy] = useState(false);
  const waiting = useQuery({
    queryKey: ["mobile-setup", tid, userId],
    queryFn: () => api<{ waiting: { created_at: string; expires_at: string } | null; ca_fingerprint: string | null }>(`/tenants/${tid}/users/${userId}/mobile-setup`),
    refetchInterval: code ? 5000 : false,
  });
  const devices = useQuery({
    queryKey: ["mobile-devices", tid, userId],
    queryFn: () => api<{ devices: MobileDevice[] }>(`/tenants/${tid}/users/${userId}/mobile-devices`),
    refetchInterval: code ? 5000 : 30000,
  });
  const left = useCountdown(code?.expires_at ?? null);
  // The code was used (it is no longer waiting while the one on screen has not ended): it worked.
  const used = !!code && left !== "ended" && waiting.data && !waiting.data.waiting;
  useEffect(() => {
    if (used) {
      toast.success(`${name}'s phone is set up`);
      setCode(null);
    }
  }, [used, name]);
  const first = name.split(" ")[0] ?? name;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["mobile-setup", tid, userId] });
    qc.invalidateQueries({ queryKey: ["mobile-devices", tid, userId] });
  };

  async function newCode(minutes = 10) {
    setBusy(true);
    try {
      const c = await post<SetupCode>(`/tenants/${tid}/users/${userId}/mobile-setup`, { valid_minutes: minutes });
      if (minutes === 10) setCode(c);
      else printSheets([c], company);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
    setBusy(false);
  }
  async function cancel() {
    try {
      await del(`/tenants/${tid}/users/${userId}/mobile-setup`);
      setCode(null);
      toast.success("Set-up code cancelled");
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  async function signOut(d: MobileDevice) {
    try {
      await post(`/tenants/${tid}/users/${userId}/mobile-devices/${d.id}/sign-out`);
      toast.success(`${d.name} is signed out`);
      refresh();
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  const fp = code?.ca_fingerprint ?? waiting.data?.ca_fingerprint ?? null;
  return (
    <div className="grid gap-4 xl:grid-cols-[315px_minmax(0,1fr)]">
      <Card>
        <CardHeader title="Native app set-up code" description={`Scan it with the ZenConnect app on ${first}'s phone.`} />
        <CardBody className="space-y-4">
          {!extension && <p className="rounded-lg bg-muted px-3 py-2 text-[12.5px]">{first} has no extension: link one on the General tab before setting up the app.</p>}
          {appsAllowed === false && <p className="rounded-lg bg-muted px-3 py-2 text-[12.5px]">"May use the apps" is off on the Options tab, so calls from the app will be refused.</p>}
          {code && left !== "ended" ? (
            <div className="flex flex-col items-center gap-3" data-testid="mobile-setup-code">
              <Qr text={code.setup_url} size={216} label={`Set-up QR code for ${name}`} />
              <div className="flex flex-wrap justify-center gap-1.5">
                <Badge tone="success">Ends in {left}</Badge>
                <Badge>Works once</Badge>
                {extension && <Badge>Ext {extension} only</Badge>}
              </div>
              <div className="text-center">
                <div className="text-[12px] text-muted-fg">Or type this code in the app</div>
                <div className="mt-1 font-mono text-[17px] font-semibold tracking-wider" aria-label="Set-up code">{code.code}</div>
              </div>
              {canEdit && !!extension && appsAllowed!==false && (
                <div className="grid w-full grid-cols-2 gap-2">
                  <Button size="sm" onClick={() => newCode()} disabled={busy}><RefreshCw className="h-4 w-4" />New code</Button>
                  <Button size="sm" variant="secondary" onClick={() => printSheets([code], company)}><Printer className="h-4 w-4" />Print</Button>
                  <Button size="sm" variant="secondary" className="col-span-2 text-danger" onClick={cancel}><X className="h-4 w-4" />Cancel code</Button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-4 text-center">
              <div className="grid h-14 w-14 place-items-center rounded-2xl bg-primary/10 text-primary"><QrIcon className="h-7 w-7" /></div>
              <p className="text-[13px] text-muted-fg">
                {waiting.data?.waiting
                  ? `A code made earlier is waiting until ${new Date(waiting.data.waiting.expires_at).toLocaleTimeString()}. It can only be shown once: make a new one to see a QR code.`
                  : "The code works once, for this person only, and ends after 10 minutes. No password is in it."}
              </p>
              {canEdit && !!extension && appsAllowed!==false && (
                <div className="flex w-full flex-col gap-2">
                  <Button onClick={() => newCode()} disabled={busy}><QrIcon className="h-4 w-4" />Show set-up code</Button>
                  {location.pathname!=="/account"&&<Button variant="secondary" onClick={() => newCode(1440)} disabled={busy}><Printer className="h-4 w-4" />Print a 24-hour sheet</Button>}
                  {waiting.data?.waiting && <Button variant="ghost" className="text-danger" onClick={cancel}>Cancel waiting code</Button>}
                </div>
              )}
            </div>
          )}
          {fp && <p className="break-all text-center font-mono text-[11px] text-muted-fg" title="The app checks the server's certificate against this">Certificate SHA-256 {fp.slice(0, 8).toUpperCase()}…{fp.slice(-8).toUpperCase()}</p>}
        </CardBody>
      </Card>

      <div className="space-y-4">
        <Card>
          <CardHeader title="Connect ZenConnect Mobile" />
          <CardBody>
            <a className="mb-4 inline-flex rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-fg" href="/api/v1/me/android-app" download>Download Android APK</a>
            <ol className="space-y-3 text-[13px]">
              {["Install or update ZenConnect for Android (1.1).", "If signed out, scan the QR or enter your one-time setup code. Keep it private.", "In Account, turn on Background calls. Allow notifications, microphone access and full-screen alerts. Look for the ZenConnect is ready notification. Reopen the app after a force stop." ].map((t, i) => (
                <li key={i} className="flex gap-3"><span className="grid h-6 w-6 flex-none place-items-center rounded-full bg-primary/10 text-[12px] font-bold text-primary">{i + 1}</span><span className="pt-0.5">{t}</span></li>
              ))}
            </ol>
          </CardBody>
        </Card>
        <Card>
          <CardHeader title={`${first}'s phones`} description="Phones signed in to the ZenConnect app. Signing one out leaves the others and the web console alone." />
          <CardBody>
            {devices.isLoading ? <Skeleton className="h-16" /> : !devices.data?.devices.length ? (
              <p className="flex items-center gap-2 text-[13px] text-muted-fg"><Smartphone className="h-4 w-4" />No phone set up yet.</p>
            ) : (
              <div className="divide-y divide-border rounded-xl border border-border" data-testid="mobile-devices">
                {devices.data.devices.map((d) => {
                  const sc = d.last_test ? scoreWords(d.last_test.score) : null;
                  return (
                    <div key={d.id} className={`flex flex-wrap items-center gap-3 px-4 py-3 text-[13px] ${d.signed_in ? "" : "opacity-60"}`}>
                      <Smartphone className="h-5 w-5 flex-none text-muted-fg" aria-hidden />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium">{d.name}</div>
                        <div className="text-[12px] text-muted-fg">
                          {d.platform === "web" ? "Web app" : d.platform === "ios" ? "iPhone" : "Android"}{d.os_version ? ` · ${d.os_version}` : ""}{d.app_version ? ` · app ${d.app_version}` : ""} · {SET_UP_BY[d.set_up_by]} {relative(d.created_at)}
                        </div>
                      </div>
                      {sc && <span title={d.last_test_at ? `Tested ${relative(d.last_test_at)}` : undefined}><Badge tone={sc.tone}>Test call {sc.text} · {d.last_test!.score.toFixed(1)}</Badge></span>}
                      {d.signed_in ? <span className="text-muted-fg">Used {relative(d.last_seen_at)}</span> : <Badge>Signed out</Badge>}
                      {canEdit && d.signed_in && <Button size="sm" variant="secondary" onClick={() => signOut(d)}>Sign out</Button>}
                    </div>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}

/** Users page: set-up sheets for several people at once (24-hour codes, one page each). */
export function SetupSheetsDialog({ tid, open, onClose, people, company }: {
  tid: string; open: boolean; onClose: () => void; company: string;
  people: Array<{ id: string; display_name: string; extension: string | null; disabled?: boolean }>;
}) {
  const eligible = people.filter((p) => !p.disabled);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setPicked(new Set(eligible.filter((p) => p.extension).map((p) => p.id)));
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  async function go() {
    setBusy(true);
    try {
      const r = await post<{ sheets: SetupCode[] }>(`/tenants/${tid}/mobile-setup/sheets`, { user_ids: [...picked] });
      printSheets(r.sheets, company);
      toast.success(`${r.sheets.length} set-up sheet${r.sheets.length === 1 ? "" : "s"} ready`);
      onClose();
    } catch (e) {
      toast.error(errorText(e));
    }
    setBusy(false);
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => !v && onClose()}
      title="Print phone app set-up sheets"
      description="One page per person with a QR code that works once, for 24 hours. Making a sheet cancels that person's earlier unused codes."
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={busy || picked.size === 0}><Printer className="h-4 w-4" />Print {picked.size}</Button></>}
    >
      <div className="max-h-80 space-y-1 overflow-y-auto">
        {eligible.map((p) => (
          <label key={p.id} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-[13px] hover:bg-subtle">
            <input type="checkbox" checked={picked.has(p.id)} onChange={(e) => {
              const n = new Set(picked);
              if (e.target.checked) n.add(p.id); else n.delete(p.id);
              setPicked(n);
            }} />
            <span className="flex-1">{p.display_name}</span>
            <span className="font-mono text-muted-fg">{p.extension ?? "no extension"}</span>
          </label>
        ))}
      </div>
    </Dialog>
  );
}
