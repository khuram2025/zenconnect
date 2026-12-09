// Register the web phone over WSS and call an extension from headless Chromium (fake microphone).
// Env: URL (web phone), EXT, DOMAIN, PASSWORD, DEST, HOLD_MS, WSS (optional SIP WebSocket URL). Prints one JSON line.
import { chromium } from 'playwright-core';

const env = (k, d) => process.env[k] || d;
const out = { registered: false, callState: null };
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
         '--ignore-certificate-errors', '--disable-gpu', '--disable-dev-shm-usage'],
});
try {
  // bypassCSP: Playwright's waitForFunction evaluates strings, which the page's strict CSP
  // (no unsafe-eval) rightly blocks for real users. Test harness only.
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone'], bypassCSP: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { out.pageError = String(e); });
  await page.goto(env('URL'), { waitUntil: 'load', timeout: 20000 });
  await page.fill('#ext', env('EXT'));
  await page.fill('#domain', env('DOMAIN'));
  await page.fill('#password', env('PASSWORD'));
  if (process.env.WSS) await page.fill('#wss', env('WSS'));
  await page.click('#register');
  await page.waitForFunction(() => ['registered', 'failed'].includes(window.zen.regState), null, { timeout: 15000 });
  out.registered = await page.evaluate(() => window.zen.regState === 'registered');
  if (out.registered) {
    await page.fill('#dest', env('DEST', '9196'));
    const t0 = Date.now();
    await page.click('#call');
    await page.waitForFunction(() => ['confirmed', 'failed', 'ended'].includes(window.zen.callState), null, { timeout: 20000 });
    out.setupMs = Date.now() - t0;
    out.callState = await page.evaluate(() => window.zen.callState);
    if (out.callState === 'confirmed') {
      await page.waitForTimeout(Number(env('HOLD_MS', '6000')));
      out.stats = await page.evaluate(() => window.zen.stats());
      await page.click('#hangup');
      await page.waitForFunction(() => window.zen.callState === 'ended', null, { timeout: 10000 });
    }
    out.lastError = await page.evaluate(() => window.zen.lastError);
  }
} catch (e) {
  out.error = String(e.message || e);
} finally {
  await browser.close();
}
console.log(JSON.stringify(out));
