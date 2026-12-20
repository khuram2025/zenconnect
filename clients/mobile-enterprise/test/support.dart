import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:zenconnect_mobile/core/api.dart';
import 'package:zenconnect_mobile/core/models.dart';
import 'package:zenconnect_mobile/core/permits.dart';
import 'package:zenconnect_mobile/core/store.dart';
import 'package:zenconnect_mobile/phone/phone_engine.dart';
import 'package:zenconnect_mobile/state/app_state.dart';

/// A throwaway self-signed CA made for these tests (no private key kept anywhere).
const testCaPem = '''
-----BEGIN CERTIFICATE-----
MIIBjjCCATWgAwIBAgIUQT6JeoeP9RBB5hZXyKEAFlqVDYEwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSWmVuQ29ubmVjdCB0ZXN0IENBMB4XDTI2MTIxNzA2NDUwOFoX
DTM2MTIxNDA2NDUwOFowHTEbMBkGA1UEAwwSWmVuQ29ubmVjdCB0ZXN0IENBMFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEjUWR9/D2+mjKzKfg7rOIUpasB2+xwKJA
hPmggiRIilchxL0G3Z0PEISq/RkuRDm1+sQ5xbQX8dP1MWS7wzm30KNTMFEwHQYD
VR0OBBYEFO7T6ujAOAJgp6w34+5D0Fb59UTFMB8GA1UdIwQYMBaAFO7T6ujAOAJg
p6w34+5D0Fb59UTFMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIg
B8zfF1yjVkUdJvnenENCY8JK6Bu881gE5IDrFho4uYsCICDLzCFfH+s138Im/LMI
roEJN3M/8evBvSsZ71TkRo86
-----END CERTIFICATE-----
''';
const testCaSha256 = 'bc06c203675ce5c70caa4f43e686d04ff974fe96775098c5d57ecc8aca345240';

final server = Uri.parse('https://192.168.8.81:9443');
const tid = '11111111-2222-3333-4444-555555555555';
const uid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/// Northwind demo data, as on the design canvas.
const demoPeople = [
  ('1024', 'Sara Ahmed', 'u-sara', 'available', null, null),
  ('1031', 'Omar Khalid', 'u-omar', 'available', null, null),
  ('1027', 'Layla Hassan', 'u-layla', 'busy', 'on_call', 'On a call'),
  ('1018', 'Fatima Noor', 'u-fatima', 'away', null, 'Lunch · back 13:30'),
  ('1040', 'Yusuf Rahman', 'u-yusuf', 'available', null, null),
  ('1012', 'Hana Saleh', 'u-hana', 'busy', null, 'In a meeting'),
  ('1009', 'Karim Aziz', 'u-karim', 'offline', null, null),
];

final demoNow = DateTime(2026, 12, 17, 12, 5);

List<Map<String, dynamic>> demoCalls() {
  Map<String, dynamic> c(int id, int dayAgo, int h, int m, String dir, String status, String number, String? name, {String? ext, int talk = 0, String? via}) =>
      {
        'id': '$id',
        'started_at': DateTime(2026, 12, 17 - dayAgo, h, m).toUtc().toIso8601String(),
        'direction': dir,
        'status': status,
        'scope': ext != null ? 'internal' : 'external',
        'talk_seconds': talk,
        'via': via,
        'party': {'number': number, 'name': name, 'extension': ext},
      };
  return [
    c(9, 0, 11, 42, 'incoming', 'missed', '+966551234567', 'Ahmed Al-Harbi', via: 'Support queue'),
    c(8, 0, 11, 20, 'incoming', 'answered', '+966502231190', 'Layla Hassan', talk: 365, via: 'Billing queue'),
    c(7, 0, 10, 54, 'outgoing', 'answered', '1031', 'Omar Khalid', ext: '1031', talk: 138),
    c(6, 0, 10, 31, 'incoming', 'missed', '+966508821904', null),
    c(5, 0, 9, 15, 'outgoing', 'answered', '+966112345678', 'Northwind Logistics', talk: 760),
    c(4, 1, 17, 48, 'incoming', 'answered', '1018', 'Fatima Noor', ext: '1018', talk: 95),
    c(3, 1, 15, 2, 'incoming', 'answered', '+966551234567', 'Ahmed Al-Harbi', talk: 252, via: 'Support queue'),
  ];
}

Map<String, dynamic> whoAmI({String token = 'tok-1', String? device = 'dev-1'}) => {
  'access_token': token,
  'token_type': 'Bearer',
  'expires_in': 2592000,
  'device_id': ?device,
  'user': {
    'id': uid,
    'tenant_id': tid,
    'email': 'sara@northwind.example',
    'display_name': 'Sara Ahmed',
    'roles': ['agent'],
    'extension': '1024',
  },
  'tenants': [
    {'id': tid, 'slug': 'northwind', 'name': 'Northwind Trading', 'sip_domain': 'northwind.zc.local', 'demo': true},
  ],
};

/// A console that answers like web-admin. Records every request; [routes] can override answers per "METHOD path".
class FakeConsole {
  FakeConsole({this.agentState = 'available'});
  final requests = <http.Request>[];
  final routes = <String, http.Response Function(http.Request)>{};
  String agentState;
  String? agentReason;
  bool signedOut = false;

