import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart' as rtc;
import 'package:logger/logger.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:sip_ua/sip_ua.dart' as sip;

const server = 'https://zcc.zentryc.com';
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
  ZError(this.message, [this.status = 0]);
}

String userError(Object e) => e is ZError
    ? e.message
    : 'Could not reach ZenConnect. Check your connection and retry.';

class ZApi {
  String? token;
  Future<Json> fetch(String path, [Json? body]) async {
    final req = http.Request(
        body == null ? 'GET' : 'POST', Uri.parse('$server/api/v1$path'))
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
          res.statusCode);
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
      issue = '',
      dataIssue = '';
  bool loading = true,
      busy = false,
      ready = false,
      muted = false,
      speaker = false,
      held = false,
      answering = false,
      ringing = false;
  List<Json> people = [], recent = [];
  sip.Call? active;
  DateTime? connected;
  Timer? refreshTimer, tick;
  int generation = 0;
  bool get loggedIn => tid.isNotEmpty;
  String get elapsed {
    if (connected == null) return phase;
    final s = DateTime.now().difference(connected!).inSeconds;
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
      setupIssue = 'Open Android Settings, then Apps and ZenConnect.';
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
          setupIssue =
              'Allow notifications and microphone access, then turn on background calls.';
        }
      } else {
        await native.invokeMethod<void>('disable');
      }
      await settings();
      publish();
      if (!ready && canListen) unawaited(register());
    } catch (_) {
      setupIssue = 'Check Android permissions and try again.';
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
        if (!ready && !registering && (line != 'Connecting' || !background)) {
          unawaited(register());
        }
      } else if (!loading && api.token != null) {
        retrySession();
      }
    } else if (android) {
      pauseIfNeeded();
    }
  }

  Future<void> login(Json data, {String? via}) async {
    if (busy) return;
    busy = true;
    issue = '';
    notifyListeners();
    try {
      final result =
          await api.fetch(via == null ? '/auth/token' : '/auth/mobile-setup', {
        ...data,
        if (via == null) 'client': 'mobile',
        if (via != null) 'via': via,
        'device_name':
            Platform.isIOS ? 'ZenConnect · iPhone' : 'ZenConnect · Android',
        'app_version': '1.1.0',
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
      if (ws.scheme != 'wss' || ws.host != 'zcc.zentryc.com') {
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
        ..userAgent = 'ZenConnect Mobile 1.1'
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
    } catch (e) {
      if (run != generation) return;
      if (e is ZError && e.status == 401) {
        await logout(revoke: false);
        issue = 'Session ended. Sign in again.';
      } else {
        dataIssue = userError(e);
      }
    }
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
    if (active != null) {
      active?.hangup();
      finish();
    }
    ua.stop();
    tid = '';
    people = [];
    recent = [];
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
        issue =
            'Signed out locally. Revoke this phone in your web account if needed.';
        notifyListeners();
      }
    }
  }

  Future<bool> mic() async {
    if (await Permission.microphone.isGranted) return true;
    final ok = await Permission.microphone.request();
    if (!ok.isGranted) {
      issue = 'Allow microphone access in Settings to make or answer calls.';
      notifyListeners();
    }
    return ok.isGranted;
  }

  Future<void> dial(String number) async {
    if (active != null || busy) return;
    if (!ready) {
      issue = 'Your line is offline. Reconnect first.';
      notifyListeners();
      return;
    }
    if (!RegExp(r'^\+?[0-9*#]{1,32}$').hasMatch(number)) return;
    busy = true;
    issue = '';
    notifyListeners();
    try {
      if (!await mic() || !ready || active != null) return;
      if (!await ua.call('sip:$number@$domain', voiceOnly: true)) {
        issue = 'Could not start the call.';
      }
    } catch (_) {
      issue = 'Call failed. Check your line and retry.';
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
        nativeLine('active');
        call.answer(ua.buildCallOptions(true));
      }
    } catch (_) {
      if (active == call) {
        issue = 'Unable to answer. Check microphone access.';
        hangup();
      }
    } finally {
      answering = false;
      notifyListeners();
    }
  }

  void hangup() {
    declined = true;
    active?.hangup(ringing ? {'status_code': 486} : null);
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
      issue = 'Audio output could not be changed.';
      notifyListeners();
    }
  }

  void nativeLine(String state) {
    if (Platform.isAndroid) {
      unawaited(
          const MethodChannel('zenconnect/line').invokeMethod<void>('state', {
        'state': state,
        'caller': remote,
        'missed': state == 'idle' && ringing && !declined
      }).catchError((_) {}));
    }
  }

  void finish() {
    nativeLine('idle');
    if (!canListen) pauseIfNeeded();
    tick?.cancel();
    active = null;
    connected = null;
    phase = '';
    remote = '';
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
    if (active != null && active!.id != c.id) {
      if (state == sip.CallStateEnum.CALL_INITIATION) {
        c.hangup({'status_code': 486});
      }
      return;
    }
    if (state == sip.CallStateEnum.FAILED || state == sip.CallStateEnum.ENDED) {
      if (active == null) return;
      if (state == sip.CallStateEnum.FAILED && !ringing && !declined) {
        issue = 'Call ended before connection.';
      }
      finish();
      return;
    }
    if (state == sip.CallStateEnum.CALL_INITIATION) {
      active = c;
      issue = '';
      declined = false;
      remote = c.remote_identity ?? 'Unknown';
      ringing = c.direction == sip.Direction.incoming;
      nativeLine(ringing ? 'incoming' : 'active');
      phase = ringing ? 'Incoming call' : 'Calling';
      tick?.cancel();
      tick = Timer.periodic(const Duration(seconds: 1), (t) {
        if (Platform.isIOS && ringing && t.tick.isOdd) {
          HapticFeedback.heavyImpact();
          if (Platform.isIOS) {
            SystemSound.play(SystemSoundType.alert);
          }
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
      connected ??= DateTime.now();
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
    refreshTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    ua.removeSipUaHelperListener(this);
    ua.stop();
    super.dispose();
  }
}
