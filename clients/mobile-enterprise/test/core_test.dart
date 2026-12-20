import 'package:flutter_test/flutter_test.dart';
import 'package:zenconnect_mobile/core/models.dart';
import 'package:zenconnect_mobile/core/quality.dart';
import 'package:zenconnect_mobile/core/setup_link.dart';
import 'package:zenconnect_mobile/core/trust.dart';
import 'package:zenconnect_mobile/phone/phone_engine.dart';
import 'package:zenconnect_mobile/phone/sip_engine.dart';
import 'package:zenconnect_mobile/phone/system_calls.dart';

import 'support.dart';

void main() {
  group('set-up link', () {
    test('reads the QR code the console draws', () {
      final l = SetupLink.parse('https://192.168.8.81:9443/app/setup#c=ABCD23456789&fp=$testCaSha256')!;
      expect(l.server.toString(), 'https://192.168.8.81:9443');
      expect(l.code, 'ABCD23456789');
      expect(l.fingerprint, testCaSha256);
    });

    test('accepts a fingerprint with colons and capitals, and no fingerprint at all', () {
      final colons = displayFingerprint(testCaSha256);
      expect(SetupLink.parse('https://pbx.example.com/app/setup#c=abcd-2345-6789&fp=$colons')!.fingerprint, testCaSha256);
      final l = SetupLink.parse('https://pbx.example.com/app/setup#c=ABCD23456789')!;
      expect(l.fingerprint, isNull);
      expect(l.server.toString(), 'https://pbx.example.com');
    });

    test('refuses anything else', () {
      for (final s in [
        'http://192.168.8.81/app/setup#c=ABCD23456789', // not https
        'https://192.168.8.81/m/ABCD23456789', // meetings link
        'https://192.168.8.81/app/setup#c=ABCD2345678', // 11 characters
        'https://192.168.8.81/app/setup#c=ABCD2345678O', // O is not in the alphabet
        'https://192.168.8.81/app/setup#c=ABCD23456789&fp=1234', // short fingerprint
        'WIFI:S:office;T:WPA;P:secret;;',
        '',
      ]) {
        expect(SetupLink.parse(s), isNull, reason: s);
      }
    });

    test('codes are normalised and grouped like the console prints them', () {
      expect(normaliseCode(' abcd-2345 6789 '), 'ABCD23456789');
      expect(normaliseCode('ABCD-2345-678I'), isNull);
      expect(formatCode('abcd23456789'), 'ABCD-2345-6789');
    });

    test('server addresses typed by hand', () {
      expect(parseServerInput('192.168.8.81:9443').toString(), 'https://192.168.8.81:9443');
      expect(parseServerInput('https://pbx.example.com/login').toString(), 'https://pbx.example.com');
      expect(parseServerInput('http://pbx.example.com'), isNull);
      expect(parseServerInput('  '), isNull);
    });
  });

  group('certificate check', () {
    test('fingerprint of the CA matches the QR code, and nothing else does', () {
      expect(caFingerprint(testCaPem), testCaSha256);
      expect(fingerprintMatches(testCaPem, testCaSha256.toUpperCase()), isTrue);
      expect(fingerprintMatches(testCaPem, displayFingerprint(testCaSha256)), isTrue);
      expect(fingerprintMatches(testCaPem, 'ab' * 32), isFalse);
      expect(caFingerprint('not a certificate'), isNull);
    });
  });

  group('call quality', () {
    test('a clean office network scores excellent, a lossy one poor', () {
      final good = estimateMos(rttMs: 48, jitterMs: 3, lossPct: 0, codec: 'opus');
      expect(good, greaterThan(4.2));
      expect(scoreWords(good), 'Excellent');
      final bad = estimateMos(rttMs: 450, jitterMs: 60, lossPct: 8, codec: 'PCMA');
      expect(bad, lessThan(3.1));
      expect(scoreWords(bad), 'Poor');
      expect(qualityHints(const QualitySample(rttMs: 450, jitterMs: 60, lossPct: 8)), hasLength(3));
    });

    test('the meter averages delay and jitter and keeps the running loss', () {
      final m = QualityMeter()
        ..add(const QualitySample(rttMs: 40, jitterMs: 2, lossPct: 0, codec: 'opus'))
        ..add(const QualitySample(rttMs: 60, jitterMs: 4, lossPct: 0.5));
      expect(m.sample.rttMs, 50);
      expect(m.sample.jitterMs, 3);
      expect(m.sample.lossPct, 0.5);
      expect(m.sample.codec, 'opus');
    });
  });

  group('models', () {
    test('account survives the secure store round trip', () {
      final a = demoAccount();
      final b = Account.fromJson(a.toJson());
      expect(b.toJson(), a.toJson());
      expect(b.extension, '1024');
      expect(b.tenantName, 'Northwind Trading');
      expect(b.demo, isTrue);
      expect(b.isAgent, isTrue);
    });

    test('SIP details default to the WebSocket behind the console', () {
      final c = SipCredentials.fromJson({'extension': '1024', 'sip_domain': 'nw', 'ha1': 'x', 'display_name': null, 'wss_url': null}, server);
      expect(c.wssUrl.toString(), 'wss://192.168.8.81:9443/sip/ws');
      expect(c.displayName, '1024');
    });

    test('call history rows', () {
      final r = CallRecord.fromJson(demoCalls().first);
      expect(r.missed, isTrue);
      expect(r.title, 'Ahmed Al-Harbi');
      expect(r.via, 'Support queue');
      expect(r.internal, isFalse);
    });
  });

  group('phone', () {
    test('SIP answers become words', () {
      expect(endReasonFor(486, null), 'Busy');
      expect(endReasonFor(480, null), 'No answer');
      expect(endReasonFor(404, null), 'Number not found');
      expect(endReasonFor(null, 'Terminated'), '');
    });

    test('queue calls show the queue apart from the caller', () {
      expect(splitQueueName('Support: Omar Khalid'), ('Omar Khalid', 'Support'));
      expect(splitQueueName('Omar Khalid'), ('Omar Khalid', null));
      expect(splitQueueName(null), (null, null));
    });

    test('CallKit ids are version 4 UUIDs', () {
      expect(RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$').hasMatch(uuidV4()), isTrue);
    });

    test('fake engine: dial, hold, transfer', () async {
      final e = FakePhoneEngine(answerAfter: Duration.zero);
      await expectLater(e.dial('1031'), throwsA(isA<PhoneException>()));
      await e.start(SipCredentials.fromJson({'extension': '1024', 'sip_domain': 'nw', 'ha1': 'x', 'wss_url': null}, server));
      final a = await e.dial('9196');
      expect(a.phase, CallPhase.active);
      await e.setHold(a.id, true);
      expect(e.current!.phase, CallPhase.held);
      final ended = <PhoneCall>[];
      e.ended.listen(ended.add);
      await e.transfer(a.id, '1031');
      await Future<void>.delayed(Duration.zero);
      expect(e.calls, isEmpty);
      expect(ended.single.endReason, 'Transferred');
    });
  });
}
