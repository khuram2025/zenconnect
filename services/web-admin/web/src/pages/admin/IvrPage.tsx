import { useState } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import { ServiceGate } from "@/lib/svc";
import { Badge } from "@/components/ui/badge";

/**
 * IVR builder. The IVR studio service ships its own visual editor (describe a flow in
 * words, edit it on a canvas, simulate calls, publish versions). The console serves it
 * same-origin through /api/v1/svc-ui/ivr-studio/ and frames it here, so it uses the
 * console's sign-in and the service proxy; the browser never holds a service token.
 */
export function IvrPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const [loaded, setLoaded] = useState(false);
  const canPublish = roles.has("tenant_admin") || roles.has("platform_admin");
  const canEdit = canPublish || roles.has("developer");
  const src = `/api/v1/svc-ui/ivr-studio/index.html?tenant=${encodeURIComponent(tid)}`;

  return (
    <div className="flex h-full flex-col px-6 pb-6 pt-6">
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">IVR builder</h1>
          <p className="mt-1 max-w-3xl text-[13.5px] text-muted-fg">
            Describe a call flow in words, adjust it on the canvas, test it and publish. Older versions are kept for rollback, and calls in progress finish on the version they started with.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={canPublish ? "success" : "neutral"}>{canPublish ? "You can edit and publish" : canEdit ? "You can edit; an admin publishes" : "View only"}</Badge>
          <a href={src} target="_blank" rel="noopener" className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-muted-fg transition-colors hover:bg-muted hover:text-fg">
            <ExternalLink className="h-3.5 w-3.5" />
            Open full screen
          </a>
        </div>
      </div>
      <ServiceGate service="ivr-studio">
        <div className="relative min-h-[560px] flex-1 overflow-hidden rounded-xl border border-border bg-card shadow-sm">
          {!loaded && (
            <div className="absolute inset-0 flex items-center justify-center gap-2 text-[13px] text-muted-fg">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading the IVR builder…
            </div>
          )}
          <iframe title="IVR builder" src={src} onLoad={() => setLoaded(true)} className="h-full w-full border-0" />
        </div>
      </ServiceGate>
    </div>
  );
}
