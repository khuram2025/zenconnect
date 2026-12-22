import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, errorText } from "@/lib/api";
import { Card, CardHeader } from "@/components/ui/card";
import { Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/misc";

/** The language of the phone system's own voice (migration 158, routes/spoken-language.ts). */
export function SpokenLanguageCard({ tid, admin }: { tid: string; admin: boolean }) {
  const qc = useQueryClient();
  const key = ["spoken-language", tid];
  const q = useQuery({ queryKey: key, queryFn: () => api<{ language: string }>(`/tenants/${tid}/spoken-language`) });
  const save = useMutation({
    mutationFn: (language: string) => api<{ language: string }>(`/tenants/${tid}/spoken-language`, { method: "PUT", body: { language } }),
    onSuccess: (r) => { qc.setQueryData(key, r); toast.success("Saved. The phone system uses it from the next call."); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <Card>
      <CardHeader title="Spoken language" description="The language of the phone system's own voice: voicemail, and the short message when a call cannot go through. Your own recordings are not changed." />
      <div className="px-5 pb-5">
        {q.isLoading ? <Skeleton className="h-10" /> : (
          <Field label="Voice of the phone system" error={q.isError ? errorText(q.error) : undefined}
            hint="A caller who picked a language in a menu keeps it. A department can have its own language for its callers, and people hear their own mailbox in the language set for them in Users.">
            <div><Select className="max-w-xs" value={q.data?.language ?? "en"} disabled={!admin || q.isError || save.isPending} onValueChange={(v) => save.mutate(v)}
              options={[{ value: "en", label: "English" }, { value: "ar", label: "Arabic" }]} /></div>
          </Field>
        )}
      </div>
    </Card>
  );
}
