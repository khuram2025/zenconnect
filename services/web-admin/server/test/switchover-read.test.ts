import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validateFlow } from "../../../ivr-studio/src/validator/index";
import { readFiles } from "../src/switchover/read";
import { build, flowOf, longestExtension, queueName, toE164, type Choices, type State } from "../src/switchover/preview";

// Plan phase 6: reading 3CX and Genesys export files. Every file is synthetic.
const file = (name: string) => ({ name, content: readFileSync(resolve(import.meta.dirname, "fixtures/switchover", name), "utf8") });
const empty = (): State => ({ taken: new Map(), emails: new Map(), extensions: new Map(), queues: [], groups: [], menus: [], flow_names: [], emergency: ["999", "112"], dialing: { country: "1", national: "1", international: "011" } });
const plain = (o: Partial<Choices> = {}): Choices => ({ language: "en", items: {}, ...o });
const item = (p: ReturnType<typeof build>, id: string) => p.preview.items.find((i) => i.id === id)!;

describe("3CX files", () => {
  const { source, files } = readFiles([file("3cx-users.csv"), file("3cx-system.json")]);

  it("recognises both formats and reads people, queues, groups and menus", () => {
    expect(files.map((f) => f.format)).toEqual(["3cx_users_csv", "3cx_api_json"]);
    expect(source.people.map((p) => p.number)).toEqual(["101", "102", "103", "104", "105", "12"]);
    expect(source.people[0]).toMatchObject({ name: "Amal Haddad", email: "amal@example.com", voicemail_email: "attach", enabled: true, record_calls: false });
    expect(source.people[4]).toMatchObject({ enabled: false });
    expect(source.queues[0]).toMatchObject({ name: "Sales", strategy: "ring_all", members: ["102", "103", "199"], ring_seconds: 25, max_wait_seconds: 90, recording: "opt_out", no_answer: { to: "voicemail", key: "101" } });
    expect(source.menus.map((m) => m.number)).toEqual(["810", "811"]);
    expect(source.menus[0]!.invalid).toEqual({ to: "group", key: "600" });
    expect(source.numbers).toEqual(["+15550100199"]);
  });

  it("never keeps a password or a PIN, and says so", () => {
    const users = JSON.stringify({ value: [{ Number: "100", FirstName: "A", AuthPassword: "zz-one", AccessPassword: "zz-two", DeskphonePassword: "zz-three", VMPIN: "zz-four", AuthID: "zz-five", SIPID: "zz-six" }] });
    const r = readFiles([{ name: "users.json", content: users }, file("3cx-users.csv")]);
    expect(JSON.stringify(r)).not.toMatch(/zz-|not-read|0000/);
    expect(r.source.notes.join(" ")).toMatch(/Passwords and voicemail PINs/);
  });

  it("names what can't be moved instead of guessing", () => {
    expect(source.notes.join("\n")).toMatch(/Paging group 601/);
    expect(source.notes.join("\n")).toMatch(/812 \(Wake-up\)/);
    const p = build(source, plain(), empty());
    const main = item(p, "menu:810");
    expect(main.warnings.join("\n")).toMatch(/key 5 is left out: Call by name can't be moved/);
    expect(main.warnings.join("\n")).toMatch(/key 7 is left out: Extension 199 is not in the files/);
    expect(main.warnings.join("\n")).toMatch(/Office hours, break and holiday routing is not moved/);
    expect(main.warnings.join("\n")).toMatch(/Upload the recording "welcome.wav"/);
    expect(item(p, "queue:800").warnings.join("\n")).toMatch(/1 member can't be added/);
    expect(item(p, "queue:802").warnings.join("\n")).toMatch(/Hunt by threes/);
  });

  it("keeps numbers that fit and gives the others a new one, following them everywhere", () => {
    const p = build(source, plain(), empty());
    expect(p.preview.items.filter((i) => i.action === "blocked")).toEqual([]);
    expect(item(p, "queue:8001").number).toBe("8001"); // already fits
    expect(item(p, "queue:800").number).toBe("8000");
    expect(item(p, "queue:800").warnings).toContain("The number changes from 800 to 8000");
    expect(item(p, "person:12").number).toBe("212"); // 112 is an emergency number
    expect(item(p, "menu:810").number).toBe("8100");
    expect(item(p, "menu:810").details).toContain("1: Sales (8000)");
    expect(item(p, "menu:810").details).toContain("4: Closed (8101)");
    expect(p.plan.queues.find((q) => q.id === "queue:802")!.no_answer).toMatchObject({ kind: "ivr", number: "8100" });
  });

  it("creates a shared e-mail address only once", () => {
    const p = build(source, plain(), empty());
    expect(p.plan.people.filter((x) => x.email === "chen@example.com")).toHaveLength(1);
    expect(item(p, "person:105").warnings.join()).toMatch(/used by more than one person/);
  });

  it("makes phone menus the IVR service accepts, in English and Arabic", () => {
    for (const language of ["en", "ar"] as const) {
      const p = build(source, plain({ language }), empty());
      expect(p.plan.flows).toHaveLength(2);
      for (const f of p.plan.flows) {
        const flow = flowOf(f, language, empty(), longestExtension(empty(), p.plan)) as any;
        const r = validateFlow(flow, {});
        const issues = ((r as any).issues ?? r) as Array<{ severity: string }>;
        expect(issues.filter((i) => i.severity === "error")).toEqual([]);
        expect(flow.languages).toEqual([language]);
      }
    }
  });

  it("blocks a number somebody else has, and takes another one or leaves the item out", () => {
    const s = empty();
    s.taken.set("102", { kind: "person", name: "Someone Else" });
    s.extensions.set("102", { name: "Someone Else", email: "else@example.com" });
    let p = build(source, plain(), s);
    expect(item(p, "person:102")).toMatchObject({ action: "blocked", problem: "102 is already an extension here (Someone Else). Type another number" });
    p = build(source, plain({ items: { "person:102": { number: "202" } } }), s);
    expect(item(p, "person:102")).toMatchObject({ action: "create", number: "202" });
    expect(item(p, "menu:810").details).toContain("6: voicemail of Bruno Costa (202)");
    p = build(source, plain({ items: { "person:102": { include: false } } }), s);
    expect(item(p, "person:102").action).toBe("skip");
    expect(item(p, "menu:810").warnings.join()).toMatch(/key 6 is left out: Bruno Costa is left out/);
    expect(item(build(source, plain({ items: { "queue:800": { number: "7000" } } }), s), "queue:800")).toMatchObject({ action: "blocked", problem: "A queue number is between 8000 and 8099" });
  });

  it("leaves people who are already here alone and still routes to them", () => {
    const s = empty();
    s.taken.set("101", { kind: "person", name: "Amal Haddad" });
    s.extensions.set("101", { name: "Amal Haddad", email: "amal@example.com" });
    s.emails.set("amal@example.com", { name: "Amal Haddad", extension: "101" });
    const p = build(source, plain(), s);
    expect(item(p, "person:101").action).toBe("exists");
    expect(p.plan.people.some((x) => x.id === "person:101")).toBe(false);
    expect(item(p, "menu:810").details).toContain("3: Amal Haddad (101)");
  });

  it("changes the revision when anything in the preview changes", () => {
    const a = build(source, plain(), empty()).preview.revision;
    expect(build(source, plain(), empty()).preview.revision).toBe(a);
    const s = empty();
    s.taken.set("8000", { kind: "queue", name: "New" });
    expect(build(source, plain(), s).preview.revision).not.toBe(a);
  });

  it("reads a semicolon file with a byte order mark", () => {
    const r = readFiles([{ name: "u.csv", content: "\uFEFFNumber;FirstName;LastName;EmailAddress;Department\r\n100;Ana;\"Lima; Jr\";ana@example.com;HQ\r\n" }]);
    expect(r.source.people[0]).toMatchObject({ number: "100", name: "Ana Lima; Jr" });
  });
});

describe("Genesys files", () => {
  const { source, files } = readFiles([file("genesyscloud.tf.json"), file("genesys-people.csv"), file("genesys-shop-flow.yaml")]);

  it("reads the configuration export, the people file and a call flow together", () => {
    expect(files.map((f) => f.format)).toEqual(["genesys_tf_json", "genesys_people_csv", "genesys_flow_yaml"]);
    expect(source.people.map((p) => [p.email, p.number, p.enabled])).toEqual([["erin@example.com", "2001", true], ["farid@example.com", "", false], ["gita@example.com", "2003", true], ["hugo@example.com", "2004", true]]);
    const returns = source.queues.find((q) => q.name === "Returns desk")!;
    expect(returns).toMatchObject({ strategy: "most_skilled", members: ["erin@example.com", "farid@example.com", "hugo@example.com"], ring_seconds: 12, sla_seconds: 20, sla_goal_pct: 80, wrap_up_seconds: 30 });
    expect(source.numbers).toEqual(["+15550100200", "+15550100201"]);
    expect(JSON.stringify(source)).not.toContain("not-read");
  });

  it("gives queues numbers, and one number to a flow with several menus", () => {
    const p = build(source, plain(), empty());
    expect(p.preview.items.filter((i) => i.kind === "queue").map((i) => i.number)).toEqual(["8000", "8001"]);
    const shop = item(p, "menu:shop");
    expect(shop.number).toBe("8100");
    expect(shop.details).toContain("Main: 1: Orders (8001)");
    expect(shop.details).toContain("Main: 3: Erin Park (2001)");
    expect(shop.details).toContain("Main: 5: ends the call");
    expect(shop.details).toContain("Main: 6: +15550100300");
    expect(shop.details).toContain("Returns: *: Main");
    expect(shop.warnings.join("\n")).toMatch(/Main: key 4 is left out: the task "Look up order" can't be moved/);
    expect(shop.warnings.join("\n")).toMatch(/Returns: key 2 is left out: a queue chosen while the call runs can't be moved/);
    const flow = flowOf(p.plan.flows[0]!, "en", empty(), 4) as any;
    const r = validateFlow(flow, {}) as any;
    expect((r.issues ?? r).filter((i: any) => i.severity === "error")).toEqual([]);
    expect(flow.nodes.find((n: any) => n.id === "menu_1").prompt.say.en).toBe("Thank you for calling the shop. Press 1 for orders, 2 for returns, 3 for Erin.");
    expect(flow.nodes.find((n: any) => n.id === "menu_1")).toMatchObject({ timeout_ms: 6000, max_no_input: 3, max_digits: 4 });
  });

  it("adds a person without an extension as a sign-in only", () => {
    const p = build(source, plain(), empty());
    expect(item(p, "person:farid@example.com")).toMatchObject({ action: "create", number: "" });
    expect(item(p, "queue:returns desk").warnings.join()).toMatch(/1 member can't be added/);
  });
});

describe("files it can't use", () => {
  const says = (name: string, content: string) => { try { readFiles([{ name, content }]); return ""; } catch (e) { return (e as Error).message; } };
  it("says why, naming the file", () => {
    expect(says("a.csv", "")).toBe("a.csv: It is empty");
    expect(says("backup.xml", "<?xml version=\"1.0\"?><x/>")).toMatch(/^backup.xml: XML files, such as a 3CX backup/);
    expect(says("a.xlsx", "PK\u0003\u0004")).toMatch(/zip or Excel/);
    expect(says("a.json", "{\"hello\": 1}")).toMatch(/isn't a 3CX or Genesys export/);
    expect(says("a.json", "{\"hello\"")).toMatch(/can't be read/);
    expect(says("a.csv", "colour,size\nred,1")).toMatch(/isn't a 3CX or Genesys export/);
    expect(says("a.yaml", "inboundCall:\n  name: [")).toMatch(/isn't valid YAML \(line \d+\)/);
  });
  it("refuses a small file that would grow into a huge one", () => {
    const bomb = ["inboundCall:", "  a: &a [x,x,x,x,x,x,x,x,x]", ..."bcdefgh".split("").map((l, i) => `  ${l}: &${l} [${Array(9).fill(`*${"abcdefg"[i]}`).join(",")}]`)].join("\n");
    expect(says("bomb.yaml", bomb)).toMatch(/repeats itself/);
  });
  it("refuses files of two systems at once", () => {
    expect(() => readFiles([file("3cx-users.csv"), file("genesys-people.csv")])).toThrow(/two different systems/);
  });
});

describe("small rules", () => {
  it("adds a country code only when it is known", () => {
    const d = { country: "966", national: "0", international: "00" };
    expect(toE164("050 123 4567", d)).toBe("+966501234567");
    expect(toE164("00971 50 1234567", d)).toBe("+971501234567");
    expect(toE164("0501234567", null)).toBeNull();
    expect(toE164("1234", d)).toBeNull();
  });
  it("makes queue names the queue service takes", () => {
    const used = new Set(["sales"]);
    expect(queueName("Sales", used)).toBe("sales_2");
    expect(queueName("المبيعات", used)).toBe("queue");
    expect(queueName("2nd Line / VIP", used)).toBe("nd_line_vip");
  });
});
