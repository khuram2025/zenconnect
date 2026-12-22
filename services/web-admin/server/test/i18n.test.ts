/** The console's translation layer: what the build rewrites, how messages are filled in, and a sound Arabic catalogue. */
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import postcss from "postcss";
import { createRequire } from "node:module";
import { rewrite } from "../../web/i18n/plugin.ts";
import { findMessages, identityTexts, jsxText } from "../../web/i18n/messages.ts";
import { problems, screenTexts } from "../../scripts/i18n.ts";
import { serverTexts } from "../../web/i18n/server-texts.ts";
import { fromServer, _d, _t, _x, dateLocale, t, useTexts as setTexts } from "../../web/src/i18n/index.ts";

const keys = (code: string, identity = new Set<string>()) => findMessages(code, "a.tsx", identity).messages.map((m) => m.key);
const built = (code: string, identity = new Set<string>()) => rewrite(code, "a.tsx", identity)?.toString().replace(/^import .*? from "@\/i18n"; /, "") ?? code;
afterEach(() => setTexts("en"));

describe("texts found by the build", () => {
  it("wraps text, shown attributes and sentences with values", () => {
    expect(built(`const a = <p title="Your calls">Hello</p>;`)).toBe(`const a = <p title={_t("Your calls")}>{_t("Hello")}</p>;`);
    expect(built("const a = <p>{n} calls in {q.name}</p>;")).toBe(`const a = <p>{_x("{0} calls in {1}", n, q.name)}</p>;`);
    expect(built(`const a = <p>{n} call{n === 1 ? "" : "s"}</p>;`)).toBe(`const a = <p>{_x("{0} call{1:s}", n, n === 1 ? "" : "s")}</p>;`);
    expect(built("const a = <p>Read <b>the guide</b> first</p>;")).toBe(`const a = <p>{_x("Read {0} first", <b>{_t("the guide")}</b>)}</p>;`);
  });
  it("keeps icons and spaces beside a text where they were", () => {
    expect(built("const a = <b><Icon /> Save</b>;")).toBe(`const a = <b><Icon />{" "}{_t("Save")}</b>;`);
  });
  it("wraps sentences outside JSX, templates and joined strings", () => {
    expect(built("toast.success(`Saved ${name} for later`);")).toBe(`toast.success((_t("Saved {0} for later", name)));`);
    expect(built(`const s = a + b + " rows here";`, new Set())).toBe(`const s = a + b + " rows here";`);
    expect(built(`const x = <p title={(a) + b + " calls left"} />;`)).toBe(`const x = <p title={(_t("{0} calls left", (a) + b))} />;`);
  });
  it("keeps the English of texts under @i18n-keep, and still lists them for translation", () => {
    const code = `// @i18n-keep\nconst samples = ["Show my queues"];\nconst other = ["Show my calls"];`;
    expect(built(code)).toContain(`const samples = ["Show my queues"];`);
    expect(built(code)).toContain(`_t("Show my calls")`);
    expect(findMessages(code, "a.tsx", new Set()).kept.map((k) => k.key)).toContain("Show my queues");
  });
  it("finds a number with its unit, steps in a list and words inside a value", () => {
    expect(built("const min = (n) => `${n} min`;")).toBe(`const min = (n) => (_t("{0} min", n));`);
    expect(built("const w = `${n}ms`, d = `M ${x} h ${y}`;")).toBe("const w = `${n}ms`, d = `M ${x} h ${y}`;");
    expect(built(`const a = <ol>{["Scan the code", "agent"].map((s) => <li>{s}</li>)}</ol>;`)).toBe(`const a = <ol>{[_t("Scan the code"), "agent"].map((s) => <li>{s}</li>)}</ol>;`);
    expect(built("const a = <Tile sub={`${goal ? \"Target\" : \"Reference\"} ${n}%`} />;")).toContain(`_t("Target")`);
  });
  it("finds a choice with a number in the middle", () => {
    expect(keys(`const ENDS = [{ value: "30", label: "In 30 days" }];`)).toEqual(["In 30 days"]);
  });
  it("leaves data alone", () => {
    for (const code of [
      `const a = <div className="flex items-center" id="Main" data-testid="Big one" />;`,
      `await api("/tenants/x/users", { method: "POST" });`,
      `const c = cn("rounded-lg px-2", on ? "bg-muted" : "bg-card");`,
      `if (s === "Not found") go("/Users");`,
      `const a = <code>Reset All</code>;`,
      `const p = \`/tenants/\${tid}/users\`;`,
    ]) expect(keys(code), code).toEqual([]);
  });
  it("keeps the value of a text the program compares, and translates it where it is shown", () => {
    const code = `const nav = [{ label: "AI agents" }, { label: "Queues" }]; const on = nav.find((n) => n.label === "AI agents"); const a = <b>{on.label}</b>;`;
    const identity = identityTexts(code, "a.tsx");
    expect([...identity]).toEqual(["AI agents"]);
    expect(built(code, identity)).toBe(`const nav = [{ label: "AI agents" }, { label: _t("Queues") }]; const on = nav.find((n) => n.label === "AI agents"); const a = <b>{_d(on.label)}</b>;`);
  });
  it("writes dates and numbers in the reader's language", () => {
    expect(built(`d.toLocaleDateString("en-GB", o); n.toLocaleString(); new Intl.NumberFormat("en-US"); d.toLocaleDateString("en-CA");`))
      .toBe(`d.toLocaleDateString(_loc("en-GB"), o); n.toLocaleString(_loc()); new Intl.NumberFormat(_loc("en-US")); d.toLocaleDateString("en-CA");`);
  });
  it("reads JSX text as React does", () => {
    expect(jsxText("\n   one\n   two &amp; three\n ")).toBe("one two & three");
  });
});

