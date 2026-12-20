import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zenconnect/desk.dart';
import 'package:zenconnect/main.dart';
import 'package:zenconnect/phone.dart';
import 'package:zenconnect/prefs.dart';
import 'package:zenconnect/setup.dart';
import 'package:zenconnect/strings.dart';

import 'fakes.dart';

void main() {
  setUp(resetPrefs);

  test('Accept typed and scanned setup codes only on our HTTPS origin', () {
    const code = 'ABCD2345EFGH';
    expect(parseSetup('https://zcc.zentryc.com/app/setup#c=$code'), code);
    expect(parseSetup('abcd-2345 efgh', qr: false), code);
    for (final bad in [
      'http://zcc.zentryc.com/app/setup#c=$code',
      'https://zcc.zentryc.com.evil.org/app/setup#c=$code',
      'https://zcc.zentryc.com/app/setup?c=$code',
      'https://zcc.zentryc.com/app/setup#c=invalid',
      'https://zcc.zentryc.com:8080/app/setup#c=$code'
    ]) {
      expect(parseSetup(bad), isNull);
    }
  });

  test('The phone server must be ours and encrypted', () {
    expect(
        trustedPhoneServer(Uri.parse('wss://zcc.zentryc.com/sip/ws')), isTrue);
    expect(
        trustedPhoneServer(Uri.parse('ws://zcc.zentryc.com/sip/ws')), isFalse);
    expect(trustedPhoneServer(Uri.parse('wss://evil.example/sip/ws')), isFalse);
  });

  test('The set-up code is grouped as it is typed or pasted', () {
    TextEditingValue type(String s) => CodeFormatter()
        .formatEditUpdate(TextEditingValue.empty, TextEditingValue(text: s));
    expect(type('abcd2').text, 'ABCD-2');
    expect(type(' abcd 2345-efgh99').text, 'ABCD-2345-EFGH');
  });

  test('Recents joins repeated missed calls and explains each result', () {
    Json call(String status, String at,
            {String direction = 'incoming', int talk = 0, String ext = '2'}) =>
        {
          'status': status,
          'direction': direction,
          'started_at': at,
          'talk_seconds': talk,
          'party': {'extension': ext, 'name': 'Person $ext'}
        };
    final all = [
      call('missed', '2026-12-20T12:05:00'),
      call('missed', '2026-12-20T12:01:00'),
      call('answered', '2026-12-20T11:00:00', talk: 240),
      call('no_answer', '2026-12-20T10:00:00', direction: 'outgoing'),
      call('missed', '2026-12-20T09:00:00', ext: '3'),
      {'status': 'missed', 'direction': 'incoming', 'started_at': 'bad'}
    ];
    expect(groupCalls(all).map((g) => g.detail), [
      'Missed · 2 calls',
      'Incoming · 4 min',
      'Outgoing · no answer',
      'Missed call'
    ]);
    expect(groupCalls(all, missed: true).map((g) => g.count), [2, 1]);
  });

  test('Days read as people say them', () {
    final now = DateTime(2026, 12, 20, 9);
    expect(dayName(DateTime(2026, 12, 20, 1), now), 'Today');
    expect(dayName(DateTime(2026, 12, 19, 23), now), 'Yesterday');
    expect(dayName(DateTime(2026, 12, 16), now), 'Wednesday');
    expect(dayName(DateTime(2026, 12, 1), now), '1 December');
    expect(dayName(DateTime(2025, 12, 1), now), '1 December 2025');
  });

  testWidgets('Set-up, validation and password recovery', (tester) async {
    screen(tester, const Size(390, 844));
    final p = Phone()..loading = false;
    await tester.pumpWidget(ZenApp(phone: p));
    expect(find.text('Scan set-up code'), findsOneWidget);
    await tester.tap(find.text('Type the code instead'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Link this phone'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Enter the 12 characters'), findsOneWidget);
    await tester.tap(find.byTooltip('Back'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in with password'));
    await tester.pumpAndSettle();
    expect(find.text('Company code'), findsNothing);
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    expect(find.text('Enter your sign-in details.'), findsOneWidget);
    await tester.enterText(
        find.byKey(const ValueKey('Work email or extension')), '2000');
    await tester.enterText(find.byKey(const ValueKey('Password')), 'x');
    await tester.tap(find.text('Sign in'));
    await tester.pumpAndSettle();
    expect(find.text('Company code'), findsOneWidget);
    await tester.ensureVisible(find.text('Forgot password?'));
    await tester.tap(find.text('Forgot password?'));
    await tester.pumpAndSettle();
    expect(find.text('Send reset link'), findsOneWidget);
  });

  testWidgets('Keypad names the person, and deletes digits', (tester) async {
    screen(tester, const Size(360, 720));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    expect(find.text('Enter a number'), findsOneWidget);
    for (final k in ['2', '0', '0', '2']) {
      await tester.tap(find.bySemanticsLabel(k).last);
      await tester.pump();
    }
    expect(find.text('2002'), findsOneWidget);
    expect(find.text('Bilal Khan'), findsOneWidget);
    await tester.tap(find.text('Call'));
    await tester.pump();
    expect(p.dialled, ['2002']);
    await tester.tap(find.byTooltip('Delete digit'));
    await tester.pump();
    expect(find.text('200'), findsOneWidget);
    await tester.longPress(find.byTooltip('Delete digit'));
    await tester.pump();
    expect(find.text('Enter a number'), findsOneWidget);
  });

  testWidgets('A call message leaves with its page', (tester) async {
    final phone = FakePhone()..issue = 'The line is busy.';
    await tester.pumpWidget(ZenApp(phone: phone));
    await tester.pumpAndSettle();
    expect(find.text('The line is busy.'), findsOneWidget);
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    expect(find.text('The line is busy.'), findsNothing);
  });

  testWidgets('Recents: the whole row calls back and the badge clears',
      (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone()..missedNew = 2;
    await tester.pumpWidget(ZenApp(phone: p));
    expect(find.text('2'), findsWidgets);
    await tester.tap(find.text('Recents'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Amina Yusuf'));
    await tester.pump();
    expect(p.dialled, ['2001']);
    await tester.tap(find.text('Missed'));
    await tester.pumpAndSettle();
    expect(find.text('Amina Yusuf'), findsNothing);
    expect(find.text('Bilal Khan'), findsOneWidget);
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    expect(p.seen, 1);
  });

  testWidgets('Team: search, status, favourites', (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    await tester.tap(find.text('Team'));
    await tester.pumpAndSettle();
    expect(find.text('2002 · On a call'), findsOneWidget);
    expect(find.text('Favourites'), findsNothing);
    await tester.tap(find.text('Bilal Khan'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Add to favourites'));
    await tester.pumpAndSettle();
    expect(p.isFavorite('2002'), isTrue);
    await tester.tapAt(const Offset(200, 60));
    await tester.pumpAndSettle();
    expect(find.text('Favourites'), findsOneWidget);
    await tester.enterText(find.byType(TextField), 'zzz');
    await tester.pumpAndSettle();
    expect(find.text('No matching colleagues'), findsOneWidget);
  });

  testWidgets('Sign out asks first', (tester) async {
    screen(tester, const Size(390, 844));
    final p = FakePhone();
    await tester.pumpWidget(ZenApp(phone: p));
    await tester.tap(find.text('Me'));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(find.text('Sign out'), 200,
        scrollable: find.byType(Scrollable).last);
    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(p.signedOut, 0);
    await tester.tap(find.text('Sign out'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign out').last);
    await tester.pumpAndSettle();
    expect(p.signedOut, 1);
  });

  testWidgets('Arabic turns the app right to left', (tester) async {
    screen(tester, const Size(390, 844));
    prefs.lang = 'ar';
    await tester.pumpWidget(ZenApp(phone: FakePhone()));
    await tester.tap(find.text('الأخيرة').last);
    await tester.pumpAndSettle();
    expect(find.text('كل المكالمات'), findsOneWidget);
    expect(Directionality.of(tester.element(find.text('كل المكالمات'))),
        TextDirection.rtl);
    expect(tester.takeException(), isNull);
  });

  test('Every Arabic text keeps its placeholders', () {
    final slot = RegExp(r'\{\d\}');
    arabic.forEach((en, ar) {
      expect(slot.allMatches(ar).map((m) => m[0]).toSet(),
          slot.allMatches(en).map((m) => m[0]).toSet(),
          reason: en);
    });
  });

  for (final lang in ['en', 'ar']) {
    for (final (size, scale) in [
      (const Size(320, 568), 1.0),
      (const Size(390, 844), 1.0),
      (const Size(390, 844), 2.0),
      (const Size(844, 390), 1.0)
    ]) {
      testWidgets('No overflow: $lang ${size.width}x${size.height} x$scale',
          (tester) async {
        screen(tester, size);
        tester.platformDispatcher.textScaleFactorTestValue = scale;
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        prefs.lang = lang;
        final p = FakePhone();
        await tester.pumpWidget(ZenApp(phone: p));
        for (var i = 3; i >= 0; i--) {
          await tester.tap(find.byType(NavigationDestination).at(i));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull, reason: 'tab $i');
        }
        await tester.pumpWidget(const SizedBox());
        final q = Phone()..loading = false;
        await tester.pumpWidget(ZenApp(phone: q));
        for (final label in [
          'Type the code instead',
          'Sign in with password'
        ]) {
          expect(tester.takeException(), isNull, reason: 'welcome');
          await tester.ensureVisible(find.text(t(label)));
          await tester.tap(find.text(t(label)));
          await tester.pumpAndSettle();
          expect(tester.takeException(), isNull, reason: label);
          await tester.ensureVisible(find.byTooltip(t('Back')));
          await tester.tap(find.byTooltip(t('Back')));
          await tester.pumpAndSettle();
        }
      });
    }
  }
}
