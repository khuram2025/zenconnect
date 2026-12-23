import type { FastifyInstance } from "fastify";
import type { Ctx } from "../app.js";
import { requireTenant } from "../auth/principal.js";
import { audit } from "../lib/audit.js";
import type { Tx } from "../lib/db.js";
import { Problem, conflict } from "../lib/problem.js";
import { HOST_RE } from "../lib/public-fetch.js";
import { parse, z } from "../lib/validate.js";
import { AI_TOOLS, aiOff } from "../public/ai-tools.js";
import { clientHost, redirectMatches, redirectTarget, type AiClient } from "../public/client-docs.js";
import type { AiToolSignIn } from "../public/oauth.js";
import { allowed, inOrder } from "./ai-tools.js";

/**
 * The console's side of signing AI tools in with OAuth (ADR 0175): the company's switch with the makers it lists, and
 * what the page /connect-ai-tool asks when an AI tool sent an administrator there. The page passes on the request as
 * it came in the address; everything in it was chosen by the AI tool and is checked here, on both calls.
 */

const settingsBody = z.object({
  enabled: z.boolean(),
  client_hosts: z.array(z.string().trim().toLowerCase().regex(HOST_RE, "a web address without https://, such as chatgpt.com")).max(20),
}).strict();
const text = (max: number) => z.string().max(max).optional();
const request = z.object({
  response_type: text(100), client_id: text(500), redirect_uri: text(1000), code_challenge: text(200), code_challenge_method: text(20),
  resource: text(500), state: text(4000), scope: text(1000),
});
const approveBody = request.extend({ allowed, name: z.string().trim().min(1).max(80), expires_in_days: z.number().int().min(1).max(730).nullable() });
type Request = z.infer<typeof request>;

interface Settings { enabled: boolean; client_hosts: string[] }
async function settings(c: Tx): Promise<Settings> {
  return (await c.query<Settings>("SELECT enabled, client_hosts FROM ai_tool_sign_in")).rows[0] ?? { enabled: false, client_hosts: [] };
}

/** Where the answer goes, with the fields the standard asks for on success and on failure. */
function answerUrl(redirectUri: string, issuer: string, state: string | undefined, result: Record<string, string>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries({ ...result, ...(state !== undefined ? { state } : {}), iss: issuer })) u.searchParams.set(k, v);
  return u.href;
}

