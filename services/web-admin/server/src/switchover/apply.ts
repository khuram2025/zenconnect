import type { Ctx } from "../app.js";
import { hashPassword } from "../auth/password.js";
import { DEFAULT_RULES, generateFor, type SignInRules } from "../auth/policy.js";
import { makeEvent } from "../events/envelope.js";
import { audit } from "../lib/audit.js";
import type { Tx } from "../lib/db.js";
import { credentials, domainOf } from "../routes/extensions.js";
import type { Audience } from "../auth/jwt.js";
import { serviceUrl } from "../routes/services.js";
import { flowName, flowOf, longestExtension, queueBody, queueName, type Choices, type Created, type Kind, type Plan, type State } from "./preview.js";
import type { Resolved } from "./flow.js";
import { clamp } from "./model.js";

/**
 * Carries out a previewed import. People and ring groups are written here; queues and agents go through the
 * ACD's own API and phone menus through ivr-studio's, so their checks, events and versions all apply.
 *
 * Each item succeeds or fails on its own and `created` is saved after every step, so an import that is
 * interrupted (a service down, a restart) can simply be run again: what exists is skipped.
 */

export interface Result { id: string; kind: Kind; name: string; number: string; ok: boolean; detail?: string }
export interface NewPassword { name: string; email: string; extension: string; initial_password: string }
type Save = (created: Record<string, Created>) => Promise<void>;

class CallError extends Error { constructor(message: string, public down = false, public code = "") { super(message); } }

/** One call to another service as the administrator who runs the import. */
function caller(ctx: Ctx, tid: string, uid: string, service: "acd" | "ivr-studio") {
  const base = serviceUrl(service);
  const label = service === "acd" ? "The queue service" : "The phone menu service";
  return async <T = Record<string, any>>(method: string, path: string, body?: unknown): Promise<T> => {
    if (!base) throw new CallError(`${label} is not installed`, true);
    const token = await ctx.issuer.mint({ sub: uid, tid, aud: service as Audience, roles: ["tenant_admin"], ttlSeconds: 60 });
    const res = await fetch(`${base}/api/v1/tenants/${tid}/${path}`, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }).catch(() => null);
    if (!res) throw new CallError(`${label} didn't answer`, true);
    const out = (await res.json().catch(() => null)) as any;
    if (res.ok) return out as T;
    const issue = out?.validation?.issues?.find((i: any) => i.severity === "error")?.message;
    throw new CallError(issue ?? out?.detail ?? out?.title ?? `${label} refused it (${res.status})`, res.status >= 500, String(out?.code ?? ""));
  };
}

const words = (e: unknown): string => {
  if (e instanceof CallError) return e.message;
  const pg = e as { code?: string; constraint?: string; message?: string };
  if (pg.code === "23505" && pg.constraint === "web_users_email_key") return "This e-mail address can't be used";
  if (pg.code === "23505") return "The number was taken in the meantime";
  if (pg.code === "23514" || pg.code === "22P02") return "The phone system refused one of its values";
  return "It could not be created";
};

