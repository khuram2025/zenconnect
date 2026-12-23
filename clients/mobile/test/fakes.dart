// ignore_for_file: non_constant_identifier_names

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:sip_ua/sip_ua.dart' as sip;
// ignore: implementation_imports
import 'package:sip_ua/src/event_manager/events.dart' show ErrorCause;
import 'package:zenconnect/phone.dart';
import 'package:zenconnect/prefs.dart';

void screen(WidgetTester tester, Size size) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

void resetPrefs() {
  prefs.lang = 'en';
  prefs.theme = 'system';
  prefs.tone = 'zen';
}

class FakeCall implements sip.Call {
  @override
  final String id;
  @override
  final sip.Direction direction;
  @override
  final String remote_identity;
  final List<String> log = [];
  FakeCall(this.id, this.direction, this.remote_identity);
  @override
  String? get remote_display_name => '';
  @override
  void hangup([Map<String, dynamic>? options]) =>
      log.add('hangup ${options?['status_code'] ?? ''}'.trim());
  @override
  void hold() => log.add('hold');
  @override
  void unhold() => log.add('unhold');
  @override
  void mute([bool audio = true, bool video = true]) => log.add('mute');
  @override
  void sendDTMF(String tones, [Map<String, dynamic>? options]) =>
      log.add('tone $tones');
  @override
  dynamic noSuchMethod(Invocation i) => null;
}

/// A signed-in phone with invented data that never touches the network.
class FakePhone extends Phone {
  final List<String> dialled = [];
  int seen = 0, signedOut = 0;
  FakePhone() {
    loading = false;
    tid = 'demo';
    name = 'Sara Ahmed With A Rather Long Name';
    company = 'Northwind Demo';
    extension = '2000';
    line = 'Ready';
    ready = true;
    people = [
      for (final (i, n) in [
        (1, 'Amina Yusuf'),
        (2, 'Bilal Khan'),
        (3, 'A colleague whose name is much longer than the screen is wide')
      ])
        {'extension': '200$i', 'name': n, 'user_id': 'u$i'}
    ];
    presence = {
      'u1': {'availability': 'available'},
      'u2': {'availability': 'busy', 'activity': 'on_call'}
    };
    final now = DateTime.now().toIso8601String();
    recent = [
      {
        'status': 'answered',
        'direction': 'incoming',
        'started_at': now,
        'talk_seconds': 60,
        'party': {'extension': '2001', 'name': 'Amina Yusuf'}
      },
      {
        'status': 'missed',
        'direction': 'incoming',
        'started_at': now,
        'party': {'extension': '2002', 'name': 'Bilal Khan'}
      }
    ];
  }
  @override
  Future<void> refresh() async {}
  @override
  Future<void> register() async {}
  @override
  Future<bool> dial(String number) async {
    dialled.add(number);
    return true;
  }

  @override
  Future<void> callsSeen() async => seen++;
  @override
  Future<void> toggleFavorite(Json person) async {
    favorites = [
      {'kind': 'extension', 'value': person['extension']}
    ];
    notifyListeners();
  }

  @override
  Future<void> logout({bool revoke = true}) async => signedOut++;

  void event(FakeCall c, sip.CallStateEnum s, [int? code]) => callStateChanged(
      c,
      sip.CallState(s,
          cause: code == null ? null : ErrorCause(status_code: code)));
}
