import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";

import { makeWav, parseWav } from "../src/audio/wav.js";
import { MemoryPublisher } from "../src/events/index.js";
import { nextChange, scheduleDetail, scheduleState } from "../src/flow/schedule.js";
import type { CollectDtmfNode, Flow, RouteNode, Schedule } from "../src/flow/types.js";
import { MockFlowGenerator } from "../src/generator/index.js";
import { suggestHolidays } from "../src/holidays/index.js";
import { createApp } from "../src/server.js";
import { simulate } from "../src/simulator/index.js";
import { MemoryFlowStore } from "../src/store/memory.js";
import { validateFlow } from "../src/validator/index.js";
import { clone, menuFlow, node } from "./helpers.js";

// Dubai is UTC+4. 2026-12-07 is a Monday.
const at = (local: string) => new Date(`${local}+04:00`);
const office: Schedule = {
  timezone: "Asia/Dubai",
  weekly: [
    { days: ["mon", "tue", "wed", "thu", "fri"], open: "08:00", close: "13:00" },
    { days: ["mon", "tue", "wed", "thu", "fri"], open: "14:00", close: "17:00" },
  ],
};

describe("schedule evaluation", () => {
  it("uses weekly windows, with a lunch break", () => {
    assert.equal(scheduleState(office, at("2026-12-07T09:00:00")), "open");
    assert.equal(scheduleState(office, at("2026-12-07T13:30:00")), "closed");
    assert.equal(scheduleState(office, at("2026-12-07T17:00:00")), "closed");
    assert.equal(scheduleState(office, at("2026-12-05T10:00:00")), "closed"); // Saturday
  });

  it("closes on holidays, opens only in a holiday's special hours", () => {
    const s: Schedule = {
      ...office,
      holidays: [
        { name: "National Day", date: "2026-12-02", end_date: "2026-12-03" },
        { name: "New Year's Eve", date: "2026-12-31", hours: [{ open: "08:00", close: "12:00" }] },
      ],
    };
    const d = scheduleDetail(s, at("2026-12-03T10:00:00"));
    assert.equal(d.state, "holiday");
    assert.equal(d.holiday, "National Day");
    assert.equal(scheduleState(s, at("2026-12-31T10:00:00")), "open");
    assert.equal(scheduleState(s, at("2026-12-31T15:00:00")), "holiday");
    assert.equal(scheduleState(s, at("2026-12-04T10:00:00")), "open");
  });

  it("repeats yearly holidays, including ranges over the new year", () => {
    const s: Schedule = { ...office, holidays: [{ name: "Winter break", date: "2020-12-31", end_date: "2021-01-01", recurring: "yearly" }] };
    assert.equal(scheduleState(s, at("2026-12-31T10:00:00")), "holiday");
    assert.equal(scheduleState(s, at("2027-01-01T10:00:00")), "holiday");
    assert.equal(scheduleState(s, at("2026-12-30T10:00:00")), "open");
  });

  it("lets an override beat hours and holidays until it expires", () => {
    const s: Schedule = { ...office, override: { mode: "closed", until: "2026-12-07T08:00:00Z", reason: "Fire drill" } };
    const d = scheduleDetail(s, at("2026-12-07T10:00:00"));
    assert.deepEqual([d.state, d.source, d.override_reason], ["closed", "override", "Fire drill"]);
    assert.equal(scheduleState(s, at("2026-12-07T12:30:00")), "open"); // 08:30Z: override over
    const open: Schedule = { ...office, holidays: [{ name: "X", date: "2026-12-07" }], override: { mode: "open" } };
    assert.equal(scheduleState(open, at("2026-12-07T22:00:00")), "open");
  });

  it("treats closed_dates as holidays", () => {
    assert.equal(scheduleState({ ...office, closed_dates: ["2026-12-07"] }, at("2026-12-07T10:00:00")), "holiday");
  });

  it("finds the next change", () => {
    const n = nextChange(office, at("2026-12-07T09:00:00"));
    assert.deepEqual(n, { at: "2026-12-07T09:00:00.000Z", state: "closed" }); // 13:00 Dubai
    const w = nextChange(office, at("2026-12-05T10:00:00")); // Saturday
    assert.deepEqual(w, { at: "2026-12-07T04:00:00.000Z", state: "open" }); // Monday 08:00
  });
});

