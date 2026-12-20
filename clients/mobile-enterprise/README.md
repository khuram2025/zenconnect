# ZenConnect phone app (Flutter, Android and iPhone)

The office extension on a mobile phone: set up by scanning a QR code from the console, then keypad, recents,
team presence, incoming and outgoing calls, hold, mute, speaker, keypad tones, transfer (talk first or straight
away), a second call, a call-quality test and the contact-center queue status. It replaces the Kotlin app in
`clients/android` once it passes the same calls on the real phone system.

Screens follow the approved design canvas (navy and blue, Inter, dark call screens). Demo companies show a
"Demo data" badge on every screen.

## How set-up works

1. An admin (or the person, for themselves) opens **Users › person › Mobile app** in the console. The console makes a
   one-time code (10 minutes on screen, 24 hours on a printed sheet; migration 125) and draws
   `https://SERVER/app/setup#c=CODE&fp=FINGERPRINT`.
2. The app scans it. The code and the SHA-256 fingerprint of the install's CA are in the URL fragment, so a phone
   camera that opens the link in a browser never sends them to the server (the console's `/app/setup` page explains
   what to do instead).
3. The app downloads `GET /api/v1/mobile/ca.pem` and keeps it only if its SHA-256 matches the QR code. From then on
   every HTTPS and WSS connection checks the server against that CA (`lib/core/trust.dart`). A mismatch stops
   set-up before the code is sent.
4. `POST /api/v1/auth/mobile-setup` swaps the code for a bearer token and registers the phone (name, platform,
   versions). The phone shows up in the console with sign-out and its last call-quality score.
5. `GET /tenants/:tid/agent/sip` gives the extension's digest hash (never a plain SIP password); the app registers
   over secure WebSocket with sip_ua and WebRTC.

Without a QR code: **Type the code** (server and code from a printed sheet) or **Sign in** with extension (or
e-mail) and password, plus the 6-digit code for people with two-step sign-in. Both show the certificate
fingerprint for the person to compare with the console before the phone trusts it.

The token, account and CA live in the Keychain (iPhone) or Keystore-backed storage (Android). Signing out, or
signing the phone out in the console, forgets them.

## Code

| Folder | What |
| --- | --- |
| `lib/core` | set-up link parsing, CA trust, console API client, secure storage, models, call-quality score (E-model MOS), permissions |
| `lib/phone` | `PhoneEngine` (calls), `SipPhoneEngine` (sip_ua + flutter_webrtc), `FakePhoneEngine` (tests, screenshots), system call screen (CallKit / full-screen notification), Android keep-alive service |
| `lib/state` | `AppState`: account, line, calls, recents, team, queue status; shared through `AppScope` |
| `lib/ui` | set-up screens, the four tabs, call screens |
| `test` | unit tests, state tests against a fake console, screen flows, screen renders (`--tags screenshots`) |

## Run, test, build

```bash
flutter pub get
flutter analyze
flutter test --exclude-tags screenshots          # unit, state and screen-flow tests
flutter test test/screens_test.dart --tags screenshots --run-skipped --update-goldens   # renders test/screens/*.png
flutter build apk --release                      # debug-signed test APK
flutter build ios --release --no-codesign        # on a Mac
```

CI: `clients/mobile-enterprise/ci.sh` (format, analyze, tests) runs in ci-ok; `.github/workflows/mobile.yml` also renders the
screens and builds the APK (both as artifacts) and checks the iPhone build on macOS.

## Server side it needs

- Migration `125_mobile_setup.sql` (codes and phones) and the web-admin routes in `routes/mobile.ts` and
  `routes/auth.ts` (`/auth/mobile-setup`, `/auth/token` client `mobile`).
- `MOBILE_CA_CERT_FILE` pointing at the install's CA certificate (compose mounts `./certs/ca.crt`). Without it
  `/mobile/ca.pem` answers 404 and the app expects a certificate the phone already trusts.
- The phone system's WebSocket (`wss_url`, or `/sip/ws` behind the console) with a certificate from that CA.

## Not done yet

- **iPhone ringing in the background** needs PushKit and an Apple developer account (APNs). Until then an iPhone
  rings while the app is open; Android rings in the background through the foreground service.
- Android push (FCM) instead of the always-on foreground service.
- Chat tab, copilot hints and the customer card on the incoming call (the design shows them; the web services
  exist).
- Release signing keys (Play Store and App Store) and store listings: owner decisions.
- Calls on the real phone system (registration, audio, hold, transfer with Replaces) still have to be tested on ZCC
  with real phones.
