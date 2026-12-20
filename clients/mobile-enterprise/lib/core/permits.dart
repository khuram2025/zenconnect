import 'dart:io';

import 'package:flutter_callkit_incoming/flutter_callkit_incoming.dart';
import 'package:permission_handler/permission_handler.dart';

/// What the phone must allow for calls to reach the person.
enum Permit { microphone, notifications, fullScreen, background }

abstract class Permits {
  /// The permissions this platform asks for: iPhone needs only the first two (CallKit rings on the lock screen).
  List<Permit> get relevant;
  Future<bool> granted(Permit p);

  /// Asks (or opens the system setting) and says whether it is now allowed.
  Future<bool> request(Permit p);
}

class DevicePermits implements Permits {
  @override
  List<Permit> get relevant => Platform.isAndroid ? Permit.values : const [Permit.microphone, Permit.notifications];

  @override
  Future<bool> granted(Permit p) async => switch (p) {
    Permit.microphone => Permission.microphone.isGranted,
    Permit.notifications => Permission.notification.isGranted,
    Permit.fullScreen => FlutterCallkitIncoming.canUseFullScreenIntent(),
    Permit.background => Permission.ignoreBatteryOptimizations.isGranted,
  };

  @override
  Future<bool> request(Permit p) async {
    switch (p) {
      case Permit.microphone:
        return (await Permission.microphone.request()).isGranted;
      case Permit.notifications:
        return (await Permission.notification.request()).isGranted;
      case Permit.fullScreen:
        await FlutterCallkitIncoming.requestFullIntentPermission();
        return FlutterCallkitIncoming.canUseFullScreenIntent();
      case Permit.background:
        return (await Permission.ignoreBatteryOptimizations.request()).isGranted;
    }
  }
}

class FakePermits implements Permits {
  FakePermits({Set<Permit>? allowed, this.relevant = Permit.values}) : allowed = allowed ?? {};
  final Set<Permit> allowed;
  @override
  final List<Permit> relevant;
  @override
  Future<bool> granted(Permit p) async => allowed.contains(p);
  @override
  Future<bool> request(Permit p) async {
    allowed.add(p);
    return true;
  }
}
