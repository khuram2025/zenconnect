import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GUIDES, PAGES, TASKS, guideMarkdown, helpFor, taskById } from "../../web/src/help/content";

// Build plan P6-14: help on every page, guides from the same text.
describe("help", () => {
  const app = readFileSync(resolve(import.meta.dirname, "../../web/src/App.tsx"), "utf8");
  const companyPages = app.slice(app.indexOf("function companyPages"), app.indexOf("];", app.indexOf("function companyPages")));
  const paths = [...companyPages.matchAll(/path="([^"]+)"/g)].map((m) => m[1]!);

  it("has help for every company page", () => {
    expect(paths.length).toBeGreaterThan(30);
    const missing = paths.filter((p) => !helpFor(p.replace(/:[A-Za-z]+/g, "x")));
    expect(missing).toEqual([]);
  });

  it("points only at tasks that exist, and every task is in a guide or on a page", () => {
    for (const p of PAGES) for (const id of p.tasks) expect(taskById(id), `${p.path} -> ${id}`).toBeTruthy();
    for (const g of GUIDES) for (const id of g.tasks) expect(taskById(id), `${g.id} -> ${id}`).toBeTruthy();
    const used = new Set([...GUIDES.flatMap((g) => g.tasks), ...PAGES.flatMap((p) => p.tasks)]);
    expect(TASKS.filter((t) => !used.has(t.id)).map((t) => t.id)).toEqual([]);
    expect(new Set(TASKS.map((t) => t.id)).size).toBe(TASKS.length);
  });

  it("gives the administrator at least the ten most common tasks", () => {
    expect(GUIDES.find((g) => g.id === "admin")!.tasks.length).toBeGreaterThanOrEqual(10);
  });

  it("picks the most specific page", () => {
    expect(helpFor("ai-agents/knowledge")!.title).toBe("Knowledge");
    expect(helpFor("/ai-agents")!.title).toBe("AI agents");
    expect(helpFor("users/0193")!.title).toBe("Users");
    expect(helpFor("audit/privacy")!.title).toBe("Customer data");
    expect(helpFor("nowhere")).toBeUndefined();
  });

  it("keeps docs/guides in step with the in-app help (run npm run help-docs)", () => {
    for (const g of GUIDES) {
      const file = readFileSync(resolve(import.meta.dirname, `../../../../docs/guides/${g.id}.md`), "utf8");
      expect(file, `docs/guides/${g.id}.md is out of date: npm run help-docs`).toBe(guideMarkdown(g));
    }
  });
});
