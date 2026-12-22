import { fromServer } from "@/i18n";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, BadgeCheck, Building2, Cable, Cloud, ExternalLink, MessageCircle, Router, Shield, Users } from "lucide-react";
import { KIND_LABEL, TRUNK_TEMPLATES, type TrunkKind, type TrunkTemplate } from "@server/lib/trunk-templates";
import { COUNTRIES } from "@server/lib/dialing";
import { tenantPath } from "@/lib/session";
import { cn } from "@/lib/cn";
import { Dialog } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";

// "Add connection": pick what you are connecting, then a template for it (3CX asks for country and
// provider; we ask for the kind first because a link to Cisco or Teams is not a carrier).

const KINDS: Array<{ kind: TrunkKind; icon: ReactNode; text: string }> = [
  { kind: "carrier", icon: <Cable className="h-5 w-5" />, text: "A SIP trunk from a phone company or VoIP provider." },
  { kind: "pbx", icon: <Building2 className="h-5 w-5" />, text: "Another phone system: Cisco, Avaya, 3CX, Asterisk or another ZenConnect." },
  { kind: "gateway", icon: <Router className="h-5 w-5" />, text: "A box for analogue lines, E1/T1 or SIM cards." },
  { kind: "sbc", icon: <Shield className="h-5 w-5" />, text: "A session border controller in front of your carriers." },
  { kind: "teams", icon: <Users className="h-5 w-5" />, text: "Microsoft Teams Direct Routing." },
  { kind: "byoc", icon: <Cloud className="h-5 w-5" />, text: "Zoom Phone, Genesys Cloud or another cloud system's BYOC trunk." },
];

export function AddConnectionDialog({ tid, countryCode, onPick, onClose }: {
  tid: string; countryCode: string | null | undefined; onPick: (t: TrunkTemplate) => void; onClose: () => void;
}) {
  const [kind, setKind] = useState<TrunkKind | null>(null);
  const iso = COUNTRIES.find((c) => c.code === countryCode)?.iso;
  const templates = kind
    ? TRUNK_TEMPLATES.filter((t) => t.kind === kind)
      // The tenant's own country first, then templates for everywhere; other countries last.
      .sort((a, b) => rank(a, iso) - rank(b, iso))
    : [];

  return (
    <Dialog
      open
      wide
      onOpenChange={(v) => !v && onClose()}
      title={kind ? `Add a connection: ${fromServer(KIND_LABEL[kind])}` : "Add a connection"}
      description={kind ? "Pick a template. It fills in what is the same for everyone; you add your own details next." : "What are you connecting?"}
    >
      {!kind ? (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {KINDS.map((k) => (
              <button key={k.kind} type="button" onClick={() => setKind(k.kind)} data-testid={`kind-${k.kind}`}
                className="flex items-start gap-3 rounded-xl border border-border p-4 text-left transition-colors hover:border-primary hover:bg-primary/5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">{k.icon}</span>
                <span><span className="block text-[14px] font-medium">{KIND_LABEL[k.kind]}</span><span className="block text-[12.5px] text-muted-fg">{k.text}</span></span>
              </button>
            ))}
          </div>
          <Link to={tenantPath(tid, "channels")} onClick={onClose}
            className="flex items-start gap-3 rounded-xl border border-border p-4 transition-colors hover:border-primary hover:bg-primary/5">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><MessageCircle className="h-5 w-5" /></span>
            <span><span className="block text-[14px] font-medium">Messaging channel</span><span className="block text-[12.5px] text-muted-fg">WhatsApp, Messenger, Instagram, Telegram, SMS, website live chat or a shared mailbox, answered by your agents and AI.</span></span>
          </Link>
        </div>
      ) : (
        <div className="space-y-3">
          <button type="button" onClick={() => setKind(null)} className="inline-flex items-center gap-1 text-[13px] text-primary hover:underline"><ArrowLeft className="h-3.5 w-3.5" />Something else</button>
          <div className="grid gap-2">
            {templates.map((t) => (
              <button key={t.id} type="button" disabled={!!t.unavailable} onClick={() => onPick(t)} data-testid={`template-${t.id}`}
                className={cn("rounded-xl border border-border p-4 text-left transition-colors", t.unavailable ? "cursor-not-allowed opacity-60" : "hover:border-primary hover:bg-primary/5")}>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-[14px] font-medium">{fromServer(t.name)}</span>
                  {t.verified ? <Badge tone="success"><BadgeCheck className="h-3 w-3" />Tested</Badge> : <Badge>Not tested with a live account yet</Badge>}
                  {iso && t.countries.includes(iso) && <Badge tone="info">Your country</Badge>}
                </span>
                <span className="mt-1 block text-[12.5px] text-muted-fg">{fromServer(t.description)}</span>
                {t.unavailable && <span className="mt-1 block text-[12.5px] text-warning">{t.unavailable}</span>}
                {t.docs_url && (
                  <a href={t.docs_url} target="_blank" rel="noreferrer noopener" onClick={(e) => e.stopPropagation()} className="mt-1 inline-flex items-center gap-0.5 text-[12px] text-primary hover:underline">
                    Provider's guide<ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function rank(t: TrunkTemplate, iso: string | undefined) {
  if (iso && t.countries.includes(iso)) return 0;
  return t.countries.includes("*") ? 1 : 2;
}
