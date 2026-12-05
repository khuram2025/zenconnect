# ZenConnect for Android

The agent's phone in their pocket: sign in with the web console account, make and take calls on
the user's own extension, set contact-center status, see recent and missed calls, call phone
contacts. Native Kotlin; no changes to the phone system.

## How it works

| Piece | Where | Notes |
|-------|-------|-------|
| Sign-in | `core/Api.kt` | `POST /api/v1/auth/token` (client `android`), then `Authorization: Bearer` on every call (web-admin README, "Native clients"). Token kept encrypted with an Android Keystore key. |
| Server trust | `core/TrustStore.kt` | System and user-installed CAs, plus a CA the user approves at sign-in after checking its SHA-256 fingerprint (on-site appliances have their own CA, `deploy/compose/certs.sh`). Hostnames are always verified. HTTPS only. |
| Phone login | `GET /api/v1/tenants/{tid}/agent/sip` | The extension's HA1, never the plain SIP password. `wss_url` null means `wss://<server>/sip/ws` (the console proxies it to Kamailio). |
| SIP | `sip/` (plain Kotlin) | SIP over WebSocket (RFC 7118) shaped like the browser phone (JsSIP): `Via SIP/2.0/WSS x.invalid`, `Contact ...;transport=ws`, digest from HA1, REGISTER refresh, INVITE/CANCEL/BYE, re-INVITE hold, early media, REFER blind transfer, PAI identity updates, RFC 4733 DTMF with SIP INFO fallback, reconnect with backoff. One call at a time; a second caller gets 486 and shows as missed, like the browser phone. |
| Audio | `app/media/WebRtcMedia.kt` | WebRTC (BSD, `io.github.webrtc-sdk:android`): DTLS-SRTP, ICE, Opus/G.711, hardware echo cancel. Same media as the browser, so RTPEngine treats it the same. Call quality (codec, loss, jitter, MOS) from WebRTC stats, same formula as the console. |
| Android calling | `app/telecom`, `app/phone` | Self-managed `ConnectionService` (Bluetooth/car kits, no clash with cellular calls), CallStyle notifications, full-screen incoming call over the lock screen, foreground service that keeps the registration for incoming calls, reconnect on network change. |
| Agent status | `GET/PUT /api/v1/svc/acd/tenants/{tid}/agents/me[/state]` | Available, away (break, lunch, meeting, training, other), log out of queues; pending changes during a call. |

## Build and test

```sh
cd clients/android
./gradlew :sip:test :core:test          # JVM tests: SIP stack against a fake registrar/proxy, API client, TLS trust
./gradlew :app:assembleDebug            # needs an Android SDK (ANDROID_HOME or local.properties)
./gradlew :app:connectedDebugAndroidTest  # emulator or device
```

Without an Android SDK, Gradle builds only the JVM modules. CI (`.github/workflows/android.yml`)
runs the JVM tests, lint, builds debug and release APKs (artifact `zenconnect-android-<run>`), and
runs `AppFlowTest` on an API 34 emulator: sign-in with an untrusted appliance CA, call out, real
WebRTC audio both ways, hold/resume, mute, DTMF, hang up, take an incoming call from the call
screen, a missed call, recents, agent status, sign out.

The release APK is signed with the debug key unless `ZC_ANDROID_KEYSTORE`,
`ZC_ANDROID_KEYSTORE_PASSWORD`, `ZC_ANDROID_KEY_ALIAS` and `ZC_ANDROID_KEY_PASSWORD` are set.

## Installing on a phone

Download `app-release.apk` from the CI run's artifacts, install it (allow "install unknown apps"
for the browser or file manager), open ZenConnect and sign in with the web console address, for
example `10.0.0.5:9443`. The phone must reach the appliance on the office network or VPN.
The first time, compare the certificate fingerprint with the appliance CA's:
`openssl x509 -in deploy/compose/certs/ca.crt -noout -fingerprint -sha256`.

## Not done yet

- Push notifications (FCM): incoming calls rely on the foreground service keeping the WebSocket
  open. A push path needs a Firebase project and a small push service on the appliance.
- Team directory: agents can't list colleagues' extensions through the API yet (extensions list is
  admin/supervisor only); the Contacts tab shows the phone's own contacts.
- Attended transfer, call waiting (a second call while on one), video, chat/WhatsApp inbox.
- Release signing key and Play Store / MDM distribution.
