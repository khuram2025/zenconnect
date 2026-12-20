import { useLocation, useNavigate, useParams } from "react-router-dom";
import { tenantPath, useTenantId } from "@/lib/session";
import { CallRecord } from "@/components/intel/CallRecord";

/**
 * Call intelligence, one call (/intelligence/calls/<call id>). Opened from the calls list, which hands over
 * the list it was showing, so Back returns to the same filters and the arrows step through the same calls.
 */
export function CallRecordPage() {
  const tid = useTenantId();
  const { callId = "" } = useParams();
  const navigate = useNavigate();
  const { state } = useLocation() as { state: { ids?: string[]; back?: string } | null };
  const ids = state?.ids ?? [];
  const i = ids.indexOf(callId);
  const open = (id: string) => navigate(tenantPath(tid, `intelligence/calls/${id}`), { state, replace: true });
  return (
    <CallRecord key={callId} tid={tid} callId={callId} back={state?.back ?? tenantPath(tid, "intelligence")}
      previous={i >= 0 ? ids[i - 1] ?? null : undefined} next={i >= 0 ? ids[i + 1] ?? null : undefined} onOpen={open} />
  );
}
