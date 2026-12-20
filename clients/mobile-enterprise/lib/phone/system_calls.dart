import 'dart:async';
import 'dart:math';

import 'package:flutter_callkit_incoming/entities/entities.dart';
import 'package:flutter_callkit_incoming/flutter_callkit_incoming.dart';

import 'phone_engine.dart';

/// The phone's own call screen: CallKit on iPhone, a full-screen call notification on Android. It rings while the
/// app is in the background or the phone is locked, and keeps answered calls in the system's call list so
/// Bluetooth headsets and car kits can answer and hang up.
abstract class SystemCalls {
  Future<void> ringing(PhoneCall call);
  Future<void> outgoing(PhoneCall call);
  Future<void> connected(PhoneCall call);
  Future<void> ended(String callId);

  /// Answer / decline pressed on the system screen: (engine call id, answered?).
  Stream<(String, bool)> get actions;
}

class NoSystemCalls implements SystemCalls {
  @override
  Future<void> ringing(PhoneCall call) async {}
  @override
  Future<void> outgoing(PhoneCall call) async {}
  @override
  Future<void> connected(PhoneCall call) async {}
  @override
  Future<void> ended(String callId) async {}
  @override
  Stream<(String, bool)> get actions => const Stream.empty();
}

class CallKitSystemCalls implements SystemCalls {
  CallKitSystemCalls() {
    _sub = FlutterCallkitIncoming.onEvent.listen((e) {
      final (uuid, answered) = switch (e) {
        CallEventActionCallAccept(:final callKitParams) => (callKitParams.id, true),
        CallEventActionCallDecline(:final callKitParams) => (callKitParams.id, false),
        CallEventActionCallEnded(:final callKitParams) => (callKitParams.id, false),
        CallEventActionCallTimeout(:final id) => (id, false),
        _ => (null, false),
      };
      final callId = uuid == null ? null : _byUuid[uuid];
      if (callId != null) _actions.add((callId, answered));
    });
  }

  StreamSubscription<CallEvent?>? _sub;
  final _actions = StreamController<(String, bool)>.broadcast();
  final _uuids = <String, String>{};
  final _byUuid = <String, String>{};

  @override
  Stream<(String, bool)> get actions => _actions.stream;

  String _uuid(String callId) => _uuids.putIfAbsent(callId, () {
    final u = uuidV4();
    _byUuid[u] = callId;
    return u;
  });

  CallKitParams _params(PhoneCall c) => CallKitParams(
    id: _uuid(c.id),
    nameCaller: c.title,
    appName: 'ZenConnect',
    handle: c.via == null ? c.number : '${c.number} · ${c.via}',
    type: 0,
    duration: 45000,
    missedCallNotification: const NotificationParams(showNotification: true, isShowCallback: true, subtitle: 'Missed call', callbackText: 'Call back'),
    android: const AndroidParams(
      isCustomNotification: true,
      isShowLogo: false,
      backgroundColor: '#121A30',
      actionColor: '#12B76A',
      textColor: '#FFFFFF',
      incomingCallNotificationChannelName: 'Incoming calls',
      missedCallNotificationChannelName: 'Missed calls',
      isShowFullLockedScreen: true,
      isImportant: true,
      textAccept: 'Answer',
      textDecline: 'Decline',
    ),
    ios: const IOSParams(
      handleType: 'number',
      supportsVideo: false,
      maximumCallGroups: 2,
      maximumCallsPerCallGroup: 1,
      supportsDTMF: true,
      supportsHolding: true,
      supportsGrouping: false,
      supportsUngrouping: false,
      includesCallsInRecents: true,
      configureAudioSession: true,
      audioSessionMode: 'voiceChat',
    ),
  );

  @override
  Future<void> ringing(PhoneCall call) => FlutterCallkitIncoming.showCallkitIncoming(_params(call));
  @override
  Future<void> outgoing(PhoneCall call) => FlutterCallkitIncoming.startCall(_params(call));
  @override
  Future<void> connected(PhoneCall call) => FlutterCallkitIncoming.setCallConnected(_uuid(call.id));
  @override
  Future<void> ended(String callId) async {
    final u = _uuids.remove(callId);
    if (u == null) return;
    _byUuid.remove(u);
    await FlutterCallkitIncoming.endCall(u);
  }

  void dispose() {
    _sub?.cancel();
    _actions.close();
  }
}

final _rnd = Random.secure();

/// A random (version 4) UUID, which CallKit needs for each call.
String uuidV4() {
  final b = List<int>.generate(16, (_) => _rnd.nextInt(256));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  final h = b.map((x) => x.toRadixString(16).padLeft(2, '0')).join();
  return '${h.substring(0, 8)}-${h.substring(8, 12)}-${h.substring(12, 16)}-${h.substring(16, 20)}-${h.substring(20)}';
}
