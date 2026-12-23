import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fe } from "@/components/admin";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Label, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { errorText } from "@/lib/api";
import { TIME_OFF_LABEL, workforce, type TimeOffKind, type WorkforceAgent } from "@/lib/workforce";
import { ymd } from "@/lib/zone";

/** An agent asks for time off, or (with `agents`) a planner enters it for one of them, approved at once. */
export function TimeOffDialog({ tid, agents, onClose }: { tid: string; agents?: WorkforceAgent[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [agent, setAgent] = useState("");
  const [kind, setKind] = useState<TimeOffKind>(agents ? "sick" : "vacation");
  const [from, setFrom] = useState(ymd());
  const [to, setTo] = useState(ymd());
  const [part, setPart] = useState(false);
  const [start, setStart] = useState("09:00");
  const [end, setEnd] = useState("12:00");
  const [note, setNote] = useState("");
  const save = useMutation({
    mutationFn: () => {
      const b = { kind, from, to: part ? from : to, ...(part ? { start, end } : {}), note: note.trim() || null };
      return agents ? workforce.addTimeOff(tid, { ...b, agent_id: agent }) : workforce.askTimeOff(tid, b);
    },
    onSuccess: () => { toast.success(agents ? "Time off added" : "Request sent to your supervisor"); void qc.invalidateQueries({ queryKey: ["workforce", tid] }); onClose(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Dialog open onOpenChange={(v) => !v && onClose()} title={agents ? "Add time off" : "Ask for time off"}
      description={agents ? "For an agent who called in sick, or days agreed in person. It is approved right away." : "Your supervisor sees the request and approves or declines it."}
      footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button loading={save.isPending} disabled={!from || (!part && !to) || (part && (!start || !end)) || (!!agents && !agent)} onClick={() => save.mutate()}>{agents ? "Add time off" : "Send request"}</Button></>}>
      <div className="space-y-4">
        {agents && <Field label="Agent" htmlFor="off-agent"><Select id="off-agent" value={agent} placeholder="Pick an agent" onValueChange={setAgent} options={agents.filter((a) => a.enabled).map((a) => ({ value: a.id, label: a.name }))} /></Field>}
        <Field label="Kind" htmlFor="off-kind"><Select id="off-kind" value={kind} onValueChange={(v) => setKind(v as TimeOffKind)} options={Object.entries(TIME_OFF_LABEL).map(([value, label]) => ({ value, label }))} /></Field>
        <div className="flex items-center gap-2.5"><Switch id="off-part" checked={part} onCheckedChange={setPart} /><Label htmlFor="off-part">Only part of a day</Label></div>
        <div className="grid grid-cols-2 gap-3">
          <Field label={part ? "Day" : "First day"} htmlFor="off-from" error={fe(save.error, "from")}><Input id="off-from" type="date" value={from} onChange={(e) => { setFrom(e.target.value); if (to < e.target.value) setTo(e.target.value); }} /></Field>
          {!part && <Field label="Last day" htmlFor="off-to" error={fe(save.error, "to")}><Input id="off-to" type="date" min={from} value={to} onChange={(e) => setTo(e.target.value)} /></Field>}
        </div>
        {part && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="From" htmlFor="off-start" error={fe(save.error, "start")}><Input id="off-start" type="time" value={start} onChange={(e) => setStart(e.target.value)} /></Field>
            <Field label="To" htmlFor="off-end" error={fe(save.error, "end")}><Input id="off-end" type="time" value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
          </div>
        )}
        <Field label="Note (optional)" htmlFor="off-note" hint="Do not write medical details here."><Textarea id="off-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}
