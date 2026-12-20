import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

import '../core/api.dart';
import '../core/models.dart';
import '../core/permits.dart';
import '../core/quality.dart';
import '../core/store.dart';
import '../core/trust.dart';
import '../phone/keep_alive.dart';
import '../phone/phone_engine.dart';
import '../phone/system_calls.dart';

enum Stage { loading, welcome, home }

/// What the app learned about a server before signing in: its CA and whether it matches the QR code.
class ServerCheck {
  const ServerCheck({required this.server, this.caPem, this.expected});
  final Uri server;

  /// The install's CA, or null when the server has a public certificate.
  final String? caPem;

  /// The fingerprint from the QR code, when there was one.
  final String? expected;

  String? get fingerprint => caPem == null ? null : caFingerprint(caPem!);

  /// True: the CA is the one the QR code names. False: it is not (stop). Null: nothing to compare with.
  bool? get matches => expected == null ? null : (caPem != null && fingerprintMatches(caPem!, expected!));
}

/// Outcome of a password sign-in: done, or the second step (6-digit code) is needed.
enum SignInOutcome { signedIn, needsCode }

typedef CaFetcher = Future<String?> Function(Uri server);
typedef ApiFactory = Api Function(Uri server, String? token);

/// Everything the screens read and the actions they take. One instance for the app's life, shared through [AppScope].
class AppState extends ChangeNotifier {
  AppState({
    required this.store,
    required this.engine,
    required this.device,
    Permits? permits,
    SystemCalls? systemCalls,
    LineKeeper? keepAlive,
    CaFetcher? fetchCa,
    ApiFactory? apiFactory,
    this.useTrust = ServerTrust.use,
  }) : permits = permits ?? FakePermits(allowed: Permit.values.toSet()),
       systemCalls = systemCalls ?? NoSystemCalls(),
       keepAlive = keepAlive ?? NoLineKeeper(),
       _fetchCa = fetchCa ?? ServerTrust.fetchCa,
       _apiFactory = apiFactory ?? ((s, t) => Api(s, token: t)) {
    engine.addListener(_onEngine);
    _incomingSub = engine.incoming.listen((c) {
      c.name ??= nameFor(c.number);
      this.systemCalls.ringing(c);
    });
    _actionsSub = this.systemCalls.actions.listen((a) => a.$2 ? engine.answer(a.$1) : engine.hangup(a.$1));
  }

  final AccountStore store;
  final PhoneEngine engine;
  final SystemCalls systemCalls;
  final LineKeeper keepAlive;
  LineState? _keptFor;
  final DeviceInfo device;
  final Permits permits;
  final void Function(String? pem) useTrust;
  final CaFetcher _fetchCa;
  final ApiFactory _apiFactory;
  StreamSubscription<PhoneCall>? _incomingSub;
  StreamSubscription<(String, bool)>? _actionsSub;

  Stage stage = Stage.loading;
  Account? account;
  Api? _api;

  /// Shown once on the welcome screen, e.g. "This phone was signed out from the console."
  String? notice;

  /// Set up and signed in, but the permission and ready screens are still to come.
  bool onboarding = false;

  /// The extension's SIP details once fetched (Confirm and Ready show them).
  SipCredentials? sip;

  /// How the server was trusted at set-up: qr (fingerprint matched), confirmed (person compared it), public.
  String? trustedBy;

  List<CallRecord> recents = const [];
  List<Colleague> colleagues = const [];
  AgentProfile? agent;
  bool receiveCalls = true;
  String? loadError;
  DateTime? lastRefresh;

  /// The last call-quality test on this phone.
  QualitySample? lastTest;
  double? lastTestMos;

  Api get api => _api!;

  // ---- start-up --------------------------------------------------------------------------------------------------

  Future<void> boot() async {
    final a = await store.load();
    if (a == null) {
      stage = Stage.welcome;
      notifyListeners();
      return;
    }
    await _enter(a);
  }

  Future<void> _enter(Account a, {bool fresh = false}) async {
    useTrust(a.caPem);
    account = a;
    _api = _apiFactory(a.server, a.token);
    onboarding = fresh;
    stage = fresh ? Stage.welcome : Stage.home;
    notifyListeners();
    unawaited(_connectPhone());
    unawaited(refresh());
  }

  Future<void> _connectPhone() async {
    final a = account;
    if (a == null || !receiveCalls) return;
    try {
      final creds = await api.sipCredentials(a.tenantId);
      sip = creds;
      if (creds.extension != a.extension) {
        account = a.copyWith(extension: creds.extension);
        await store.save(account!);
      }
      await engine.start(creds);
    } on ApiError catch (e) {
      if (!await _signedOutRemotely(e)) {
        loadError = e.message;
        notifyListeners();
      }
    }
  }

