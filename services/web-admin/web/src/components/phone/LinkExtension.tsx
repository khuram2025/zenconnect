import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Phone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { api, errorText, patch } from "@/lib/api";
import { rolesIn, useMe } from "@/lib/session";
import type { Extension, Page } from "@/lib/types";
import { cn } from "@/lib/cn";
import { tenantPath } from "@/lib/session";

/**
 * Shown where the phone would be when the signed-in account has no extension. A company admin
 * can link a free extension to themselves right here; everyone else is told who can.
 */
export function LinkExtension({ tid, compact, onDone }: { tid: string; compact?: boolean; onDone?: () => void }) {
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const own = !!me && me.user.tenant_id === tid;
  const canLink = own && me!.user.roles.includes("tenant_admin");
  const link = "font-medium text-primary underline-offset-2 hover:underline";

  let title = "No extension on your account";
  let body: React.ReactNode;
  if (!me) body = null;
  else if (!own) {
    title = "Platform accounts have no extension";
    body = (
      <>
        You are signed in with a platform account, which is not part of this company, so it can't make or take calls here.
        {roles.has("tenant_admin") && (
          <> To use the phone, add yourself as a user of this company in <Link className={link} to={tenantPath(tid, "users")} onClick={onDone}>Users</Link> with an extension, and sign in with that account.</>
        )}
      </>
    );
  } else if (canLink) {
    body = "Pick one of your company's free extensions to make and take calls from this browser, the desktop app or a desk phone.";
  } else {
    body = "Ask an administrator to link an extension to your account. You can then make and take calls from this browser.";
  }

  return (
    <div className={cn("text-center", compact ? "space-y-3 py-2" : "mx-auto max-w-md space-y-4 py-10")} data-testid="link-extension">
      <span className={cn("mx-auto flex items-center justify-center rounded-full bg-muted text-muted-fg", compact ? "h-10 w-10" : "h-12 w-12")}><Phone className="h-5 w-5" /></span>
      <div>
        <div className={cn("font-semibold", compact ? "text-[13.5px]" : "text-[15px]")}>{title}</div>
        <p className={cn("mt-1 text-muted-fg", compact ? "text-[12.5px]" : "text-[13px]")}>{body}</p>
      </div>
      {canLink && <PickExtension tid={tid} userId={me!.user.id} onDone={onDone} />}
    </div>
  );
}

function PickExtension({ tid, userId, onDone }: { tid: string; userId: string; onDone?: () => void }) {
  const qc = useQueryClient();
  const exts = useQuery({ queryKey: ["extensions", tid], queryFn: () => api<Page<Extension>>(`/tenants/${tid}/extensions`) });
  const free = (exts.data?.items ?? []).filter((e) => !e.user_id).sort((a, b) => a.extension.localeCompare(b.extension, undefined, { numeric: true }));
  const [pick, setPick] = useState("");
  useEffect(() => {
    if (!pick && free[0]) setPick(free[0].id);
  }, [pick, free]);
  const save = useMutation({
    mutationFn: (id: string) => patch(`/tenants/${tid}/users/${userId}`, { sip_subscriber_id: id }),
    onSuccess: async () => {
      const ext = free.find((e) => e.id === pick)?.extension;
      toast.success(ext ? `Extension ${ext} is now yours` : "Extension linked");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["me"] }),
        qc.invalidateQueries({ queryKey: ["extensions", tid] }),
        qc.invalidateQueries({ queryKey: ["users", tid] }),
      ]);
      onDone?.();
    },
    onError: (e) => toast.error(errorText(e)),
  });

  if (exts.isPending) return <p className="text-[12.5px] text-muted-fg">Loading extensions…</p>;
  if (exts.isError) return <p className="text-[12.5px] text-danger">{errorText(exts.error)}</p>;
  if (!free.length) {
    return (
      <p className="text-[12.5px] text-muted-fg">
        Every extension is already in use.{" "}
        <Link to={tenantPath(tid, "extensions")} onClick={onDone} className="font-medium text-primary underline-offset-2 hover:underline">Add an extension</Link>, then come back here.
      </p>
    );
  }
  return (
    <div className="space-y-2 text-left">
      <label htmlFor="link-ext" className="text-[12.5px] font-medium">Your extension</label>
      <div className="flex gap-2">
        <Select
          id="link-ext"
          value={pick}
          onValueChange={setPick}
          options={free.map((e) => ({ value: e.id, label: `${e.extension}${e.display_name ? ` · ${e.display_name}` : ""}` }))}
          className="flex-1"
        />
        <Button onClick={() => pick && save.mutate(pick)} loading={save.isPending} disabled={!pick} data-testid="link-extension-save">
          Use this extension
        </Button>
      </div>
      <p className="text-[12px] text-muted-fg">
        You can change it later in <Link to={tenantPath(tid, "users")} onClick={onDone} className="font-medium text-primary underline-offset-2 hover:underline">Users</Link>, or{" "}
        <Link to={tenantPath(tid, "extensions")} onClick={onDone} className="font-medium text-primary underline-offset-2 hover:underline">add a new extension</Link>.
      </p>
    </div>
  );
}
