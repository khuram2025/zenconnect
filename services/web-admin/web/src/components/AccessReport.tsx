// The access report (build plan P6-05): who in the company can do what. Server: routes/access.ts.
import { fromServer } from "@/i18n";
import { useQuery } from "@tanstack/react-query";
import { Check, Download, Minus } from "lucide-react";
import { api } from "@/lib/api";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { MfaOn } from "@/components/TwoStep";
import { ROLE_LABEL, type Role } from "@/lib/types";
import { relative } from "@/lib/format";

interface Report {
  generated_at: string;
  capabilities: { key: string; label: string; roles: Role[] }[];
  people: {
    id: string; email: string; display_name: string; roles: Role[]; disabled: boolean; last_login_at: string | null; extension: string | null;
    mfa_enabled: boolean; sso?: boolean; recording_playback: boolean; recording_delete: boolean; member_of: string[]; supervisor_of: string[]; sees?: "company" | "own_queues"; can: string[];
  }[];
  api_keys: { name: string; scopes: string[]; created_by: string | null; last_used_at: string | null; revoked_at: string | null; expires_at: string | null }[];
  notes: string[];
}

export function AccessReportCard({ tid }: { tid: string }) {
  const q = useQuery({ queryKey: ["access-report", tid], queryFn: () => api<Report>(`/tenants/${tid}/access-report`) });
  const r = q.data;
  const yes = <Check className="mx-auto h-4 w-4 text-success" aria-label="yes" />;
  const no = <Minus className="mx-auto h-4 w-4 text-muted-fg/60" aria-label="no" />;
  return (
    <Card className="mt-5" data-testid="access-report">
      <CardHeader
        title="Who can do what"
        description="Each person's roles turned into what they can do in the console, with their two-step sign-in, recording rights and queues. Opening or downloading this report is recorded in the audit log."
        action={<Button variant="secondary" size="sm" onClick={() => window.location.assign(`/api/v1/tenants/${tid}/access-report.csv`)}><Download className="h-4 w-4" />Download CSV</Button>}
      />
      {!r ? <CardBody><Skeleton className="h-40" /></CardBody> : (
        <>
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th className="min-w-56">Person</Th>
                  <Th>Two-step</Th>
                  {r.capabilities.map((c) => <Th key={c.key} className="min-w-24 text-center text-[11.5px] leading-tight">{c.label}</Th>)}
                  <Th className="min-w-24 text-center text-[11.5px] leading-tight">Play recordings</Th>
                  <Th className="min-w-40">Queues</Th>
                </tr>
              </thead>
              <tbody>
                {r.people.map((p) => (
                  <tr key={p.id} className={p.disabled ? "opacity-60" : undefined}>
                    <Td>
                      <div className="font-medium">{p.display_name}{p.disabled && <Badge className="ml-1.5">Disabled</Badge>}</div>
                      <div className="text-[12px] text-muted-fg">{p.email} · {p.roles.map((x) => ROLE_LABEL[x] ?? x).join(", ")} · signed in {relative(p.last_login_at)}</div>
                    </Td>
                    <Td>{p.mfa_enabled ? <MfaOn /> : <Badge>Off</Badge>}{p.sso && <div className="mt-1 text-[11.5px] text-muted-fg">Single sign-on</div>}</Td>
                    {r.capabilities.map((c) => <Td key={c.key} className="text-center">{p.can.includes(c.key) ? yes : no}</Td>)}
                    <Td className="text-center">{p.recording_playback && !p.disabled ? yes : no}</Td>
                    <Td className="text-[12.5px]">
                      {p.member_of.length ? <div>Answers: {p.member_of.join(", ")}</div> : null}
                      {p.supervisor_of.length ? <div>Supervises: {p.supervisor_of.join(", ")}</div> : null}
                      {p.sees === "own_queues" && <div className="font-medium">Sees only the queues they supervise</div>}
                      {!p.member_of.length && !p.supervisor_of.length && <span className="text-muted-fg">None</span>}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
          <CardBody className="space-y-2 border-t border-border text-[12.5px] text-muted-fg">
            <div>API keys: {r.api_keys.filter((k) => !k.revoked_at).length} active{r.api_keys.length ? ` (${r.api_keys.filter((k) => !k.revoked_at).map((k) => `${k.name}: ${k.scopes.join(", ")}`).join("; ")})` : ""}.</div>
            {r.notes.map((n) => <div key={n}>{fromServer(n)}</div>)}
          </CardBody>
        </>
      )}
    </Card>
  );
}
