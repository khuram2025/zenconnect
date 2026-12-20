import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

import 'models.dart';

/// An error answer from the console API (application/problem+json), or a network failure (status 0).
class ApiError implements Exception {
  const ApiError(this.status, this.code, this.title, [this.detail]);
  final int status;
  final String code;
  final String title;
  final String? detail;

  /// What to show the person.
  String get message => detail ?? title;

  /// The token no longer works (expired, signed out from the console, password changed elsewhere).
  bool get signedOut => status == 401 && code == 'unauthenticated';
  @override
  String toString() => 'ApiError($status $code: $message)';
}

/// What the phone tells the server about itself when it signs in.
class DeviceInfo {
  const DeviceInfo({required this.name, required this.platform, this.appVersion, this.osVersion});
  final String name;

  /// android or ios
  final String platform;
  final String? appVersion;
  final String? osVersion;
  Map<String, dynamic> toJson() => {'device_name': name, 'platform': platform, 'app_version': ?appVersion, 'os_version': ?osVersion};
}

/// The console API (web-admin, /api/v1). Native apps send a bearer token; web-admin's CSRF guard also wants
/// X-Requested-With on every request that changes something.
class Api {
  Api(this.server, {this.token, http.Client? client, this.timeout = const Duration(seconds: 15)}) : _http = client ?? http.Client();

  final Uri server;
  String? token;
  final http.Client _http;
  final Duration timeout;

  Uri url(String path, [Map<String, String>? query]) =>
      server.replace(path: '/api/v1${path.startsWith('/') ? path : '/$path'}', queryParameters: (query == null || query.isEmpty) ? null : query);

  Future<dynamic> get(String path, [Map<String, String>? query]) => _send('GET', path, query: query);
  Future<dynamic> post(String path, [Object? body]) => _send('POST', path, body: body ?? const {});
  Future<dynamic> put(String path, [Object? body]) => _send('PUT', path, body: body ?? const {});
  Future<dynamic> patch(String path, [Object? body]) => _send('PATCH', path, body: body ?? const {});
  Future<dynamic> delete(String path) => _send('DELETE', path);

  Future<dynamic> _send(String method, String path, {Object? body, Map<String, String>? query}) async {
    final req = http.Request(method, url(path, query))
      ..headers['Accept'] = 'application/json'
      ..headers['X-Requested-With'] = 'zenconnect';
    if (token != null) req.headers['Authorization'] = 'Bearer $token';
    if (body != null) {
      req.headers['Content-Type'] = 'application/json';
      req.body = jsonEncode(body);
    }
    http.Response res;
    try {
      res = await http.Response.fromStream(await _http.send(req).timeout(timeout));
    } on TimeoutException {
      throw const ApiError(0, 'timeout', 'The server did not answer', 'Check that the phone is on the company network or VPN.');
    } on SocketException catch (e) {
      throw ApiError(0, 'unreachable', "Can't reach the server", e.osError?.message ?? e.message);
    } on HandshakeException {
      throw const ApiError(0, 'tls', 'Secure connection failed', "The server's certificate is not the one this phone was set up with.");
    } on http.ClientException catch (e) {
      throw ApiError(0, 'unreachable', "Can't reach the server", e.message);
    }
    if (res.statusCode == 204 || res.body.isEmpty) return null;
    dynamic json;
    try {
      json = jsonDecode(utf8.decode(res.bodyBytes));
    } on FormatException {
      json = null;
    }
    if (res.statusCode >= 400) {
      final j = json is Map ? json : const {};
      throw ApiError(
        res.statusCode,
        (j['code'] as String?) ?? 'http_${res.statusCode}',
        (j['title'] as String?) ?? 'The server answered ${res.statusCode}',
        j['detail'] as String?,
      );
    }
    return json;
  }

  // ---- sign-in ------------------------------------------------------------------------------------------------

  /// Redeems a set-up code (QR or typed). Answer: token, device_id and who the person is.
  Future<Map<String, dynamic>> redeemSetupCode(String code, DeviceInfo device, {required bool scanned}) async =>
      (await post('/auth/mobile-setup', {'code': code, 'via': scanned ? 'qr' : 'code', ...device.toJson()}) as Map).cast<String, dynamic>();

  /// Signs in with extension (or e-mail) and password; [code] is the second step for people who have one.
  Future<Map<String, dynamic>> signIn({
    String? extension,
    String? email,
    String? company,
    required String password,
    String? code,
    required DeviceInfo device,
  }) async => (await post('/auth/token', {
    'extension': ?extension,
    'email': ?email,
    if (company != null && company.isNotEmpty) 'tenant': company,
    'password': password,
    if (code != null && code.isNotEmpty) 'code': code,
    'client': 'mobile',
    ...device.toJson(),
  }) as Map).cast<String, dynamic>();

  Future<void> signOut() async {
    try {
      await post('/auth/token/revoke');
    } on ApiError {
      // Signed out already, or the server is out of reach: the phone forgets the token either way.
    }
  }

  // ---- phone -------------------------------------------------------------------------------------------------

  Future<SipCredentials> sipCredentials(String tid) async =>
      SipCredentials.fromJson((await get('/tenants/$tid/agent/sip') as Map).cast<String, dynamic>(), server);

  Future<List<CallRecord>> recentCalls(String tid, {String type = 'all', int limit = 50}) async {
    final j = (await get('/tenants/$tid/me/calls', {'type': type, 'limit': '$limit'}) as Map).cast<String, dynamic>();
    return ((j['items'] as List?) ?? const []).cast<Map>().map((m) => CallRecord.fromJson(m.cast<String, dynamic>())).toList();
  }

  Future<void> markCallsSeen(String tid) => post('/tenants/$tid/me/calls/seen');

  Future<List<Colleague>> directory(String tid) async {
    final j = (await get('/tenants/$tid/directory', {'limit': '500'}) as Map).cast<String, dynamic>();
    return ((j['items'] as List?) ?? const []).cast<Map>().map((m) => Colleague.fromDirectory(m.cast<String, dynamic>())).toList();
  }

  /// Presence by user id from the collab service: (availability, activity, label).
  Future<Map<String, (Availability, String?, String?)>> presence(String tid) async {
    final j = (await get('/svc/collab/tenants/$tid/presence') as Map).cast<String, dynamic>();
    final out = <String, (Availability, String?, String?)>{};
    for (final p in ((j['items'] as List?) ?? const []).cast<Map>()) {
      final id = p['user_id'] as String?;
      if (id == null) continue;
      final label = (p['message'] as String?)?.isNotEmpty == true ? p['message'] as String : p['label'] as String?;
      out[id] = (availabilityOf(p['availability'] as String?), p['activity'] as String?, label);
    }
    return out;
  }

  Future<AgentProfile> agentProfile(String tid) async => AgentProfile.fromJson((await get('/tenants/$tid/agent/profile') as Map).cast<String, dynamic>());

  /// available, away (with a reason) or logged_out.
  Future<void> setAgentState(String tid, String state, {String? reason}) => put('/tenants/$tid/agent/state', {'state': state, 'reason': ?reason});

  /// The name the console shows for this phone.
  Future<void> renameDevice(String name) => patch('/me/mobile-device', {'device_name': name});

  /// Saves the call-quality test on this phone's row in the console.
  Future<void> reportQualityTest(Map<String, dynamic> result) => post('/me/mobile-device/test', result);

  void close() => _http.close();
}
