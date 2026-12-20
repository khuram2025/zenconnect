import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:zenconnect_mobile/core/api.dart';
import 'package:zenconnect_mobile/core/models.dart';
import 'package:zenconnect_mobile/core/quality.dart';
import 'package:zenconnect_mobile/core/store.dart';
import 'package:zenconnect_mobile/core/trust.dart';
import 'package:zenconnect_mobile/phone/phone_engine.dart';
import 'package:zenconnect_mobile/state/app_state.dart';

import 'support.dart';

Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

void main() {
  test('QR set-up: certificate checked, code used, phone registers, data loads', () async {
    final console = FakeConsole();
    final engine = FakePhoneEngine(answerAfter: Duration.zero);
    final s = makeState(console: console, engine: engine);
    await s.boot();
    expect(s.stage, Stage.welcome);

    final check = await s.checkServer(server, expected: testCaSha256);
    expect(check.matches, isTrue);
    await s.redeem(check, 'ABCD23456789', scanned: true);
    await settle();

    expect(s.account!.extension, '1024');
    expect(s.account!.deviceId, 'dev-1');
    expect(s.trustedBy, 'qr');
    expect(s.onboarding, isTrue);
    expect(engine.line, LineState.registered);
    expect(s.sip!.wssUrl.port, 8080);
    expect(s.recents, hasLength(7));
    expect(s.missedCount, 2);
    expect(s.colleagues.firstWhere((c) => c.extension == '1027').onCall, isTrue);
    expect(s.agent!.queues, ['Support', 'Billing']);

    final body = jsonDecode(console.named('POST', '/auth/mobile-setup').single.body) as Map;
    expect(body, {
      'code': 'ABCD23456789',
      'via': 'qr',
      'device_name': "Sara's Galaxy S24",
      'platform': 'android',
      'app_version': '1.0.0',
      'os_version': 'Android 15',
    });
    final call = console.named('GET', '/tenants/$tid/agent/sip').single;
    expect(call.headers['Authorization'], 'Bearer tok-1');
    expect(call.headers['X-Requested-With'], 'zenconnect');

    s.finishOnboarding();
    expect(s.stage, Stage.home);
    expect((await (s.store as MemoryAccountStore).load())!.token, 'tok-1');
  });

  test('a certificate that does not match the QR code stops set-up before the code is sent', () async {
    final console = FakeConsole();
    final s = makeState(console: console);
    await s.boot();
    final check = await s.checkServer(server, expected: 'ab' * 32);
    expect(check.matches, isFalse);
    await expectLater(s.redeem(check, 'ABCD23456789', scanned: true), throwsA(isA<TrustException>()));
    expect(console.named('POST', '/auth/mobile-setup'), isEmpty);
    expect(s.account, isNull);
  });

  test('a used or wrong code says so', () async {
    final s = makeState();
    await s.boot();
    final check = await s.checkServer(server, expected: testCaSha256);
    await expectLater(s.redeem(check, 'ZZZZ23456789', scanned: false), throwsA(isA<ApiError>().having((e) => e.code, 'code', 'setup_code_invalid')));
    expect(s.account, isNull);
  });

  test('password sign-in asks for the second step, then signs in as the phone app', () async {
    final console = FakeConsole();
    final s = makeState(console: console);
    await s.boot();
    final check = await s.checkServer(server);
    expect(check.matches, isNull);
    await expectLater(s.signIn(check, login: '1024', password: 'wrong'), throwsA(isA<ApiError>()));
    expect(await s.signIn(check, login: '1024', password: 'right'), SignInOutcome.needsCode);
    expect(await s.signIn(check, login: '1024', password: 'right', code: '123456', company: 'northwind'), SignInOutcome.signedIn);
    final body = jsonDecode(console.named('POST', '/auth/token').last.body) as Map;
    expect(body['client'], 'mobile');
    expect(body['extension'], '1024');
    expect(body['tenant'], 'northwind');
    expect(body['platform'], 'android');
    expect(s.trustedBy, 'confirmed');
    expect(s.account!.deviceId, 'dev-2');
  });

  test('signed out from the console: the phone forgets the account and says why', () async {
    final console = FakeConsole();
    final engine = FakePhoneEngine();
    final s = makeState(console: console, engine: engine, account: demoAccount());
    await s.boot();
    await settle();
    expect(s.stage, Stage.home);
    console.signedOut = true;
    await s.refresh();
    expect(s.stage, Stage.welcome);
    expect(s.account, isNull);
    expect(s.notice, contains('signed out'));
    expect(engine.line, LineState.offline);
    expect(await (s.store as MemoryAccountStore).load(), isNull);
  });

  test("\"This isn't me\" revokes the token at once", () async {
    final console = FakeConsole();
    final s = makeState(console: console);
    await s.boot();
    await s.redeem(await s.checkServer(server, expected: testCaSha256), 'ABCD23456789', scanned: true);
    await s.notMe();
    expect(console.named('POST', '/auth/token/revoke'), hasLength(1));
    expect(s.account, isNull);
  });

  test('rename, queue status, receive calls, quality result', () async {
    final console = FakeConsole();
    final engine = FakePhoneEngine();
    final s = makeState(console: console, engine: engine, account: demoAccount());
    await s.boot();
    await settle();

    await s.renamePhone("Sara's work phone");
    expect(jsonDecode(console.named('PATCH', '/me/mobile-device').single.body), {'device_name': "Sara's work phone"});
    expect(s.account!.deviceName, "Sara's work phone");

    await s.setAgentState('away', reason: 'lunch');
    expect(s.agent!.state, 'away');
    expect(s.agent!.reason, 'lunch');

    await s.setReceiveCalls(false);
    expect(engine.line, LineState.offline);
    await s.setReceiveCalls(true);
    expect(engine.line, LineState.registered);

    await s.saveQualityTest(const QualitySample(rttMs: 48, jitterMs: 3, lossPct: 0, codec: 'opus'), network: 'wifi');
    final sent = jsonDecode(console.named('POST', '/me/mobile-device/test').single.body) as Map;
    expect(sent['rtt_ms'], 48);
    expect(sent['score'], greaterThan(4.2));
    expect(s.lastTestMos, greaterThan(4.2));
  });

  test('a call that ends refreshes Recents', () async {
    final console = FakeConsole();
    final engine = FakePhoneEngine(answerAfter: Duration.zero);
    final s = makeState(console: console, engine: engine, account: demoAccount());
    await s.boot();
    await settle();
    final before = console.named('GET', '/tenants/$tid/me/calls').length;
    final c = engine.ring('+966551234567', name: 'Ahmed Al-Harbi', via: 'Support');
    await engine.answer(c.id);
    await engine.hangup(c.id);
    await Future<void>.delayed(const Duration(milliseconds: 2100));
    expect(console.named('GET', '/tenants/$tid/me/calls').length, before + 1);
    expect(s.recents.first.direction, CallDirection.incoming);
  });
}
