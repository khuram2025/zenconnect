import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Eraser, FileClock, ScanSearch, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { tenantPath, useTenantId } from "@/lib/session";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Field, Input } from "@/components/ui/input";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime } from "@/lib/format";
import { RetentionCard } from "@/components/privacy/RetentionCard";

// Customer data erasure (build plan P6-06, ADR 0034). Company admins name a customer by phone number or email
// address, preview what would change (a dry run), then erase. The request list shows counts and a fingerprint
// of the identifiers, never the identifiers themselves. Below it, Data retention (migration 108) sets how long each
// store keeps customer data.

type Counts = Record<string, number>;
interface Result {
  id: string; dry_run: boolean; status: "done" | "partial"; subject_hash: string; counts: Counts; kept: Record<string, unknown>;
  recordings: { id: string; legal_hold: boolean }[] | { deleted: number; on_legal_hold: string[]; not_deleted: string[] };
}
interface Request {
  id: string; kind: "erase" | "dry_run"; subject_hash: string; status: "done" | "partial" | "failed"; counts: Counts;
  kept: Record<string, unknown>; reference: string | null; created_at: string;
}

/** What each count means, in the order shown. "erase" rows are deleted, "mask" rows kept with the number hidden. */
const ROWS: { key: string; label: string; how: "erase" | "mask" }[] = [
  { key: "customers", label: "Customer records (with merged ones)", how: "erase" },
  { key: "chats", label: "Chats and their messages", how: "erase" },
  { key: "transcripts", label: "Call transcripts, summaries and scores", how: "erase" },
  { key: "recordings", label: "Call recordings", how: "erase" },
  { key: "surveys", label: "Chat surveys", how: "erase" },
  { key: "campaign_records", label: "Campaign records and attempts", how: "erase" },
  { key: "campaign_best_hours", label: "Best time to call statistics", how: "erase" },
  { key: "callback_requests", label: "Callback requests", how: "erase" },
  { key: "reminders", label: "Reminders and scheduled messages", how: "erase" },
  { key: "directory_contacts", label: "Directory contacts", how: "erase" },
  { key: "favourites", label: "Agents' saved numbers", how: "erase" },
  { key: "action_results", label: "Connector results (CRM look-ups and actions)", how: "erase" },
  { key: "webhook_payloads", label: "Webhook payloads", how: "erase" },
  { key: "webhooks_dropped", label: "Webhooks not yet sent", how: "erase" },
  { key: "call_records", label: "Call records", how: "mask" },
  { key: "report_calls", label: "Reporting calls", how: "mask" },
  { key: "billing_rows", label: "Billing rows", how: "mask" },
  { key: "queue_contacts", label: "Queue contacts", how: "mask" },
  { key: "chat_queue_contacts", label: "Chat queue contacts", how: "mask" },
  { key: "call_surveys", label: "Post-call surveys", how: "mask" },
  { key: "report_conversations", label: "Reporting conversations (customer link removed)", how: "mask" },
];

const split = (s: string) => s.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);
const total = (c: Counts) => ROWS.reduce((n, r) => n + (Number(c[r.key]) || 0), 0);

