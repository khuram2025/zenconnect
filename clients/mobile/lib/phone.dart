import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart' as rtc;
import 'package:logger/logger.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:sip_ua/sip_ua.dart' as sip;
// Transfer needs the result of the REFER, which the package does not export.
// ignore: implementation_imports
import 'package:sip_ua/src/event_manager/event_manager.dart' as ev;
import 'prefs.dart';
import 'quality.dart';
import 'strings.dart';

const appVersion = '1.2.0';
const production = 'https://zcc.zentryc.com';

/// Development builds can point at a local test server. Release builds always
/// use the production address.
const server = kReleaseMode
    ? production
    : String.fromEnvironment('ZC_SERVER', defaultValue: production);
bool trustedPhoneServer(Uri ws) =>
    ws.host == Uri.parse(server).host &&
    (ws.scheme == 'wss' || (server != production && ws.scheme == 'ws'));
typedef Json = Map<String, dynamic>;
String? parseSetup(String raw, {bool qr = true}) {
  String value = raw.trim();
  if (qr) {
    final u = Uri.tryParse(value);
    if (u == null ||
        u.scheme != 'https' ||
        u.host != 'zcc.zentryc.com' ||
        u.port != 443 ||
        u.userInfo.isNotEmpty ||
        u.path != '/app/setup' ||
        u.hasQuery) {
      return null;
    }
    try {
      value = Uri.splitQueryString(u.fragment)['c'] ?? '';
    } catch (_) {
      return null;
    }
  }
  value = value.toUpperCase().replaceAll(RegExp(r'[\s-]'), '');
  return RegExp(r'^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{12}$').hasMatch(value)
      ? value
      : null;
}

class ZError implements Exception {
  final String message;
  final int status;
  final String code;
  ZError(this.message, [this.status = 0, this.code = '']);
}

String userError(Object e) => e is ZError
    ? t(e.message)
    : t('Could not reach ZenConnect. Check your connection and retry.');

class ZApi {
  String? token;
  Future<Json> fetch(String path, [Json? body, String? method]) async {
    final req = http.Request(method ?? (body == null ? 'GET' : 'POST'),
        Uri.parse('$server/api/v1$path'))
      ..followRedirects = false;
    req.headers.addAll({
      'X-Requested-With': 'zenconnect',
      'Accept': 'application/json',
      if (token != null) 'Authorization': 'Bearer $token'
    });
    if (body != null) {
      req.headers['Content-Type'] = 'application/json';
      req.body = jsonEncode(body);
    }
    final res = await req
        .send()
        .then(http.Response.fromStream)
        .timeout(const Duration(seconds: 18));
    final Json data = res.bodyBytes.isNotEmpty &&
            res.headers['content-type']?.contains('json') == true
        ? jsonDecode(utf8.decode(res.bodyBytes))
        : {};
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw ZError(
          data['detail'] ?? data['title'] ?? 'Request failed. Please retry.',
          res.statusCode,
          data['code'] ?? '');
    }
    return data;
  }
}

