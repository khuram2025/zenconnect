import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';

import 'setup_link.dart';

/// Trust for the install's own certificate authority.
///
/// A ZenConnect appliance signs its HTTPS and secure SIP certificates with a CA it makes at install time. Phones do
/// not know that CA, so the app fetches it from /api/v1/mobile/ca.pem and keeps it only when its SHA-256 matches:
/// - the fingerprint in the set-up QR code (the console showed the person that QR code over a trusted session), or
/// - what the person confirmed on screen after comparing it with the console (manual sign-in).
/// From then on every HTTPS and WSS connection checks the server certificate against that CA (and the phone's
/// normal roots, so a server with a public certificate keeps working). The host name is checked as usual.
class ServerTrust {
  ServerTrust._();

  static String? _pem;

  /// The CA in use (PEM), or null when only the phone's own roots are trusted.
  static String? get pem => _pem;

  /// Trusts [pem] for every connection the app makes from now on (HttpClient, package:http, sip_ua's WebSocket).
  static void use(String? pem) {
    _pem = pem;
    HttpOverrides.global = pem == null ? null : _CaOverrides(pem);
  }

  /// Downloads the install's CA without checking the server (there is nothing to check against yet). Returns null
  /// when the server has no CA to hand out (404): it then has a certificate the phone trusts already.
  static Future<String?> fetchCa(Uri server, {Duration timeout = const Duration(seconds: 10)}) async {
    final client = HttpClient(context: SecurityContext(withTrustedRoots: false))
      ..connectionTimeout = timeout
      ..badCertificateCallback = (cert, host, port) => true;
    try {
      final req = await client.getUrl(server.replace(path: '/api/v1/mobile/ca.pem')).timeout(timeout);
      final res = await req.close().timeout(timeout);
      final body = await res.transform(utf8.decoder).join().timeout(timeout);
      if (res.statusCode == 404) return null;
      if (res.statusCode != 200) throw TrustException('The server answered ${res.statusCode} when asked for its certificate.');
      if (pemToDer(body) == null) throw const TrustException('The server sent something that is not a certificate.');
      return body;
    } on SocketException catch (e) {
      throw TrustException("Can't reach ${server.host}: ${e.osError?.message ?? e.message}. Check that the phone is on the company network.");
    } on HandshakeException {
      throw const TrustException('The secure connection to the server failed.');
    } finally {
      client.close(force: true);
    }
  }
}

class TrustException implements Exception {
  const TrustException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// DER bytes of the first certificate in a PEM text, or null.
List<int>? pemToDer(String pem) {
  final m = RegExp(r'-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----').firstMatch(pem);
  if (m == null) return null;
  try {
    final der = base64.decode(m.group(1)!.replaceAll(RegExp(r'\s'), ''));
    return der.isEmpty ? null : der;
  } on FormatException {
    return null;
  }
}

/// SHA-256 of the certificate (lower-case hex), as the console prints it.
String? caFingerprint(String pem) {
  final der = pemToDer(pem);
  return der == null ? null : sha256.convert(der).toString();
}

/// Whether [pem] is the CA a QR code (or the person) vouched for.
bool fingerprintMatches(String pem, String expected) {
  final want = normaliseFingerprint(expected);
  final got = caFingerprint(pem);
  return want != null && got != null && want == got;
}

class _CaOverrides extends HttpOverrides {
  _CaOverrides(this.pem);
  final String pem;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final ctx = SecurityContext(withTrustedRoots: true)..setTrustedCertificatesBytes(utf8.encode(pem));
    return super.createHttpClient(ctx);
  }
}
