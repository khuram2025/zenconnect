// Several calls at once on the console's browser phone, against the real edge and PBX (Kamailio, RTPEngine,
// FreeSWITCH, pbx-control). The console is signed in as extension 1001; 1002 and 1003 are plain JsSIP phones on the
// dev web phone page. Fake microphones only. The same flows without a PBX: services/web-admin/e2e/multi-call.e2e.ts.
// Env: BASE (https://SIP_IP:9443), PHONE (https://SIP_IP:8080/), WSS, TID, DOMAIN, EMAIL, PASSWORD, PW2, PW3.
// Prints a JSON line per check; the last line is {"passed": n, "failed": [...]}.
import { chromium } from 'playwright-core';

const env = process.env;
const log = (o) => console.log(JSON.stringify(o));
const passed = [];
const failed = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(250);
  }
}
/** One check; a failure is recorded and the flow it belongs to stops. */
async function check(name, fn, ms) {
  const t0 = Date.now();
  const v = await until(fn, ms);
  (v ? passed : failed).push(name);
  log({ check: name, ok: !!v, ms: Date.now() - t0 });
  if (!v) throw new Error(name);
}

const browser = await chromium.launch({
  executablePath: env.CHROMIUM_PATH || undefined,
  args: ['--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
         '--ignore-certificate-errors', '--disable-gpu', '--disable-dev-shm-usage'],
});

/** A plain phone: answers every call, and says what its current call is doing. */
async function plainPhone(ext, password) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone'], bypassCSP: true });
  const page = await ctx.newPage();
  await page.goto(env.PHONE, { waitUntil: 'load', timeout: 20000 });
  await page.evaluate(({ ext, password, domain, wss }) => {
    const p = window.p = { ready: false, s: null, state: 'idle', held: false, ended: 0 };
    p.ua = new JsSIP.UA({ sockets: [new JsSIP.WebSocketInterface(wss)], uri: `sip:${ext}@${domain}`, password, session_timers: false, register_expires: 300 });
    p.ua.on('registered', () => { p.ready = true; });
    p.media = { mediaConstraints: { audio: true, video: false }, pcConfig: { iceServers: [] } };
    p.ua.on('newRTCSession', ({ session: s, originator }) => {
      p.s = s;
      p.state = 'ringing';
      // Chromium only decodes (and measures) sound that is played.
      const listen = (pc) => pc.addEventListener('track', (e) => { const a = new Audio(); a.srcObject = new MediaStream([e.track]); void a.play(); (p.players ??= []).push(a); });
      if (s.connection) listen(s.connection); else s.on('peerconnection', (e) => listen(e.peerconnection));
      s.on('confirmed', () => { p.state = 'talking'; });
      s.on('hold', () => { p.held = s.isOnHold().remote; });
      s.on('unhold', () => { p.held = s.isOnHold().remote; });
      const over = () => { if (p.s === s) p.state = 'idle'; p.ended++; };
      s.on('ended', over);
      s.on('failed', over);
      if (originator === 'remote') setTimeout(() => s.answer(p.media), 300);
    });
    p.ua.start();
  }, { ext, password, domain: env.DOMAIN, wss: env.WSS });
  return {
    page,
    get: (k) => page.evaluate((key) => window.p[key], k),
    call: (to) => page.evaluate(({ to, domain }) => { window.p.ua.call(`sip:${to}@${domain}`, window.p.media); }, { to, domain: env.DOMAIN }),
    hangup: () => page.evaluate(() => { const s = window.p.s; if (s && !s.isEnded()) s.terminate(); }),
    /** Sound energy that arrives in a second. */
    hears: () => page.evaluate(async () => {
      const read = async () => { let e = 0; (await window.p.s.connection.getStats()).forEach((x) => { if (x.type === 'inbound-rtp') e += x.totalAudioEnergy || 0; }); return e; };
      const a = await read();
      await new Promise((r) => setTimeout(r, 1200));
      return (await read()) - a > 1e-6;
    }),
  };
}

