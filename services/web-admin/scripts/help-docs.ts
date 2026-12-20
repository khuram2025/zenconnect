/**
 * Writes docs/guides/<guide>.md from the console's help text (web/src/help/content.ts), so the printed guides and
 * the in-app help never disagree. Run after changing the help: npm run help-docs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GUIDES, guideMarkdown } from "../web/src/help/content.ts";

const out = resolve(import.meta.dirname, "../../../docs/guides");
mkdirSync(out, { recursive: true });
for (const g of GUIDES) {
  writeFileSync(join(out, `${g.id}.md`), guideMarkdown(g));
  console.log(`wrote docs/guides/${g.id}.md`);
}
