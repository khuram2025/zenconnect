import { useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { errorText } from "@/lib/api";
import { checkRecording } from "@/lib/deleteRecording";
import { dateTime, duration } from "@/lib/format";
import type { RecordingRow } from "@/lib/quality";
import { svc } from "@/lib/svc";
import type { Cdr, Page } from "@/lib/types";

export function DeleteRecordingDialog({ tid, call, close }: { tid: string; call: Cdr; close: () => void }) {
  const qc = useQueryClient();
  const path = "tenants/" + tid + "/recordings";
  const lookup = useQuery({
    queryKey: ["delete-recording", tid, call.id, call.call_uuid],
    gcTime: 0, retry: false, refetchOnWindowFocus: false,
    queryFn: async () => {
      const result = await svc<{items: RecordingRow[] | null; next_cursor?: string}>(
        "recordings", path + "?limit=100&call_id=" + encodeURIComponent(call.call_uuid)
      );
      if (result.next_cursor) throw new Error("Ambiguous recording");
      return checkRecording(call.call_uuid, result.items);
    },
  });
  const remove = useMutation({
    retry: false,
    mutationFn: async (id: string) => {
      const result = await svc<RecordingRow>("recordings", path + "/" + id, { method: "DELETE" });
      if (result.id !== id || result.status !== "deleted") throw new Error("Unconfirmed deletion");
    },
    onSuccess: async () => {
      const key = ["cdrs", tid];
      await qc.cancelQueries({ queryKey: key });
      qc.setQueriesData<InfiniteData<Page<Cdr>>>({ queryKey: key }, data => data && ({
        ...data, pages: data.pages.map(p => ({ ...p, items: p.items.map(c =>
          c.id === call.id ? { ...c, recorded: false } : c) })),
      }));
      qc.removeQueries({ queryKey: ["recording-review", tid, call.id] });
      void qc.invalidateQueries({ queryKey: ["rec", tid, call.call_uuid] });
      void qc.invalidateQueries({ queryKey: key });
      toast.success("Recording deleted. The call remains in history.");
      close();
    },
  });
  const id = lookup.data?.id;
  const problem = remove.isError ? errorText(remove.error) : lookup.isError ? errorText(lookup.error) : lookup.data?.error;
  return (
    <Dialog open onOpenChange={open => { if (!open && !remove.isPending) close(); }}
      title="Delete recording?"
      description="This permanently removes the audio file. You cannot undo this action."
      footer={<>
        <Button variant="secondary" disabled={remove.isPending} onClick={close}>Cancel</Button>
        <Button variant="danger" loading={remove.isPending} disabled={!id || lookup.isFetching || !!problem}
          onClick={() => { if (id && !remove.isPending) remove.mutate(id); }}>
          <Trash2 size={15}/>Delete recording
        </Button>
      </>}>
      <div className="rounded-xl border border-border bg-subtle px-4 py-3">
        <p className="break-words text-sm font-semibold">{call.caller_id_number || "Unknown"} → {call.destination_number || "Unknown"}</p>
        <p className="mt-1 text-xs text-muted-fg">Call #{call.id} · {dateTime(call.start_stamp)} · {duration(call.billsec)}</p>
      </div>
      <p className="mt-3 text-[13px] text-muted-fg">Call history and the audit log remain. This action does not erase separately stored transcripts or AI reports.</p>
      {lookup.isPending && <p role="status" className="mt-3 text-sm">Checking recording and legal hold…</p>}
      {problem && <p role="alert" className="mt-3 text-sm text-danger">{problem}</p>}
    </Dialog>
  );
}
