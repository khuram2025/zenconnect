#!/usr/bin/env node
// Copies services/web-admin/openapi-public.json (the public API's OpenAPI file, linted by
// ci/check-contracts.sh) into server/src/public/spec.gen.ts, so the built server serves the same
// document and renders the docs portal from it. Run after editing the JSON:
//   node server/scripts/gen-public-spec.mjs        (from services/web-admin)
// test/public-api.test.ts fails while the generated file is stale.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export const SOURCE = resolve(import.meta.dirname, "../../openapi-public.json");
export const TARGET = resolve(import.meta.dirname, "../src/public/spec.gen.ts");

export function render(json) {
  const spec = JSON.parse(json);
  return [
    "// Generated from services/web-admin/openapi-public.json by server/scripts/gen-public-spec.mjs. Do not edit.",
    "/* eslint-disable */",
    `export const PUBLIC_SPEC: Record<string, any> = ${JSON.stringify(spec, null, 2)};`,
    "",
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  writeFileSync(TARGET, render(readFileSync(SOURCE, "utf8")));
  console.log(`wrote ${TARGET}`);
}
