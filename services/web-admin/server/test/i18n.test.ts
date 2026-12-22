/** The console's translation layer: what the build rewrites, how messages are filled in, and a sound Arabic catalogue. */
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import postcss from "postcss";
import { createRequire } from "node:module";
import { rewrite } from "../../web/i18n/plugin.ts";
import { findMessages, identityTexts, jsxText } from "../../web/i18n/messages.ts";
import { problems } from "../../scripts/i18n.ts";
import { _d, _t, _x, dateLocale, t, useTexts as setTexts } from "../../web/src/i18n/index.ts";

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
    expect(built(`const s = a + b + " calls left";`, new Set())).toBe(`const s = a + b + " calls left";`);
    expect(built(`const x = <p title={(a) + b + " calls left"} />;`)).toBe(`const x = <p title={(_t("{0} calls left", (a) + b))} />;`);
  });
  it("keeps the English of texts under @i18n-keep, and still lists them for translation", () => {
    const code = `// @i18n-keep\nconst samples = ["Show my queues"];\nconst other = ["Show my calls"];`;
    expect(built(code)).toContain(`const samples = ["Show my queues"];`);
    expect(built(code)).toContain(`_t("Show my calls")`);
    expect(findMessages(code, "a.tsx", new Set()).kept.map((k) => k.key)).toContain("Show my queues");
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