describe("messages", () => {
  it("shows the English exactly as before", () => {
    expect(_t("{0} of {1}", 3, undefined)).toBe("3 of undefined");
    expect(_x("{0} call{1:s}", 2, "s")).toBe("2 calls");
    expect(renderToStaticMarkup(createElement("p", null, _x("Read {0} first", createElement("b", null, "this"))))).toBe("<p>Read <b>this</b> first</p>");
    expect(_t("Use {{caller}} here")).toBe("Use {{caller}} here");
  });
  it("follows the six Arabic number forms", () => {
    setTexts("ar", { "{0} call{1:s}": "{0, plural, zero {لا مكالمات} one {مكالمة واحدة} two {مكالمتان} few {# مكالمات} many {# مكالمة} other {# مكالمة}}" });
    const say = (n: unknown) => t("{0} call{1:s}", n, "s");
    expect([0, 1, 2, 5, 11, 100, "1,203"].map(say)).toEqual(["لا مكالمات", "مكالمة واحدة", "مكالمتان", "5 مكالمات", "11 مكالمة", "100 مكالمة", "1,203 مكالمات"]);
  });
  it("falls back to English, and keeps names in their own direction", () => {
    setTexts("ar", { "Call {0}": "اتصل بـ {0}", Open: "فتح", "Open@@status": "مفتوحة" });
    expect(t("Not translated")).toBe("Not translated");
    expect(t("Open@@status")).toBe("مفتوحة");
    expect(t("Open@@door")).toBe("فتح");
    expect(_x("Call {0}", "+966 50 123")).toBe("اتصل بـ \u2068+966 50 123\u2069");
    expect(_t("Call {0}", "Sara")).toBe("اتصل بـ Sara");
    expect(_d("Open")).toBe("فتح");
    expect(new Date(Date.UTC(2026, 11, 22)).toLocaleDateString(dateLocale(), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })).toMatch(/22 ديسمبر.* 2026/);
  });
  it("has a sound Arabic catalogue", () => expect(problems()).toEqual([]));
});

