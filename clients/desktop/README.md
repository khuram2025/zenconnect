# ZenConnect desktop app

The app agents install on their PC. It opens the appliance's own web console (sign-in, agent
desktop, inbox, wallboard and the browser phone) in its own window, and adds what a browser tab
can't do:

| Feature | How it works |
| --- | --- |
| Sign in | The console's normal sign-in page: e-mail, or company and extension, with the web password. The session cookie is kept, so the next start goes straight to the agent desktop. |
| Phone page | The console's Phone page (`/<company short name>/phone`, e.g. `/acme/phone`): searchable company directory with click-to-call, your own voicemail (play, read or unread, call back, delete), audio settings with a microphone test that tells real devices from test audio, the call in progress, and for contact-center agents their availability, wrap-up and queues. |
| Microphone problems | A call that cannot open the microphone is not placed, and a toast says which problem it was: *No microphone* (no capture device, e.g. Remote Desktop without microphone redirection), *Microphone blocked* (access denied) or *Microphone unavailable* (busy). Its **Audio settings** action opens the Phone page's Settings tab. |
| Softphone | The console's browser phone (JsSIP over `wss://<server>/sip/ws`, WebRTC audio). The app keeps it running with the window hidden or minimised. |
| Tray icon | Shows the phone's state (ready, connecting, not connected, ringing, on a call) and missed calls. Menu: answer, decline, mute, hold, hang up, call the number on the clipboard, settings, start at sign-in, update, quit. Closing the window keeps the app in the tray. |
| Incoming calls | When the console is not in front: an always-on-top ring window (Answer / Decline) that does not steal the keyboard, a native notification and a flashing taskbar button. The ring tone plays while minimised. |
| Missed calls | Badge on the taskbar (Windows overlay, macOS dock, Linux launcher) and in the tray. |
| Global hotkeys | Work from any app. Defaults: answer `Ctrl+Alt+A`, hang up or decline `Ctrl+Alt+H`, mute `Ctrl+Alt+M`, hold `Ctrl+Alt+P`, call the number on the clipboard `Ctrl+Alt+D`, show or hide `Ctrl+Alt+Z` (Cmd on macOS). Change them in Settings. |
| Call links | `tel:`, `callto:`, `sip:`, `sips:` and `zenconnect://dial?number=` links from the browser or a CRM dial through the app. If the app is starting, the call waits until the phone is connected. |
| Start at sign-in | On by default, starts hidden in the tray. |
| Updates | Downloads new versions in the background and installs them when the app quits, or from "Restart to update" (never during a call). |
| Appliance certificates | Each appliance has its own CA (`deploy/compose/certs.sh`). On first run the app shows the CA's SHA-256 fingerprint for the user to compare and approve, or takes the `ca.crt` file. It then accepts certificates signed by that CA only. |

## How it fits together

```
 ZenConnect desktop (Electron)                        Appliance
 ┌───────────────────────────────────────────┐        ┌───────────────────────────┐
 │ main process: tray, ring window, hotkeys,  │        │ https://<server>:9443     │
 │ tel: links, updates, CA trust             │        │  web console (web-admin)  │
 │        ▲ IPC (window.zenHost)              │        │  /sip/ws  (SIP over WSS)  │
 │ console window ── loads ─────────────────────────▶ │                           │
 │   browser phone (JsSIP + WebRTC)  ◀── audio ──────▶ │  RTPEngine / FreeSWITCH   │
 └───────────────────────────────────────────┘        └───────────────────────────┘
```

The console's phone talks to the app through a small bridge,
`services/web-admin/web/src/lib/host-bridge.ts`. The app's preload sets `window.zenHost` on the
configured server's pages only. The console then sends its phone state (registered, current call,
missed count) and takes commands (answer, decline, hang up, mute, hold, dial, DTMF). In a normal
browser `window.zenHost` is missing and the bridge does nothing. An Android WebView can use the
same contract.

Security: context isolation and the Chromium sandbox are on, Node is off in every page. Only the
configured server's origin may load in the console window. Other links open in the default
browser. The console may use the microphone (not the camera) and notifications. It may capture a
whole screen for screen recording of calls, only after a click there and a yes in the app's own
question (`src/main/screen-share.ts`). The
app's own pages (setup, settings, ring, offline) talk to the main process through an allow-list
of `zc:ui:*` calls that are refused from any other page.

