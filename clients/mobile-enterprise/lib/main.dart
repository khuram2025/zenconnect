import 'dart:io';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/widgets.dart';
import 'package:package_info_plus/package_info_plus.dart';

import 'app.dart';
import 'core/api.dart';
import 'core/permits.dart';
import 'core/store.dart';
import 'phone/keep_alive.dart';
import 'phone/sip_engine.dart';
import 'phone/system_calls.dart';
import 'state/app_state.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final pkg = await PackageInfo.fromPlatform();
  final state = AppState(
    store: SecureAccountStore(),
    engine: SipPhoneEngine(userAgent: 'ZenConnect Mobile ${pkg.version} (${Platform.operatingSystem})'),
    device: await describeDevice(pkg.version),
    permits: DevicePermits(),
    systemCalls: CallKitSystemCalls(),
    keepAlive: AndroidLineKeeper.forPlatform(),
  );
  runApp(ZenApp(state: state));
  await state.boot();
}

/// What the console lists for this phone: "Samsung SM-S921B", "iPhone 15 Pro".
Future<DeviceInfo> describeDevice(String appVersion) async {
  final d = DeviceInfoPlugin();
  if (Platform.isIOS) {
    final i = await d.iosInfo;
    return DeviceInfo(name: i.modelName.isNotEmpty ? i.modelName : i.model, platform: 'ios', appVersion: appVersion, osVersion: 'iOS ${i.systemVersion}');
  }
  final a = await d.androidInfo;
  final maker = a.manufacturer.isEmpty ? '' : '${a.manufacturer[0].toUpperCase()}${a.manufacturer.substring(1)} ';
  return DeviceInfo(name: '$maker${a.model}'.trim(), platform: 'android', appVersion: appVersion, osVersion: 'Android ${a.version.release}');
}
