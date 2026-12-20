import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, RotateCcw, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { api, errorText, post } from "@/lib/api";
import { rolesIn, tenantPath, useMe, useTenantId } from "@/lib/session";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { PageHeader, Skeleton, Table, Td, Th } from "@/components/ui/misc";
import { AccessReportCard } from "@/components/AccessReport";
import { SsoCard } from "@/components/SsoSettings";
import { SignInRulesCard } from "@/components/SignInRules";
import { SupervisorScopeCard } from "@/components/SupervisorScope";
import { DirectorySyncCard } from "@/components/DirectorySync";
import { MfaOn } from "@/components/TwoStep";

// Sign-in and access (build plan P6-05, ADR 0035). The company's rule for two-step sign-in (migration 111), who of
// its administrators has it, a reset for someone who lost their phone, password and session rules (113), single
// sign-on providers (112), and the access report: who can do what.

interface Security {
  mfa_required_for_admins: boolean; updated_at: string | null; platform_admins_required: boolean; secrets_encrypted: boolean;
  admins: { id: string; email: string; display_name: string; disabled: boolean; mfa_enabled: boolean }[];
}

export function SecurityPage() {
  const tid = useTenantId();
  const { data: me } = useMe();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["security", tid], queryFn: () => api<Security>(`/tenants/${tid}/security`) });
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState<Security["admins"][number] | null>(null);
  const s = q.data;
  const missing = s ? s.admins.filter((a) => !a.disabled && !a.mfa_enabled) : [];
  // Auditors (migration 116) read this page; only administrators change it.
  const readOnly = !rolesIn(me).has("tenant_admin");

  async function setRequired(v: boolean) {
    setSaving(true);
    try {
      await api(`/tenants/${tid}/security`, { method: "PUT", body: { mfa_required_for_admins: v } });
      toast.success(v ? "Administrators now need two-step sign-in" : "Two-step sign-in is optional for administrators");
      await qc.invalidateQueries({ queryKey: ["security", tid] });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-5xl px-6 py-8">
      <PageHeader title="Sign-in and access" description="How people sign in, and who can do what in this company."
        actions={<Button variant="secondary" onClick={() => navigate(tenantPath(tid, "audit"))}><ArrowLeft className="size-4" /> Audit log</Button>} />
      {readOnly && (
        <p className="mb-4 rounded-lg border border-border px-3 py-2.5 text-[13px]" data-testid="security-read-only">You can read these settings and the report. Only administrators change them.</p>
      )}
      <Card data-testid="security-mfa">
        <CardHeader title="Two-step sign-in" description="After the password, a 6-digit code from an authenticator app. Each person turns it on under Account." />
        <CardBody className="space-y-5">
          {!s ? <Skeleton className="h-24" /> : (
            <>
              <div className="flex items-start gap-3">
                <Switch id="mfa-required" checked={s.mfa_required_for_admins} disabled={saving || readOnly} onCheckedChange={setRequired} />
                <label htmlFor="mfa-required" className="text-[13.5px]">
                  <span className="font-medium">Require it for administrators</span>
                  <span className="block text-[12.5px] text-muted-fg">
                    Administrators without it set it up the next time they sign in. People already signed in stay signed in until their session ends.
                  </span>
                </label>
              </div>
              {s.mfa_required_for_admins && missing.length > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2.5 text-[13px]">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  {missing.length === 1 ? "1 administrator has" : `${missing.length} administrators have`} not set it up yet; they will be asked at their next sign-in.
                </div>
              )}
              <Table>
                <thead><tr><Th>Administrator</Th><Th>Two-step sign-in</Th><Th className="w-40" /></tr></thead>
                <tbody>
                  {s.admins.map((a) => (
                    <tr key={a.id} className={a.disabled ? "opacity-60" : undefined}>
                      <Td>
                        <div className="font-medium">{a.display_name}{a.id === me?.user.id && <span className="ml-1.5 text-[12px] font-normal text-muted-fg">(you)</span>}</div>
                        <div className="text-[12.5px] text-muted-fg">{a.email}</div>
                      </Td>
                      <Td>{a.mfa_enabled ? <MfaOn /> : <Badge tone={s.mfa_required_for_admins ? "warning" : "neutral"}>Off</Badge>}</Td>
                      <Td className="text-right">
                        {!readOnly && a.mfa_enabled && a.id !== me?.user.id && (
                          <Button variant="ghost" size="sm" onClick={() => setResetting(a)}><RotateCcw className="h-4 w-4" />Reset</Button>
                        )}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              <p className="text-[12.5px] text-muted-fg">
                System administrators: {s.platform_admins_required ? "required by the appliance setting" : "optional (appliance setting MFA_REQUIRE_PLATFORM_ADMIN)"}.
                {" "}Stored keys: {s.secrets_encrypted ? "encrypted with the appliance key" : "kept in a table only the sign-in functions can read (set MFA_ENCRYPTION_KEY to encrypt them too)"}.
              </p>
            </>
          )}
        </CardBody>
      </Card>

      <SignInRulesCard tid={tid} readOnly={readOnly} />

      <SsoCard tid={tid} readOnly={readOnly} />

      <SupervisorScopeCard tid={tid} readOnly={readOnly} />
      <DirectorySyncCard tid={tid} readOnly={readOnly} />

      <AccessReportCard tid={tid} />

      <Dialog
        open={!!resetting}
        onOpenChange={(v) => !v && setResetting(null)}
        title={`Reset two-step sign-in for ${resetting?.display_name}?`}
        description="Use this when they lost their phone. Their authenticator and recovery codes stop working. If it is required for them, they set it up again at their next sign-in. The audit log records the reset."
        footer={<>
          <Button variant="secondary" onClick={() => setResetting(null)}>Cancel</Button>
          <Button variant="danger" onClick={async () => {
            try {
              await post(`/tenants/${tid}/users/${resetting!.id}/mfa/reset`);
              toast.success(`Two-step sign-in reset for ${resetting!.display_name}`);
              await qc.invalidateQueries({ queryKey: ["security", tid] });
              await qc.invalidateQueries({ queryKey: ["users", tid] });
            } catch (e) {
              toast.error(errorText(e));
            }
            setResetting(null);
          }}>Reset</Button>
        </>}
      />
    </div>
  );
}
