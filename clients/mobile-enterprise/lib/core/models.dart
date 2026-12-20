/// Data the app keeps and shows. Field names follow the web-admin API (snake_case in JSON).
library;

/// The signed-in person on this phone. Saved in the phone's secure storage (Keychain / Android Keystore).
class Account {
  const Account({
    required this.server,
    required this.token,
    required this.userId,
    required this.displayName,
    required this.tenantId,
    required this.tenantName,
    this.email,
    this.extension,
    this.roles = const [],
    this.deviceId,
    this.deviceName,
    this.caPem,
    this.demo = false,
    this.setUpBy = 'qr',
  });

  final Uri server;
  final String token;
  final String userId;
  final String displayName;
  final String? email;
  final String? extension;
  final List<String> roles;
  final String tenantId;
  final String tenantName;
  final bool demo;

  /// This phone in the console's "Mobile app" tab; the server signs it out from there.
  final String? deviceId;
  final String? deviceName;

  /// The install's CA the phone checked against the QR code (or the person confirmed). Null: public certificate.
  final String? caPem;
  final String setUpBy;

  bool get isAgent => roles.any((r) => r == 'agent' || r == 'supervisor');

  /// Builds an account from the answer of /auth/mobile-setup or /auth/token (token + whoAmI).
  static Account fromSignIn(Uri server, Map<String, dynamic> j, {String? caPem, String? deviceName, String setUpBy = 'qr'}) {
    final user = (j['user'] as Map?)?.cast<String, dynamic>() ?? const {};
    final tenants = (j['tenants'] as List?)?.cast<Map>() ?? const [];
    final tid = user['tenant_id'] as String?;
    final tenant = tenants.cast<Map<String, dynamic>?>().firstWhere(
      (t) => t?['id'] == tid,
      orElse: () => tenants.isEmpty ? null : tenants.first.cast<String, dynamic>(),
    );
    if (tid == null || tenant == null) throw const FormatException('The answer has no company');
    return Account(
      server: server,
      token: j['access_token'] as String,
      userId: user['id'] as String,
      displayName: (user['display_name'] as String?) ?? (user['email'] as String?) ?? 'You',
      email: user['email'] as String?,
      extension: user['extension'] as String?,
      roles: ((user['roles'] as List?) ?? const []).map((e) => '$e').toList(),
      tenantId: tid,
      tenantName: (tenant['name'] as String?) ?? '',
      demo: tenant['demo'] == true,
      deviceId: j['device_id'] as String?,
      deviceName: deviceName,
      caPem: caPem,
      setUpBy: setUpBy,
    );
  }

  Map<String, dynamic> toJson() => {
    'server': server.toString(),
    'token': token,
    'user_id': userId,
    'display_name': displayName,
    'email': email,
    'extension': extension,
    'roles': roles,
    'tenant_id': tenantId,
    'tenant_name': tenantName,
    'demo': demo,
    'device_id': deviceId,
    'device_name': deviceName,
    'ca_pem': caPem,
    'set_up_by': setUpBy,
  };

  static Account fromJson(Map<String, dynamic> j) => Account(
    server: Uri.parse(j['server'] as String),
    token: j['token'] as String,
    userId: j['user_id'] as String,
    displayName: j['display_name'] as String,
    email: j['email'] as String?,
    extension: j['extension'] as String?,
    roles: ((j['roles'] as List?) ?? const []).map((e) => '$e').toList(),
    tenantId: j['tenant_id'] as String,
    tenantName: (j['tenant_name'] as String?) ?? '',
    demo: j['demo'] == true,
    deviceId: j['device_id'] as String?,
    deviceName: j['device_name'] as String?,
    caPem: j['ca_pem'] as String?,
    setUpBy: (j['set_up_by'] as String?) ?? 'qr',
  );

  Account copyWith({String? extension, String? displayName}) => Account(
    server: server,
    token: token,
    userId: userId,
    displayName: displayName ?? this.displayName,
    email: email,
    extension: extension ?? this.extension,
    roles: roles,
    tenantId: tenantId,
    tenantName: tenantName,
    demo: demo,
    deviceId: deviceId,
    deviceName: deviceName,
    caPem: caPem,
    setUpBy: setUpBy,
  );
}

/// GET /tenants/:tid/agent/sip: what the phone needs to register its extension.
class SipCredentials {
  const SipCredentials({required this.extension, required this.domain, required this.ha1, required this.displayName, required this.wssUrl});
  final String extension;
  final String domain;
  final String ha1;
  final String displayName;
  final Uri wssUrl;