  // ---- set-up ------------------------------------------------------------------------------------------------

  /// Fetches the server's CA and compares it with the QR code's fingerprint.
  Future<ServerCheck> checkServer(Uri server, {String? expected}) async => ServerCheck(server: server, caPem: await _fetchCa(server), expected: expected);

  /// Uses a set-up code (scanned or typed). Throws [ApiError] (e.g. setup_code_invalid) or [TrustException].
  Future<void> redeem(ServerCheck check, String code, {required bool scanned}) async {
    if (check.matches == false) throw const TrustException("This server's certificate does not match the QR code.");
    useTrust(check.caPem);
    final api = _apiFactory(check.server, null);
    final j = await api.redeemSetupCode(code, device, scanned: scanned);
    final a = Account.fromSignIn(check.server, j, caPem: check.caPem, deviceName: device.name, setUpBy: scanned ? 'qr' : 'code');
    trustedBy = check.caPem == null ? 'public' : (check.matches == true ? 'qr' : 'confirmed');
    await store.save(a);
    await _enter(a, fresh: true);
  }

  /// Signs in with extension (or e-mail) and password. The person confirmed [check]'s fingerprint on screen.
  Future<SignInOutcome> signIn(ServerCheck check, {required String login, String? company, required String password, String? code}) async {
    useTrust(check.caPem);
    final api = _apiFactory(check.server, null);
    final isExt = RegExp(r'^[0-9]{3,6}$').hasMatch(login.trim());
    try {
      final j = await api.signIn(
        extension: isExt ? login.trim() : null,
        email: isExt ? null : login.trim(),
        company: company,
        password: password,
        code: code,
        device: device,
      );
      final a = Account.fromSignIn(check.server, j, caPem: check.caPem, deviceName: device.name, setUpBy: 'password');
      trustedBy = check.caPem == null ? 'public' : 'confirmed';
      await store.save(a);
      await _enter(a, fresh: true);
      return SignInOutcome.signedIn;
    } on ApiError catch (e) {
      if (e.code == 'mfa_required') return SignInOutcome.needsCode;
      rethrow;
    }
  }

  /// The person changed the phone's name on the confirm screen.
  Future<void> renamePhone(String name) async {
    final a = account;
    final n = name.trim();
    if (a == null || n.isEmpty || n == a.deviceName) return;
    await api.renameDevice(n);
    account = Account.fromJson({...a.toJson(), 'device_name': n});
    await store.save(account!);
    notifyListeners();
  }

  /// "This isn't me" on the confirm screen: the phone signs out at once and the console shows it signed out.
  Future<void> notMe() async {
    await _api?.signOut();
    await _forget('This phone was not set up. Ask your admin for a code made for you.');
  }

  /// The person finished the permission and ready screens.
  void finishOnboarding() {
    onboarding = false;
    stage = Stage.home;
    notifyListeners();
  }

  // ---- everyday ----------------------------------------------------------------------------------------------

  Future<void> refresh() async {
    final a = account;
    if (a == null) return;
    try {
      final results = await Future.wait<Object?>([
        api.recentCalls(a.tenantId),
        api.directory(a.tenantId),
        api.presence(a.tenantId).catchError((_) => <String, (Availability, String?, String?)>{}),
        a.isAgent ? api.agentProfile(a.tenantId).catchError((_) => const AgentProfile(eligible: false)) : Future.value(const AgentProfile(eligible: false)),
      ]);
      recents = results[0] as List<CallRecord>;
      final presence = results[2] as Map<String, (Availability, String?, String?)>;
      colleagues = (results[1] as List<Colleague>).map((c) {
        final p = c.userId == null ? null : presence[c.userId];
        return p == null ? c : c.withPresence(p.$1, p.$2, p.$3);
      }).toList();
      agent = results[3] as AgentProfile;
      loadError = null;
      lastRefresh = DateTime.now();
    } on ApiError catch (e) {
      if (await _signedOutRemotely(e)) return;
      loadError = e.message;
    }
    notifyListeners();
  }

  Future<bool> _signedOutRemotely(ApiError e) async {
    if (!e.signedOut) return false;
    await _forget('This phone was signed out. Set it up again with a new code from the console.');
    return true;
  }

  int get missedCount => recents.where((r) => r.missed).length;

  /// Places a call; the screen shows the colleague's or customer's name when the number is known.
  Future<PhoneCall> call(String number) async {
    final c = await engine.dial(number);
    c.name ??= nameFor(c.number);
    return c;
  }

