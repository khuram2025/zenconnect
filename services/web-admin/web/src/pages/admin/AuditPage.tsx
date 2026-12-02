import { useInfiniteQuery } from "@tanstack/react-query";
import { FileClock } from "lucide-react";
import { api } from "@/lib/api";
import { useTenantId } from "@/lib/session";
import type { Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Avatar, EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime } from "@/lib/format";

interface Entry { id: string; action: string; target: string | null; detail: Record<string, unknown>; at: string; actor_user_id: string | null; actor_name: string | null }

const LABEL: Record<string, string> = {
  "auth.login": "Signed in",
  "auth.password_changed": "Changed own password",
  "pbx.extension_created": "Created extension",
  "pbx.extension_updated": "Updated extension",
  "pbx.extension_deleted": "Deleted extension",
  "pbx.extension_password_reset": "Reset SIP password",
  "admin.user_created": "Added user",
  "admin.user_updated": "Updated user",
  "admin.user_deleted": "Deleted user",
  "admin.user_password_reset": "Reset user password",
};

function summary(d: Record<string, unknown>) {
  const parts = Object.entries(d).filter(([k]) => k !== "actor_user_id").map(([k, v]) => `${k.replace(/_/g, " ")}: ${Array.isArray(v) ? v.join(", ") : String(v)}`);
  return parts.join(" · ");
}

export function AuditPage() {
  const tid = useTenantId();
  const query = useInfiniteQuery({
    queryKey: ["audit", tid],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<Entry>>(`/tenants/${tid}/audit?limit=50${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Audit log" description="Who changed what, and when. Entries cannot be edited or deleted." />
      <Card>
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : rows.length === 0 ? (
          <EmptyState icon={<FileClock />} title="No activity yet" />
        ) : (
          <Table>
            <thead><tr><Th>When</Th><Th>Who</Th><Th>Action</Th><Th>Target</Th><Th>Details</Th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-subtle/60">
                  <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(r.at)}</Td>
                  <Td>
                    <span className="inline-flex items-center gap-2 whitespace-nowrap">
                      <Avatar name={r.actor_name ?? "Platform admin"} size={22} />
                      {r.actor_name ?? <span className="text-muted-fg">Platform admin</span>}
                    </span>
                  </Td>
                  <Td className="whitespace-nowrap font-medium">{LABEL[r.action] ?? r.action}</Td>
                  <Td>{r.target && <Badge className="font-mono">{r.target.replace(/^web_user\/(.{8}).*/, "user/$1…")}</Badge>}</Td>
                  <Td className="max-w-[420px] truncate text-[12.5px] text-muted-fg">{summary(r.detail)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {query.hasNextPage && (
          <div className="flex justify-center border-t border-border p-3">
            <Button variant="ghost" loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>Load more</Button>
          </div>
        )}
      </Card>
    </div>
  );
}
