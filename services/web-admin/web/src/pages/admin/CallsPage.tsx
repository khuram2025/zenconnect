import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { CircleDot, PhoneCall, PhoneIncoming, PhoneMissed, Search } from "lucide-react";
import { api } from "@/lib/api";
import { useTenantId } from "@/lib/session";
import type { Cdr, Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import { EmptyState, PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { dateTime, duration } from "@/lib/format";

const CAUSE: Record<string, string> = {
  NORMAL_CLEARING: "Completed",
  ORIGINATOR_CANCEL: "Caller hung up",
  NO_ANSWER: "No answer",
  USER_BUSY: "Busy",
  NO_USER_RESPONSE: "Not reachable",
  CALL_REJECTED: "Rejected",
  UNALLOCATED_NUMBER: "Number not found",
};

export function CallsPage() {
  const tid = useTenantId();
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const query = useInfiniteQuery({
    queryKey: ["cdrs", tid, search],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<Cdr>>(`/tenants/${tid}/cdrs?limit=50&q=${encodeURIComponent(search)}${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Call history" description="Every call the PBX has handled, newest first. Records are written by the phone system and cannot be edited." />
      <Card>
        <form
          className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(q.trim());
          }}
        >
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-fg" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a number" className="pl-9" aria-label="Search calls by number" />
          </div>
          <Button type="submit" variant="secondary">Search</Button>
          {search && <Button type="button" variant="ghost" onClick={() => { setQ(""); setSearch(""); }}>Clear</Button>}
        </form>
        {query.isLoading ? (
          <div className="space-y-2 p-5">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
        ) : rows.length === 0 ? (
          <EmptyState icon={<PhoneCall />} title={search ? "No calls match this number" : "No calls recorded yet"} description={search ? undefined : "Calls appear here as soon as the PBX writes their records."} />
        ) : (
          <Table>
            <thead><tr><Th>Started</Th><Th>From</Th><Th>To</Th><Th>Result</Th><Th className="text-right">Talk time</Th><Th className="text-right">Total</Th><Th>Route</Th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const answered = !!c.answer_stamp;
                return (
                  <tr key={c.id} className="hover:bg-subtle/60">
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(c.start_stamp)}</Td>
                    <Td className="font-mono">{c.caller_id_number ?? "Unknown"}</Td>
                    <Td className="font-mono">{c.destination_number}</Td>
                    <Td>
                      <span className="inline-flex items-center gap-2">
                        {answered ? <PhoneIncoming className="h-4 w-4 text-success" /> : <PhoneMissed className="h-4 w-4 text-danger" />}
                        <span>{answered ? "Answered" : CAUSE[c.hangup_cause ?? ""] ?? c.hangup_cause ?? "Not answered"}</span>
                        {c.recorded && <Tip label="Recorded"><span><CircleDot className="h-3.5 w-3.5 text-danger" /></span></Tip>}
                      </span>
                    </Td>
                    <Td className="text-right tabular">{answered ? duration(c.billsec) : "–"}</Td>
                    <Td className="text-right tabular text-muted-fg">{duration(c.duration)}</Td>
                    <Td>{c.route_tag ? <Badge>{c.route_tag}</Badge> : <span className="text-muted-fg">Direct</span>}</Td>
                  </tr>
                );
              })}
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
