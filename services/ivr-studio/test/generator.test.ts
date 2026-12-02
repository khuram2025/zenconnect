import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import { diffFlows } from "../src/flow/diff.js";
import type { Flow } from "../src/flow/types.js";
import { GatewayFlowGenerator, generateFlow, MockFlowGenerator } from "../src/generator/index.js";
import { buildFromPrompt, parseHours } from "../src/generator/mock.js";
import { extractJson } from "../src/generator/prompt.js";
import { validateFlow } from "../src/validator/index.js";
import { menuFlow } from "./helpers.js";

const schema = JSON.parse(readFileSync(new URL("../../schema/flow.v1.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ allErrors: true, strict: false });
const schemaCheck = ajv.compile(schema);

const PROMPTS = [
  "Greet in English and Arabic, verify the caller by account number and date of birth, let them check balance or report a lost card, send VIP customers straight to the premium queue, and after hours offer a callback.",
  "Press 1 for sales, press 2 for technical support, press 3 for billing.",
  "Simple line for a dental clinic: appointments and billing. Open Monday to Friday 9am to 6pm, otherwise tell them we are closed.",
  "Route everyone to the reception queue.",
  "English, Arabic and Urdu menu for order status, returns and complaints, no AI please.",
  "VIP customers go to the gold queue; everyone else gets sales or support.",
];

describe("rule-based generator", () => {
  for (const prompt of PROMPTS) {
    it(`builds a valid, tested flow: ${prompt.slice(0, 50)}…`, async () => {
      const r = await generateFlow(new MockFlowGenerator(), { prompt });
      assert.equal(r.validation.errors, 0, JSON.stringify(r.validation.issues.filter((i) => i.severity === "error"), null, 1));
      assert.ok(schemaCheck(r.flow), JSON.stringify(schemaCheck.errors?.slice(0, 5), null, 1));
      assert.ok(r.test_run, "tests ran");
      const failed = r.test_run!.results.filter((t) => !t.ok);
      assert.equal(failed.length, 0, JSON.stringify(failed.map((t) => [t.name, t.failures, t.result.steps]), null, 1));
      assert.ok(r.test_run!.results.length >= 2);
    });
  }

  it("covers the plan's example with the expected building blocks", () => {
    const { flow } = buildFromPrompt({ prompt: PROMPTS[0]! });
    const f = flow as Flow;
    const types = (t: string) => f.nodes.filter((n) => n.type === t).map((n) => n.id);
    assert.deepEqual(f.languages, ["en", "ar"]);
    assert.ok(types("collect_dtmf").includes("language_menu"));
    assert.ok(types("collect_dtmf").includes("collect_account"));
    assert.ok(types("collect_dtmf").includes("collect_dob"));
    assert.deepEqual(types("ai_agent").sort(), ["agent_balance", "agent_lost_card"]);
    assert.ok(f.nodes.some((n) => n.type === "route" && n.target.kind === "queue" && n.target.queue === "premium"));
    assert.ok(f.schedules?.business_hours);
    assert.ok(types("http_tool").includes("request_callback"));
    assert.ok(f.tests!.some((t) => t.expect.outcome === "emergency"));
  });

  it("uses explicit digits and existing queue names", () => {
    const { flow } = buildFromPrompt({ prompt: "Press 2 for sales and press 5 for support", context: { queues: ["Sales Team", "support_l1"] } });
    const menu = (flow as Flow).nodes.find((n) => n.id === "main_menu");
    assert.ok(menu && menu.type === "collect_dtmf");
    assert.deepEqual(Object.keys(menu.options!).sort(), ["0", "2", "5"]);
    const queues = (flow as Flow).nodes.flatMap((n) => (n.type === "route" && n.target.kind === "queue" ? [n.target.queue] : []));
    assert.ok(queues.includes("Sales Team"));
    assert.ok(queues.includes("support_l1"));
  });

  it("parses opening hours", () => {
    assert.deepEqual(parseHours("open sunday to thursday 8:30 to 16:00", true).weekly, [{ days: ["sun", "mon", "tue", "wed", "thu"], open: "08:30", close: "16:00" }]);
    assert.deepEqual(parseHours("Monday-Friday 9 to 5", false).weekly, [{ days: ["mon", "tue", "wed", "thu", "fri"], open: "09:00", close: "17:00" }]);
    assert.deepEqual(parseHours("weekdays 9am-6pm", false).weekly[0]!.close, "18:00");
    assert.equal(parseHours("after hours offer a callback", false).assumed, true);
  });

  it("notes untranslated languages and respects 'no AI'", async () => {
    const r = await generateFlow(new MockFlowGenerator(), { prompt: PROMPTS[4]! });
    assert.ok(r.notes.some((n) => n.includes("ur")));
    assert.ok(!(r.flow as Flow).nodes.some((n) => n.type === "ai_agent"));
  });

  it("always applies the tenant's emergency pack", async () => {
    const emergency = { pack: "ae", numbers: ["999", "998", "997", "112"], destination: "999" };
    const r = await generateFlow(new MockFlowGenerator(), { prompt: PROMPTS[1]!, context: { emergency } });
    assert.deepEqual((r.flow as Flow).emergency, emergency);
  });

  it("rejects empty and oversized prompts", async () => {
    await assert.rejects(generateFlow(new MockFlowGenerator(), { prompt: "  " }), RangeError);
    await assert.rejects(generateFlow(new MockFlowGenerator(), { prompt: "x".repeat(5000) }), RangeError);
  });
});

describe("AI gateway generator", () => {
  const received: Array<{ url: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> }> = [];
  let replies: Array<{ status: number; body: unknown }> = [];
  let base = "";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    received.push({ url: req.url!, headers: req.headers, body: JSON.parse(raw) });
    const r = replies.shift() ?? { status: 500, body: { code: "no_reply" } };
    res.writeHead(r.status, { "content-type": r.status >= 400 ? "application/problem+json" : "application/json" });
    res.end(JSON.stringify(r.body));
  });
  before(async () => {
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const tenant = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
  const gen = () => new GatewayFlowGenerator({ baseUrl: base, token: () => "test-token" });

  it("sends the agreed request and accepts a valid flow", async () => {
    received.length = 0;
    const good = menuFlow();
    replies = [{ status: 200, body: { output_text: "```json\n" + JSON.stringify(good) + "\n```", route: "ivr-author", model: "m1", usage: { input_tokens: 10, output_tokens: 20 } } }];
    const r = await generateFlow(gen(), { prompt: "Press 1 for sales, 2 for support", tenant_id: tenant, correlation_id: "corr-1" });
    assert.equal(r.validation.ok, true);
    assert.equal(r.attempts, 1);
    assert.equal(r.generator, "ai-gateway:ivr-author");
    assert.deepEqual(r.usage, { model: "m1", input_tokens: 10, output_tokens: 20 });
    const req = received[0]!;
    assert.equal(req.url, `/api/v1/tenants/${tenant}/ai/chat`);
    assert.equal(req.headers.authorization, "Bearer test-token");
    assert.equal(req.headers["x-correlation-id"], "corr-1");
    assert.equal(req.body.route, "ivr-author");
    assert.equal(req.body.stream, false);
    assert.deepEqual(req.body.response_format, { type: "json_object" });
    const msgs = req.body.messages as Array<{ role: string; content: string }>;
    assert.equal(msgs[0]!.role, "system");
    assert.match(msgs[1]!.content, /<request>\nPress 1 for sales/);
  });

  it("feeds validator errors back for a repair round", async () => {
    received.length = 0;
    const broken = menuFlow();
    (broken.nodes.find((n) => n.id === "sales") as { on_failure?: string }).on_failure = "ghost";
    replies = [
      { status: 200, body: { output_text: JSON.stringify(broken) } },
      { status: 200, body: { choices: [{ message: { content: JSON.stringify(menuFlow()) } }] } },
    ];
    const r = await generateFlow(gen(), { prompt: "menu", tenant_id: tenant });
    assert.equal(r.attempts, 2);
    assert.equal(r.validation.ok, true);
    const repair = (received[1]!.body.messages as Array<{ content: string }>)[1]!.content;
    assert.match(repair, /\[dead_end\]/);
    assert.match(repair, /ghost/);
  });

  it("falls back to the rule-based generator when the gateway is down", async () => {
    replies = [{ status: 503, body: { code: "providers_unavailable", detail: "all providers failed" } }];
    const r = await generateFlow(gen(), { prompt: PROMPTS[1]!, tenant_id: tenant }, { fallback: new MockFlowGenerator() });
    assert.equal(r.generator, "mock-rules-v1");
    assert.ok(r.notes[0]!.includes("providers_unavailable"));
    assert.equal(r.validation.ok, true);
  });

  it("surfaces gateway errors without a fallback", async () => {
    replies = [{ status: 429, body: { code: "budget_exceeded", detail: "monthly budget reached" } }];
    await assert.rejects(generateFlow(gen(), { prompt: "x", tenant_id: tenant }), /429: budget_exceeded/);
  });

  it("extracts JSON from chatty model output", () => {
    assert.deepEqual(extractJson('Here you go:\n{"a": 1}\nHope that helps'), { a: 1 });
    assert.throws(() => extractJson("no json here"));
  });
});

describe("diff", () => {
  it("summarises structural changes and ignores layout", () => {
    const a = menuFlow();
    const b = structuredClone(a);
    b.nodes[0]!.ui = { x: 100, y: 100 };
    assert.equal(diffFlows(a, b).summary, "no changes");
    b.nodes.push({ id: "extra", type: "hangup" });
    const menu = b.nodes.find((n) => n.id === "menu")!;
    if (menu.type === "collect_dtmf") menu.options!["3"] = { next: "extra" };
    const d = diffFlows(a, b);
    assert.deepEqual(d.nodes_added, ["extra"]);
    assert.deepEqual(d.nodes_changed, [{ id: "menu", fields: ["options"] }]);
    assert.equal(d.edges_added.length, 1);
    assert.equal(d.summary, "+1 node, 1 node changed, 1 edge changed");
  });
});

it("example flows in examples/ are valid", () => {
  for (const name of ["bank-bilingual.json", "simple-menu.json"]) {
    const f = JSON.parse(readFileSync(new URL(`../../examples/${name}`, import.meta.url), "utf8"));
    assert.ok(schemaCheck(f), `${name}: ${JSON.stringify(schemaCheck.errors?.slice(0, 3))}`);
    assert.equal(validateFlow(f).errors, 0, name);
  }
});