export async function aiToolSignInRoutes(app: FastifyInstance, ctx: Ctx & { signIn: AiToolSignIn }) {
  const { signIn } = ctx;

  app.get<{ Params: { tid: string } }>("/tenants/:tid/ai-tool-sign-in", async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    return { ...(await ctx.db.tenant(tid, settings)), address: signIn.issuer };
  });

  app.put<{ Params: { tid: string } }>("/tenants/:tid/ai-tool-sign-in", async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(settingsBody, req.body);
    const hosts = [...new Set(b.client_hosts)];
    if (b.enabled && !signIn.issuer) throw conflict("no_public_address", "This server has no public https address yet, so AI tools cannot send people here to sign in");
    if (b.enabled && !hosts.length) throw new Problem(422, "validation_failed", "Some fields need attention", "List at least one AI tool", [{ field: "client_hosts", message: "list at least one" }]);
    await ctx.db.tenant(tid, async (c) => {
      const before = await settings(c);
      if (before.enabled === b.enabled && before.client_hosts.join() === hosts.join()) return;
      await c.query(
        `INSERT INTO ai_tool_sign_in (tenant_id, enabled, client_hosts, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id) DO UPDATE SET enabled = $2, client_hosts = $3, updated_by = $4, updated_at = now()`, [tid, b.enabled, hosts, principal.id]);
      await audit(c, tid, principal.id, "ai_tool.sign_in_changed", "ai_tool_sign_in", { enabled: b.enabled, client_hosts: hosts, before });
    });
    signIn.forget();
    return { enabled: b.enabled, client_hosts: hosts, address: signIn.issuer };
  });

  /**
   * Who asks, and whether the request is one we can answer. Until the maker is listed, known and the return address
   * is its own, problems are shown here and nobody is sent anywhere; after that they go back to the tool.
   */
  const check = async (tid: string, r: Request): Promise<{ client: AiClient; redirect_uri: string; issuer: string; refused: [string, string] | null }> => {
    const s = await ctx.db.tenant(tid, async (c) => ({ ...(await settings(c)), off: await aiOff(c) }));
    if (!signIn.issuer || !s.enabled) throw conflict("sign_in_off", "Your company does not let AI tools sign in this way. An administrator can switch it on under Integrations, API & webhooks");
    if (s.off) throw new Problem(403, "ai_off", "AI is switched off", "Your company switched AI off, so outside AI tools cannot connect");
    const host = clientHost(r.client_id ?? "");
    if (!host) throw new Problem(422, "bad_ai_tool", "The AI tool did not say who it is", "This link is not complete. Start again from the AI tool");
    if (!s.client_hosts.includes(host)) {
      throw new Problem(403, "ai_tool_not_listed", "This AI tool is not on your company's list", `The request comes from ${host}. An administrator can add it under Integrations, API & webhooks. Do that only if you know it`);
    }
    const client = await signIn.clients.load(r.client_id!, host);
    const redirect_uri = r.redirect_uri ?? "";
    if (!redirectTarget(redirect_uri) || !client.redirect_uris.some((u) => redirectMatches(u, redirect_uri))) {
      throw new Problem(422, "bad_return_address", "The return address is not the AI tool's own", `The request asks to send the answer to an address that ${host} does not list. Nothing was approved`);
    }
    const refused: [string, string] | null = r.response_type !== "code" ? ["unsupported_response_type", "Only response_type=code is supported"]
      : r.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(r.code_challenge ?? "") ? ["invalid_request", "PKCE with S256 is required"]
      : !signIn.isOurs(r.resource) ? ["invalid_target", `Only ${signIn.resource} can be opened here`] : null;
    return { client, redirect_uri, issuer: signIn.issuer, refused };
  };

  const limit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  app.post<{ Params: { tid: string } }>("/tenants/:tid/ai-tool-sign-in/check", limit, async (req) => {
    const { tid } = req.params;
    await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(request, req.body);
    const { client, redirect_uri, issuer, refused } = await check(tid, b);
    const to = redirectTarget(redirect_uri)!;
    return {
      name: client.name, from: client.host, returns_to: to.url.hostname, this_computer: to.loopback,
      permissions: AI_TOOLS.map(({ name, title, kind, plain }) => ({ name, title, kind, description: plain })),
      cancel_url: answerUrl(redirect_uri, issuer, b.state, refused ? { error: refused[0], error_description: refused[1] } : { error: "access_denied" }),
      problem: refused?.[1] ?? null,
    };
  });

  app.post<{ Params: { tid: string } }>("/tenants/:tid/ai-tool-sign-in/approve", limit, async (req) => {
    const { tid } = req.params;
    const { principal } = await requireTenant(req, ctx.db, tid, ["tenant_admin"]);
    const b = parse(approveBody, req.body);
    const { client, redirect_uri, issuer, refused } = await check(tid, b);
    if (refused) throw new Problem(422, refused[0], "The AI tool's request cannot be answered", refused[1]);
    const names = inOrder(b.allowed);
    const code = await ctx.db.tenant(tid, async (c) => {
      const r = await signIn.issueCode(c, tid, {
        client_id: client.client_id, redirect_uri, code_challenge: b.code_challenge!, name: b.name, allowed: names, expires_in_days: b.expires_in_days, person_id: principal.id,
      });
      await audit(c, tid, principal.id, "ai_tool.approved", r.connection_id, { name: b.name, allowed: names, signs_in_from: client.host });
      return r.code;
    });
    return { redirect_to: answerUrl(redirect_uri, issuer, b.state, { code }) };
  });
}
