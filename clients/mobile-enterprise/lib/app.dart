import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'phone/phone_engine.dart';
import 'state/app_state.dart';
import 'theme.dart';
import 'ui/call/in_call.dart';
import 'ui/call/incoming.dart';
import 'ui/home/home_shell.dart';
import 'ui/setup/welcome.dart';

/// The echo line used by the quality test, which shows its own screen instead of the call screen.
const echoLine = '9196';

class ZenApp extends StatefulWidget {
  const ZenApp({super.key, required this.state});
  final AppState state;
  @override
  State<ZenApp> createState() => _ZenAppState();
}

class _ZenAppState extends State<ZenApp> {
  final _messenger = GlobalKey<ScaffoldMessengerState>();
  StreamSubscription<PhoneCall>? _ended;

  @override
  void initState() {
    super.initState();
    _ended = widget.state.engine.ended.listen((c) {
      final why = c.endReason;
      if (why != null && why.isNotEmpty && why != 'Transferred' && c.number != echoLine) {
        _messenger.currentState?.showSnackBar(SnackBar(content: Text('${c.title}: $why')));
      } else if (why == 'Transferred') {
        _messenger.currentState?.showSnackBar(SnackBar(content: Text('${c.title} transferred')));
      }
    });
  }

  @override
  void dispose() {
    _ended?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AppScope(
    state: widget.state,
    child: MaterialApp(title: 'ZenConnect', debugShowCheckedModeBanner: false, theme: zenTheme(), scaffoldMessengerKey: _messenger, home: const _Root()),
  );
}

/// Picks the screen from the state: welcome and set-up, or the tabs with any ringing or live call on top.
class _Root extends StatelessWidget {
  const _Root();

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    switch (s.stage) {
      case Stage.loading:
        return const Scaffold(
          backgroundColor: Zc.navy,
          body: Center(child: CircularProgressIndicator(color: Colors.white)),
        );
      case Stage.welcome:
        return const WelcomeScreen();
      case Stage.home:
        final calls = s.engine.calls.where((c) => c.live && c.number != echoLine).toList();
        final ringing = calls.where((c) => c.phase == CallPhase.ringingIn).firstOrNull;
        final current = calls.isEmpty
            ? null
            : (calls.where((c) => c.phase != CallPhase.held && c.phase != CallPhase.ringingIn).firstOrNull ??
                  calls.where((c) => c.phase == CallPhase.held).firstOrNull);
        return Stack(
          children: [
            const HomeShell(),
            if (ringing != null)
              IncomingScreen(key: ValueKey('in-${ringing.id}'), call: ringing)
            else if (current != null)
              InCallScreen(key: ValueKey('call-${current.id}'), call: current),
          ],
        );
    }
  }
}
