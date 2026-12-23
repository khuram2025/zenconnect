import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { SECURITY_READERS, requireTenant, type Role } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import { parse, z } from "../lib/validate.js";
import { csvCell } from "../lib/csv.js";

// The access report (build plan P6-05, ADR 0035 section 5): who in a company can do what. Each person's roles map to
// the console's capabilities below, plus what is set per person (recording playback and deletion, two-step sign-in,
// queues) and the company's API keys. server/test/access.test.ts calls each capability's probe as every role and
// fails when the table and the routes disagree, so the report stays true when a route's roles change.

export interface Capability {
  key: string;
  label: string;
  roles: Role[];
  /** A request that needs exactly this capability: allowed unless 403. ":tid" is the company. */
  probe?: { method: "GET" | "POST" | "PUT"; url: string; body?: unknown };
  /** For a capability another service decides: where its role list lives (and the test that checks it). */
  service?: string;
}

export const CAPABILITIES: Capability[] = [
  { key: "people_and_security", label: "Add people, give roles, set sign-in rules", roles: ["tenant_admin"],
    probe: { method: "PUT", url: "/tenants/:tid/security", body: {} } },
  { key: "directory_sync", label: "Set directory sync rules (groups to roles)", roles: ["tenant_admin"],
    probe: { method: "PUT", url: "/tenants/:tid/directory-sync", body: {} } },
  { key: "security_review", label: "Read sign-in rules, single sign-on and this report", roles: ["tenant_admin", "auditor"],
    probe: { method: "GET", url: "/tenants/:tid/access-report" } },
  { key: "phone_system", label: "Change extensions, lines, routing and IVRs", roles: ["tenant_admin"],
    probe: { method: "POST", url: "/tenants/:tid/extensions", body: {} } },
  { key: "audit_log", label: "Read the audit log and settings history", roles: ["tenant_admin", "auditor"],
    probe: { method: "GET", url: "/tenants/:tid/audit" } },
  { key: "customer_data", label: "Erase customer data, set retention", roles: ["tenant_admin"],
    probe: { method: "POST", url: "/tenants/:tid/privacy/erase", body: {} } },
  { key: "view_setup", label: "See extensions and lines", roles: ["tenant_admin", "supervisor"],
    probe: { method: "GET", url: "/tenants/:tid/extensions" } },
  { key: "analytics", label: "Call analytics and team call history", roles: ["tenant_admin", "supervisor", "quality"],
    probe: { method: "GET", url: "/tenants/:tid/analytics/calls/summary" } },
  { key: "workforce", label: "Plan shifts, watch adherence, approve time off and trades", roles: ["tenant_admin", "supervisor"],
    probe: { method: "GET", url: "/tenants/:tid/workforce/settings" } },
  { key: "coaching", label: "Coach agents, review their calls", roles: ["tenant_admin", "supervisor", "quality"],
    probe: { method: "GET", url: "/tenants/:tid/coaching/moments" } },
  { key: "live", label: "Watch live calls and queues", roles: ["tenant_admin", "supervisor", "agent"],
    probe: { method: "GET", url: "/tenants/:tid/live/snapshot" } },
  { key: "agent_desktop", label: "Take queue calls and chats", roles: ["tenant_admin", "supervisor", "agent"],
    probe: { method: "PUT", url: "/tenants/:tid/agent/state", body: {} } },
  { key: "phone", label: "Calls, voicemail, team chat and meetings", roles: ["tenant_admin", "supervisor", "agent", "developer"],
    probe: { method: "GET", url: "/tenants/:tid/directory" } },
  { key: "quality_reviews", label: "Score calls, scorecards and quality reports", roles: ["tenant_admin", "supervisor", "quality"],
    service: "conv-intel (qa roles in services/conv-intel/internal/server/server.go)" },
  { key: "api_keys", label: "Create API keys", roles: ["tenant_admin", "developer", "integration_admin"],
    probe: { method: "GET", url: "/tenants/:tid/api-keys" } },
  { key: "integrations", label: "Connect other systems, webhooks", roles: ["tenant_admin", "integration_admin"],
    service: "integrations (admins in services/integrations/internal/server/server.go)" },
];

const ROLE_NAME: Record<Role, string> = {
  platform_admin: "System administrator", tenant_admin: "Administrator", supervisor: "Supervisor", agent: "Agent", developer: "Developer",
  quality: "Quality reviewer", integration_admin: "Integration administrator", auditor: "Auditor",
};

interface Person {
  id: string; email: string; display_name: string; roles: Role[]; disabled: boolean; last_login_at: string | null;
  extension: string | null; mfa_enabled: boolean; sso: boolean; recording_playback: boolean; recording_delete: boolean;
  member_of: string[]; supervisor_of: string[];
}