  /// A name for a number from the directory or the call history.
  String? nameFor(String number) {
    if (number.isEmpty) return null;
    for (final c in colleagues) {
      if (c.extension == number) return c.name;
    }
    for (final r in recents) {
      if (r.number == number && r.name != null && r.name!.isNotEmpty) return r.name;
    }
    return null;
  }

  /// Contact-center status: available, away (reason) or logged_out.
  Future<void> setAgentState(String state, {String? reason}) async {
    final a = account;
    if (a == null) return;
    await api.setAgentState(a.tenantId, state, reason: reason);
    agent = await api.agentProfile(a.tenantId);
    notifyListeners();
  }

  /// Off: the extension signs out of the phone system on this phone, so it does not ring here.
  Future<void> setReceiveCalls(bool on) async {
    receiveCalls = on;
    notifyListeners();
    if (on) {
      await _connectPhone();
    } else {
      await engine.stop();
    }
  }

  /// Saves a quality test result here and on the phone's row in the console.
  Future<void> saveQualityTest(QualitySample s, {String? network}) async {
    final mos = estimateMos(rttMs: s.rttMs, jitterMs: s.jitterMs, lossPct: s.lossPct, codec: s.codec);
    lastTest = s;
    lastTestMos = mos;
    notifyListeners();
    try {
      await api.reportQualityTest({
        'score': double.parse(mos.toStringAsFixed(2)),
        'rtt_ms': s.rttMs.round(),
        'jitter_ms': double.parse(s.jitterMs.toStringAsFixed(1)),
        'loss_pct': double.parse(s.lossPct.toStringAsFixed(2)),
        'codec': ?s.codec,
        'network': ?network,
      });
    } on ApiError {
      // The result still shows on the phone; the console gets the next one.
    }
  }

  Future<void> signOut() async {
    await _api?.signOut();
    await _forget(null);
  }

  Future<void> _forget(String? why) async {
    await engine.stop();
    await store.clear();
    _api?.close();
    _api = null;
    account = null;
    sip = null;
    trustedBy = null;
    recents = const [];
    colleagues = const [];
    agent = null;
    lastTest = null;
    lastTestMos = null;
    onboarding = false;
    notice = why;
    useTrust(null);
    stage = Stage.welcome;
    notifyListeners();
  }

  // ---- calls -------------------------------------------------------------------------------------------------

  final _known = <String, CallPhase>{};

  void _onEngine() {
    final line = engine.line;
    if (line != _keptFor) {
      _keptFor = line;
      final ext = account?.extension ?? engine.extension ?? '';
      if (line == LineState.registered) {
        keepAlive.start('Ext $ext · ready for calls').ignore();
      } else if (line == LineState.connecting && receiveCalls) {
        keepAlive.start('Ext $ext · reconnecting').ignore();
      } else if (line == LineState.offline) {
        keepAlive.stop().ignore();
      }
    }
    for (final c in engine.calls) {
      final before = _known[c.id];
      if (before == c.phase) continue;
      _known[c.id] = c.phase;
      if (c.direction == CallDirection.outgoing && before == null) systemCalls.outgoing(c);
      if (c.phase == CallPhase.active && before != CallPhase.held) systemCalls.connected(c);
    }
    final live = engine.calls.map((c) => c.id).toSet();
    for (final id in _known.keys.where((k) => !live.contains(k)).toList()) {
      _known.remove(id);
      systemCalls.ended(id);
      // A finished call shows in Recents.
      Timer(const Duration(seconds: 2), () => refresh());
    }
    notifyListeners();
  }

  @override
  void dispose() {
    engine.removeListener(_onEngine);
    _incomingSub?.cancel();
    _actionsSub?.cancel();
    super.dispose();
  }
}

/// Gives every screen the [AppState] and rebuilds it when the state changes.
class AppScope extends InheritedNotifier<AppState> {
  const AppScope({super.key, required AppState state, required super.child}) : super(notifier: state);

  static AppState of(BuildContext context) => context.dependOnInheritedWidgetOrThrow();

  /// Without listening (for actions in callbacks).
  static AppState read(BuildContext context) => (context.getElementForInheritedWidgetOfExactType<AppScope>()!.widget as AppScope).notifier!;
}

extension on BuildContext {
  AppState dependOnInheritedWidgetOrThrow() {
    final s = dependOnInheritedWidgetOfExactType<AppScope>();
    assert(s != null, 'No AppScope above this widget');
    return s!.notifier!;
  }
}

/// For tests: an http client is all an Api needs.
ApiFactory apiWith(http.Client client) =>
    (s, t) => Api(s, token: t, client: client);
