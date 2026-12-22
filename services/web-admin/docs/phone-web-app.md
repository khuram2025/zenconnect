# ZenConnect Phone

The web phone lives at /phone/app/ on the same HTTPS origin as the console. Each installation needs its own QR code. Web pairing is separate from the native app setup code.

## Connect a phone

1. Sign in to the console on your computer. Open **Phone details & QR** or the unpaired **/phone/app/** welcome page and choose **Show my QR code**. Verify your name and extension, and leave the code open. Keep it private.
2. With your phone camera, scan the code and open the link. Alternatively, choose **Scan QR code** in the app on the phone. If camera access fails, try **Switch camera** or **Retry camera**. **Choose QR image** reads a saved picture locally. Delete any saved copy after use. Select **Connect phone**.
3. Tap **Enable microphone & test ring**. In **Details**, check the camera and notifications. If access is blocked, change the site permissions in the browser or device settings.
4. On Android, choose Install app or Add to Home screen in Chrome. On iPhone, open the page in Safari and use Share → Add to Home Screen.
5. Open the installed icon. If the installed app has a separate sign-in, create another code on the computer and use **Scan QR code** in the app. On iPhone, request notifications inside the installed app.

## Provision a phone for a user

In **Users**, open the saved profile and choose **PWA QR** beside the user's name, or **Mobile app → Show PWA QR**. Verify the name and extension before showing the QR to the user. The phone connects to that user's extension. The separate **Native app set-up code** is for the native client.

The code works once for up to five minutes. **Hide & cancel QR** revokes it. Keep the dialog open until the user taps **Connect phone**. After pairing, check the device list under **Mobile app**. Use **Sign out** there to revoke a device. Save profile changes before pairing. A calling role, an active account, a linked extension and app access are required.

## Calls while the app is closed

In the installed phone, open **Details → Enable call alerts** and approve notifications. Select **Send test alert**. Confirm that a notification arrives. On iPhone use iOS 16.4 or later and open the Home Screen icon first. In system settings, enable lock-screen notifications and sounds for the app. Review Focus or Do Not Disturb and battery restrictions if alerts are delayed.

Direct calls, ring group calls, queue calls, campaign calls and callbacks can wake the service worker while the app is closed. The alert names the kind of call only, never the caller. Tap the notification, unlock the phone if needed and tap **Answer call** before routing continues. A cold start joins using audio. A connected phone can also answer video. Network availability, device settings and delivery time affect alerts. Web Push uses system notifications and cannot guarantee a continuous ringtone or native call controls. Give agents on phones a queue ring time of at least 25 to 30 seconds: unlocking the phone and connecting takes about 10. An agent who does not answer in time is treated like any other missed offer.

**Turn off** under Background calls disables push on this device. A connected phone can still ring normally. If alerts stop, open Details and repair or re-enable alerts. Re-pair after signing out or after the device session expires.

## Device access

Codes expire after five minutes and work once. The URL fragment is cleared on open. The scoped device cookie expires after 30 days. It provides access to the extension, directory, personal call history and the owner's voicemail (list, recording, text, mark as heard, delete). It cannot access the administration console. Use **Connected web phones** on the desktop to sign a device out. A connected client checks the session every 20 seconds and on focus. Suspended clients check when they resume.

## Deployment and checks

Apply migrations 141 through 143 before deploying the web server, PBX controller and provisioner. On the server, generate one persistent VAPID pair with the web-push library. Store PHONE_PUSH_PUBLIC_KEY and PHONE_PUSH_PRIVATE_KEY in the web-admin environment via deploy/compose/secrets/phone-push.env with mode 0600. Never commit this file. Use the public HTTPS origin for PUBLIC_URL or set PHONE_PUSH_SUBJECT to an HTTPS contact URL. Allow outbound HTTPS to the platform push services. Changing the key pair requires subscribing again.

The PBX uses an unanswered waiting leg only on subscribed extensions. The normal extension timeout still applies. The server sends a generic notification with a deadline. Only the paired session can fetch its current pickup code. The PBX scopes pickup to the original extension, domain and bridge attempt. Ring group members get their own pickup leg in the group's bridge. Calls that pbx-control places itself (queue and campaign offers, callbacks, agent-first calls) have no pickup leg: the app's call is parked, pbx-control checks company, extension and attempt, then connects it (services/pbx-control/phonealerts.py). The provisioner lists the subscribed extensions in phone-lines.json. Ringing offers are transient in the single web-admin instance. A restart during a call can lose that offer.

Deploy the web server and both PBX components together. Deploy the FreeSWITCH profile with multiple registrations by contact, and the matching provisioner that expands contacts before parallel pickup legs. Reload the profile during an idle period and regenerate the dialplan. Serve the manifest, icons and worker under /phone/app/ with no login redirect. Allow same-origin media capture, worker scripts and the secure SIP WebSocket.

The opt-in test e2e/phone-app.e2e.ts places real internal calls using two reserved idle extensions. Run with node --import tsx e2e/phone-app.e2e.ts from services/web-admin. Supply the HTTPS origin, tenant slug and two test accounts through standard input from a credential manager. Never put secrets in command arguments or source control. It checks both QR paths, mobile permissions, icons, simultaneous ringing, audio, video, cancellation and hangup. Use a separate physical-device check for installation and operating system behavior.

Set TEST_BACKGROUND=1 and TEST_CHROME_CHANNEL=chrome to check the live push provider, close the receiving app, call with its desktop phone turned off, and verify two-way audio after reopening. Add TEST_ALERT=1 to verify the test notification as well. Use a fresh browser profile. On each physical phone, repeat with the screen locked and then cancel a second call before tapping the alert. Confirm that no stale call can be answered.
