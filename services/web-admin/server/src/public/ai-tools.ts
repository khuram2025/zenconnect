import type { Ctx } from "../app.js";
import type { Tx } from "../lib/db.js";
import { z } from "../lib/validate.js";
import {
  callSummary, cancelCallback, createCallback, listCallbacks, listCalls, listPeople, listQueues,
} from "./data.js";
import type { ApiKeyPrincipal } from "./keys.js";

/**
 * What an approved outside AI tool can do (ADR 0174). One list for the server (mcp.ts), the approval screen
 * and its API (routes/ai-tools.ts). `kind` is how the administrator sees it:
 *   overview  figures and the staff directory: no caller, no phone number of a customer
 *   personal  answers hold customers' names and phone numbers
 *   change    adds or changes something
 * Only "overview" is ticked when an administrator approves a tool; the others are a choice of their own.
 */
export interface AiTool {
  name: string;
  title: string;
  kind: "overview" | "personal" | "change";
  /** For the AI model: what it does and when to use it. */
  description: string;
  /** For the administrator. */
  plain: string;
  input: z.ZodType;
  destructive?: boolean;
  run(ctx: Ctx, k: ApiKeyPrincipal, args: any): Promise<object>;
}

const period = {
  from: z.string().datetime({ offset: true }).optional().describe("Start of the period with its zone, such as 2027-01-31T08:00:00Z. Without it: 7 days before the end."),
  to: z.string().datetime({ offset: true }).optional().describe("End of the period. Without it: now. At most 92 days after the start."),
};
const direction = z.enum(["inbound", "outbound", "internal"]).optional();
const status = z.enum(["answered", "menu_only", "missed", "no_answer", "busy", "failed"]).optional().describe("menu_only: the caller reached the phone menu and nobody else");
const queue = z.string().regex(/^[0-9]{2,8}$/).optional().describe("Number of a queue, from list_queues");
const limit = z.number().int().min(1).max(50).optional().describe("How many to return, 20 without it");
const cursor = z.string().max(100).optional().describe("next_cursor of the page before");

export const AI_TOOLS: AiTool[] = [
  {
    name: "list_queues", title: "Queues now", kind: "overview",
    plain: "See each queue: callers waiting, agents available, today's totals",
    description: "Lists the company's call queues with how many callers wait, how many agents are available, today's totals and the service level at this moment. `live` is null when the figures cannot be read.",
    input: z.object({}).strict(),
    run: (ctx, k) => listQueues(ctx, k),
  },
  {
    name: "get_call_totals", title: "Call totals", kind: "overview",
    plain: "Count calls for a period: answered, missed, talk time, by queue",
    description: "Counts the company's calls in a period: answered, missed, by direction, talk time, and for each queue. Gives totals only, never who called.",
    input: z.object({ ...period, direction, status, queue_number: queue }).strict(),
    run: (ctx, k, a) => callSummary(ctx, k, a),
  },
  {
    name: "find_people", title: "Find a colleague", kind: "overview",
    plain: "Look up staff names, extensions and departments",
    description: "Finds people of the company by part of a name or the start of an extension. Returns name, extension and departments.",
    input: z.object({ q: z.string().trim().max(60).optional().describe("Part of a name or the start of an extension. Without it: everyone, by extension."), limit, cursor }).strict(),
    run: async (ctx, k, a) => {
      const r = await listPeople(ctx, k, { limit: 20, ...a });
      return { items: r.items.map(({ email: _e, ...p }) => p), next_cursor: r.next_cursor };
    },
  },
  {
    name: "list_calls", title: "Call list", kind: "personal",
    plain: "Read the call list, with callers' names and phone numbers",
    description: "Lists ended calls, newest first, with the caller's name and number, who answered, the queue and how long it took.",
    input: z.object({ ...period, direction, status, queue_number: queue, limit, cursor }).strict(),
    run: (ctx, k, a) => listCalls(ctx, k, { limit: 20, ...a }),
  },
  {
    name: "list_callbacks", title: "Callback requests", kind: "personal",
    plain: "Read callback requests, with customers' names and phone numbers",
    description: "Lists requests to call a customer back, newest first, with the customer's name, number and note.",
    input: z.object({ status: z.enum(["requested", "cancelled", "completed"]).optional(), limit, cursor }).strict(),
    run: (ctx, k, a) => listCallbacks(ctx, k, { limit: 20, ...a }),
  },
  {
    name: "request_callback", title: "Ask for a callback", kind: "change",
    plain: "Ask for a customer to be called back",
    description: "Asks the company to call a customer back. Records a request for the team; it does not place a call. Confirm the number with the person first, and send the same external_ref again when repeating a request, so it is not made twice.",
    input: z.object({
      phone: z.string().regex(/^\+[0-9]{6,15}$/, "international format, such as +999555010203").describe("International format, such as +999555010203"),
      name: z.string().trim().min(1).max(80).optional(),
      queue_number: queue,
      note: z.string().trim().min(1).max(500).optional().describe("What the call is about"),
      not_before: z.string().datetime({ offset: true }).optional().describe("Do not call before this time"),
      external_ref: z.string().min(1).max(100).optional().describe("Your own id for this request"),
    }).strict(),
    run: async (ctx, k, a) => {
      const r = await createCallback(ctx, k, "ai_tool", a);
      return { created: r.created, callback: r.row };
    },
  },
  {
    name: "cancel_callback", title: "Cancel a callback", kind: "change", destructive: true,
    plain: "Cancel a callback request",
    description: "Cancels a callback request that has not happened yet, by its id.",
    input: z.object({ callback_id: z.string().uuid() }).strict(),
    run: async (ctx, k, a) => ({ callback: await cancelCallback(ctx, k, "ai_tool", a.callback_id) }),
  },
];

/** True when the site or this company switched all AI off (065): outside AI tools stop with it. */
export async function aiOff(c: Tx): Promise<boolean> {
  const r = await c.query<{ off: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ai_tenant_settings WHERE tenant_id = app_current_tenant() AND 'all' = ANY (features_off))
         OR EXISTS (SELECT 1 FROM ai_platform_settings WHERE 'all' = ANY (features_off)) AS off`);
  return r.rows[0]!.off;
}