describe("right-to-left styles", () => {
  const plugin = createRequire(import.meta.url)("../../web/logical-css.cjs");
  const css = (s: string) => postcss([plugin()]).process(s, { from: undefined }).css.replace(/: /g, ":");
  it("turns sides into the start and end of the line", () => {
    expect(css(".a{margin-left:4px;text-align:right;left:0;border-left-width:1px}")).toBe(".a{margin-inline-start:4px;text-align:end;inset-inline-start:0;border-inline-start-width:1px}");
    expect(css(".a{padding:1px 2px 3px 4px}")).toBe(".a{padding-block-start:1px;padding-inline-end:2px;padding-block-end:3px;padding-inline-start:4px}");
    expect(css(".a{border-radius:4px 4px 0 0;margin:0 auto}")).toBe(".a{border-radius:4px 4px 0 0;margin:0 auto}");
  });
  it("keeps centring and marked rules", () => {
    expect(css(".left-1\\/2{left:50%}")).toBe(".left-1\\/2{left:50%}");
    expect(css(".a{/* physical */left:3px}")).toBe(".a{/* physical */left:3px}");
  });
});

describe("what the server says", () => {
  it("finds the texts of its answers, not its codes and queries", () => {
    const code = "throw conflict('room_exists', `Room ${n} already exists`); throw notFound('Queue'); z.string().min(3, 'Enter a name');"
      + "db.query('SELECT a FROM b'); reply.send({ detail: ok ? 'All good here' : null, code: 'not_ready' });";
    expect(serverTexts(code, "a.ts")).toEqual(["Room {0} already exists", "Queue not found", "Enter a name", "All good here"]);
  });
  it("translates an answer with names and numbers in it, and leaves an unknown one in English", () => {
    const server = { "Room {0} already exists": "الغرفة {0} موجودة", "{0} not found": "{0}: غير موجود", "{0} in the last 30 days": "{0} في آخر 30 يومًا" };
    setTexts("ar", { ...server, "{0} calls": "{0, plural, two {مكالمتان} few {# مكالمات} other {# مكالمة}}", "Call not found": "المكالمة غير موجودة" }, Object.keys(server));
    expect(fromServer("Call not found")).toBe("المكالمة غير موجودة");
    expect(fromServer("Room 7002 already exists")).toBe("الغرفة 7002 موجودة");
    expect(fromServer("5 calls in the last 30 days")).toBe("5 مكالمات في آخر 30 يومًا");
    expect(fromServer("The fax is on fire")).toBe("The fax is on fire");
    expect(fromServer(undefined)).toBe(undefined);
    setTexts("en", server, Object.keys(server));
    expect(fromServer("Room 7002 already exists")).toBe("Room 7002 already exists");
  });
  it("translates the server's own phrases inside a sentence, but never a name", () => {
    const server = { "{0} is already {1} here{2}": "الرقم {0} مستخدم هنا بالفعل: {1}{2}", "a queue": "قائمة انتظار", "Menu {0} is not in the files": "القائمة {0} غير موجودة في الملفات",
      "{0}key {1} is left out: {2}": "{0}تُرك المفتاح {1}: {2}", "It is empty": "الملف فارغ", "{0} is left out": "{0} متروك" };
    setTexts("ar", { ...server, Support: "الدعم" }, Object.keys(server));
    expect(fromServer("8001 is already a queue here (Support)")).toBe("الرقم 8001 مستخدم هنا بالفعل: قائمة انتظار\u2068 (Support)\u2069");
    expect(fromServer("key 3 is left out: Menu 2 is not in the files")).toBe("تُرك المفتاح 3: القائمة 2 غير موجودة في الملفات");
    expect(fromServer("Support is left out")).toContain("Support");
    expect(fromServer("users.csv: It is empty")).toContain("الملف فارغ");
  });
  it("has the web-admin server's texts in the list to translate", () => {
    expect(screenTexts().get("You cannot delete your own account")?.files).toContain("server/routes/users.ts");
  });
});
