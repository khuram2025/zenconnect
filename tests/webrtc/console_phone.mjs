// Drive the web console's browser softphone (agent desktop) in headless Chromium with a fake microphone.
// Env: BASE (https://SIP_IP:9443), TID, EMAIL, PASSWORD, DEST (9196), HOLD_MS, WAIT_INCOMING_MS.
// 1) sign in, go available, wait for the phone to be Ready (wss://<host>/sip/ws, HA1 login)
// 2) call DEST from the browser, stay HOLD_MS, hang up
// 3) print {"phase":"ready_for_queue"} and wait for an incoming queue call; answer it, stay, hang up
// Prints JSON lines; the last line is the result.
import { chromium } from 'playwright-core';

const env = (k, d) => process.env[k] || d;
const out = { signedIn: false, phoneReady: false, outbound: null, incoming: null };
const log = (o) => console.log(JSON.stringify(o));
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
         '--ignore-certificate-errors', '--disable-gpu', '--disable-dev-shm-usage'],
});
try {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone'] });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { out.pageError = String(e); });
  const base = env('BASE');
  await page.goto(`${base}/login`, { waitUntil: 'load', timeout: 20000 });
  await page.fill('#email', env('EMAIL'));
  await page.fill('#password', env('PASSWORD'));
  await page.click('button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  out.signedIn = true;
  await page.goto(`${base}/t/${env('TID')}/agent`, { waitUntil: 'load', timeout: 20000 });
  const goAvail = page.getByRole('button', { name: 'Go available' });
  out.goAvailableShown = await goAvail.isVisible({ timeout: 5000 }).catch(() => false);
  if (out.goAvailableShown) await goAvail.click();
  else {
    // the desktop already shows "available" (its live view may predate the ACD's state): set it explicitly
    const r = await page.request.post(`${base}/api/v1/tenants/${env('TID')}/agent/control`,
      { data: { action: 'set_state', state: 'available' }, headers: { 'X-Requested-With': 'zenconnect' } });
    out.setStateStatus = r.status();
  }
  await page.getByText('Ready', { exact: true }).first().waitFor({ timeout: 20000 });
  out.phoneReady = true;
  log({ phase: 'phone_ready' });

  // 2) browser -> DEST
  const t0 = Date.now();
  await page.getByLabel('Number or extension to call').fill(env('DEST', '9196'));
  await page.getByRole('button', { name: 'Call', exact: true }).click();
  await page.getByText(/In call/).first().waitFor({ timeout: 20000 });
  out.outbound = { connectedMs: Date.now() - t0 };
  await page.waitForTimeout(Number(env('HOLD_MS', '5000')));
  await page.getByTestId('phone-hangup').click();
  await page.getByText(/In call/).first().waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  out.outbound.ended = true;

  // the browser phone's own End call (testid phone-hangup); once a queue call is answered the agent desktop
  // shows its call controls with a second End call button that hangs up through pbx-control
  // 3) incoming queue call
  log({ phase: 'ready_for_queue' });
  // the incoming-call popup (shown on every page); the desktop's own call card has another Answer button
  const ans = page.getByTestId('popup-answer');
  await ans.waitFor({ timeout: Number(env('WAIT_INCOMING_MS', '40000')) });
  const t1 = Date.now();
  out.incoming = { rang: true };
  await ans.click();
  await page.waitForTimeout(2500);
  if (process.env.DEBUG_TEXT) out.pageText = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 1500);
  await page.getByText(/In call/).first().waitFor({ timeout: 10000 });
  out.incoming.answeredMs = Date.now() - t1;
  await page.waitForTimeout(3000);
  await page.getByTestId('phone-hangup').click();
  out.incoming.ended = true;
} catch (e) {
  out.error = String(e.message || e).split('\n')[0];
} finally {
  await browser.close();
}
log(out);
