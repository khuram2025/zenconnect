# ZenConnect Mobile 1.1

Flutter client for the ZCC AWS installation at https://zcc.zentryc.com. Android 1.1.0 (build 2) uses the same signing identity as 1.0. Install over the previous APK to keep your account. iOS project files are included for a Mac build. No iOS signing or device verification has been performed.

## Phone setup

1. Sign in on a computer and open [Account → Mobile app](https://zcc.zentryc.com/account?mobile=1). An administrator can also go to [Users](https://zcc.zentryc.com/users), open a user with an assigned extension and select **Mobile app**.
2. Download the Android APK from the signed-in page and install it on the test phone. Android may ask for permission to install from that source. Restrict that permission again after the installation.
3. Select **Show set-up code**. Scan the QR inside ZenConnect or enter the displayed characters. The on-screen code is valid for ten minutes and works once. A new code cancels the previous unused code. Treat a code or printed sheet like a password.
4. The app also accepts the work email or extension, the company code where needed and an optional authenticator code. Allow camera access for scanning and microphone access for calls. Check the line shows **Ready**.
5. Open **Account → Background calls** on Android. Turn it on, allow notifications and microphone access, and check **Lock screen** to allow full-screen alerts. Tap **Calls while idle** to allow unrestricted battery use. This can increase battery and network use. Check for **ZenConnect is ready** in notifications.
6. Try calling from an idle internal extension while the phone is locked and again after removing ZenConnect from Recents. Check Answer, Decline and End, caller cancellation and the missed-call alert. A declined call may follow the extension's voicemail routing. Verify sound on the physical phone with ringtone volume up, Do Not Disturb off and the Incoming calls channel set to alert.
7. Turn off **Background calls** to stop keeping the extension connected after leaving the app.
8. Use **Account → Sign out** on the phone or revoke the device from its web setup panel. The app rechecks the session on resume and during refresh. A separately registered SIP connection may take time to clear.

This version supports one audio call at a time. It is scoped to the public ZCC address, with platform certificate validation. It has no support for a self-signed appliance or arbitrary third-party QR hosts. Avoid using the pilot as the only route for critical calls.

## Background delivery

ZenConnect keeps a SIP WebSocket registered through an opt-in Android foreground service. This is a persistent network connection without a cloud push provider. Android attempts to restore it after boot and unlock or app replacement. If Android stops the app, the network disconnects, the session expires or manufacturer battery controls block the service, incoming calls can be missed. Reopen after **Force stop**. Some devices require separate Auto-start or background permissions. The app cannot receive calls while powered off. iOS remains foreground-only.

The ongoing notification reports line status. On a locked phone the full-screen call surface is available when permitted by Android. If full-screen alerts are disabled, use the call notification. A notification action only applies to its own call. The app uses a microphone foreground service during active calls. Before store distribution review any required Android foreground-service declarations.

## Build

Verified locally with Flutter 3.27.4, Dart 3.6.2, JDK 17 and Android compile SDK 36. Run `flutter pub get`, `dart analyze`, `flutter test` and `flutter build apk --debug`. The Android build adapts the WebRTC texture callback in the build tree to Flutter 3.27 and uses the compatible camera renderer. The machine's package cache stays unchanged.

For a release, supply the signing environment variables ZC_STORE_PATH and ZC_STORE_SECRET through the local signing process and run `flutter build apk --release`. The alias is zenconnect. Keep a protected backup of the signing key outside the source tree. Updates must retain that key and increment the build number. The key and password are excluded from deliverables.

For iOS, use a Mac with Flutter, CocoaPods and Xcode. Select the signing team in Runner, review microphone, camera and keychain entitlements, then verify setup and audio on an iPhone before distribution. The application ID is com.zentryc.zenconnect.
