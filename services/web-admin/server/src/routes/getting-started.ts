import type { FastifyInstance } from "fastify";
import type { Tx } from "../lib/db.js";
import type { Ctx } from "../app.js";
import { requireTenant, SECURITY_READERS } from "../auth/principal.js";

/**
 * First run (build plan P6-10): the deck's four steps as a checklist worked out from what the company has
 * set up, so it needs no ticking and cannot drift. Install, connect lines and systems, teach AI agents, go
 * live. Each item links to the page that does it. Optional items never hold a step open.
 *
 * Appliance-wide items (certificate, backups, licence) come from the ops service's status, which the
 * console reads itself for site administrators; this route covers the company.
 */

export interface Item {
  key: string;
  title: string;
  done: boolean;
  optional: boolean;
  /** what is there now, or what to do */
  detail: string;
  /** console page, relative to the company (see web/src/App.tsx) */
  to: string;
}
export interface Step {
  key: "install" | "connect" | "teach" | "live";
  title: string;
  items: Item[];
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export async function gettingStarted(tx: Tx, tid: string): Promise<Step[]> {
  const r = await tx.query(
    `SELECT
       (SELECT count(*) FROM web_users WHERE NOT disabled AND 'tenant_admin' = ANY(roles))::int AS admins,
       coalesce((SELECT require_for_admins FROM auth_mfa_policy WHERE tenant_id = $1), false) AS admin_two_step,
       (SELECT count(*) FROM sip_trunks)::int AS trunks,
       (SELECT count(*) FROM sip_trunks t WHERE t.enabled
          -- Not every carrier accepts a registration: a trunk that carried a call today works too (lib/trunk-status.ts).
          AND (EXISTS (SELECT 1 FROM sip_trunk_status s WHERE s.trunk_id = t.id AND s.state = 'up')
            OR EXISTS (SELECT 1 FROM cdrs c WHERE c.tenant_id = t.tenant_id AND c.trunk_id = t.id AND c.start_stamp > now() - interval '24 hours'
                        AND (c.direction = 'inbound' OR c.answer_stamp IS NOT NULL))))::int AS trunks_up,
       (SELECT count(*) FROM did_numbers WHERE enabled)::int AS numbers,
       (SELECT count(*) FROM web_users WHERE NOT disabled AND sip_subscriber_id IS NOT NULL)::int AS people,
       (SELECT count(*) FROM acd_queues)::int AS queues,
       (SELECT count(DISTINCT queue_id) FROM acd_queue_members)::int AS queues_staffed,
       (SELECT count(*) FROM ivr_schedules)::int AS schedules,
       (SELECT count(*) FROM ivr_flows WHERE published_version IS NOT NULL)::int AS menus,
       (SELECT count(*) FROM integration_connections WHERE enabled)::int AS systems,
       (SELECT count(*) FROM chn_accounts WHERE enabled)::int AS channels,
       (SELECT count(*) FROM ai_credentials WHERE tenant_id = $1)::int
         + coalesce((SELECT cardinality(granted_credentials) FROM ai_tenant_settings WHERE tenant_id = $1), 0) AS ai_keys,
       (SELECT count(*) FROM kb_documents WHERE status = 'published')::int AS documents,
       (SELECT count(*) FROM ai_agents WHERE published_version IS NOT NULL)::int AS ai_agents,
       (SELECT count(*) FROM ai_agents)::int AS ai_agents_any,
       (SELECT count(*) FROM cdrs WHERE start_stamp > now() - interval '30 days')::int AS calls,
       (SELECT count(*) FROM web_users WHERE NOT disabled AND 'agent' = ANY(roles) AND last_login_at IS NOT NULL)::int AS agents_signed_in,
       (SELECT count(*) FROM web_users WHERE NOT disabled AND 'agent' = ANY(roles))::int AS agents,
       (SELECT count(*) FROM ops_notify_channels WHERE tenant_id = $1)::int AS alert_channels`,
    [tid],
  );
  const n = r.rows[0];
  const item = (key: string, title: string, done: boolean, detail: string, to: string, optional = false): Item => ({ key, title, done, optional, detail, to });
  return [
    {
      key: "install",
      title: "Install",
      items: [
        item("company", "Company and first administrator", n.admins > 0, plural(n.admins, "administrator"), "users"),
        item("two_step", "Two-step sign-in for administrators", n.admin_two_step,
          n.admin_two_step ? "Required for administrators" : "Recommended: require a second step for administrators", "audit/security", true),
      ],
    },
    {
      key: "connect",
      title: "Connect lines and systems",
      items: [
        item("trunk", "Phone line (SIP trunk)", n.trunks > 0,
          n.trunks ? `${plural(n.trunks, "line")}, ${n.trunks_up} connected` : "Add your carrier's SIP trunk", "lines"),
        item("number", "Phone number routed to the company", n.numbers > 0,
          n.numbers ? plural(n.numbers, "number") : "Point a number at a queue, menu or person", "lines"),
        item("people", "People with extensions", n.people >= 2,
          n.people >= 2 ? plural(n.people, "person", "people") : "Add your team (two or more people with extensions)", "users"),
        item("queue", "A queue with agents", n.queues_staffed > 0,
          n.queues ? `${plural(n.queues, "queue")}, ${n.queues_staffed} with agents` : "Create a queue and add agents", "queues"),
        item("hours", "Business hours", n.schedules > 0, n.schedules ? plural(n.schedules, "schedule") : "Set when you are open", "hours"),
        item("menu", "Phone menu", n.menus > 0, n.menus ? plural(n.menus, "published menu") : "Optional: greet callers with a menu", "ivr", true),
        item("systems", "Business systems (CRM, helpdesk, ERP)", n.systems > 0,
          n.systems ? plural(n.systems, "connection") : "Optional: connect a CRM or helpdesk", "integrations", true),
        item("channels", "Chat, WhatsApp and e-mail", n.channels > 0,
          n.channels ? plural(n.channels, "channel") : "Optional: add web chat, WhatsApp or e-mail", "channels", true),
      ],
    },
    {
      key: "teach",
      title: "Teach AI agents",
      items: [
        item("ai_models", "AI models", n.ai_keys > 0,
          n.ai_keys ? plural(n.ai_keys, "provider key") : "Optional: add a provider key; until then AI uses the appliance's models", "ai", true),
        item("knowledge", "Knowledge base", n.documents > 0,
          n.documents ? plural(n.documents, "published document") : "Publish the articles AI agents and the copilot answer from", "ai-agents/knowledge"),
        item("ai_agent", "An AI agent", n.ai_agents > 0,
          n.ai_agents ? plural(n.ai_agents, "published AI agent") : n.ai_agents_any ? "Publish your AI agent" : "Create an AI agent", "ai-agents"),
      ],
    },
    {
      key: "live",
      title: "Go live",
      items: [
        item("test_call", "A test call", n.calls > 0, n.calls ? `${plural(n.calls, "call")} in the last 30 days` : "Call your number and check it rings through", "calls"),
        item("agents", "Agents signed in", n.agents_signed_in > 0,
          n.agents ? `${n.agents_signed_in} of ${plural(n.agents, "agent")} have signed in` : "Give people the agent role and let them sign in", "users"),
        item("alerts", "Someone gets alerts", n.alert_channels > 0,
          n.alert_channels ? plural(n.alert_channels, "alert channel") : "Optional: send alerts by e-mail, Teams, SNMP or syslog", "system", true),
      ],
    },
  ];
}

export async function gettingStartedRoutes(api: FastifyInstance, ctx: Ctx) {
  api.get<{ Params: { tid: string } }>("/tenants/:tid/getting-started", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, SECURITY_READERS);
    const steps = await ctx.db.tenant(tid, (tx) => gettingStarted(tx, tid));
    const required = steps.flatMap((s) => s.items.filter((i) => !i.optional));
    return {
      steps: steps.map((s) => ({ ...s, done: s.items.every((i) => i.optional || i.done) })),
      required: required.length,
      required_done: required.filter((i) => i.done).length,
      complete: required.every((i) => i.done),
    };
  });
}