function Outcome({ r }: { r: Result }) {
  const held = Array.isArray(r.recordings) ? r.recordings.filter((x) => x.legal_hold).length : r.recordings.on_legal_hold.length;
  const failed = Array.isArray(r.recordings) ? 0 : r.recordings.not_deleted.length;
  const kept = r.kept as Record<string, number>;
  const shown = ROWS.filter((x) => Number(r.counts[x.key]) > 0);
  return (
    <div data-testid="privacy-result" className="mt-5 rounded-xl border border-border">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 text-[13.5px] font-medium">
        {r.dry_run ? "Preview: nothing has been changed yet" : r.status === "done" ? "Erased" : "Erased, with items left to handle"}
        <Badge tone={r.dry_run ? "neutral" : r.status === "done" ? "success" : "warning"}>{r.dry_run ? "dry run" : r.status}</Badge>
        <span className="ml-auto font-mono text-[11.5px] text-muted-fg" title="Fingerprint of what you entered; the identifiers themselves are not kept">#{r.subject_hash.slice(0, 12)}</span>
      </div>
      {shown.length === 0 ? (
        <p className="px-4 py-4 text-[13px] text-muted-fg">Nothing in the system matches. Check the number or address, or try another written form.</p>
      ) : (
        <Table>
          <thead><tr><Th>Data</Th><Th className="text-right">Items</Th><Th>What happens</Th></tr></thead>
          <tbody>
            {shown.map((x) => (
              <tr key={x.key}>
                <Td>{x.label}</Td>
                <Td className="text-right tabular">{Number(r.counts[x.key]).toLocaleString()}</Td>
                <Td className="text-muted-fg">{x.how === "erase" ? "Deleted" : "Kept for the business, number hidden, name removed"}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <ul className="space-y-1 border-t border-border px-4 py-3 text-[12.5px] text-muted-fg">
        {Number(kept.do_not_call) > 0 && <li>Kept on the do-not-call list ({kept.do_not_call}), so the customer is not called again.</li>}
        {Number(kept.call_block_lists) > 0 && <li>Kept on call block lists ({kept.call_block_lists}).</li>}
        {held > 0 && <li className="text-warning">{held} recording{held > 1 ? "s are" : " is"} on legal hold and {r.dry_run ? "will be" : "was"} kept. Clear the hold in Recordings, then erase again.</li>}
        {failed > 0 && <li className="text-danger">{failed} recording{failed > 1 ? "s" : ""} could not be deleted (still recording or the recordings service did not answer). Erase again later.</li>}
        {Number(kept.recording_files_outside_service) > 0 && <li>{kept.recording_files_outside_service} older recording file(s) are not managed by the recordings service; ask your administrator to remove them.</li>}
        <li>The audit log keeps an entry for this request with the fingerprint above, never the number or address.</li>
      </ul>
    </div>
  );
}

export function PrivacyPage() {
  const tid = useTenantId();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [phones, setPhones] = useState("");
  const [emails, setEmails] = useState("");
  const [reference, setReference] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [previewOf, setPreviewOf] = useState("");
  const [confirm, setConfirm] = useState(false);
  const body = (dry: boolean) => ({
    phones: split(phones), emails: split(emails), dry_run: dry, ...(reference.trim() ? { reference: reference.trim() } : {}),
  });
  const key = JSON.stringify([split(phones), split(emails)]);
  const requests = useQuery({ queryKey: ["privacy", tid], queryFn: () => api<{ items: Request[] }>(`/tenants/${tid}/privacy/requests`) });
  const run = useMutation({
    mutationFn: (dry: boolean) => api<Result>(`/tenants/${tid}/privacy/erase`, { method: "POST", body: body(dry) }),
    onSuccess: (r) => {
      setResult(r);
      setConfirm(false);
      void qc.invalidateQueries({ queryKey: ["privacy", tid] });
      if (r.dry_run) setPreviewOf(key);
      else {
        setPreviewOf("");
        toast.success(r.status === "done" ? "The customer's data has been erased" : "Erased; some recordings still need attention");
      }
    },
    onError: (e) => { setConfirm(false); toast.error(errorText(e)); },
  });
  const named = split(phones).length + split(emails).length > 0;
  const canErase = !!result?.dry_run && previewOf === key && total(result.counts) > 0;

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <PageHeader title="Customer data" description="Erase one customer's personal data when they ask, and set how long customer data is kept. Preview first; erasing cannot be undone."
        actions={<Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit"))}><ArrowLeft className="size-4" /> Audit log</Button>} />
      <Card className="mb-6 p-5">
        <form className="grid gap-4 md:grid-cols-3" onSubmit={(e) => { e.preventDefault(); if (named) run.mutate(true); }}>
          <Field label="Phone numbers" htmlFor="pv-phones" hint="Any written form; separate several with commas">
            <Input id="pv-phones" value={phones} onChange={(e) => setPhones(e.target.value)} placeholder="+1 555 010 0000" autoComplete="off" />
          </Field>
          <Field label="Email addresses" htmlFor="pv-emails" hint="Separate several with commas">
            <Input id="pv-emails" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="name@example.com" autoComplete="off" />
          </Field>
          <Field label="Your reference (optional)" htmlFor="pv-ref" hint="E.g. the request's ticket number; it is kept">
            <Input id="pv-ref" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={120} autoComplete="off" />
          </Field>
          <div className="flex flex-wrap gap-2 md:col-span-3">
            <Button type="submit" variant="secondary" disabled={!named} loading={run.isPending && run.variables === true}><ScanSearch className="size-4" /> Preview</Button>
            <Button type="button" variant="danger" disabled={!canErase} onClick={() => setConfirm(true)} title={canErase ? undefined : "Preview first"}>
              <Eraser className="size-4" /> Erase permanently
            </Button>
          </div>
        </form>
        {result && <Outcome r={result} />}
      </Card>

      <Card>
        <div className="flex items-center gap-2 border-b border-border px-4 py-3 text-[14px] font-semibold"><ShieldCheck className="size-4 text-muted-fg" /> Requests</div>
        {requests.isLoading ? <div className="space-y-2 p-5">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-9" />)}</div>
          : (requests.data?.items.length ?? 0) === 0 ? <EmptyState icon={<FileClock />} title="No requests yet" />
          : (
            <Table data-testid="privacy-requests">
              <thead><tr><Th>When</Th><Th>Kind</Th><Th>Reference</Th><Th className="text-right">Items</Th><Th>Fingerprint</Th></tr></thead>
              <tbody>
                {requests.data!.items.map((r) => (
                  <tr key={r.id}>
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(r.created_at)}</Td>
                    <Td>{r.kind === "erase" ? <Badge tone={r.status === "done" ? "success" : "warning"}>Erased{r.status === "partial" ? " (partly)" : ""}</Badge> : <Badge>Preview</Badge>}</Td>
                    <Td>{r.reference ?? <span className="text-muted-fg">None</span>}</Td>
                    <Td className="text-right tabular">{total(r.counts).toLocaleString()}</Td>
                    <Td className="font-mono text-[12px] text-muted-fg">#{r.subject_hash.slice(0, 12)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
      </Card>

      <RetentionCard tid={tid} />

      <Dialog open={confirm} onOpenChange={setConfirm} title="Erase this customer's data?"
        description="This cannot be undone. Calls stay in reports with the number hidden; everything else about the customer is deleted."
        footer={<>
          <Button variant="secondary" onClick={() => setConfirm(false)}>Cancel</Button>
          <Button variant="danger" loading={run.isPending} onClick={() => run.mutate(false)}><Eraser className="size-4" /> Erase permanently</Button>
        </>}>
        <p className="text-[13px]">{total(result?.counts ?? {}).toLocaleString()} items will be deleted or masked.</p>
      </Dialog>
    </div>
  );
}