let console_;
async function flow(name, fn) {
  log({ flow: name });
  try { await fn(); } catch (e) { log({ flow: name, stopped: String(e.message || e).split('\n')[0] }); }
  // Leave every phone idle for the next flow.
  for (const p of [two, three]) await p.hangup().catch(() => {});
  await sleep(1000);
}
let two;
let three;
try {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['microphone'], viewport: { width: 1280, height: 860 } });
  console_ = await ctx.newPage();
  console_.on('pageerror', (e) => log({ pageError: String(e).slice(0, 300) }));
  await console_.goto(`${env.BASE}/login`, { waitUntil: 'load', timeout: 20000 });
  await console_.fill('#email', env.EMAIL);
  await console_.fill('#password', env.PASSWORD);
  await console_.click('button[type=submit]');
  await console_.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  const open = () => console_.goto(`${env.BASE}/t/${env.TID}/phone`, { waitUntil: 'load', timeout: 20000 });
  await open();
  two = await plainPhone('1002', env.PW2);
  three = await plainPhone('1003', env.PW3);

  const c = (id) => console_.getByTestId(id);
  const status = async () => (await c('in-call').getByRole('status').first().textContent({ timeout: 1000 })) ?? '';
  const inCall = async () => /In call|In conference/.test(await status());
  const idle = async () => (await console_.locator('.zc-call-panel').count()) === 0;
  const isReady = () => console_.locator('[data-dir-call]').first().isEnabled({ timeout: 500 });
  const answerFirst = () => c('popup-answer').click({ timeout: 15000 });
  const pick = async (button, ext) => {
    await c(button).click({ timeout: 5000 });
    await c('colleague-search').fill(ext, { timeout: 5000 });
  };
  await check('every phone is registered', async () => (await two.get('ready')) && (await three.get('ready')) && (await isReady()), 40000);

  await flow('call waiting, refresh, conference', async () => {
    await two.call('1001');
    await answerFirst();
    await check('talking to 1002', inCall);
    await three.call('1001');
    await check('1003 waits beside the call', () => c('waiting-call').isVisible());
    await c('waiting-answer').click();
    await check('1003 is answered and 1002 is on hold', async () => (await three.get('state')) === 'talking' && /On hold/.test((await c('other-call').textContent()) ?? ''));
    await check('1003 hears the console', () => three.hears());

    await console_.reload({ waitUntil: 'load' });
    await check('the call goes on after a page refresh', async () => (await inCall()) && (await three.get('state')) === 'talking' && (await two.get('state')) === 'talking', 20000);
    await check('1003 hears the console after the refresh', () => three.hears());
    await check('1002 is still on hold', async () => /On hold/.test((await c('other-call').textContent()) ?? ''));
    await sleep(23000);
    await check('and nothing was hung up after the grace time', async () => (await two.get('ended')) === 0 && (await three.get('ended')) === 0, 1000);

    await c('call-merge').click();
    await check('a conference of three', () => c('conference-people').isVisible());
    // 1002 can only hear 1003 through the console when the console is muted.
    await console_.locator('.zc-call-panel').getByRole('button', { name: 'Mute', exact: true }).click();
    await check('1002 and 1003 hear each other', async () => (await two.hears()) && (await three.hears()));
    await c('phone-hangup').click();
    await check('ending the conference ends both calls', async () => (await idle()) && (await two.get('state')) === 'idle' && (await three.get('state')) === 'idle');
  });

  await flow('transfer after asking', async () => {
    await two.call('1001');
    await answerFirst();
    await check('1002 is answered', inCall);
    await pick('call-transfer', '1003');
    await console_.locator('[data-ext="1003"]').getByRole('button', { name: /^Ask first/ }).click();
    await check('1003 is asked while 1002 waits', async () => (await inCall()) && (await three.get('state')) === 'talking' && (await two.get('state')) === 'talking');
    await c('consult-complete').click();
    await check('the console is free', idle);
    await sleep(1500);
    await check('1002 and 1003 talk to each other', async () => (await two.get('state')) === 'talking' && (await three.get('state')) === 'talking' && (await two.hears()) && (await three.hears()));
  });

  await flow('transfer without asking', async () => {
    await two.call('1001');
    await answerFirst();
    await check('1002 is answered again', inCall);
    await pick('call-transfer', '1003');
    await console_.locator('[data-ext="1003"]').getByRole('button', { name: /^Transfer to/ }).click();
    await check('1002 is sent to 1003', async () => (await idle()) && (await three.get('state')) === 'talking' && (await two.hears()) && (await three.hears()), 25000);
  });

  await flow('park', async () => {
    await two.call('1001');
    await answerFirst();
    await check('1002 is on the line', inCall);
    await c('call-park').click();
    await check('the call is parked', async () => (await idle()) && (await two.get('state')) === 'talking');
    const parked = await until(async () => {
      const r = await console_.request.get(`${env.BASE}/api/v1/tenants/${env.TID}/agent/parked`);
      return (await r.json()).items?.[0];
    });
    log({ parked });
    await check('and listed with its code', () => parked?.code && parked.number === '1002');
    await three.call(parked.code);
    await check('1003 picks it up with the code', async () => (await three.get('state')) === 'talking' && (await two.hears()) && (await three.hears()));
  });

  await flow('closing the page', async () => {
    await two.call('1001');
    await answerFirst();
    await check('1002 is on the line once more', inCall);
    await console_.goto('about:blank');
    const t0 = Date.now();
    await check('the call ends when the page does not come back', async () => (await two.get('state')) === 'idle', 45000);
    log({ endedAfterMs: Date.now() - t0 });
  });
} catch (e) {
  failed.push(String(e.message || e).split('\n')[0]);
} finally {
  await browser.close();
}
log({ passed: passed.length, failed });