## Rolling it out

Users type the server address (for example `192.168.1.50`, port 9443 is assumed) and approve the
certificate. To skip that on many PCs, IT can drop a policy file:

| OS | Policy file |
| --- | --- |
| Windows | `%ProgramData%\ZenConnect\desktop.json` |
| macOS | `/Library/Application Support/ZenConnect/desktop.json` |
| Linux | `/etc/zenconnect/desktop.json` |

```json
{
  "server": "zen.acme.local",
  "caFile": "C:\\ProgramData\\ZenConnect\\ca.crt",
  "lockServer": true,
  "updateUrl": "https://intranet.acme.local/zenconnect-desktop",
  "openAtLogin": true,
  "hotkeys": { "answer": "CommandOrControl+Alt+F9" }
}
```

`caPem` can hold the certificate inline instead of `caFile`. `updateUrl: ""` turns updates off
(for example when IT ships each new MSI). A first-time install can also be pointed at a server
with `ZenConnect.exe --server=https://zen.acme.local:9443`.

## Installers

Built by `.github/workflows/desktop.yml` on every change and kept as workflow artifacts. A tag
`desktop-vX.Y.Z` publishes them as a GitHub release and refreshes the `desktop-latest` release that
the updater reads.

| OS | Files | Notes |
| --- | --- | --- |
| Windows 10/11 x64 | `ZenConnect-Setup-X.Y.Z.exe` | Per user, no admin rights, auto-updates. |
| | `ZenConnect-X.Y.Z.msi` | Per machine for Intune or GPO. Does not auto-update. |
| macOS 12+ | `ZenConnect-X.Y.Z-arm64.dmg`, `-x64.dmg` | |
| Linux x64 | `ZenConnect-X.Y.Z-x86_64.AppImage`, `-amd64.deb` | The AppImage auto-updates. The .deb updates through the package manager. |

**Code signing is not set up yet.** Unsigned builds work, but Windows SmartScreen warns on the
first run ("More info" then "Run anyway"), macOS needs right-click then Open, and macOS
auto-update needs a signed app. To sign, add the certificates as repository secrets
(`CSC_LINK`/`CSC_KEY_PASSWORD` for Windows, plus `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`
for macOS notarisation) and drop `CSC_IDENTITY_AUTO_DISCOVERY: "false"` from the workflow.

## Develop and test

```bash
cd clients/desktop
npm ci
npm run typecheck && npm test        # unit tests: links, CA trust, settings and policy, tray state
npm start                            # build and run from source

# end-to-end: needs the console built once
(cd ../../services/web-admin && npm ci && npx vite build --config web/vite.config.ts)
npm run build && xvfb-run -a npm run e2e      # Linux; plain `npm run e2e` on Windows or macOS
npm run dist                         # installers for this OS into release/
ZC_E2E_EXECUTABLE=$PWD/release/linux-unpacked/zenconnect xvfb-run -a npm run e2e   # e2e on the packaged app
```

The end-to-end test (`test/e2e/desktop.spec.ts`) starts a fake appliance
(`test/support/fake-appliance.ts`). It is HTTPS with a certificate from its own CA generated at
run time, serves the real console build with the sign-in and SIP-login API calls, and runs a SIP
registrar and proxy over WSS that challenges REGISTER and INVITE with digest auth like the real
edge. A second Electron process runs a plain JsSIP phone as extension 1002. The test covers
first-run setup and CA approval, sign-in and registration, ringing with the window hidden (ring
window, notification, taskbar flash), answering from the ring window with Opus audio checked at
the far end, hotkeys for mute and hang up, a `tel:` link passed by a second launch, the
missed-call badge, calling the number on the clipboard, hotkey changes, the Phone page (directory
search and keyboard click-to-call with the call marked as test audio, voicemail play, read, unread
and delete, the microphone test, call-center availability and queues), signing in with company
and extension, and a restart that goes straight back to the signed-in console. When an installed
copy of the app on the same desktop already holds the global hotkeys, run it with
.

Logs: `logs/main.log` in the app's data folder (`%APPDATA%\ZenConnect` on Windows), also linked
from Settings.
