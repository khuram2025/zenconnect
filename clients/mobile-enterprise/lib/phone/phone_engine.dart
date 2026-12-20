import 'dart:async';

import 'package:flutter/foundation.dart';

import '../core/models.dart';
import '../core/quality.dart';

/// Whether the phone's extension is signed in to the phone system.
enum LineState { offline, connecting, registered, failed }

enum CallPhase {
  /// We dialled and are waiting for the other side.
  calling,

  /// Their phone is ringing.
  ringingOut,

  /// Someone is calling us.
  ringingIn,
  active,
  held,
  ended,
}

/// One call on this phone. The engine changes it in place and notifies.
class PhoneCall {
  PhoneCall({required this.id, required this.direction, required this.number, this.name, this.phase = CallPhase.calling, this.via});

  final String id;
  final CallDirection direction;

  /// The other party's number or extension.
  final String number;
  String? name;

  /// The queue or line the call came through (from the caller's display name, e.g. "Support: Omar Khalid").
  String? via;
  CallPhase phase;
  DateTime? answeredAt;
  DateTime? endedAt;
  bool muted = false;

  /// Why it ended, in words ("Busy", "No answer"...), or null for a normal hang-up.
  String? endReason;

  /// The call this one is a "talk to them first" consult for (attended transfer).
  String? consultFor;

  bool get live => phase != CallPhase.ended;
  bool get connected => phase == CallPhase.active || phase == CallPhase.held;
  String get title => (name != null && name!.isNotEmpty) ? name! : number;
  Duration get talkTime => answeredAt == null ? Duration.zero : (endedAt ?? DateTime.now()).difference(answeredAt!);
}

/// The calling side of the app: registers the extension, places and takes calls. [SipPhoneEngine] talks to the
/// phone system over secure WebSocket; [FakePhoneEngine] stands in for it in tests and screenshots.
abstract class PhoneEngine extends ChangeNotifier {
  LineState get line;

  /// Why the line is not registered, in words.
  String? get lineError;
  List<PhoneCall> get calls;
  bool get speaker;

  /// The extension the engine registers, once started.
  String? get extension;

  /// Fires once for each new incoming call (for ringing and the system call screen).
  Stream<PhoneCall> get incoming;

  Future<void> start(SipCredentials creds);
  Future<void> stop();

  /// Dials a number or extension; returns the call, or throws [PhoneException].
  Future<PhoneCall> dial(String target);
  Future<void> answer(String id);
  Future<void> hangup(String id);
  Future<void> setHold(String id, bool on);
  Future<void> setMute(String id, bool on);
  Future<void> setSpeaker(bool on);
  Future<void> sendDigits(String id, String digits);

  /// Sends the call straight to [target] ("send straight away").
  Future<void> transfer(String id, String target);

  /// Joins the held call [heldId] to the consult call [consultId] and drops out ("talk to them first").
  Future<void> completeTransfer(String heldId, String consultId);

  /// The latest network readings for a call, for the quality test and the in-call quality bars.
  Future<QualitySample?> stats(String id);

  final _ended = StreamController<PhoneCall>.broadcast();

  /// Every call that finishes, with [PhoneCall.endReason] when it did not connect ("Busy", "No answer").
  Stream<PhoneCall> get ended => _ended.stream;

  @protected
  void reportEnded(PhoneCall c) {
    if (!_ended.isClosed) _ended.add(c);
  }

  @override
  void dispose() {
    _ended.close();
    super.dispose();
  }

  PhoneCall? get current {
    final live = calls.where((c) => c.live).toList();
    if (live.isEmpty) return null;
    return live.firstWhere((c) => c.phase != CallPhase.held, orElse: () => live.first);
  }

  PhoneCall? byId(String id) {
    for (final c in calls) {
      if (c.id == id) return c;
    }
    return null;
  }
}

class PhoneException implements Exception {
  const PhoneException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Turns a SIP status into words people understand.
String endReasonFor(int? status, String? cause) {
  switch (status) {
    case 486:
    case 600:
      return 'Busy';
    case 480:
    case 408:
      return 'No answer';
    case 404:
    case 484:
      return 'Number not found';
    case 403:
      return 'Not allowed to call this number';
    case 487:
      return 'Cancelled';
    case 603:
      return 'Declined';
    case 503:
      return 'Phone system busy, try again';
  }
  return switch (cause) {
    'Busy' => 'Busy',
    'Rejected' => 'Declined',
    'Unavailable' || 'Not Found' => 'Not reachable',
    'User Denied Media Access' => 'Microphone not allowed',
    'Connection Error' || 'Request Timeout' => 'Network problem',
    _ => cause == null || cause == 'Terminated' || cause == 'Canceled' || cause == 'BYE' ? '' : cause,
  };
}

/// Calls without a phone system: dialling 9196 answers at once (the echo test), anything else rings and answers
/// after [answerAfter] (zero: at once; null: never). Tests drive incoming calls with [ring].
class FakePhoneEngine extends PhoneEngine {
  FakePhoneEngine({this.answerAfter = const Duration(seconds: 2), this.sample});

