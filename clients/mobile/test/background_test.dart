import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zenconnect/main.dart';
import 'package:zenconnect/phone.dart';

import 'fakes.dart';

class AndroidPhone extends Phone {
  @override
  bool get android => true;
}

void main() {
  setUp(resetPrefs);
  testWidgets('Keep registration eligible while detached only with consent',
      (tester) async {
    final p = AndroidPhone();
    p.didChangeAppLifecycleState(AppLifecycleState.detached);
    expect(p.canListen, isFalse);
    p.background = true;
    expect(p.canListen, isTrue);
    p.didChangeAppLifecycleState(AppLifecycleState.paused);
    expect(p.canListen, isTrue);
    p.background = false;
    p.didChangeAppLifecycleState(AppLifecycleState.resumed);
    expect(p.canListen, isTrue);
    await p.nativeEvent(const MethodCall('answer'));
    expect(p.active, isNull);
    p.dispose();
  });

  testWidgets('Setup shortcut, permission status and sign-out controls',
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(390, 820);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final p = AndroidPhone()
      ..loading = false
      ..tid = 'test'
      ..name = 'Test'
      ..extension = '2000'
      ..line = 'Ready'
      ..ready = true;
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(
        Phone.native,
        (event) async => event.method == 'settings'
            ? {
                'enabled': true,
                'microphone': true,
                'notifications': true,
                'full': false,
                'battery': false
              }
            : null);
    addTearDown(() => messenger.setMockMethodCallHandler(Phone.native, null));
    await tester.pumpWidget(ZenApp(phone: p));
    expect(tester.getBottomRight(find.text('Call')).dy,
        lessThan(tester.getTopLeft(find.byType(NavigationBar)).dy));
    await tester.tap(find.text('Set up ringing when the app is closed'));
    await tester.pumpAndSettle();
    expect(find.text('Ring when the app is closed'), findsOneWidget);
    await p.settings();
    await tester.pumpAndSettle();
    expect(find.text('Allow full-screen alerts to wake the phone'),
        findsOneWidget);
    for (final label in ['Calls while idle', 'Sign out']) {
      await tester.scrollUntilVisible(find.text(label), 120,
          scrollable: find.byType(Scrollable).first);
    }
  });
}