class Phone extends ChangeNotifier
    with WidgetsBindingObserver
    implements sip.SipUaHelperListener {
  final api = ZApi();
  final storage = const FlutterSecureStorage(
      aOptions: AndroidOptions(encryptedSharedPreferences: true));
  final ua = sip.SIPUAHelper(customLogger: Logger(level: Level.off));
  String name = '',
      extension = '',
      company = '',
      tid = '',
      domain = '',
      line = 'Connecting',
      phase = '',
      remote = '',
      remoteName = '',
      issue = '',
      errorCode = '',
      notice = '',
      digits = '',
      dataIssue = '';
  bool loading = true,
      busy = false,
      ready = false,
      muted = false,
      speaker = false,
      held = false,
      answering = false,
      ringing = false;
  List<Json> people = [], recent = [], favorites = [];

  /// Colleagues' status by user id; null when the server does not offer it.
  Map<String, Json>? presence;
  int missedNew = 0;
  sip.Call? active;
  DateTime? connected;

  /// The first call, on hold, while talking to the person it may go to.
  sip.Call? parked;
  String parkedRemote = '', parkedName = '';
  DateTime? parkedSince;
  bool transferring = false;
  Completer<bool>? _moved;

  /// The echo-line test: running, and its last result.
  bool testing = false;
  QualityMeter? meter;
  QualitySample? testResult;
  double testScore = 0;
  Timer? probe, _noticeTimer;
  DateTime? _hidden;
  Timer? refreshTimer, tick;
  int generation = 0;
  bool get loggedIn => tid.isNotEmpty;
  String get elapsed => connected == null ? t(phase) : clock(connected!);
  String nameOf(String number, [String fallback = '']) =>
      people.where((u) => u['extension'] == number).firstOrNull?['name'] ??
      (fallback.isEmpty ? number : fallback);
  static String clock(DateTime since) {
    final s = DateTime.now().difference(since).inSeconds;
    return '${(s ~/ 60).toString().padLeft(2, '0')}:${(s % 60).toString().padLeft(2, '0')}';
  }

  static const native = MethodChannel('zenconnect/line');
  bool get android => Platform.isAndroid;
  bool background = false,
      fullScreen = false,
      notifications = false,
      battery = false,
      microphone = false,
      changing = false;
  bool declined = false, registering = false, visible = true;
  Timer? retry, suspend;
  String setupIssue = '';
  bool get canListen => !android || visible || background;
  Future<void> settings() async {
    if (!android) return;
    final s = await native.invokeMapMethod<String, bool>('settings') ?? {};
    if (loading) visible = s['visible'] ?? visible;
    background = s['enabled'] == true;
    fullScreen = s['full'] == true;
    notifications = s['notifications'] == true;
    battery = s['battery'] == true;
    microphone = s['microphone'] == true;
    if (notifications && microphone && !changing) setupIssue = '';
    notifyListeners();
  }

  Future<void> openSettings(String target) async {
    if (await native.invokeMethod<bool>('open', target) != true) {
      setupIssue = t('Open Android Settings, then Apps and ZenConnect.');
      notifyListeners();
    }
  }

  Future<void> backgroundCalls(bool enable) async {
    if (!android || changing || !loggedIn) return;
    changing = true;
    setupIssue = '';
    notifyListeners();
    final run = generation;
    try {
      if (enable) {
        if (!await Permission.notification.isGranted) {
          await Permission.notification.request();
        }
        if (!await Permission.microphone.isGranted) {
          await Permission.microphone.request();
        }
        await Future<void>.delayed(const Duration(milliseconds: 350));
        if (run != generation || !loggedIn) return;
        if (await native.invokeMethod<bool>('enable') != true) {
          setupIssue = t('Allow notifications and microphone access, then turn '
              'on background calls.');
        }
      } else {
        await native.invokeMethod<void>('disable');
      }
      await settings();
      publish();
      if (!ready && canListen) unawaited(register());
    } catch (_) {
      setupIssue = t('Check Android permissions and try again.');
    } finally {
      changing = false;
      notifyListeners();
    }
  }

  void publish() {
    if (android) {
      unawaited(native.invokeMethod<void>('ready', loggedIn && ready));
    }
  }

  Future<void> nativeEvent(MethodCall event) async {
    switch (event.method) {
      case 'resume':
        visible = true;
        await settings();
        if (loggedIn) {
          publish();
          if (!ready && line == 'Connecting' && !registering && !background) {
            unawaited(register());
          }
        }
        break;
      case 'network':
        if (loggedIn && active == null && canListen) await register();
        break;
      case 'answer':
        if (ringing) await answer();
        break;
      case 'end':
        if (active != null) hangup();
        break;
      case 'timeout':
        if (ringing) active?.hangup({'status_code': 480});
        break;
    }
  }

  void retrySession() {
    retry?.cancel();
    retry = Timer(const Duration(seconds: 25), () async {
      if (loggedIn || busy || api.token == null || !canListen) return;
      final run = generation;
      try {
        final data = await api.fetch('/auth/me');
        if (run == generation && !busy && !loggedIn) await enter(data);
      } catch (e) {
        if (run != generation) return;
        if (e is ZError && e.status == 401) {
          await logout(revoke: false);
        } else {
          retrySession();
        }
      }
    });
  }

  void pauseIfNeeded() {
    suspend?.cancel();
    suspend = Timer(const Duration(seconds: 3), () {
      if (!canListen && loggedIn && active == null && !changing) {
        ua.stop();
        ready = false;
        line = 'Offline';
        publish();
        notifyListeners();
      }
    });
  }

  Future<void> init() async {
    WidgetsBinding.instance.addObserver(this);
    if (android) {
      native.setMethodCallHandler(nativeEvent);
      await settings();
    }
    ua.addSipUaHelperListener(this);
    try {
      api.token = await storage.read(key: 'session');
      if (api.token != null) {
        await enter(await api.fetch('/auth/me'));
      } else if (background) {
        await logout(revoke: false);
      }
    } catch (e) {
      if (e is ZError && e.status == 401) {
        await logout(revoke: false);
      } else if (api.token != null) {
        retrySession();
      }
      issue = userError(e);
    } finally {
      loading = false;
      notifyListeners();
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    visible = state == AppLifecycleState.resumed;
    if (visible) {
      suspend?.cancel();
      if (loggedIn) {
        refresh();
        // iOS freezes the app in the background, so the connection that looks
        // open may be gone. Sign the line in again.
        final asleep = !android &&
            _hidden != null &&
            DateTime.now().difference(_hidden!).inSeconds > 5;
        if ((!ready || asleep) &&
            !registering &&
            (line != 'Connecting' || !background)) {
          unawaited(register());
        }
      } else if (!loading && api.token != null) {
        retrySession();
      }
    } else if (android) {
      pauseIfNeeded();
    }
    if (state == AppLifecycleState.resumed) {
      _hidden = null;
    } else {
      _hidden ??= DateTime.now();
    }
  }

  Future<void> login(Json data, {String? via}) async {
    if (busy) return;
    busy = true;
    issue = '';
    errorCode = '';
    notifyListeners();
    try {
      final result =
          await api.fetch(via == null ? '/auth/token' : '/auth/mobile-setup', {
        ...data,
        if (via == null) 'client': 'mobile',
        if (via != null) 'via': via,
        'device_name':
            Platform.isIOS ? 'ZenConnect · iPhone' : 'ZenConnect · Android',
        'app_version': appVersion,
        'platform': Platform.isIOS ? 'ios' : 'android',
        'os_version': Platform.operatingSystemVersion
            .substring(0, Platform.operatingSystemVersion.length.clamp(0, 60))
      });
      retry?.cancel();
      generation++;
      api.token = result['access_token'];
      if (api.token == null) throw ZError('Sign-in was not completed.');
      await storage.write(key: 'session', value: api.token);
      await enter(result);
    } catch (e) {
      issue = userError(e);
      errorCode = e is ZError ? e.code : '';
    } finally {
      busy = false;
      notifyListeners();
    }
  }

  Future<void> enter(Json data) async {
    final user = data['user'];
    if (user['tenant_id'] == null || user['extension'] == null) {
      await logout();
      throw ZError('A company account with an extension is required.');
    }
    tid = user['tenant_id'];
    name = user['display_name'];
    extension = user['extension'];
    company = (data['tenants'] as List)
            .where((e) => e['id'] == tid)
            .firstOrNull?['name'] ??
        'ZenConnect';
    issue = '';
    notifyListeners();
    publish();
    if (visible) unawaited(refresh());
    refreshTimer?.cancel();
    refreshTimer = Timer.periodic(const Duration(seconds: 45), (_) async {
      if (!canListen || !loggedIn) return;
      final run = generation;
      if (visible) {
        await refresh();
      } else {
        try {
          await api.fetch('/auth/me');
        } catch (e) {
          if (e is ZError && e.status == 401 && run == generation) {
            await logout(revoke: false);
          }
        }
      }
      if (run == generation && !ready && active == null) await register();
    });
    await register();
  }

  Future<void> register() async {
    if (!loggedIn || active != null || registering || !canListen) return;
    registering = true;
    final run = generation;
    line = 'Connecting';
    ready = false;
    publish();
    notifyListeners();
    try {
      final s = await api.fetch('/tenants/$tid/agent/sip');
      if (run != generation) return;
      if (!canListen || active != null) return;
      domain = s['sip_domain'];
      final ws = Uri.parse(s['wss_url'] ?? 'wss://zcc.zentryc.com/sip/ws');
      if (!trustedPhoneServer(ws)) {
        throw ZError('Unrecognized phone server.');
      }
      final cfg = sip.UaSettings()
        ..transportType = sip.TransportType.WS
        ..webSocketUrl = ws.toString()
        ..uri = 'sip:$extension@$domain'
        ..authorizationUser = extension
        ..displayName = name
        ..realm = domain
        ..ha1 = s['ha1']
        ..userAgent = 'ZenConnect Mobile $appVersion'
        ..register = true
        ..register_expires = 300
        ..iceGatheringTimeout = 2000
        ..sessionTimers = false
        ..dtmfMode = sip.DtmfMode.RFC2833;
      cfg.webSocketSettings.extraHeaders = {'Origin': server};
      final servers = <Map<String, String>>[];
      for (final e in s['ice_servers'] ?? []) {
        final urls = e['urls'];
        for (final u in (urls is List ? urls : [urls])) {
          if (u is String) {
            servers.add({
              'urls': u,
              if (e['username'] != null) 'username': e['username'],
              if (e['credential'] != null) 'credential': e['credential']
            });
          }
        }
      }
      if (servers.isNotEmpty) cfg.iceServers = servers;
      await ua.start(cfg);
    } catch (e) {
      if (run == generation) {
        if (e is ZError && e.status == 401) {
          await logout(revoke: false);
          return;
        }
        line = 'Offline';
        issue = userError(e);
        notifyListeners();
      }
    } finally {
      registering = false;
    }
  }

  Future<void> refresh() async {
    if (!loggedIn) return;
    final run = generation;
    try {
      final data = await Future.wait([
        api.fetch('/tenants/$tid/directory?limit=500'),
        api.fetch('/tenants/$tid/me/calls?limit=60')
      ]);
      if (run != generation) return;
      people = (data[0]['items'] as List)
          .cast<Json>()
          .where((p) => p['is_me'] != true)
          .toList();
      recent = (data[1]['items'] as List).cast<Json>();
      dataIssue = '';
      unawaited(refreshExtras(run));
    } catch (e) {
      if (run != generation) return;
      if (e is ZError && e.status == 401) {
        await logout(revoke: false);
        issue = t('Session ended. Sign in again.');
      } else {
        dataIssue = userError(e);
      }
    }
    notifyListeners();
  }

  /// Favourites, colleagues' status and the missed badge. Each is optional:
  /// the app works without them when a service is not installed.
  Future<void> refreshExtras(int run) async {
    Future<Json?> read(String path) async {
      try {
        return await api.fetch(path);
      } catch (_) {
        return null;
      }
    }

    final r = await Future.wait([
      read('/tenants/$tid/me/favorites'),
      read('/svc/collab/tenants/$tid/presence'),
      read('/tenants/$tid/me/calls/summary')
    ]);
    if (run != generation || !loggedIn) return;
    if (r[0] != null) favorites = (r[0]!['items'] as List).cast<Json>();
    final seen = r[1]?['items'];
    presence = seen is List
        ? {for (final v in seen.cast<Json>()) '${v['user_id']}': v}
        : null;
    missedNew = r[2]?['missed_new'] ?? missedNew;
    notifyListeners();
  }

  bool isFavorite(String ext) =>
      favorites.any((f) => f['kind'] == 'extension' && f['value'] == ext);

  Future<void> toggleFavorite(Json person) async {
    final ext = '${person['extension']}';
    final before = favorites;
    final remove = isFavorite(ext);
    favorites = remove
        ? before
            .where((f) => f['kind'] != 'extension' || f['value'] != ext)
            .toList()
        : [
            ...before,
            {'kind': 'extension', 'value': ext, 'name': person['name']}
          ];
    notifyListeners();
    final run = generation;
    try {
      await api.fetch('/tenants/$tid/me/favorites/extension/$ext',
          remove ? null : {}, remove ? 'DELETE' : 'PUT');
    } catch (e) {
      if (run != generation) return;
      favorites = before;
      issue = userError(e);
      notifyListeners();
    }
  }

  /// Clears the missed-call badge here and on the person's other devices.
  Future<void> callsSeen() async {
    if (missedNew == 0 || !loggedIn) return;
    missedNew = 0;
    notifyListeners();
    try {
      await api.fetch('/tenants/$tid/me/calls/seen', {});
    } catch (_) {}
  }

  void say(String text) {
    notice = text;
    _noticeTimer?.cancel();
    _noticeTimer = Timer(const Duration(seconds: 4), () {
      notice = '';
      notifyListeners();
    });
    notifyListeners();
  }

  Future<void> logout({bool revoke = true}) async {
    generation++;
    retry?.cancel();
    suspend?.cancel();
    background = false;
    setupIssue = '';
    if (android) unawaited(native.invokeMethod<void>('logout'));
    refreshTimer?.cancel();
    tick?.cancel();
    parked?.hangup();
    parked = null;
    if (active != null) {
      active?.hangup();
      finish();
    }
    ua.stop();
    tid = '';
    people = [];
    recent = [];
    favorites = [];
    presence = null;
    missedNew = 0;
    testResult = null;
    notice = '';
    ready = false;
    name = '';
    extension = '';
    issue = '';
    dataIssue = '';
    final old = api.token;
    api.token = null;
    await storage.delete(key: 'session');
    notifyListeners();
    if (revoke && old != null) {
      try {
        await (ZApi()..token = old).fetch('/auth/token/revoke', {});
      } catch (_) {
        issue = t(
            'Signed out locally. Revoke this phone in your web account if needed.');
        notifyListeners();
      }
    }
  }

  Future<bool> mic() async {
    if (await Permission.microphone.isGranted) return true;
    final ok = await Permission.microphone.request();
    if (!ok.isGranted) {
      issue = t('Allow microphone access in Settings to make or answer calls.');
      notifyListeners();
    }
    return ok.isGranted;
  }

  /// True once the call is on its way; [active] follows a moment later.
  Future<bool> dial(String number) async {
    if (active != null || busy) return false;
    if (!ready) {
      issue = t('Your line is offline. Reconnect first.');
      notifyListeners();
      return false;
    }
    if (!dialable.hasMatch(number)) return false;
    busy = true;
    issue = '';
    notifyListeners();
    try {
      if (!await mic() || !ready || active != null) return false;
      if (await ua.call(_address(number), voiceOnly: true)) return true;
      issue = t('Could not start the call.');
      return false;
    } catch (_) {
      issue = t('Call failed. Check your line and retry.');
      return false;
    } finally {
      busy = false;
      notifyListeners();
    }
  }

  Future<void> answer() async {
    final call = active;
    if (call == null || answering || !ringing) return;
    answering = true;
    notifyListeners();
    try {
      if (await mic() && active == call && ringing && !declined) {
        ringing = false;
        phase = 'Connecting';
        ring(false);
        nativeLine('active');
        call.answer(ua.buildCallOptions(true));
      }
    } catch (_) {
      if (active == call) {
        issue = t('Unable to answer. Check microphone access.');
        hangup();
      }
    } finally {
      answering = false;
      notifyListeners();
    }
  }

  void hangup() {
    declined = true;
    ring(false);
    active?.hangup(ringing ? {'status_code': 486} : null);
  }

  void tone(String key) {
    if (connected == null) return;
    digits += key;
    active?.sendDTMF(key);
    notifyListeners();
  }

  String _address(String number) => 'sip:$number@$domain';
  static final dialable = RegExp(r'^\+?[0-9*#]{1,32}$');

  /// Sends the current call to [number] and leaves it. False when refused;
  /// the call then stays here, on hold.
  Future<bool> transfer(String number) async {
    final call = active;
    if (call == null || transferring || !dialable.hasMatch(number)) {
      return false;
    }
    return _refer(call, number);
  }

  Future<bool> _refer(sip.Call call, String number, [Json? options]) async {
    final done = _moved = Completer<bool>();
    void end(bool ok) {
      if (!done.isCompleted) done.complete(ok);
    }

    Timer? unanswered;
    transferring = true;
    issue = '';
    notifyListeners();
    try {
      final r = call.session.refer(_address(number), options);
      if (r == null) return false;
      r.on(ev.EventReferAccepted(), (ev.EventReferAccepted _) => end(true));
      r.on(ev.EventReferFailed(), (ev.EventReferFailed _) => end(false));
      // sip_ua 1.1.0 loses the refusal itself (it fails while building that
      // event), so a request nobody took within a few seconds was refused.
      r.on(ev.EventReferRequestSucceeded(),
          (ev.EventReferRequestSucceeded _) => unanswered?.cancel());
      unanswered = Timer(const Duration(seconds: 5), () => end(false));
      final ok = await done.future
          .timeout(const Duration(seconds: 20), onTimeout: () => false);
      if (ok) {
        declined = true;
        final other = parked;
        parked = null;
        if (other != null) other.hangup();
        active?.hangup();
        say(t('Transferred to {0}', [nameOf(number)]));
      } else if (active != null) {
        issue = t('The transfer was not accepted. The call is still here.');
      }
      return ok;
    } catch (_) {
      issue = t('The transfer was not accepted. The call is still here.');
      return false;
    } finally {
      unanswered?.cancel();
      transferring = false;
      _moved = null;
      notifyListeners();
    }
  }

  /// Keeps the current call on hold and calls [number] to ask first.
  Future<void> consult(String number) async {
    final call = active;
    if (call == null ||
        connected == null ||
        parked != null ||
        !dialable.hasMatch(number)) {
      return;
    }
    if (!held) call.hold();
    parked = call;
    parkedRemote = remote;
    parkedName = remoteName;
    parkedSince = connected;
    active = null;
    connected = null;
    remote = number;
    remoteName = '';
    phase = 'Calling';
    held = false;
    muted = false;
    digits = '';
    issue = '';
    notifyListeners();
    var ok = false;
    try {
      ok = await ua.call(_address(number), voiceOnly: true);
    } catch (_) {}
    if (!ok && active == null) {
      issue = t('Could not start the call.');
      _unpark();
    }
  }

  /// Joins the call on hold with the person just asked.
  Future<bool> completeTransfer() async {
    final first = parked, second = active;
    if (first == null || second == null || connected == null || transferring) {
      return false;
    }
    final s = second.session;
    final from = s.from_tag ?? '', id = second.id ?? '';
    // sip_ua names an outgoing call by Call-ID plus From tag.
    final callId = from.isNotEmpty && id.endsWith(from)
        ? id.substring(0, id.length - from.length)
        : id;
    return _refer(
        first, remote, {'replaces': _Replaces(callId, s.to_tag ?? '', from)});
  }

  /// Ends the question call and takes the first caller off hold.
  void backToFirst() {
    _resume = true;
    hangup();
  }

  bool _resume = false;
  void _unpark() {
    active = parked;
    remote = parkedRemote;
    remoteName = parkedName;
    connected = parkedSince;
    parked = null;
    phase = 'Connected';
    held = true;
    muted = false;
    declined = false;
    digits = '';
    if (_resume) active?.unhold();
    _resume = false;
    notifyListeners();
  }

  /// Calls the phone system's echo line and measures the connection.
  Future<void> testCall() async {
    if (active != null || busy) return;
    testing = true;
    testResult = null;
    meter = QualityMeter();
    if (!await dial('9196')) {
      testing = false;
      notifyListeners();
    }
  }

  static const testSeconds = 10;
  void _probe() {
    probe?.cancel();
    probe = Timer.periodic(const Duration(seconds: 1), (timer) async {
      final call = active, m = meter;
      if (!testing || call == null || m == null) {
        timer.cancel();
        return;
      }
      try {
        final s = _quality(await call.peerConnection?.getStats() ?? []);
        if (s != null) m.add(s);
      } catch (_) {}
      if (timer.tick >= testSeconds && active == call) {
        timer.cancel();
        hangup();
      }
    });
  }

  static QualitySample? _quality(List<rtc.StatsReport> reports) {
    double? number(Object? v) =>
        v is num ? v.toDouble() : double.tryParse('$v');
    double? rtt, jitter, lost, received;
    String? codec;
    for (final r in reports) {
      final v = r.values;
      final audio = v['kind'] == 'audio' || v['mediaType'] == 'audio';
      if (r.type == 'inbound-rtp' && audio) {
        final j = number(v['jitter']);
        jitter = j == null ? null : j * 1000;
        lost = number(v['packetsLost']);
        received = number(v['packetsReceived']);
      } else if (r.type == 'remote-inbound-rtp') {
        final x = number(v['roundTripTime']);
        if (x != null) rtt = x * 1000;
      } else if (r.type == 'candidate-pair' && rtt == null) {
        final x = number(v['currentRoundTripTime']);
        if (x != null && v['state'] == 'succeeded') rtt = x * 1000;
      } else if (r.type == 'codec') {
        final m = '${v['mimeType']}';
        if (m.startsWith('audio/')) codec = m.substring(6);
      }
    }
    if ((received ?? 0) == 0) return null;
    final total = (lost ?? 0) + received!;
    return QualitySample(
        rttMs: rtt ?? 0,
        jitterMs: jitter ?? 0,
        lossPct: 100 * (lost ?? 0) / total,
        codec: codec);
  }

  void _finishTest() {
    probe?.cancel();
    testing = false;
    final m = meter;
    meter = null;
    if (m == null) return;
    if (!m.hasData) {
      if (issue.isEmpty) {
        issue = t('The test call carried no sound. Check the microphone '
            'permission and your network.');
      }
      return;
    }
    final s = testResult = m.sample;
    testScore = m.mos;
    unawaited(api.fetch('/me/mobile-device/test', {
      'score': double.parse(testScore.toStringAsFixed(2)),
      'rtt_ms': s.rttMs.round(),
      'jitter_ms': double.parse(s.jitterMs.toStringAsFixed(1)),
      'loss_pct': double.parse(s.lossPct.toStringAsFixed(1)),
      if (s.codec != null) 'codec': s.codec
    }).catchError((_) => <String, dynamic>{}));
  }

  void ring(bool on, [String? tone]) {
    if (Platform.isIOS) {
      unawaited(native
          .invokeMethod<void>(on ? 'ring' : 'quiet', tone ?? prefs.tone)
          .catchError((_) {}));
    }
  }

  void mute() {
    if (muted) {
      active?.unmute(true, false);
    } else {
      active?.mute(true, false);
    }
  }

  void hold() {
    if (held) {
      active?.unhold();
    } else {
      active?.hold();
    }
  }

  Future<void> toggleSpeaker() async {
    try {
      await rtc.Helper.setSpeakerphoneOn(!speaker);
      speaker = !speaker;
      notifyListeners();
    } catch (_) {
      issue = t('Audio output could not be changed.');
      notifyListeners();
    }
  }

  void nativeLine(String state) {
    if (Platform.isAndroid) {
      unawaited(
          const MethodChannel('zenconnect/line').invokeMethod<void>('state', {
        'state': state,
        'caller': nameOf(remote, remoteName),
        'missed': state == 'idle' && ringing && !declined
      }).catchError((_) {}));
    }
  }

  void finish() {
    ring(false);
    if (testing) _finishTest();
    nativeLine('idle');
    if (!canListen) pauseIfNeeded();
    tick?.cancel();
    active = null;
    connected = null;
    phase = '';
    remote = '';
    remoteName = '';
    digits = '';
    ringing = false;
    held = false;
    muted = false;
    speaker = false;
    unawaited(rtc.Helper.setSpeakerphoneOn(false).catchError((_) {}));
    notifyListeners();
    final g = generation;
    Future.delayed(const Duration(seconds: 2), () {
      if (g == generation && visible) refresh();
    });
  }

  @override
  void registrationStateChanged(sip.RegistrationState state) {
    if (!loggedIn) return;
    ready = state.state == sip.RegistrationStateEnum.REGISTERED;
    line = ready
        ? 'Ready'
        : state.state == sip.RegistrationStateEnum.REGISTRATION_FAILED
            ? 'Registration failed'
            : 'Offline';
    publish();
    if (ready) issue = '';
    notifyListeners();
  }

  @override
  void transportStateChanged(sip.TransportState state) {
    if (!loggedIn) return;
    if (state.state == sip.TransportStateEnum.DISCONNECTED) {
      ready = false;
      line = 'Offline';
      publish();
    }
    if (state.state == sip.TransportStateEnum.CONNECTING) line = 'Connecting';
    notifyListeners();
  }

  @override
  void callStateChanged(sip.Call c, sip.CallState event) {
    if (!loggedIn) return;
    final state = event.state;
    final over =
        state == sip.CallStateEnum.FAILED || state == sip.CallStateEnum.ENDED;
    if (parked != null && parked!.id == c.id) {
      if (over) {
        parked = null;
        if (_moved != null && !_moved!.isCompleted) {
          _moved!.complete(true);
        } else {
          issue = t('{0} ended the call on hold.',
              [nameOf(parkedRemote, parkedName)]);
        }
        notifyListeners();
      }
      return;
    }
    if (active == null &&
        state == sip.CallStateEnum.CALL_INITIATION &&
        parked != null &&
        c.direction == sip.Direction.incoming) {
      c.hangup({'status_code': 486});
      return;
    }
    if (active != null && active!.id != c.id) {
      if (state == sip.CallStateEnum.CALL_INITIATION) {
        c.hangup({'status_code': 486});
      }
      return;
    }
    if (over) {
      if (active == null) return;
      // The phone system may hang up before it reports the transfer.
      if (_moved != null && !_moved!.isCompleted && parked == null) {
        _moved!.complete(true);
      }
      if (state == sip.CallStateEnum.FAILED && !ringing && !declined) {
        issue = callFailure(event.cause?.status_code);
      }
      if (state == sip.CallStateEnum.ENDED) issue = '';
      if (parked != null) {
        _unpark();
        return;
      }
      finish();
      return;
    }
    if (state == sip.CallStateEnum.CALL_INITIATION) {
      active = c;
      issue = '';
      notice = '';
      declined = false;
      digits = '';
      remote = c.remote_identity ?? '';
      remoteName = c.remote_display_name ?? '';
      ringing = c.direction == sip.Direction.incoming;
      nativeLine(ringing ? 'incoming' : 'active');
      phase = ringing ? 'Incoming call' : 'Calling';
      tick?.cancel();
      if (ringing) ring(true);
      tick = Timer.periodic(const Duration(seconds: 1), (timer) {
        if (Platform.isIOS && ringing && timer.tick.isOdd) {
          HapticFeedback.heavyImpact();
        }
        notifyListeners();
      });
    }
    if (active == null) return;
    if (state == sip.CallStateEnum.PROGRESS && !ringing) phase = 'Ringing';
    if (state == sip.CallStateEnum.ACCEPTED ||
        state == sip.CallStateEnum.CONFIRMED) {
      ringing = false;
      nativeLine('active');
      if (connected == null) {
        connected = DateTime.now();
        // Muting must keep the sound stream running, or an iPhone may hold
        // back the keypad tones pressed while muted.
        unawaited(
            rtc.Helper.setMicrophoneMuteMode(rtc.MicrophoneMuteMode.inputMixer)
                .catchError((_) {}));
        if (testing) _probe();
      }
      phase = 'Connected';
    }
    if (state == sip.CallStateEnum.HOLD) held = true;
    if (state == sip.CallStateEnum.UNHOLD) held = false;
    if (state == sip.CallStateEnum.MUTED) muted = true;
    if (state == sip.CallStateEnum.UNMUTED) muted = false;
    notifyListeners();
  }

  @override
  void onNewMessage(sip.SIPMessageRequest msg) {}
  @override
  void onNewNotify(sip.Notify ntf) {}
  @override
  void onNewReinvite(sip.ReInvite event) {
    event.accept?.call(ua.buildCallOptions(true));
  }

  @override
  void dispose() {
    generation++;
    retry?.cancel();
    suspend?.cancel();
    if (android) native.setMethodCallHandler(null);
    tick?.cancel();
    probe?.cancel();
    _noticeTimer?.cancel();
    refreshTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    ua.removeSipUaHelperListener(this);
    ua.stop();
    super.dispose();
  }
}

/// Why an outgoing call did not connect, in plain words.
String callFailure(int? status) => t(switch (status) {
      486 || 600 => 'The line is busy.',
      403 || 603 => 'The call was declined.',
      404 || 484 || 604 => 'That number could not be found.',
      408 || 480 || 487 => 'No answer.',
      _ => 'The call could not be connected.'
    });

/// What sip_ua reads to write "Replaces" when a call on hold is handed over.
class _Replaces {
  // ignore: non_constant_identifier_names
  final String call_id, to_tag, from_tag;
  _Replaces(this.call_id, this.to_tag, this.from_tag);
}
