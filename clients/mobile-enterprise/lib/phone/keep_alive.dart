import 'dart:io';

import 'package:flutter_foreground_task/flutter_foreground_task.dart';

/// Keeps the line registered while the app is in the background. On Android that takes a foreground service
/// with its small "Ready for calls" notification; without it Android stops the app and calls stop ringing.
/// iPhone has no equivalent: it needs push (PushKit) to wake the app for a call, which is still to come.
abstract class LineKeeper {
  Future<void> start(String text);
  Future<void> stop();
}

class NoLineKeeper implements LineKeeper {
  @override
  Future<void> start(String text) async {}
  @override
  Future<void> stop() async {}
}

class AndroidLineKeeper implements LineKeeper {
  AndroidLineKeeper() {
    FlutterForegroundTask.init(
      androidNotificationOptions: AndroidNotificationOptions(
        channelId: 'zc_line',
        channelName: 'Line status',
        channelDescription: 'Shows while this phone is ready to receive calls',
        channelImportance: NotificationChannelImportance.LOW,
        priority: NotificationPriority.LOW,
      ),
      iosNotificationOptions: const IOSNotificationOptions(showNotification: false),
      foregroundTaskOptions: ForegroundTaskOptions(eventAction: ForegroundTaskEventAction.nothing(), allowWakeLock: true, allowWifiLock: true),
    );
  }

  static LineKeeper forPlatform() => Platform.isAndroid ? AndroidLineKeeper() : NoLineKeeper();

  @override
  Future<void> start(String text) async {
    if (await FlutterForegroundTask.isRunningService) {
      await FlutterForegroundTask.updateService(notificationTitle: 'ZenConnect', notificationText: text);
      return;
    }
    await FlutterForegroundTask.startService(
      serviceId: 1024,
      serviceTypes: const [ForegroundServiceTypes.remoteMessaging],
      notificationTitle: 'ZenConnect',
      notificationText: text,
    );
  }

  @override
  Future<void> stop() async {
    if (await FlutterForegroundTask.isRunningService) await FlutterForegroundTask.stopService();
  }
}