describe("flow format additions", () => {
  it("validates holidays, override and ref", () => {
    const f = menuFlow();
    f.schedules!.office!.holidays = [{ name: "", date: "2026-02-30" }];
    f.schedules!.office!.override = { mode: "maybe" as "open" };
    f.schedules!.office!.ref = "nope";
    const codes = validateFlow(f).issues.map((i) => i.path);
    for (const p of ["schedules.office.holidays[0].name", "schedules.office.holidays[0].date", "schedules.office.override.mode", "schedules.office.ref"]) assert.ok(codes.includes(p), p);
  });

  it("branches on holidays", () => {
    const f = menuFlow();
    f.schedules!.office!.holidays = [{ name: "Eid", date: "2026-12-07" }];
    const hours = node<import("../src/flow/types.js").ConditionNode>(f, "hours");
    hours.branches.unshift({ when: { schedule: "office", is: "holiday" }, next: "bye" });
    assert.ok(validateFlow(f).ok);
    const r = simulate(f, { now: "2026-12-07T06:00:00Z", events: [] });
    assert.equal(r.end_node, "bye");
    assert.match(r.steps.find((s) => s.node_id === "hours")!.note!, /office: holiday/);
  });

  it("routes to voicemail", () => {
    const f = menuFlow();
    node<RouteNode>(f, "operator").target = { kind: "voicemail", extension: "1000" };
    assert.ok(validateFlow(f).ok);
    const r = simulate(f, { now: "2026-12-07T06:00:00Z", events: [{ no_input: true }, { no_input: true }] });
    assert.equal(r.target, "voicemail:1000");
  });

  it("lets callers dial an extension from a menu", () => {
    const f = menuFlow();
    const m = node<CollectDtmfNode>(f, "menu");
    m.max_digits = 4;
    m.inter_digit_timeout_ms = 1500;
    m.direct_dial = { timeout_s: 20, on_failure: "busy" };
    assert.ok(validateFlow(f).ok, JSON.stringify(validateFlow(f).issues));
    const ok = simulate(f, { now: "2026-12-07T06:00:00Z", events: [{ dtmf: "1002" }] });
    assert.deepEqual([ok.outcome, ok.target], ["routed", "extension:1002"]);
    const fail = simulate(f, { now: "2026-12-07T06:00:00Z", events: [{ dtmf: "1002" }, { route_result: "failed" }] });
    assert.equal(fail.end_node, "bye");
    assert.ok(fail.visited_edges.includes("menu|direct_dial_failure|busy"));
    const bad = clone(f);
    node<CollectDtmfNode>(bad, "menu").max_digits = 1;
    assert.ok(validateFlow(bad).issues.some((i) => i.path === "nodes[3].max_digits"));
  });
});

describe("holiday suggestions", () => {
  it("computes fixed and rule-based dates", () => {
    const us = suggestHolidays("us", 2026)!;
    assert.ok(us.some((h) => h.name === "Thanksgiving Day" && h.date === "2026-11-26"));
    assert.ok(us.some((h) => h.name === "Independence Day (observed)" && h.date === "2026-07-03"));
    const gb = suggestHolidays("gb", 2026)!;
    assert.ok(gb.some((h) => h.name === "Good Friday" && h.date === "2026-04-03"));
  });

  it("estimates lunar holidays within a couple of days", () => {
    const ae = suggestHolidays("ae", 2026)!;
    const fitr = ae.find((h) => h.name === "Eid al-Fitr")!;
    assert.equal(fitr.estimated, true);
    const diff = Math.abs(Date.parse(fitr.date) - Date.parse("2026-03-20")) / 86_400_000;
    assert.ok(diff <= 2, fitr.date);
    assert.equal(suggestHolidays("zz", 2026), null);
  });
});

