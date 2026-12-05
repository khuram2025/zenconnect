# ZenConnect for Chrome

A Manifest V3 extension that puts the agent's ZenConnect phone in the Chrome toolbar:

- **Sign in** with the same e-mail and password as the console, or with your company (tenant
  code or phone domain) and extension plus that password, against your own server
  (`pbx.example.com:9443`). The extension gets a bearer token from `POST /api/v1/auth/token`
  (services/web-admin), not the console's cookie. Failures and the rate limit are the console's.
- **Softphone** on the user's own extension: keypad, outgoing and incoming calls, answer and
  decline, mute, hold, in-call keypad (DTMF, RFC 4733), blind transfer, call quality (codec, MOS).
  It is the console's browser phone (`services/web-admin/web/src/lib/softphone.ts`) without React.
- **Keeps ringing with the popup closed**: desktop notification with Answer / Decline, a `RING`
  badge, keyboard shortcuts (Alt+Shift+A answer, Alt+Shift+H hang up, Alt+Shift+M mute; change
  them at `chrome://extensions/shortcuts`).
- **Recent and missed calls** with call back; missed calls show as a red badge count and a
  notification with "Call back".
- **People**: the company directory (name or extension search, Enter calls the first match,
  arrow keys move through the list), from `GET /tenants/{tid}/directory`.
- **Voicemail**: your own mailbox only. Play (the worker fetches the audio with the token), mark
  read or unread, call back, delete after confirming; a new-message count on the tab.
- **Queue** (only for people the contact center knows as agents): availability (Available, Away
  with a reason, Log out), Finish wrap-up, and the queues you are in, from
  `GET /tenants/{tid}/agent/profile` and `PUT /tenants/{tid}/agent/state`. The same availability
  is in the header.