export async function applyPlan(ctx: Ctx, tid: string, uid: string, o: { plan: Plan; state: State; choices: Choices; created: Record<string, Created>; save: Save }): Promise<{ results: Result[]; passwords: NewPassword[] }> {
  const { plan, state, choices, created } = o;
  const results: Result[] = [];
  const note = (kind: Kind, id: string, name: string, number: string, err?: unknown, detail?: string) =>
    results.push({ id, kind, name, number, ok: err === undefined, ...(err !== undefined ? { detail: words(err) } : detail ? { detail } : {}) });
  const publish = async (domain: string, event: string, subject: string, data: Record<string, unknown>) => {
    const ev = makeEvent({ tenantId: tid, domain, event, subject, data: { ...data, actor_user_id: uid } });
    await ctx.bus.publish(ev.subject, ev.envelope);
  };

  const passwords = await createPeople(ctx, tid, uid, plan, created, note, publish);
  await o.save(created);

  // ---- queues and their agents
  const acd = caller(ctx, tid, uid, "acd");
  if (plan.queues.length) {
    let agents = new Map<string, string>();
    let broken: unknown;
    try { agents = await listAgents(acd); } catch (e) { broken = e; }
    const names = new Set(state.queues.map((q) => q.name));
    for (const q of plan.queues) {
      if (broken) { note("queue", q.id, q.src.name, q.number, broken); continue; }
      try {
        const ids: string[] = [];
        const missed: string[] = [];
        for (const ext of q.members) {
          const id = agents.get(ext) ?? (await acd("POST", "agents", { extension: ext }).then((a) => String(a.id)).catch((e) => { if (e instanceof CallError && e.down) throw e; return null; }));
          if (id) { agents.set(ext, id); ids.push(id); } else missed.push(ext);
        }
        const made = await acd("POST", "queues", queueBody(q, queueName(q.src.name, names), ids, choices.language));
        created[q.id] = { number: q.number, id: String(made.id) };
        note("queue", q.id, q.src.name, q.number, undefined, missed.length ? `Add by hand: ${missed.join(", ")}` : undefined);
      } catch (e) {
        note("queue", q.id, q.src.name, q.number, e);
        if (e instanceof CallError && e.down) broken = e;
      }
    }
    await o.save(created);
  }

  // ---- phone menus
  if (plan.flows.length) {
    const ivr = caller(ctx, tid, uid, "ivr-studio");
    const longest = longestExtension(state, plan);
    const names = new Set(state.flow_names);
    let broken: unknown;
    for (const f of plan.flows) {
      if (broken) { note("menu", f.id, f.name, f.number, broken); continue; }
      let flow = "";
      try {
        const old = f.menus[0]!.menu.number;
        const name = flowName(f.name, names);
        flow = String((await ivr("POST", "ivr/flows", { name, description: `Moved from another phone system${old ? ` (number ${old} there)` : ""}`, definition: flowOf({ ...f, name }, choices.language, state, longest) })).id);
        await ivr("POST", `ivr/flows/${flow}/publish`, {});
        await ivr("PUT", `ivr/numbers/${f.number}`, { flow_id: flow, name: f.name });
        created[f.id] = { number: f.number, id: flow };
        note("menu", f.id, f.name, f.number);
      } catch (e) {
        // A half-made menu would only be in the way of the next try.
        if (flow) await ivr("DELETE", `ivr/flows/${flow}`).catch(() => {});
        note("menu", f.id, f.name, f.number, e);
        if (e instanceof CallError && e.down) broken = e;
      }
    }
    await o.save(created);
  }

  await createGroups(ctx, tid, uid, plan, created, note, publish);
  await o.save(created);

  // ---- what happens to a queue call nobody answers: only now does every destination exist
  const queueAt = new Map([...state.queues.map((q) => [q.number ?? "", q.id] as const), ...plan.queues.map((q) => [q.number, created[q.id]?.id ?? ""] as const)]);
  const flowAt = new Map([...state.menus.map((m) => [m.number, m.flow_id] as const), ...plan.flows.map((f) => [f.number, created[f.id]?.id ?? ""] as const)]);
  for (const q of plan.queues) {
    const me = created[q.id];
    if (!me || !q.no_answer) continue;
    const target = overflow(q.no_answer, queueAt, flowAt);
    const r = results.find((x) => x.id === q.id)!;
    try {
      if (!target) throw new CallError("its destination was not created");
      await acd("PATCH", `queues/${me.id}`, { overflow: target });
    } catch (e) {
      r.detail = [r.detail, `Set where unanswered calls go by hand: ${words(e)}`].filter(Boolean).join(". ");
    }
  }
  return { results, passwords };
}

function overflow(d: Resolved, queues: Map<string, string>, flows: Map<string, string>): { type: string; value: string } | null {
  switch (d.kind) {
    case "hangup": return { type: "hangup", value: "" };
    case "voicemail": return { type: "voicemail", value: d.number };
    // The phone system dials a ring group like an extension.
    case "extension": case "group": return { type: "extension", value: d.number };
    case "queue": { const id = queues.get(d.number); return id ? { type: "queue", value: id } : null; }
    case "ivr": { const id = flows.get(d.number); return id ? { type: "ivr", value: id } : null; }
    default: return null;
  }
}

async function listAgents(acd: ReturnType<typeof caller>): Promise<Map<string, string>> {
  const r = await acd<{ items?: Array<{ id: string; extension: string | null }> }>("GET", "agents");
  return new Map((r.items ?? []).filter((a) => a.extension).map((a) => [a.extension!, a.id]));
}

type Note = (kind: Kind, id: string, name: string, number: string, err?: unknown, detail?: string) => void;
type Publish = (domain: string, event: string, subject: string, data: Record<string, unknown>) => Promise<void>;

/** One failed item must not undo the others. */
async function savepoint(c: Tx, fn: () => Promise<void>): Promise<void> {
  await c.query("SAVEPOINT item");
  try { await fn(); await c.query("RELEASE SAVEPOINT item"); } catch (e) { await c.query("ROLLBACK TO SAVEPOINT item"); throw e; }
}

