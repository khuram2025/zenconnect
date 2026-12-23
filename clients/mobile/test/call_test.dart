import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sip_ua/sip_ua.dart' as sip;
import 'package:zenconnect/main.dart';
import 'package:zenconnect/prefs.dart';
import 'package:zenconnect/strings.dart';

import 'fakes.dart';

const started = sip.CallStateEnum.CALL_INITIATION,
    confirmed = sip.CallStateEnum.CONFIRMED,
    ended = sip.CallStateEnum.ENDED,
    failed = sip.CallStateEnum.FAILED;

void main() {
  setUp(resetPrefs);

  Future<(FakePhone, FakeCall)> talk(WidgetTester tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone(), c = FakeCall('a', sip.Direction.outgoing, '2002');
    await tester.pumpWidget(ZenApp(phone: p));
    p.event(c, started);
    p.event(c, confirmed);
    await tester.pump();
    return (p, c);
  }

  testWidgets('An incoming call shows who, and declining says busy',
      (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone(), c = FakeCall('a', sip.Direction.incoming, '2001');
    await tester.pumpWidget(ZenApp(phone: p));
    p.event(c, started);
    await tester.pump();
    expect(find.text('Incoming call'), findsOneWidget);
    expect(find.text('Amina Yusuf'), findsWidgets);
    final second = FakeCall('b', sip.Direction.incoming, '2003');
    p.event(second, started);
    expect(second.log, ['hangup 486']);
    await tester.tap(find.byTooltip('Decline'));
    expect(c.log, ['hangup 486']);
    p.event(c, failed, 486);
    await tester.pump();
    expect(p.issue, isEmpty);
    expect(find.text('Keypad'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('Why a call did not connect is in plain words', (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    for (final (code, text) in [
      (486, 'The line is busy.'),
      (404, 'That number could not be found.'),
      (480, 'No answer.'),
      (500, 'The call could not be connected.')
    ]) {
      final c = FakeCall('c$code', sip.Direction.outgoing, '2001');
      p.event(c, started);
      p.event(c, failed, code);
      await tester.pump();
      expect(find.text(text), findsOneWidget);
    }
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('In-call tones are sent and shown', (tester) async {
    final (p, c) = await talk(tester);
    await tester.tap(find.byTooltip('Keypad'));
    await tester.pump();
    for (final k in ['2', '1', '#']) {
      await tester.tap(find.bySemanticsLabel(k).last);
      await tester.pump();
    }
    expect(c.log, ['tone 2', 'tone 1', 'tone #']);
    expect(find.text('21#'), findsOneWidget);
    p.event(c, ended);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('The call test keeps its own screen until it ends',
      (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    await p.testCall();
    expect(p.testing, isTrue);
    final c = FakeCall('a', sip.Direction.outgoing, '9196');
    p.event(c, started);
    p.event(c, confirmed);
    await tester.pump();
    expect(find.text('Test call quality'), findsOneWidget);
    p.event(c, ended);
    await tester.pump();
    expect(p.testing, isFalse);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('Transfer holds the call, and cancelling resumes it',
      (tester) async {
    final (p, c) = await talk(tester);
    await tester.tap(find.byTooltip('Transfer'));
    p.event(c, sip.CallStateEnum.HOLD);
    await tester.pump();
    expect(c.log, ['hold']);
    expect(find.text('Bilal Khan is on hold'), findsOneWidget);
    await tester.tap(find.text('Amina Yusuf'));
    await tester.pump();
    expect(find.text('Talk to Amina first'), findsOneWidget);
    await tester.tap(find.text('Cancel'));
    await tester.pump();
    expect(c.log, ['hold', 'unhold']);
    p.event(c, ended);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('Asking first: the first caller waits, then comes back',
      (tester) async {
    final (p, first) = await talk(tester);
    p.domain = 'demo.test';
    p.active = null;
    p
      ..parked = first
      ..parkedRemote = '2002'
      ..parkedSince = DateTime.now()
      ..connected = null;
    final second = FakeCall('b', sip.Direction.outgoing, '2001');
    p.event(second, started);
    await tester.pump();
    expect(find.text('Bilal Khan is on hold'), findsOneWidget);
    expect(find.text('Amina Yusuf'), findsWidgets);
    final other = FakeCall('x', sip.Direction.incoming, '2003');
    p.event(other, started);
    expect(other.log, ['hangup 486']);
    p.event(second, confirmed);
    await tester.pump();
    await tester.tap(find.text('Back to Bilal Khan'));
    expect(second.log, ['hangup']);
    p.event(second, ended);
    await tester.pump();
    expect(p.active, first);
    expect(p.parked, isNull);
    expect(first.log, ['unhold']);
    p.event(first, ended);
    await tester.pump();
    expect(p.active, isNull);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('The first caller may hang up while waiting', (tester) async {
    final (p, first) = await talk(tester);
    p
      ..active = null
      ..parked = first
      ..parkedRemote = '2002';
    final second = FakeCall('b', sip.Direction.outgoing, '2001');
    p.event(second, started);
    p.event(second, confirmed);
    p.event(first, ended);
    await tester.pump();
    expect(p.active, second);
    expect(find.text('Bilal Khan ended the call on hold.'), findsOneWidget);
    expect(find.text('End call'), findsOneWidget);
    p.event(second, ended);
    await tester.pump(const Duration(seconds: 3));
  });

  testWidgets('A call closes an open sheet so it can be answered',
      (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Bilal Khan'));
    await tester.pumpAndSettle();
    expect(find.text('Add to favourites'), findsOneWidget);
    final c = FakeCall('a', sip.Direction.incoming, '2001');
    p.event(c, started);
    for (var i = 0; i < 5; i++) {
      await tester.pump(const Duration(milliseconds: 200));
    }
    expect(find.text('Add to favourites'), findsNothing);
    await tester.tap(find.byTooltip('Decline'));
    expect(c.log, ['hangup 486']);
    p.event(c, failed, 486);
    await tester.pump();
    expect(find.text('Everyone'), findsOneWidget);
    await tester.pump(const Duration(seconds: 3));
  });

  for (final lang in ['en', 'ar']) {
    for (final (size, scale) in [
      (const Size(320, 568), 1.0),
      (const Size(390, 844), 1.0),
      (const Size(390, 844), 2.0),
      (const Size(390, 844), 3.0),
      (const Size(844, 390), 1.0)
    ]) {
      testWidgets(
          'Call screens fit: $lang ${size.width}x${size.height} x$scale',
          (tester) async {
        screen(tester, size);
        tester.platformDispatcher.textScaleFactorTestValue = scale;
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        prefs.lang = lang;
        final p = FakePhone();
        await tester.pumpWidget(ZenApp(phone: p));
        final c = FakeCall('a', sip.Direction.incoming, '2003');
        p.event(c, started);
        await tester.pump();
        expect(tester.takeException(), isNull, reason: 'incoming');
        if (size.height > 600) {
          expect(tester.getBottomLeft(find.text(t('Answer'))).dy,
              lessThan(size.height));
        }
        p.event(c, confirmed);
        await tester.pump();
        expect(tester.takeException(), isNull, reason: 'in call');
        if (size.height > 600) {
          expect(tester.getBottomLeft(find.text(t('End call'))).dy,
              lessThan(size.height));
        }
        await tester.ensureVisible(find.byTooltip(t('Keypad')).last);
        await tester.tap(find.byTooltip(t('Keypad')).last);
        await tester.pump();
        expect(tester.takeException(), isNull, reason: 'tones');
        await tester.ensureVisible(find.text(t('Hide keypad')));
        await tester.tap(find.text(t('Hide keypad')));
        await tester.pump();
        await tester.ensureVisible(find.byTooltip(t('Transfer')));
        await tester.tap(find.byTooltip(t('Transfer')));
        await tester.pump();
        expect(tester.takeException(), isNull, reason: 'transfer');
        p.event(c, ended);
        await tester.pump(const Duration(seconds: 3));
      });
    }
  }
}