export async function accessRoutes(api: FastifyInstance, ctx: Ctx) {
  const load = (tid: string, actor: string, format: "json" | "csv") => ctx.db.tenant(tid, async (c) => {
    const people = (await c.query<Person>(
      `SELECT u.id, u.email, u.display_name, u.roles, u.disabled, u.last_login_at, s.username AS extension,
              EXISTS (SELECT 1 FROM auth_mfa m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL) AS mfa_enabled,
              EXISTS (SELECT 1 FROM auth_sso_identities i WHERE i.user_id = u.id) AS sso,
              u.recording_playback_allowed AS recording_playback,
              (u.recording_playback_allowed AND u.recording_delete_allowed AND 'tenant_admin' = ANY (u.roles)) AS recording_delete,
              coalesce((SELECT array_agg(q.display_name ORDER BY q.number)
                          FROM acd_agents a JOIN acd_queue_members qm ON qm.agent_id = a.id JOIN acd_queues q ON q.id = qm.queue_id
                         WHERE a.user_id = u.id OR (u.sip_subscriber_id IS NOT NULL AND a.sip_subscriber_id = u.sip_subscriber_id)), '{}') AS member_of,
              coalesce((SELECT array_agg(q.display_name ORDER BY q.number) FROM acd_queues q
                         WHERE s.username IS NOT NULL AND s.username = ANY (q.supervisor_extensions)), '{}') AS supervisor_of
         FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
        ORDER BY u.disabled, u.display_name`)).rows;
    const keys = (await c.query(
      `SELECT k.name, k.scopes, k.created_at, k.expires_at, k.last_used_at, k.revoked_at, u.email AS created_by
         FROM api_keys k LEFT JOIN web_users u ON u.id = k.created_by ORDER BY k.revoked_at NULLS FIRST, k.created_at`)).rows;
    const policy = (await c.query("SELECT require_for_admins FROM auth_mfa_policy WHERE tenant_id = $1", [tid])).rows[0];
    const see = (await c.query("SELECT supervisors_see FROM access_policy WHERE tenant_id = $1", [tid])).rows[0]?.supervisors_see ?? "company";
    await audit(c, tid, actor, "security.access_report", `tenant/${tid}`, { format, people: people.length });
    return { people, keys, mfaRequired: policy?.require_for_admins === true, ownQueues: see === "own_queues" };
  });

  /** Whether this person, under the company's rule, sees only the queues they supervise. */
  const limited = (p: Person, ownQueues: boolean) => ownQueues && p.roles.includes("supervisor") && !p.roles.includes("tenant_admin");

  const can = (p: Person) => CAPABILITIES.filter((cap) => !p.disabled && p.roles.some((r) => cap.roles.includes(r))).map((cap) => cap.key);

  api.get<{ Params: { tid: string } }>("/tenants/:tid/access-report", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const r = await load(tid, principal.id, "json");
    return {
      generated_at: new Date().toISOString(),
      capabilities: CAPABILITIES.map(({ key, label, roles }) => ({ key, label, roles })),
      mfa_required_for_admins: r.mfaRequired,
      supervisors_see: r.ownQueues ? "own_queues" : "company",
      people: r.people.map((p) => ({ ...p, sees: limited(p, r.ownQueues) ? "own_queues" : "company", can: can(p) })),
      api_keys: r.keys,
      notes: [
        "System administrators of the appliance can act in this company with every role; they are not listed here.",
        r.ownQueues
          ? `Supervisors who are not administrators see only the queues they supervise (listed under Supervises): ${[...LIMITED, LIMITED_WORKFORCE].join(", ")}. ` +
            `They cannot use: ${REFUSED.join(", ")}.`
          : "Supervisors and agents see the queues of the whole company (Sign-in and access > Who supervisors see).",
      ],
    };
  });

  api.get<{ Params: { tid: string } }>("/tenants/:tid/access-report.csv", async (req, reply) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const r = await load(tid, principal.id, "csv");
    const head = ["name", "email", "roles", "status", "two_step_sign_in", "single_sign_on", "last_sign_in", "extension", "queues", "supervises", "sees",
      "recording_playback", "recording_delete", ...CAPABILITIES.map((cap) => cap.label)];
    const lines = [head.map(csvCell).join(",")];
    for (const p of r.people) {
      const has = new Set(can(p));
      lines.push([
        p.display_name, p.email, p.roles.map((x) => ROLE_NAME[x] ?? x).join("; "), p.disabled ? "disabled" : "active",
        p.mfa_enabled ? "on" : "off", p.sso ? "yes" : "no", p.last_login_at ? new Date(p.last_login_at).toISOString() : "", p.extension ?? "",
        p.member_of.join("; "), p.supervisor_of.join("; "), limited(p, r.ownQueues) ? "own queues" : "whole company", p.recording_playback && !p.disabled ? "yes" : "no", p.recording_delete && !p.disabled ? "yes" : "no",
        ...CAPABILITIES.map((cap) => (has.has(cap.key) ? "yes" : "no")),
      ].map(csvCell).join(","));
    }
    for (const k of r.keys) {
      lines.push([`API key: ${k.name}`, k.created_by ?? "", (k.scopes as string[]).join("; "), k.revoked_at ? "revoked" : k.expires_at && new Date(k.expires_at) < new Date() ? "expired" : "active",
        "", "", k.last_used_at ? new Date(k.last_used_at).toISOString() : ""].map(csvCell).join(","));
    }
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="access-report.csv"')
      .header("cache-control", "no-store")
      .send("﻿" + lines.join("\r\n") + "\r\n");
  });
}

