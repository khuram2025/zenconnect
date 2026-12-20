# ZenConnect Phone

The web phone lives at /phone/app/ on the same HTTPS origin as the console. Each installation needs its own QR code. Web pairing is separate from the native app setup code.

## Connect a phone

1. In the desktop workspace, open **Phone details & QR** and select **Show my QR code**. Leave the page open. Do not share the code.
2. With your phone camera, scan the code and open the link. Select **Connect phone**.
3. Tap **Enable microphone & test ring**. In **Details**, check the camera and notifications. If access is blocked, change the site permissions in the browser or device settings.
4. On Android, choose Install app or Add to Home screen in Chrome. On iPhone, open the page in Safari and use Share → Add to Home Screen.
5. Open the installed icon. If the installed app has a separate sign-in, create another code on the computer and use **Scan QR code** in the app. On iPhone, request notifications inside the installed app.

Wait for **Ready** before placing or receiving calls. The app needs an active connection. The ringtone is browser audio and the alert is a local service worker notification. A suspended or closed app has no server push wakeup. Sound, notification display and background behavior depend on the device. A live call needs network access.

## Device access

Codes expire after five minutes and work once. The URL fragment is cleared on open. The scoped device cookie expires after 30 days. It provides access to the extension, directory, personal call history and voicemail metadata. It cannot access the administration console. Use **Connected web phones** on the desktop to sign a device out. A connected client checks the session every 20 seconds and on focus. Suspended clients check when they resume.

## Deployment and checks

Apply migration 141 before deploying the web server. Deploy the FreeSWITCH profile with multiple registrations by contact, and the matching provisioner that expands contacts before parallel pickup legs. Reload the profile during an idle period and regenerate the dialplan. Serve the manifest, icons and worker under /phone/app/ with no login redirect. Allow same-origin media capture, worker scripts and the secure SIP WebSocket.

The opt-in test e2e/phone-app.e2e.ts places real internal calls using two reserved idle extensions. Run with node --import tsx e2e/phone-app.e2e.ts from services/web-admin. Supply the HTTPS origin, tenant slug and two test accounts through standard input from a credential manager. Never put secrets in command arguments or source control. It checks both QR paths, mobile permissions, icons, simultaneous ringing, audio, video, cancellation and hangup. Use a separate physical-device check for installation and operating system behavior.
