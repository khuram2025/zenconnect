import 'dart:async';

import 'package:flutter_webrtc/flutter_webrtc.dart';
import 'package:sip_ua/sip_ua.dart';
// REFER events are not exported by the package; attended transfer needs them to know when the transfer took.
// ignore: implementation_imports
import 'package:sip_ua/src/event_manager/event_manager.dart';

import '../core/models.dart';
import '../core/quality.dart';
import 'phone_engine.dart';

/// The real phone: sip_ua (a Dart port of JsSIP) over secure WebSocket to the phone system, audio by WebRTC.
///
/// Registration uses the extension's digest hash (ha1) from GET /agent/sip, never a plain SIP password. The WSS
/// connection goes through dart:io, so it checks the server against the install's CA like every other request
/// (see ServerTrust). Settings follow what the Android app learned on the real stack: no public STUN server (the
/// appliance is on the company network), DTMF in the audio path (RFC 2833).
class SipPhoneEngine extends PhoneEngine implements SipUaHelperListener {
  SipPhoneEngine({this.userAgent = 'ZenConnect Mobile'});

  final String userAgent;
  final SIPUAHelper _ua = SIPUAHelper();
  LineState _line = LineState.offline;
  String? _lineError;
  SipCredentials? _creds;
  bool _speaker = false;
  bool _started = false;
  final _calls = <String, PhoneCall>{};
  final _sip = <String, Call>{};
  final _incoming = StreamController<PhoneCall>.broadcast();
  MediaStream? _mic;

  @override
  LineState get line => _line;
  @override
  String? get lineError => _lineError;
  @override
  List<PhoneCall> get calls => _calls.values.toList();
  @override
  bool get speaker => _speaker;
  @override
  String? get extension => _creds?.extension;
  @override
  Stream<PhoneCall> get incoming => _incoming.stream;

  @override
  Future<void> start(SipCredentials creds) async {
    _creds = creds;
    if (!_started) {
      _ua.addSipUaHelperListener(this);
      _started = true;
    }
    final s = UaSettings()
      ..transportType = TransportType.WS
      ..webSocketUrl = creds.wssUrl.toString()
      ..uri = 'sip:${creds.extension}@${creds.domain}'
      ..authorizationUser = creds.extension
      ..realm = creds.domain
      ..ha1 = creds.ha1
      ..displayName = creds.displayName
      ..userAgent = userAgent
      ..register = true
      ..register_expires = 300
      ..dtmfMode = DtmfMode.RFC2833
      ..iceServers = <Map<String, String>>[]
      ..iceGatheringTimeout = 1000
      ..sessionTimers = true;
    s.webSocketSettings.extraHeaders = <String, dynamic>{};
    _setLine(LineState.connecting);
    await _ua.start(s);
  }

  @override
  Future<void> stop() async {
    for (final c in _sip.values.toList()) {
      try {
        c.hangup();
      } catch (_) {}
    }
    if (_ua.registered) await _ua.unregister();
    _ua.stop();
    _setLine(LineState.offline);
  }

  void _setLine(LineState s, [String? error]) {
    _line = s;
    _lineError = error;
    notifyListeners();
  }

  Map<String, dynamic> _options() => _ua.buildCallOptions(true);

  Future<MediaStream> _microphone() async {
    _mic ??= await navigator.mediaDevices.getUserMedia(<String, dynamic>{'audio': true, 'video': false});
    return _mic!;
  }

  void _releaseMicIfIdle() {
    if (_sip.isNotEmpty) return;
    final m = _mic;
    _mic = null;
    if (m != null) {
      for (final t in m.getTracks()) {
        t.stop();
      }
      m.dispose();
    }
  }

