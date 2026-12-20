/// What a set-up QR code from the console holds (migration 125):
///   `https://SERVER/app/setup#c=CODE&fp=FINGERPRINT` (12-character code, SHA-256 of the install's CA in hex)
/// The code and fingerprint sit in the fragment, so a phone camera that opens the link in a browser never sends them
/// to the server. The same code can be typed from a printed sheet as XXXX-XXXX-XXXX.
library;

const setupCodeAlphabet = '23456789ABCDEFGHJKMNPQRSTVWXYZ';

class SetupLink {
  const SetupLink({required this.server, required this.code, this.fingerprint});

  /// Console address, e.g. https://192.168.8.81:9443 (no trailing slash).
  final Uri server;

  /// Normalised code: 12 characters, upper case, no dashes.
  final String code;

  /// SHA-256 of the install's CA certificate (lower-case hex), or null when the server uses a public certificate.
  final String? fingerprint;

  /// Reads a scanned QR code. Returns null for anything that is not a ZenConnect set-up link.
  static SetupLink? parse(String raw) {
    final text = raw.trim();
    final uri = Uri.tryParse(text);
    if (uri == null || uri.scheme != 'https' || uri.host.isEmpty) return null;
    if (uri.path.replaceAll(RegExp(r'/+$'), '') != '/app/setup') return null;
    final params = Uri.splitQueryString(uri.fragment);
    final code = normaliseCode(params['c'] ?? '');
    if (code == null) return null;
    final fp = params['fp'];
    String? fingerprint;
    if (fp != null && fp.isNotEmpty) {
      fingerprint = normaliseFingerprint(fp);
      if (fingerprint == null) return null;
    }
    return SetupLink(server: serverOf(uri), code: code, fingerprint: fingerprint);
  }

  /// The console address from any URL on it: scheme, host and port only.
  static Uri serverOf(Uri uri) => Uri(scheme: uri.scheme, host: uri.host, port: uri.hasPort ? uri.port : null);
}

/// Upper case, spaces and dashes dropped, exactly 12 characters from the server's alphabet; null otherwise.
/// Letters that look alike (0/O, 1/I/L, U) are not in the alphabet; a typed O or I is read as 0 or 1 and refused.
String? normaliseCode(String input) {
  final s = input.toUpperCase().replaceAll(RegExp(r'[\s-]'), '');
  if (s.length != 12) return null;
  for (final ch in s.split('')) {
    if (!setupCodeAlphabet.contains(ch)) return null;
  }
  return s;
}

/// XXXX-XXXX-XXXX, as the console and printed sheets show it.
String formatCode(String code) {
  final s = normaliseCode(code) ?? code.toUpperCase();
  final parts = <String>[];
  for (var i = 0; i < s.length; i += 4) {
    parts.add(s.substring(i, i + 4 > s.length ? s.length : i + 4));
  }
  return parts.join('-');
}

/// Accepts "ab:cd:..." or plain hex in any case; returns 64 lower-case hex characters or null.
String? normaliseFingerprint(String input) {
  final s = input.toLowerCase().replaceAll(RegExp(r'[\s:]'), '');
  return RegExp(r'^[0-9a-f]{64}$').hasMatch(s) ? s : null;
}

/// AB:CD:EF... in groups, for people comparing it with the console by eye.
String displayFingerprint(String hex) {
  final s = hex.toUpperCase();
  final pairs = <String>[];
  for (var i = 0; i + 1 < s.length; i += 2) {
    pairs.add(s.substring(i, i + 2));
  }
  return pairs.join(':');
}

/// What a person types as the server on the manual sign-in screen: "192.168.8.81:9443" or a full URL.
Uri? parseServerInput(String input) {
  var s = input.trim();
  if (s.isEmpty) return null;
  if (!s.contains('://')) s = 'https://$s';
  final uri = Uri.tryParse(s);
  if (uri == null || uri.host.isEmpty || uri.scheme != 'https') return null;
  return SetupLink.serverOf(uri);
}