  static SipCredentials fromJson(Map<String, dynamic> j, Uri server) {
    final wss = j['wss_url'] as String?;
    return SipCredentials(
      extension: j['extension'] as String,
      domain: j['sip_domain'] as String,
      ha1: j['ha1'] as String,
      displayName: (j['display_name'] as String?) ?? j['extension'] as String,
      // No address from the server: the phone system's WebSocket sits behind the console at /sip/ws.
      wssUrl: wss != null && wss.isNotEmpty ? Uri.parse(wss) : server.replace(scheme: 'wss', path: '/sip/ws'),
    );
  }
}

enum CallDirection { incoming, outgoing }

/// One row of the person's call history (GET /tenants/:tid/me/calls).
class CallRecord {
  const CallRecord({
    required this.id,
    required this.startedAt,
    required this.direction,
    required this.status,
    required this.number,
    this.name,
    this.extension,
    this.talkSeconds = 0,
    this.via,
    this.internal = true,
  });
  final String id;
  final DateTime startedAt;
  final CallDirection direction;

  /// answered, missed, busy, failed, voicemail...
  final String status;
  final String number;
  final String? name;
  final String? extension;
  final int talkSeconds;

  /// A queue or IVR the call came through, e.g. "Support queue".
  final String? via;
  final bool internal;

  bool get missed => status == 'missed';
  String get title => (name != null && name!.isNotEmpty) ? name! : number;

  static CallRecord fromJson(Map<String, dynamic> j) {
    final party = (j['party'] as Map?)?.cast<String, dynamic>() ?? const {};
    return CallRecord(
      id: '${j['id']}',
      startedAt: DateTime.parse(j['started_at'] as String).toLocal(),
      direction: j['direction'] == 'outgoing' ? CallDirection.outgoing : CallDirection.incoming,
      status: (j['status'] as String?) ?? 'answered',
      number: (party['number'] as String?) ?? '',
      name: party['name'] as String?,
      extension: party['extension'] as String?,
      talkSeconds: (j['talk_seconds'] as num?)?.toInt() ?? 0,
      via: j['via'] as String?,
      internal: j['scope'] != 'external',
    );
  }
}

enum Availability { available, busy, dnd, away, offline }

Availability availabilityOf(String? s) => switch (s) {
  'available' => Availability.available,
  'busy' => Availability.busy,
  'dnd' => Availability.dnd,
  'away' => Availability.away,
  _ => Availability.offline,
};

/// A colleague: the directory row plus presence from the collab service.
class Colleague {
  const Colleague({
    required this.extension,
    required this.name,
    this.label,
    this.userId,
    this.isMe = false,
    this.availability = Availability.offline,
    this.activity,
    this.statusText,
  });
  final String extension;
  final String name;

  /// The extension's own name when it differs from the person's (e.g. "Front desk").
  final String? label;
  final String? userId;
  final bool isMe;
  final Availability availability;

  /// on_call, ringing, on_hold, wrap_up...
  final String? activity;

  /// "On a call", "In a meeting until 3:00"...
  final String? statusText;

  bool get onCall => activity == 'on_call' || activity == 'on_hold' || activity == 'ringing';

  Colleague withPresence(Availability a, String? activity, String? text) =>
      Colleague(extension: extension, name: name, label: label, userId: userId, isMe: isMe, availability: a, activity: activity, statusText: text);

  static Colleague fromDirectory(Map<String, dynamic> j) => Colleague(
    extension: j['extension'] as String,
    name: (j['name'] as String?) ?? 'Extension ${j['extension']}',
    label: j['label'] as String?,
    userId: j['user_id'] as String?,
    isMe: j['is_me'] == true,
  );
}

/// GET /tenants/:tid/agent/profile: contact-center status for agents.
class AgentProfile {
  const AgentProfile({required this.eligible, this.state, this.reason, this.queues = const [], this.answeredToday = 0});
  final bool eligible;

  /// available, away, logged_out, busy, wrap_up...
  final String? state;
  final String? reason;
  final List<String> queues;
  final int answeredToday;

  static AgentProfile fromJson(Map<String, dynamic> j) {
    if (j['eligible'] != true) return const AgentProfile(eligible: false);
    final a = (j['agent'] as Map?)?.cast<String, dynamic>() ?? const {};
    final qs = ((j['queues'] as List?) ?? const [])
        .cast<Map>()
        .map((q) => ((q['display_name'] ?? q['name']) ?? '').toString())
        .where((s) => s.isNotEmpty)
        .toList();
    return AgentProfile(
      eligible: true,
      state: a['state'] as String?,
      reason: a['reason'] as String?,
      queues: qs,
      answeredToday: (a['answered_today'] as num?)?.toInt() ?? 0,
    );
  }
}