  String _target(String number) => 'sip:${number.replaceAll(RegExp(r'[^0-9*#+]'), '')}@${_creds!.domain}';

  @override
  Future<PhoneCall> dial(String target) async {
    if (_line != LineState.registered || _creds == null) throw const PhoneException('Your phone line is not connected yet.');
    final digits = target.replaceAll(RegExp(r'[^0-9*#+]'), '');
    if (digits.isEmpty) throw const PhoneException('Enter a number first.');
    final mic = await _microphone();
    // A new call puts the current one on hold, like a desk phone.
    for (final c in _calls.values) {
      if (c.phase == CallPhase.active) await setHold(c.id, true);
    }
    final ok = await _ua.call(_target(digits), voiceOnly: true, mediaStream: mic);
    if (!ok) throw const PhoneException('The call could not start. Check your connection.');
    // The session shows up in callStateChanged (CALL_INITIATION) right away.
    final call = _calls.values.lastWhere(
      (c) => c.direction == CallDirection.outgoing && c.number == digits && c.live,
      orElse: () => throw const PhoneException('The call could not start.'),
    );
    return call;
  }

  @override
  Future<void> answer(String id) async {
    final c = _sip[id];
    if (c == null) return;
    for (final o in _calls.values) {
      if (o.id != id && o.phase == CallPhase.active) await setHold(o.id, true);
    }
    c.answer(_options(), mediaStream: await _microphone());
  }

  @override
  Future<void> hangup(String id) async {
    final c = _sip[id];
    if (c == null) return;
    final p = _calls[id];
    // Declining an incoming call says "busy" so the queue or caller moves on at once.
    c.hangup(p?.phase == CallPhase.ringingIn ? <String, dynamic>{'status_code': 486} : null);
  }

  @override
  Future<void> setHold(String id, bool on) async {
    final c = _sip[id];
    final p = _calls[id];
    if (c == null || p == null || !p.connected) return;
    on ? c.hold() : c.unhold();
    p.phase = on ? CallPhase.held : CallPhase.active;
    notifyListeners();
  }

  @override
  Future<void> setMute(String id, bool on) async {
    final c = _sip[id];
    final p = _calls[id];
    if (c == null || p == null) return;
    on ? c.mute(true, false) : c.unmute(true, false);
    p.muted = on;
    notifyListeners();
  }

  @override
  Future<void> setSpeaker(bool on) async {
    await Helper.setSpeakerphoneOn(on);
    _speaker = on;
    notifyListeners();
  }

  @override
  Future<void> sendDigits(String id, String digits) async => _sip[id]?.sendDTMF(digits, <String, dynamic>{'duration': 120, 'interToneGap': 70});

  @override
  Future<void> transfer(String id, String target) async {
    final c = _sip[id];
    if (c == null) return;
    c.refer(_target(target));
  }

  @override
  Future<void> completeTransfer(String heldId, String consultId) async {
    final held = _sip[heldId];
    final consult = _sip[consultId];
    final to = _calls[consultId];
    if (held == null || consult == null || to == null) throw const PhoneException('One of the calls has ended.');
    final s = consult.session;
    final from = s.from_tag ?? '';
    final sid = consult.id ?? '';
    // sip_ua names an outgoing session call-id + from-tag; Replaces needs the bare Call-ID.
    final callId = from.isNotEmpty && sid.endsWith(from) ? sid.substring(0, sid.length - from.length) : sid;
    final done = Completer<void>();
    final refer = held.session.refer(_target(to.number), <String, dynamic>{'replaces': _Replaces(callId, s.to_tag ?? '', from)});
    if (refer == null) throw const PhoneException('The call on hold cannot be transferred right now.');
    refer.on(EventReferAccepted(), (EventReferAccepted _) {
      held.hangup();
      consult.hangup();
      if (!done.isCompleted) done.complete();
    });
    refer.on(EventReferFailed(), (EventReferFailed _) {
      if (!done.isCompleted) done.completeError(const PhoneException('The phone system did not accept the transfer. Both calls are still connected.'));
    });
    return done.future.timeout(
      const Duration(seconds: 15),
      onTimeout: () => throw const PhoneException('The transfer did not finish. Both calls are still connected.'),
    );
  }

  @override
  Future<QualitySample?> stats(String id) async {
    final pc = _sip[id]?.peerConnection;
    if (pc == null) return null;
    final reports = await pc.getStats();
    double? rtt, jitter;
    int? lost, received;
    String? codec;
    for (final r in reports) {
      final v = r.values;
      switch (r.type) {
        case 'inbound-rtp':
          if (v['kind'] == 'audio' || v['mediaType'] == 'audio') {
            jitter = _num(v['jitter']) == null ? null : _num(v['jitter'])! * 1000;
            lost = _num(v['packetsLost'])?.toInt();
            received = _num(v['packetsReceived'])?.toInt();
          }
        case 'remote-inbound-rtp':
          final x = _num(v['roundTripTime']);
          if (x != null) rtt = x * 1000;
        case 'candidate-pair':
          final x = _num(v['currentRoundTripTime']);
          if (rtt == null && x != null && (v['nominated'] == true || v['state'] == 'succeeded')) rtt = x * 1000;
        case 'codec':
          final m = v['mimeType']?.toString();
          if (m != null && m.startsWith('audio/')) codec = m.substring(6);
      }
    }
    if (rtt == null && jitter == null && received == null) return null;
    final total = (lost ?? 0) + (received ?? 0);
    return QualitySample(rttMs: rtt ?? 0, jitterMs: jitter ?? 0, lossPct: total == 0 ? 0 : 100 * (lost ?? 0) / total, codec: codec);
  }

  static double? _num(Object? v) => v is num ? v.toDouble() : double.tryParse('$v');

  // ---- sip_ua events -----------------------------------------------------------------------------------------

  @override
  void transportStateChanged(TransportState state) {
    if (state.state == TransportStateEnum.DISCONNECTED && _line != LineState.offline) {
      _setLine(LineState.connecting, "Can't reach the phone system. Trying again.");
    }
  }

  @override
  void registrationStateChanged(RegistrationState state) {
    switch (state.state) {
      case RegistrationStateEnum.REGISTERED:
        _setLine(LineState.registered);
      case RegistrationStateEnum.REGISTRATION_FAILED:
        final code = state.cause?.status_code;
        _setLine(
          LineState.failed,
          code == 401 || code == 403
              ? 'The phone system did not accept this extension. Set the phone up again.'
              : 'Could not connect the line (${state.cause?.cause ?? 'no answer'}).',
        );
      case RegistrationStateEnum.UNREGISTERED:
        if (_line != LineState.offline) _setLine(LineState.connecting);
      default:
        break;
    }
  }

  @override
  void callStateChanged(Call call, CallState state) {
    final id = call.id;
    if (id == null) return;
    var p = _calls[id];
    if (p == null) {
      if (state.state == CallStateEnum.ENDED || state.state == CallStateEnum.FAILED) return;
      final incoming = call.direction == Direction.incoming;
      final display = call.remote_display_name;
      final (name, via) = splitQueueName(display);
      p = PhoneCall(
        id: id,
        direction: incoming ? CallDirection.incoming : CallDirection.outgoing,
        number: call.remote_identity ?? '',
        name: name,
        via: via,
        phase: incoming ? CallPhase.ringingIn : CallPhase.calling,
      );
      _calls[id] = p;
      _sip[id] = call;
      if (incoming) _incoming.add(p);
    }
    switch (state.state) {
      case CallStateEnum.PROGRESS:
        if (p.direction == CallDirection.outgoing && !p.connected) p.phase = CallPhase.ringingOut;
      case CallStateEnum.ACCEPTED:
      case CallStateEnum.CONFIRMED:
        if (!p.connected) {
          p
            ..phase = CallPhase.active
            ..answeredAt ??= DateTime.now();
        }
      case CallStateEnum.HOLD:
        if (state.originator == Originator.local) p.phase = CallPhase.held;
      case CallStateEnum.UNHOLD:
        if (state.originator == Originator.local) p.phase = CallPhase.active;
      case CallStateEnum.ENDED:
      case CallStateEnum.FAILED:
        p
          ..phase = CallPhase.ended
          ..endedAt = DateTime.now()
          ..endReason = state.state == CallStateEnum.FAILED ? endReasonFor(state.cause?.status_code, state.cause?.cause) : null;
        _calls.remove(id);
        _sip.remove(id);
        _releaseMicIfIdle();
        reportEnded(p);
      default:
        break;
    }
    notifyListeners();
  }

  @override
  void onNewMessage(SIPMessageRequest msg) {}
  @override
  void onNewNotify(Notify ntf) {}
  @override
  void onNewReinvite(ReInvite event) {}

  @override
  void dispose() {
    _ua.removeSipUaHelperListener(this);
    _incoming.close();
    super.dispose();
  }
}

/// Queue calls arrive with a display name like "Support: Omar Khalid" (the queue's caller-name prefix). Returns
/// (person, queue); a name without a prefix is the person.
(String?, String?) splitQueueName(String? display) {
  if (display == null || display.trim().isEmpty) return (null, null);
  final m = RegExp(r'^\s*([^:]{2,40}):\s*(.+)$').firstMatch(display);
  if (m == null) return (display.trim(), null);
  return (m.group(2)!.trim(), m.group(1)!.trim());
}

/// What sip_ua's ReferSubscriber reads to build "Refer-To: ...?Replaces=call-id;to-tag=..;from-tag=..".
class _Replaces {
  _Replaces(this.call_id, this.to_tag, this.from_tag);
  // ignore: non_constant_identifier_names
  final String call_id;
  // ignore: non_constant_identifier_names
  final String to_tag;
  // ignore: non_constant_identifier_names
  final String from_tag;
}