- **Click-to-call** on any web page (optional): phone numbers are underlined and show a "Call"
  chip on hover; `tel:`, `callto:` and `sip:` links and the right-click menu ("Call "…" with
  ZenConnect") call through ZenConnect.
- **Settings**: microphone, speaker and ringer device, notifications on/off, click-to-call on/off.
  With no microphone (common over Remote Desktop) it says so; Chromium's fake capture device is
  labelled test audio, and so is the in-call microphone line.
- **Microphone problems are told apart.** When a call cannot open the microphone the popup, the
  toolbar badge (amber "!") and a notification say which problem it is, each with its own fix:
  *No microphone found* (connect a headset, or turn on Remote Desktop microphone redirection;
  **Check** re-reads the devices), *Microphone blocked* (**Allow** opens the permission page) or
  *busy* (another app has it). No call is placed, so the other phone never rings.

![Keypad](docs/keypad.png) ![In a call](docs/in-call.png) ![Click-to-call](docs/click-to-call.png)

## Install

From a build (`npm run package` makes `zenconnect-chrome-<version>.zip`):

1. Unzip it to a folder that stays put.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the folder.
3. Click the ZenConnect icon, enter the server address, e-mail and password, and allow access when
   Chrome asks. If you ticked click-to-call, Chrome asks to read and change data on all sites:
   the extension only looks for phone numbers and never sends page content anywhere.
4. The first time, the yellow banner asks for the microphone: click **Allow** and accept
   Chrome's prompt in the tab that opens.

For a whole company, publish it privately in the Chrome Web Store or host the `.crx` and push it
with the `ExtensionInstallForcelist` policy (Google Admin console or Windows Group Policy).

**Certificates.** The extension talks to the console over HTTPS and to the phone system over
WSS. Chrome must trust the appliance's certificate: install the appliance CA
(`deploy/compose/certs/ca.crt` on the server) in the computer's trusted roots, or use a
certificate from a public CA. "Proceed anyway" on the console page is not enough for an extension.

The account needs an extension linked to it (console: **Users**, edit the user). Accounts without
one can sign in, but the popup says there is no phone.

## How it works

| Part | File | Job |
|------|------|-----|
| Service worker | `src/background/service-worker.ts` | sign-in and token, starts the phone, notifications, badge, context menu, shortcuts, click-to-call registration, agent status |
| Offscreen document | `src/offscreen/offscreen.ts` | the phone: JsSIP over WSS, WebRTC audio, ring tones. MV3 service workers stop when idle and cannot do WebRTC, so the registration lives here and stays up while signed in |
| Popup | `src/popup/popup.tsx` | sign-in form, keypad, call screen, recent calls, settings |
| Microphone page | `src/mic/mic.ts` | offscreen documents cannot show the permission prompt, so the grant is asked once in a tab |
| Content script | `src/content/content.ts` | click-to-call. Registered only when it is turned on and allowed. It never edits the page: numbers are marked with the CSS Custom Highlight API and the chip lives in a closed shadow root |
| Shared code | `src/core/` | API client, softphone engine, number parsing (unit tested) |

Security: the bearer token stays in `chrome.storage.local` and only the service worker uses it;
web pages can only ask the extension to dial a number. SIP digest auth uses the HA1 the server
hands to the extension's own user, never the plain SIP password. A token the server no longer
accepts (expired, revoked, user disabled) signs the extension out and unregisters the phone.

The SIP WebSocket is the server's `wss_url` when `SIP_WSS_URL` is set, otherwise
`wss://<console host>/sip/ws` (the console's nginx proxies it to Kamailio).

## Develop

```sh
cd clients/chrome-extension
npm ci
npm run build        # dist/  -> chrome://extensions, Load unpacked
npm run typecheck
npm test             # unit tests (vitest)
npm run e2e          # end-to-end test, see below
npm run package      # zenconnect-chrome-<version>.zip from dist/
```

`ci/check-service.sh clients/chrome-extension` runs what CI runs (`ci.sh`).

`npm run e2e:popup` (any OS, no SIP server) checks the popup's agent features in Chromium
against the console API stand-in: sign-in by extension, the tab bar and its keys, People,
Voicemail and Queue with their loading, empty, failure and access-denied states, who does not get
queue controls or voicemail, and that nothing overflows the 360 px popup. `E2E_SHOTS=<dir>` saves
a screenshot of each state.

## End-to-end test

`npm run e2e` builds a test copy of the extension (`dist-test/`, host access granted up front so
no permission prompt needs clicking) and runs `test/e2e/run.mjs`:

- a **real Kamailio** (`test/e2e/kamailio.cfg.tpl`) on loopback: WSS with a throw-away TLS
  certificate for the extension, WS for the far end, digest auth against HA1, Record-Route and
  Contact aliases like the ZenConnect edge; 7+ digit numbers go to extension 1003 as a stand-in
  carrier;
- two **far-end phones** (1002, 1003): JsSIP in a normal page (`test/e2e/peer.ts`);
- a stand-in for the **console API** (`test/e2e/fake-api.mjs`) with the same routes, shapes and
  status codes as services/web-admin;
- **Chromium** with the extension loaded, fake microphone and camera.

It checks 21 things end to end, including sign-in, registration over WSS, two-way Opus audio,
mute (the far end stops hearing the agent), hold and resume by re-INVITE, DTMF on the wire, the
incoming-call notification and its Answer button, blind transfer by REFER, missed calls, 603
decline, call back, click-to-call on a page and on `tel:` links, the phone surviving a service
worker restart, sign-out on a revoked token, and sign-out unregistering from Kamailio.

Needs `kamailio`, `kamailio-websocket-modules` and `kamailio-tls-modules` (Ubuntu/Debian packages)
and Playwright's Chromium. `E2E_HEADED=1` shows the browser; `E2E_SHOTS=<dir>` saves screenshots;
`E2E_DEBUG=<lines>` prints the far end's SIP trace on failure.

Not covered here: FreeSWITCH and RTPEngine in the media path (the ZenConnect stack puts them
between the phones). Run the extension against the dev VM for that.
