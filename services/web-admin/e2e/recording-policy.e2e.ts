/**
 * Run with npx tsx e2e/recording-policy.e2e.ts against a trusted HTTPS lab.
 * Set ZC_TEST_ORIGIN and pipe a test admin's JSON {email,password} on stdin.
 * Intercept all policy writes in Chromium so the tenant policy stays unchanged.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import type { RecordingPolicy } from "../web/src/lib/quality.js";

const origin = new URL(process.env.ZC_TEST_ORIGIN ?? "");
assert.equal(origin.protocol, "https:");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath() });
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.name));
  const admin = JSON.parse(readFileSync(0, "utf8"));
  await page.goto(origin.origin + "/login");
  assert.equal(new URL(page.url()).origin, origin.origin);
  await page.fill("#email", admin.email);
  await page.fill("#password", admin.password);
  await page.click("button[type=submit]");
  await page.waitForURL((u) => u.origin === origin.origin && u.pathname !== "/login");

  let restricted = false;
  const writes: RecordingPolicy[] = [];
  const isPolicy = (u: URL) => u.pathname.endsWith("/recording-policy");
  await page.route(isPolicy, async (route) => {
    const request = route.request();
    if (request.method() === "PUT") {
      writes.push(request.postDataJSON());
      return route.fulfill({ json: { policy: writes[0] } });
    }
    if (request.method() !== "GET") return route.abort();
    if (restricted) return route.fulfill({ json: { mode: "always", agent_controls: {} } });
    return route.continue();
  });
  const response = page.waitForResponse((r) => isPolicy(new URL(r.url())) && r.request().method() === "GET");
  await page.goto(origin.origin + "/recording");
  const { policy }: { policy: RecordingPolicy } = await (await response).json();
  const save = page.getByRole("button", { name: "Save recording policy" });
  await save.waitFor();
  const fields = page.locator("fieldset").filter({ has: save });
  const days = fields.locator('input[type="number"]');
  assert.equal(Number(await days.inputValue()), policy.retention_days);
  if (policy.mode !== "off") {
    const { inbound, outbound, internal } = policy.directions;
    const { start, pause, stop } = policy.agent_controls;
    const states = await fields.getByRole("switch").evaluateAll((els) => els.map((el) => el.getAttribute("aria-checked") === "true"));
    const limits = policy.mode === "selected" && internal ? [policy.internal_extensions != null] : [];
    assert.deepEqual(states, [inbound, outbound, internal, ...limits, start, pause, stop]);
  }
  const changedDays = policy.retention_days === 30 ? 31 : 30;
  await days.fill(String(changedDays));
  await save.click();
  await page.getByText(/Recording policy saved/).first().waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].retention_days, changedDays);
  assert.equal(writes[0].mode, policy.mode);
  assert.deepEqual(writes[0].directions, policy.directions);
  assert.deepEqual(writes[0].agent_controls, policy.agent_controls);
  assert.deepEqual(writes[0].internal_extensions ?? null, policy.internal_extensions ?? null);
  assert.ok(!("policy" in writes[0]) && !("is_default" in writes[0]));
  restricted = true;
  await page.reload();
  await page.getByRole("alert").filter({ hasText: /full recording policy could not be loaded/i }).waitFor();
  assert.equal(await save.count(), 0);
  assert.deepEqual(errors, []);
  console.log("PASS recording policy fields, intercepted update and restricted view");
} finally {
  await browser.close();
}
