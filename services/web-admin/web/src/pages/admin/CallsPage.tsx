import { Fragment, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { FileText, PhoneCall, PhoneIncoming, PhoneMissed, Play, Search, X } from "lucide-react";
import { api } from "@/lib/api";
import { rolesIn, useMe, useTenantId } from "@/lib/session";
import type { Cdr, Page } from "@/lib/types";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tip } from "@/components/ui/tooltip";
import { CallDetail } from "@/components/CallDetail";
import { useServiceAvailable } from "@/lib/svc";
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
  const [playing, setPlaying] = useState<string | null>(null);
  const { data: me } = useMe();
  const roles = rolesIn(me);
  const admin = roles.has("tenant_admin");
  const privileged = admin || roles.has("supervisor");
  const insights = useServiceAvailable("conv-intel");
  const query = useInfiniteQuery({
    queryKey: ["cdrs", tid, search],
    initialPageParam: "",
    queryFn: ({ pageParam }) => api<Page<Cdr>>(`/tenants/${tid}/cdrs?limit=50&q=${encodeURIComponent(search)}${pageParam ? `&cursor=${pageParam}` : ""}`),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <div className="mx-auto max-w-7xl px-6 py-8">
      <PageHeader title="Call history" description="Every call the PBX has handled, newest first. Open a call for its recording, transcript, AI summary and quality score. Records are written by the phone system and cannot be edited. Playing a recording is written to the audit log." />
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
            <thead><tr><Th>Started</Th><Th>From</Th><Th>To</Th><Th>Result</Th><Th className="text-right">Talk time</Th><Th className="text-right">Total</Th><Th>Route</Th><Th className="w-px text-right">Recording</Th></tr></thead>
            <tbody>
              {rows.map((c) => {
                const answered = !!c.answer_stamp;
                return (
                  <Fragment key={c.id}>
                  <tr className={playing === c.id ? "bg-subtle/60" : "hover:bg-subtle/60"}>
                    <Td className="whitespace-nowrap tabular text-muted-fg">{dateTime(c.start_stamp)}</Td>
                    <Td className="font-mono">{c.caller_id_number ?? "Unknown"}</Td>
                    <Td className="font-mono">{c.destination_number}</Td>
                    <Td>
                      <span className="inline-flex items-center gap-2">
                        {answered ? <PhoneIncoming className="h-4 w-4 text-success" /> : <PhoneMissed className="h-4 w-4 text-danger" />}
                        <span>{answered ? "Answered" : CAUSE[c.hangup_cause ?? ""] ?? c.hangup_cause ?? "Not answered"}</span>
                      </span>
                    </Td>
                    <Td className="text-right tabular">{answered ? duration(c.billsec) : "–"}</Td>
                    <Td className="text-right tabular text-muted-fg">{duration(c.duration)}</Td>
                    <Td>{c.route_tag ? <Badge>{c.route_tag}</Badge> : <span className="text-muted-fg">Direct</span>}</Td>
                    <Td className="text-right">
                      {c.recorded || (answered && insights) ? (
                        <Tip label={playing === c.id ? "Close" : c.recorded ? "Play the recording and see the transcript" : "See the transcript"}>
                          <Button
                            variant={playing === c.id ? "secondary" : "ghost"}
                            size="sm"
                            aria-label={playing === c.id ? "Close call details" : `Open call from ${c.caller_id_number ?? "unknown"}`}
                            onClick={() => setPlaying((p) => (p === c.id ? null : c.id))}
                          >
                            {playing === c.id ? <X className="h-4 w-4" /> : c.recorded ? <Play className="h-4 w-4" /> : <FileText className="h-4 w-4" />}
                            {playing === c.id ? "Close" : c.recorded ? "Play" : "Details"}
                          </Button>
                        </Tip>
                      ) : (
                        <span className="whitespace-nowrap text-[12px] text-muted-fg">Not recorded</span>
                      )}
                    </Td>
                  </tr>
                  {playing === c.id && (
                    <tr className="bg-subtle/60">
                      <td colSpan={8} className="px-5 pb-3 pt-0">
                        <CallDetail
                          tid={tid}
                          callId={c.call_uuid}
                          audioSrc={c.recorded ? `/api/v1/tenants/${tid}/cdrs/${c.id}/recording` : undefined}
                          fallbackSeconds={c.billsec}
                          privileged={privileged}
                          admin={admin}
                          autoPlay={c.recorded}
                        />
                      </td>
                    </tr>
                  )}
                  </Fragment>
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
