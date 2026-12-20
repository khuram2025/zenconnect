import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:zenconnect_mobile/app.dart';
import 'package:zenconnect_mobile/core/permits.dart';
import 'package:zenconnect_mobile/core/quality.dart';
import 'package:zenconnect_mobile/phone/phone_engine.dart';
import 'package:zenconnect_mobile/state/app_state.dart';
import 'package:zenconnect_mobile/theme.dart';
import 'package:zenconnect_mobile/ui/call/in_call.dart';
import 'package:zenconnect_mobile/ui/call/test_call.dart';
import 'package:zenconnect_mobile/ui/call/transfer.dart';
import 'package:zenconnect_mobile/ui/home/home_shell.dart';
import 'package:zenconnect_mobile/ui/setup/confirm.dart';
import 'package:zenconnect_mobile/ui/setup/permissions.dart';
import 'package:zenconnect_mobile/ui/setup/ready.dart';
import 'package:zenconnect_mobile/ui/setup/scan.dart';
import 'package:zenconnect_mobile/ui/setup/sign_in.dart';
import 'package:zenconnect_mobile/ui/setup/type_code.dart';
import 'package:zenconnect_mobile/ui/setup/welcome.dart';

import 'support.dart';

/// Phone-sized screen (390 x 844 points, like the design canvas), no endless animations.
void phoneSize(WidgetTester t) {
  t.view.physicalSize = const Size(780, 1688);
  t.view.devicePixelRatio = 2;
  t.platformDispatcher.accessibilityFeaturesTestValue = const FakeAccessibilityFeatures(disableAnimations: true);
  addTearDown(t.view.reset);
  addTearDown(t.platformDispatcher.clearAccessibilityFeaturesTestValue);
}

Widget host(AppState s, Widget screen) => AppScope(
  state: s,
  child: MaterialApp(debugShowCheckedModeBanner: false, theme: zenTheme(), home: screen),
);

/// A signed-in Northwind phone with everything loaded.
Future<(AppState, FakePhoneEngine)> signedIn({Set<Permit>? allowed}) async {
  final engine = FakePhoneEngine(answerAfter: Duration.zero);
  final s = makeState(
    engine: engine,
    account: demoAccount(),
    permits: FakePermits(allowed: allowed ?? {Permit.microphone, Permit.notifications}),
  );
  await s.boot();
  await s.refresh();
  return (s, engine);
}

/// Pumps a second of frames: for screens with a spinner, where pumpAndSettle would wait forever.
Future<void> pumpFor(WidgetTester t, [int frames = 10]) async {
  for (var i = 0; i < frames; i++) {
    await t.pump(const Duration(milliseconds: 100));
  }
}

Future<void> shot(WidgetTester t, String name) => expectLater(find.byType(MaterialApp), matchesGoldenFile('screens/$name.png'));