  final Duration? answerAfter;
  QualitySample? sample;
  LineState _line = LineState.offline;
  String? _ext;
  bool _speaker = false;
  final _calls = <PhoneCall>[];
  final _incoming = StreamController<PhoneCall>.broadcast();
  int _n = 0;
  final sentDigits = <String>[];
  final transfers = <String>[];

  @override
  LineState get line => _line;
  @override
  String? get lineError => null;
  @override
  List<PhoneCall> get calls => List.unmodifiable(_calls);
  @override
  bool get speaker => _speaker;
  @override
  String? get extension => _ext;
  @override
  Stream<PhoneCall> get incoming => _incoming.stream;

  void setLine(LineState s) {
    _line = s;
    notifyListeners();
  }

  @override
  Future<void> start(SipCredentials creds) async {
    _ext = creds.extension;
    setLine(LineState.registered);
  }

  @override
  Future<void> stop() async => setLine(LineState.offline);

  @override
  Future<PhoneCall> dial(String target) async {
    if (_line != LineState.registered) throw const PhoneException('Your phone line is not connected yet.');
    final now = target == '9196' || answerAfter == Duration.zero;
    final c = PhoneCall(id: 'fake-${++_n}', direction: CallDirection.outgoing, number: target, phase: now ? CallPhase.active : CallPhase.ringingOut);
    if (target == '9196') c.name = 'Call quality test';
    if (now) {
      c.answeredAt = DateTime.now();
    } else if (answerAfter != null) {
      Timer(answerAfter!, () {
        if (c.phase == CallPhase.ringingOut) {
          c
            ..phase = CallPhase.active
            ..answeredAt = DateTime.now();
          notifyListeners();
        }
      });
    }
    _calls.add(c);
    notifyListeners();
    return c;
  }

  /// A call arriving (tests and screenshots).
  PhoneCall ring(String number, {String? name, String? via}) {
    final c = PhoneCall(id: 'fake-${++_n}', direction: CallDirection.incoming, number: number, name: name, via: via, phase: CallPhase.ringingIn);
    _calls.add(c);
    _incoming.add(c);
    notifyListeners();
    return c;
  }

  /// Puts a call straight into the talking state (screenshots).
  PhoneCall connected(String number, {String? name, String? via, Duration talked = Duration.zero}) {
    final c = PhoneCall(id: 'fake-${++_n}', direction: CallDirection.incoming, number: number, name: name, via: via, phase: CallPhase.active)
      ..answeredAt = DateTime.now().subtract(talked);
    _calls.add(c);
    notifyListeners();
    return c;
  }

  void _end(PhoneCall c, [String? reason]) {
    c
      ..phase = CallPhase.ended
      ..endedAt = DateTime.now()
      ..endReason = reason;
    _calls.remove(c);
    reportEnded(c);
    notifyListeners();
  }

  /// The other side hangs up.
  void remoteHangup(String id) {
    final c = byId(id);
    if (c != null) _end(c);
  }

  @override
  Future<void> answer(String id) async {
    final c = byId(id);
    if (c == null) return;
    for (final o in _calls) {
      if (o != c && o.phase == CallPhase.active) o.phase = CallPhase.held;
    }
    c
      ..phase = CallPhase.active
      ..answeredAt = DateTime.now();
    notifyListeners();
  }

  @override
  Future<void> hangup(String id) async {
    final c = byId(id);
    if (c != null) _end(c);
  }

  @override
  Future<void> setHold(String id, bool on) async {
    final c = byId(id);
    if (c == null || !c.connected) return;
    c.phase = on ? CallPhase.held : CallPhase.active;
    notifyListeners();
  }

  @override
  Future<void> setMute(String id, bool on) async {
    byId(id)?.muted = on;
    notifyListeners();
  }

  @override
  Future<void> setSpeaker(bool on) async {
    _speaker = on;
    notifyListeners();
  }

  @override
  Future<void> sendDigits(String id, String digits) async => sentDigits.add(digits);

  @override
  Future<void> transfer(String id, String target) async {
    transfers.add('$id->$target');
    final c = byId(id);
    if (c != null) _end(c, 'Transferred');
  }

  @override
  Future<void> completeTransfer(String heldId, String consultId) async {
    transfers.add('$heldId=>$consultId');
    for (final id in [heldId, consultId]) {
      final c = byId(id);
      if (c != null) _end(c, 'Transferred');
    }
  }

  @override
  Future<QualitySample?> stats(String id) async => sample;

  @override
  void dispose() {
    _incoming.close();
    super.dispose();
  }
}