describe("WAV prompts", () => {
  it("accepts 16-bit mono 8/16 kHz PCM only", () => {
    const wav = makeWav(new Int16Array(8000), 8000);
    assert.deepEqual(parseWav(wav), { sample_rate: 8000, duration_ms: 1000 });
    const stereo = Buffer.from(wav);
    stereo.writeUInt16LE(2, 22);
    assert.throws(() => parseWav(stereo), /mono/);
    const rate = Buffer.from(wav);
    rate.writeUInt32LE(44100, 24);
    assert.throws(() => parseWav(rate), /8 kHz or 16 kHz/);
    assert.throws(() => parseWav(Buffer.from("not a wav file at all, really not, no no no no no")), /RIFF/);
  });
});

describe("schedules, prompts and runtime API", () => {
  let server: Server;
  let base = "";
  const T = "0b7e1f3a-6c2d-4e5f-8a9b-1c2d3e4f5a6b";
  const events = new MemoryPublisher();

  before(async () => {
    server = createApp({ store: new MemoryFlowStore(), events, generator: new MockFlowGenerator(), devInsecureAuth: true, log: () => {} });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}/api/v1/tenants/${T}/ivr${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };

  it("creates, reads, updates and overrides a shared schedule", async () => {
    const bad = await call("POST", "/schedules", { name: "Office", timezone: "Mars/Base", weekly: [] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.detail, /timezone/);
    // A misspelt field is refused, not dropped ("repeat" instead of "recurring").
    const typo = await call("POST", "/schedules", { name: "Office", timezone: "Asia/Dubai", weekly: [], holidays: [{ name: "New Year", date: "2027-01-01", repeat: "yearly" }] });
    assert.equal(typo.status, 400);
    assert.match(typo.body.detail, /Unknown field "repeat"/);

    const c = await call("POST", "/schedules", { name: "Office", timezone: "Asia/Dubai", weekly: office.weekly, holidays: [{ name: "National Day", date: "2026-12-02", end_date: "2026-12-03" }] });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.ok(["open", "closed", "holiday"].includes(c.body.current.state));
    const id = c.body.id;
    assert.equal((await call("POST", "/schedules", { name: "Office", timezone: "UTC", weekly: [] })).status, 409);

    const st = await call("GET", `/schedules/${id}/state?at=2026-12-02T06:00:00Z`);
    assert.deepEqual([st.body.state, st.body.holiday], ["holiday", "National Day"]);

    const o = await call("PUT", `/schedules/${id}/override`, { mode: "closed", reason: "Storm", until: new Date(Date.now() + 3600_000).toISOString() });
    assert.equal(o.status, 200);
    assert.deepEqual([o.body.current.state, o.body.current.source], ["closed", "override"]);
    assert.equal(o.body.override.reason, "Storm");
    assert.equal((await call("PUT", `/schedules/${id}/override`, { mode: "closed", until: "2020-01-01T00:00:00Z" })).status, 400);
    const off = await call("DELETE", `/schedules/${id}/override`);
    assert.equal(off.body.override, null);

    const u = await call("PUT", `/schedules/${id}`, { name: "Head office", timezone: "Asia/Dubai", weekly: [{ days: ["mon"], open: "09:00", close: "10:00" }] });
    assert.equal(u.body.name, "Head office");
    assert.ok(events.sent.some((e) => e.subject === `zc.${T}.ivr.schedule.updated`));

    const prev = await call("POST", "/schedules/preview", { schedule: { timezone: "Asia/Dubai", weekly: [{ days: ["mon"], open: "09:00", close: "10:00" }] }, at: "2026-12-07T05:30:00Z" });
    assert.equal(prev.body.state, "open");
    assert.equal(prev.body.next_change.at, "2026-12-07T06:00:00.000Z");
  });

  it("inlines a shared schedule into flows, follows its changes at publish, and blocks deleting it while used", async () => {
    const s = await call("POST", "/schedules", { name: "Shared", timezone: "Asia/Dubai", weekly: [{ days: ["mon", "tue", "wed", "thu", "fri"], open: "08:00", close: "17:00" }] });
    const sid = s.body.id;
    const f = menuFlow();
    f.schedules = { office: { timezone: "UTC", weekly: [], ref: sid } };
    f.tests = [{ name: "open on Monday", scenario: { now: "2026-12-07T06:00:00Z", events: [{ dtmf: "1" }] }, expect: { outcome: "routed", target: "queue:sales" } }];
    const created = await call("POST", "/flows", { name: "Main", definition: f });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.version.validation_ok, true);
    const fid = created.body.id;
    const v1 = await call("GET", `/flows/${fid}/versions/1`);
    assert.equal(v1.body.definition.schedules.office.timezone, "Asia/Dubai"); // snapshot
    assert.equal(v1.body.definition.schedules.office.ref, sid);

    assert.equal((await call("GET", `/flows/${fid}/runtime`)).status, 404);
    assert.equal((await call("POST", `/flows/${fid}/publish`, {})).status, 200);

    // Closing Mondays in the shared schedule changes the runtime view without a republish.
    await call("PUT", `/schedules/${sid}`, { name: "Shared", timezone: "Asia/Dubai", weekly: [{ days: ["tue"], open: "08:00", close: "17:00" }], holidays: [{ name: "Eid", date: "2027-03-10" }] });
    const rt = await call("GET", `/flows/${fid}/runtime`);
    assert.equal(rt.status, 200);
    assert.deepEqual(rt.body.definition.schedules.office.weekly, [{ days: ["tue"], open: "08:00", close: "17:00" }]);
    assert.equal(rt.body.definition.schedules.office.holidays[0].name, "Eid");
    assert.equal(rt.body.version, 1);
    // ... and the stored test now fails against the live schedule, so republishing is blocked.
    const again = await call("POST", `/flows/${fid}/publish`, { version: 1 });
    assert.equal(again.status, 422);
    assert.equal(again.body.code, "flow_tests_failed");

    const del = await call("DELETE", `/schedules/${sid}`);
    assert.equal(del.status, 409);
    assert.equal(del.body.used_by[0].name, "Main");
    const used = await call("GET", `/schedules/${sid}`);
    assert.equal(used.body.used_by.length, 1);

    const g = menuFlow();
    g.schedules = { office: { timezone: "UTC", weekly: [], ref: "5b1f0d9c-0000-4000-8000-000000000000" } };
    const v = await call("POST", "/validate", { flow: g });
    assert.ok(v.body.issues.some((i: { code: string }) => i.code === "unknown_schedule_ref"));
  });

  it("stores prompt recordings and lists the ones a published flow uses", async () => {
    const wav = makeWav(new Int16Array(16000), 16000);
    const put = await call("PUT", "/prompts/main-greeting/en", { audio_base64: wav.toString("base64"), description: "Welcome" });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual([put.body.sample_rate, put.body.duration_ms, put.body.size_bytes], [16000, 1000, wav.length]);
    assert.equal((await call("PUT", "/prompts/Bad Name/en", { audio_base64: wav.toString("base64") })).status, 400);
    assert.equal((await call("PUT", "/prompts/x/en", { audio_base64: Buffer.from("nope").toString("base64") })).status, 422);
    const list = await call("GET", "/prompts");
    assert.equal(list.body.items.length, 1);
    const audio = await fetch(`${base}/api/v1/tenants/${T}/ivr/prompts/main-greeting/en/audio`);
    assert.equal(audio.headers.get("content-type"), "audio/wav");
    assert.equal(Buffer.from(await audio.arrayBuffer()).length, wav.length);

    const f: Flow = menuFlow();
    node<CollectDtmfNode>(f, "menu").prompt = { audio: { en: "main-greeting", ar: "main-greeting" } };
    const created = await call("POST", "/flows", { name: "Recorded", definition: f });
    await call("POST", `/flows/${created.body.id}/publish`, {});
    const rt = await call("GET", `/flows/${created.body.id}/runtime`);
    assert.deepEqual(rt.body.prompts, [{ name: "main-greeting", language: "en", sha256: put.body.sha256 }]);
    assert.equal((await call("DELETE", "/prompts/main-greeting/en")).status, 204);
  });

  it("serves holiday suggestions", async () => {
    const packs = await call("GET", "/holiday-packs");
    assert.ok(packs.body.items.some((p: { country: string }) => p.country === "ae"));
    const ae = await call("GET", "/holiday-packs/ae?year=2027");
    assert.ok(ae.body.items.some((h: { name: string }) => h.name === "National Day"));
    assert.equal((await call("GET", "/holiday-packs/zz")).status, 404);
  });
});