async function createPeople(ctx: Ctx, tid: string, uid: string, plan: Plan, created: Record<string, Created>, note: Note, publish: Publish): Promise<NewPassword[]> {
  if (!plan.people.length) return [];
  const pol = (await ctx.db.tenant(tid, (c) => c.query("SELECT min_length, require_mix FROM auth_sign_in_policy WHERE tenant_id = $1", [tid]))).rows[0];
  const rules = { ...DEFAULT_RULES, ...(pol ?? {}) } as SignInRules;
  // Hashing is slow on purpose: do it before the transaction, a few at a time.
  const secrets = new Map<string, { password: string; hash: string }>();
  const todo = plan.people.filter((p) => p.email);
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let p = todo.pop(); p; p = todo.pop()) { const password = generateFor(rules); secrets.set(p.id, { password, hash: await hashPassword(password) }); }
  }));
  const passwords: NewPassword[] = [];
  const made: Array<{ extension: string; domain: string; display_name: string; record_calls: boolean }> = [];
  await ctx.db.tenant(tid, async (c) => {
    const domain = await domainOf(c, tid);
    for (const p of plan.people) {
      const name = p.src.name;
      try {
        let sub: string | null = null;
        await savepoint(c, async () => {
          const record = p.src.record_calls === true;
          if (p.number) {
            const cr = credentials(p.number, domain);
            sub = (await c.query("INSERT INTO sip_subscribers (tenant_id, username, domain, ha1, ha1b, display_name, record_calls) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text",
              [tid, p.number, domain, cr.ha1, cr.ha1b, name.slice(0, 80), record])).rows[0].id;
            if (p.src.voicemail_email) await c.query("INSERT INTO extension_settings (subscriber_id, tenant_id, voicemail_email) VALUES ($1, $2, $3)", [sub, tid, p.email ? p.src.voicemail_email : "off"]);
          }
          if (p.email) {
            await c.query(
              `INSERT INTO web_users (tenant_id, email, display_name, password_hash, roles, sip_subscriber_id, first_name, last_name, mobile, disabled)
               VALUES ($1, $2, $3, $4, '{agent}', $5, $6, $7, $8, $9)`,
              [tid, p.email, name, secrets.get(p.id)!.hash, sub, p.src.first_name ?? null, p.src.last_name ?? null, p.mobile, !p.src.enabled]);
          }
          await audit(c, tid, uid, p.number ? "pbx.extension_created" : "admin.user_created", p.number ? `extension/${p.number}` : `web_user/${p.email}`, { display_name: name, via: "system_import" });
        });
        created[p.id] = { number: p.number, id: sub ?? "" };
        if (p.number) made.push({ extension: p.number, domain, display_name: name.slice(0, 80), record_calls: p.src.record_calls === true });
        if (p.email) passwords.push({ name, email: p.email, extension: p.number, initial_password: secrets.get(p.id)!.password });
        note("person", p.id, name, p.number);
      } catch (e) {
        if (!(e as { code?: string }).code) throw e;
        note("person", p.id, name, p.number, e);
      }
    }
  });
  for (const x of made) await publish("pbx", "extension.created", `extension/${x.extension}`, x);
  return passwords;
}

async function createGroups(ctx: Ctx, tid: string, uid: string, plan: Plan, created: Record<string, Created>, note: Note, publish: Publish): Promise<void> {
  if (!plan.groups.length) return;
  const made: Array<{ id: string; number: string }> = [];
  await ctx.db.tenant(tid, async (c) => {
    const subs = new Map((await c.query<{ id: string; username: string }>("SELECT id::text, username FROM sip_subscribers")).rows.map((x) => [x.username, x.id]));
    for (const g of plan.groups) {
      const d = g.no_answer;
      const dest = !d || d.kind === "node" || d.kind === "repeat" || d.kind === "ivr" ? null : d.kind === "hangup" ? { type: "hangup" } : { type: d.kind === "group" ? "ring_group" : d.kind, value: d.number };
      const members = g.members.filter((m) => subs.has(m));
      try {
        let id = "";
        await savepoint(c, async () => {
          id = (await c.query(
            `INSERT INTO ring_groups (tenant_id, name, number, strategy, ring_seconds, hours_mode, no_answer_dest) VALUES ($1, $2, $3, $4, $5, 'always', $6) RETURNING id::text`,
            [tid, g.src.name, g.number, g.src.strategy, clamp(g.src.ring_seconds ?? 20, 5, 300), dest ? JSON.stringify(dest) : null])).rows[0].id;
          for (const [i, m] of members.entries()) await c.query("INSERT INTO ring_group_members (ring_group_id, tenant_id, position, subscriber_id) VALUES ($1, $2, $3, $4)", [id, tid, i, subs.get(m)]);
          await audit(c, tid, uid, "pbx.ring_group_created", `ring_group/${g.number}`, { name: g.src.name, via: "system_import" });
        });
        created[g.id] = { number: g.number, id };
        made.push({ id, number: g.number });
        note("group", g.id, g.src.name, g.number);
      } catch (e) {
        if (!(e as { code?: string }).code) throw e;
        note("group", g.id, g.src.name, g.number, e);
      }
    }
  });
  for (const x of made) await publish("pbx", "group.updated", `ring_group/${x.id}`, { kind: "ring_group", action: "created", id: x.id, number: x.number });
}