/** What a supervisor limited to their own queues sees cut down, and what they cannot use (ADR 0035 s8). */
export const LIMITED = ["the wallboard and live calls", "call details and listening in", "team call history, the call list and the start page", "call costs, usage, quotas, blocks and call alerts (their agents only)", "call recordings", "analytics and reports (queue, agent, call, survey, wrap-up and quality figures; their own exports)", "call intelligence: conversations, transcripts, transcript search, quality evaluations and agent scores, copilot approvals for their agents", "coaching of their agents (moments, feedback, clips and plans)", "the messaging inbox (conversations through their queues or with their agents, its figures and actions)", "questions about the numbers (Ask: answered from their queues and agents only)"];
export const REFUSED = ["conversation and AI agent figures in reports", "scheduled reports", "the whole-company forecast", "company-wide insights (topics, mood), quality coverage, agreement and calibration", "why-questions in Ask (they read every queue's conversations)", "company-wide messaging surveys and reminders lists, and merging customers"];
/** The same for workforce management (ADR 0163). */
export const LIMITED_WORKFORCE = "workforce: the forecast of their queues, and shifts, adherence, time off and trades of their agents";

const Policy = z.object({ supervisors_see: z.enum(["company", "own_queues"]) }).strict();

type P = { Params: { tid: string } };

/** Who supervisors see (migration 115): the whole company, or only the queues that list them as a supervisor. */
export async function accessPolicyRoutes(api: FastifyInstance, ctx: Ctx) {
  const view = (tid: string) => ctx.db.tenant(tid, async (c) => {
    const row = (await c.query("SELECT supervisors_see, updated_at FROM access_policy WHERE tenant_id = $1", [tid])).rows[0];
    const supervisors = (await c.query(
      `SELECT u.id, u.display_name, u.email, s.username AS extension,
              coalesce((SELECT array_agg(q.display_name ORDER BY q.number) FROM acd_queues q
                         WHERE s.username IS NOT NULL AND s.username = ANY (q.supervisor_extensions)), '{}') AS queues
         FROM web_users u LEFT JOIN sip_subscribers s ON s.id = u.sip_subscriber_id
        WHERE NOT u.disabled AND 'supervisor' = ANY (u.roles) AND NOT ('tenant_admin' = ANY (u.roles))
        ORDER BY u.display_name`)).rows;
    const unsupervised = (await c.query(
      `SELECT display_name FROM acd_queues WHERE coalesce(cardinality(supervisor_extensions), 0) = 0 ORDER BY number`)).rows.map((q) => q.display_name);
    return {
      supervisors_see: row?.supervisors_see ?? "company",
      updated_at: row?.updated_at ?? null,
      supervisors,
      queues_without_supervisor: unsupervised,
      limited: [...LIMITED, LIMITED_WORKFORCE],
      refused: REFUSED,
    };
  });

  api.get<P>("/tenants/:tid/access-policy", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    return view(tid);
  });

  // Takes effect on each supervisor's next request; a wallboard already open keeps its stream until reloaded.
  api.put<P>("/tenants/:tid/access-policy", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const body = parse(Policy, req.body);
    await ctx.db.tenant(tid, async (c) => {
      const before = (await c.query("SELECT supervisors_see FROM access_policy WHERE tenant_id = $1", [tid])).rows[0]?.supervisors_see ?? "company";
      await c.query(
        `INSERT INTO access_policy (tenant_id, supervisors_see, updated_by) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id) DO UPDATE SET supervisors_see = EXCLUDED.supervisors_see, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [tid, body.supervisors_see, principal.id]);
      if (before !== body.supervisors_see)
        await audit(c, tid, principal.id, "security.access_policy_changed", `tenant/${tid}`, { supervisors_see: { from: before, to: body.supervisors_see } });
    });
    return view(tid);
  });
}
