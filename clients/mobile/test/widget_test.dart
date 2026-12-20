import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:zenconnect/main.dart';
import 'package:zenconnect/phone.dart';

void main() {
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
  testWidgets('Setup, validation, password recovery', (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(390, 900);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final p = Phone()..loading = false;
    await tester.pumpWidget(ZenApp(phone: p));
    expect(find.text("Scan QR code"), findsOneWidget);
    await tester.tap(find.text('Enter setup code'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Link phone'));
    await tester.pumpAndSettle();
    expect(find.textContaining('12 characters'), findsOneWidget);
    await tester.tap(find.text('Back to QR setup'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sign in with password'));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.text('Forgot password?'));
    await tester.tap(find.text('Forgot password?'));
    await tester.pumpAndSettle();
    expect(find.text('Request reset link'), findsOneWidget);
  });
  testWidgets('Dial pad, personal history and company directory',
      (tester) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(360, 720);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final p = Phone()
      ..loading = false
      ..tid = 'demo'
      ..name = 'Example Long User Display Name'
      ..company = 'Company'
      ..extension = '1234'
      ..line = 'Ready'
      ..ready = true;
    await tester.pumpWidget(ZenApp(phone: p));
    await tester.tap(find.text('5'));
    await tester.pump();
    expect(find.text('5'), findsNWidgets(2));
    await tester.tap(find.byTooltip('Delete digit'));
    await tester.pump();
    expect(find.text('Enter a number'), findsOneWidget);
    await tester.tap(find.text('Account'));
    await tester.pumpAndSettle();
    expect(find.text('Sign out'), findsOneWidget);
  });
}