  http.Response _json(Object body, [int status = 200]) => http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});
  http.Response problem(int status, String code, String title, [String? detail]) =>
      _json({'status': status, 'code': code, 'title': title, 'detail': ?detail}, status);

  late final client = MockClient((req) async {
    requests.add(req);
    final path = req.url.path.replaceFirst('/api/v1', '');
    final key = '${req.method} $path';
    final o = routes[key];
    if (o != null) return o(req);
    if (signedOut && req.headers['Authorization'] != null) return problem(401, 'unauthenticated', 'Sign in required');
    switch (key) {
      case 'POST /auth/mobile-setup':
        final b = jsonDecode(req.body) as Map;
        if (b['code'] != 'ABCD23456789') {
          return problem(401, 'setup_code_invalid', 'Code not accepted', 'This set-up code is wrong, used or out of date. Ask for a new one in the console.');
        }
        return _json(whoAmI());
      case 'POST /auth/token':
        final b = jsonDecode(req.body) as Map;
        if (b['password'] != 'right') return problem(401, 'invalid_credentials', 'Wrong extension or password');
        if (b['code'] == null) return problem(401, 'mfa_required', 'Code needed', 'Enter the 6-digit code from your authenticator app');
        return _json(whoAmI(token: 'tok-2', device: 'dev-2'));
      case 'POST /auth/token/revoke':
        return http.Response('', 204);
      case 'PATCH /me/mobile-device':
      case 'POST /me/mobile-device/test':
      case 'POST /tenants/$tid/me/calls/seen':
        return http.Response('', 204);
      case 'GET /tenants/$tid/agent/sip':
        return _json({
          'extension': '1024',
          'sip_domain': 'northwind.zc.local',
          'ha1': '0' * 32,
          'display_name': 'Sara Ahmed',
          'wss_url': 'wss://192.168.8.81:8080/ws',
        });
      case 'GET /tenants/$tid/me/calls':
        return _json({'extension': '1024', 'items': demoCalls(), 'next_cursor': null});
      case 'GET /tenants/$tid/directory':
        return _json({
          'items': [
            for (final p in demoPeople) {'extension': p.$1, 'name': p.$2, 'label': null, 'is_me': p.$1 == '1024', 'user_id': p.$3},
          ],
          'truncated': false,
        });
      case 'GET /svc/collab/tenants/$tid/presence':
        return _json({
          'items': [
            for (final p in demoPeople) {'user_id': p.$3, 'availability': p.$4, 'activity': p.$5, 'label': p.$6 ?? '', 'message': p.$6},
          ],
        });
      case 'GET /tenants/$tid/agent/profile':
        return _json({
          'eligible': true,
          'agent': {'state': agentState, 'reason': agentReason, 'answered_today': 18},
          'queues': [
            {'id': 'q1', 'name': 'support', 'display_name': 'Support'},
            {'id': 'q2', 'name': 'billing', 'display_name': 'Billing'},
          ],
        });
      case 'PUT /tenants/$tid/agent/state':
        final b = jsonDecode(req.body) as Map;
        agentState = b['state'] as String;
        agentReason = b['reason'] as String?;
        return _json({'ok': true, 'pending': false, 'state': agentState});
    }
    return problem(404, 'not_found', 'Not found $key');
  });

  Iterable<http.Request> named(String method, String path) => requests.where((r) => r.method == method && r.url.path == '/api/v1$path');
}

const phone = DeviceInfo(name: "Sara's Galaxy S24", platform: 'android', appVersion: '1.0.0', osVersion: 'Android 15');

/// A signed-in Northwind account (as after set-up).
Account demoAccount({bool demo = true}) => Account.fromSignIn(server, whoAmI(), caPem: testCaPem, deviceName: phone.name).withDemo(demo);

extension on Account {
  Account withDemo(bool d) => Account.fromJson({...toJson(), 'demo': d});
}

AppState makeState({FakeConsole? console, FakePhoneEngine? engine, Account? account, String? caPem = testCaPem, Permits? permits}) {
  final c = console ?? FakeConsole();
  return AppState(
    store: MemoryAccountStore(account),
    engine: engine ?? FakePhoneEngine(answerAfter: Duration.zero),
    device: phone,
    permits: permits ?? FakePermits(allowed: {Permit.microphone, Permit.notifications}),
    fetchCa: (_) async => caPem,
    apiFactory: apiWith(c.client),
    useTrust: (_) {},
  );
}

/// Loads Inter and the Material icons so screenshots show real text instead of boxes.
Future<void> loadAppFonts() async {
  TestWidgetsFlutterBinding.ensureInitialized();
  final manifest = jsonDecode(await rootBundle.loadString('FontManifest.json')) as List;
  for (final f in manifest.cast<Map>()) {
    final loader = FontLoader(f['family'] as String);
    for (final a in (f['fonts'] as List).cast<Map>()) {
      loader.addFont(rootBundle.load(a['asset'] as String));
    }
    await loader.load();
  }
}