void main() {
  setUpAll(loadAppFonts);

  group('flows', () {
    testWidgets('typed code: certificate shown, confirmed, phone set up, permissions, ready, home', (t) async {
      phoneSize(t);
      final engine = FakePhoneEngine(answerAfter: Duration.zero);
      final s = makeState(engine: engine);
      await t.pumpWidget(ZenApp(state: s));
      await t.runAsync(s.boot);
      await t.pumpAndSettle();
      expect(find.text('Scan QR code'), findsOneWidget);

      await t.tap(find.text('Scan QR code'));
      await t.pumpAndSettle();
      await t.tap(find.text('Type the code'));
      await t.pumpAndSettle();
      await t.enterText(find.widgetWithText(TextField, 'Server'), '192.168.8.81:9443');
      await t.enterText(find.widgetWithText(TextField, 'Set-up code'), 'abcd-2345-6789');
      await t.tap(find.text('Continue'));
      await pumpFor(t);

      // No QR code, so the person compares the fingerprint with the console.
      expect(find.text('Check the server certificate'), findsOneWidget);
      expect(find.textContaining('BC:06:C2'), findsOneWidget);
      await t.tap(find.text('It matches'));
      await pumpFor(t);

      expect(find.text('Set up this phone?'), findsOneWidget);
      expect(find.text('Sara Ahmed'), findsOneWidget);
      expect(find.text('Server certificate confirmed'), findsOneWidget);
      await t.tap(find.text('Set up this phone'));
      await pumpFor(t);

      expect(find.text('Let calls reach you'), findsOneWidget);
      await t.tap(find.text('Continue'));
      await t.pumpAndSettle();
      expect(find.text("You're on extension 1024"), findsOneWidget);
      expect(find.text('Line registered'), findsOneWidget);
      await t.tap(find.text('Start using ZenConnect'));
      await t.pumpAndSettle();
      expect(find.byType(HomeShell), findsOneWidget);
      expect(s.stage, Stage.home);
    });

    testWidgets('a bad code shows what to do', (t) async {
      phoneSize(t);
      final s = makeState();
      await t.pumpWidget(ZenApp(state: s));
      await t.runAsync(s.boot);
      await t.pumpAndSettle();
      await t.tap(find.text('Scan QR code'));
      await t.pumpAndSettle();
      await t.tap(find.text('Type the code'));
      await t.pumpAndSettle();
      await t.enterText(find.widgetWithText(TextField, 'Server'), '192.168.8.81:9443');
      await t.enterText(find.widgetWithText(TextField, 'Set-up code'), 'ZZZZ-2345-6789');
      await t.tap(find.text('Continue'));
      await pumpFor(t);
      await t.tap(find.text('It matches'));
      await pumpFor(t);
      expect(find.textContaining('wrong, used or out of date'), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
    });

    testWidgets('incoming call: answer, hold, keypad tones, end', (t) async {
      phoneSize(t);
      final (s, engine) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      await t.pumpWidget(ZenApp(state: s));
      await t.pumpAndSettle();
      final c = engine.ring('+966551234567', name: 'Ahmed Al-Harbi', via: 'Support queue');
      await t.pumpAndSettle();
      expect(find.text('Incoming queue call'), findsOneWidget);
      await t.tap(find.bySemanticsLabel('Answer'));
      await t.pump();
      expect(find.text('Ahmed Al-Harbi'), findsOneWidget);
      await t.tap(find.bySemanticsLabel('Hold'));
      await t.pump();
      expect(engine.byId(c.id)!.phase, CallPhase.held);
      await t.tap(find.bySemanticsLabel('Resume'));
      await t.tap(find.bySemanticsLabel('Keypad'));
      await t.pump();
      await t.tap(find.bySemanticsLabel('5').last);
      expect(engine.sentDigits, ['5']);
      await t.tap(find.bySemanticsLabel('End'));
      await t.pumpAndSettle();
      expect(engine.calls, isEmpty);
      expect(find.byType(InCallScreen), findsNothing);
      await t.pump(const Duration(seconds: 3)); // the Recents refresh after the call
    });

    testWidgets('keypad dials and shows who the extension is', (t) async {
      phoneSize(t);
      final (s, engine) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      await t.pumpWidget(ZenApp(state: s));
      await t.pumpAndSettle();
      for (final d in ['1', '0', '3', '1']) {
        await t.tap(find.bySemanticsLabel(d).first);
      }
      await t.pump();
      expect(find.text('Omar Khalid'), findsOneWidget);
      await t.tap(find.bySemanticsLabel('Call 1031'));
      await t.pump();
      expect(engine.calls.single.number, '1031');
      expect(find.byType(InCallScreen), findsOneWidget);
      await engine.hangup(engine.calls.single.id);
      await t.pumpAndSettle();
      await t.pump(const Duration(seconds: 3));
    });

    testWidgets('transfer: talk to them first, then join', (t) async {
      phoneSize(t);
      final (s, engine) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      final a = engine.connected('+966551234567', name: 'Ahmed Al-Harbi', via: 'Support queue', talked: const Duration(minutes: 4));
      await t.pumpWidget(ZenApp(state: s));
      await t.pump();
      await t.tap(find.bySemanticsLabel('Transfer'));
      await t.pumpAndSettle();
      expect(find.text('Transfer Ahmed'), findsOneWidget);
      await t.tap(find.text('Omar Khalid · 1031'));
      await t.pumpAndSettle();
      expect(engine.byId(a.id)!.phase, CallPhase.held);
      expect(find.text('Transfer Ahmed Al-Harbi to Omar Khalid'), findsOneWidget);
      await t.tap(find.text('Transfer Ahmed Al-Harbi to Omar Khalid'));
      await t.pumpAndSettle();
      expect(engine.transfers.single, startsWith('${a.id}=>'));
      expect(engine.calls, isEmpty);
      await t.pump(const Duration(seconds: 3));
    });

    testWidgets('quality test calls the echo line and shows a score', (t) async {
      phoneSize(t);
      final engine = FakePhoneEngine(
        answerAfter: Duration.zero,
        sample: const QualitySample(rttMs: 48, jitterMs: 3, lossPct: 0, codec: 'opus'),
      );
      final s = makeState(engine: engine, account: demoAccount());
      await t.runAsync(() async {
        await s.boot();
        await s.refresh();
      });
      await t.pumpWidget(host(s, const TestCallScreen(seconds: 3)));
      await t.pump();
      expect(engine.calls.single.number, '9196');
      for (var i = 0; i < 4; i++) {
        await t.pump(const Duration(seconds: 1));
      }
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await t.pumpAndSettle();
      expect(find.text('Sounds great'), findsOneWidget);
      expect(find.text('48 ms'), findsOneWidget);
      expect(engine.calls, isEmpty);
      expect(s.lastTestMos, greaterThan(4.2));
      await t.pump(const Duration(seconds: 3));
    });

    testWidgets('Me: queue status and sign-out', (t) async {
      phoneSize(t);
      final (s, _) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      await t.pumpWidget(host(s, const HomeShell(initialTab: 3)));
      await t.pumpAndSettle();
      expect(find.text('Answered today: 18'), findsOneWidget);
      await t.tap(find.text('Lunch'));
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      await t.pumpAndSettle();
      expect(s.agent!.reason, 'lunch');
      await t.scrollUntilVisible(find.text('Sign out of this phone'), 200);
      await t.tap(find.text('Sign out of this phone'));
      await t.pumpAndSettle();
      await t.tap(find.text('Sign out'));
      await t.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
      expect(s.account, isNull);
    });
  });

  group('screenshots', () {
    Future<void> render(WidgetTester t, AppState s, Widget screen, String name, {Future<void> Function()? before}) async {
      phoneSize(t);
      await t.pumpWidget(host(s, KeyedSubtree(key: ValueKey(name), child: screen)));
      await before?.call();
      await t.pumpAndSettle();
      await shot(t, name);
    }

    testWidgets('set-up', (t) async {
      final fresh = makeState();
      await t.runAsync(fresh.boot);
      await render(t, fresh, const WelcomeScreen(), '01_welcome');
      await render(
        t,
        fresh,
        ScanScreen(
          preview: Container(
            decoration: const BoxDecoration(
              gradient: LinearGradient(colors: [Color(0xFF3A4256), Color(0xFF1B2130)], begin: Alignment.topLeft, end: Alignment.bottomRight),
            ),
          ),
        ),
        '02_scan',
      );
      await render(t, fresh, const TypeCodeScreen(), '03_type_code');
      await render(t, fresh, const SignInScreen(), '04_sign_in');
      final s = makeState(engine: FakePhoneEngine(answerAfter: Duration.zero));
      await t.runAsync(() async {
        await s.boot();
        await s.redeem(await s.checkServer(server, expected: testCaSha256), 'ABCD23456789', scanned: true);
        await Future<void>.delayed(const Duration(milliseconds: 50));
      });
      await render(t, s, const ConfirmScreen(), '05_confirm');
      await render(t, s, const PermissionsScreen(), '06_permissions');
      await render(t, s, const ReadyScreen(), '07_ready');
    }, tags: ['screenshots']);

    testWidgets('home tabs', (t) async {
      final (s, _) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      await render(t, s, HomeShell(now: demoNow), '08_keypad');
      await render(t, s, HomeShell(initialTab: 1, now: demoNow), '09_recents');
      await render(t, s, HomeShell(initialTab: 2, now: demoNow), '10_team');
      await render(t, s, HomeShell(initialTab: 3, now: demoNow), '11_me');
    }, tags: ['screenshots']);

    testWidgets('calls', (t) async {
      final (s, engine) = await t.runAsync(signedIn) as (AppState, FakePhoneEngine);
      final ring = engine.ring('+966551234567', name: 'Ahmed Al-Harbi', via: 'Support queue');
      phoneSize(t);
      await t.pumpWidget(ZenApp(state: s));
      await t.pumpAndSettle();
      await shot(t, '12_incoming');
      await engine.hangup(ring.id);
      final c = engine.connected('+966551234567', name: 'Ahmed Al-Harbi', via: 'Support queue', talked: const Duration(minutes: 4, seconds: 12));
      await render(t, s, InCallScreen(call: c, tick: false), '13_in_call');
      await render(t, s, TransferScreen(callId: c.id), '14_transfer');
      await engine.hangup(c.id);
      final out = await s.call('1031');
      out.phase = CallPhase.ringingOut;
      await render(t, s, InCallScreen(call: out, tick: false), '15_calling');
      await engine.hangup(out.id);
      await render(t, s, const TestCallScreen(result: QualitySample(rttMs: 48, jitterMs: 3, lossPct: 0, codec: 'opus')), '16_quality_test');
      await t.pump(const Duration(seconds: 3));
    }, tags: ['screenshots']);
  });
}
