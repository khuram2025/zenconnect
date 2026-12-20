import 'package:material_ui/material_ui.dart';

import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../call/test_call.dart';
import '../widgets.dart';

/// Last set-up step: the line is registered, with the test call one tap away.
class ReadyScreen extends StatelessWidget {
  const ReadyScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final a = s.account;
    final ext = a?.extension ?? s.sip?.extension ?? '…';
    final line = s.engine.line;
    final queues = s.agent?.queues ?? const <String>[];
    return Scaffold(
      appBar: TopBar(title: 'Ready', back: false, trailing: a?.demo == true ? const DemoBadge() : null),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
        children: [
          Center(
            child: Container(
              width: 72,
              height: 72,
              margin: const EdgeInsets.only(top: 8, bottom: 16),
              decoration: const BoxDecoration(color: Zc.greenSoft, shape: BoxShape.circle),
              child: const Icon(Icons.check_rounded, color: Zc.greenInk, size: 38),
            ),
          ),
          Text("You're on extension $ext", style: Tx.h1, textAlign: TextAlign.center),
          const SizedBox(height: 8),
          Text(
            line == LineState.registered
                ? 'This phone is registered and ready. Calls to $ext ring here and on your other phones.'
                : 'Connecting the line. Calls to $ext will ring here in a moment.',
            style: Tx.body,
            textAlign: TextAlign.center,
          ),
          const SizedBox(height: 20),
          ZCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: [
                ZRow(
                  leading: Icon(lineIcon(line), color: lineColor(line)),
                  title: lineWords(line),
                  subtitle: s.engine.lineError ?? (line == LineState.registered ? 'just now' : null),
                ),
                if (queues.isNotEmpty) ...[
                  const Divider(height: 1, color: Zc.lineSoft, indent: 16, endIndent: 16),
                  ZRow(
                    leading: const Icon(Icons.groups_rounded, color: Zc.blueInk),
                    title: 'Queues: ${queues.join(', ')}',
                    trailing: Pill(agentStateWords(s.agent?.state), dot: true, fg: agentStateColor(s.agent?.state), bg: Zc.bg),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 12),
          ZCard(
            padding: EdgeInsets.zero,
            child: ZRow(
              leading: Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(color: Zc.blueSoft, borderRadius: BorderRadius.circular(12)),
                child: const Icon(Icons.graphic_eq_rounded, color: Zc.blueInk),
              ),
              title: 'Make a test call',
              subtitle: s.lastTestMos == null ? 'Calls the echo line 9196 and rates the sound' : 'Last result ${s.lastTestMos!.toStringAsFixed(1)} out of 5',
              trailing: const Icon(Icons.chevron_right_rounded, color: Zc.ink3),
              onTap: line == LineState.registered ? () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const TestCallScreen())) : null,
            ),
          ),
          const SizedBox(height: 28),
          FilledButton(
            onPressed: () {
              Navigator.of(context).popUntil((r) => r.isFirst);
              AppScope.read(context).finishOnboarding();
            },
            child: const Text('Start using ZenConnect'),
          ),
        ],
      ),
    );
  }
}

IconData lineIcon(LineState s) => switch (s) {
  LineState.registered => Icons.check_circle_rounded,
  LineState.connecting => Icons.sync_rounded,
  LineState.failed => Icons.error_rounded,
  LineState.offline => Icons.phone_disabled_rounded,
};

Color lineColor(LineState s) => switch (s) {
  LineState.registered => Zc.greenInk,
  LineState.connecting => Zc.amberInk,
  LineState.failed => Zc.redInk,
  LineState.offline => Zc.ink3,
};

String lineWords(LineState s) => switch (s) {
  LineState.registered => 'Line registered',
  LineState.connecting => 'Connecting the line',
  LineState.failed => 'Line not connected',
  LineState.offline => 'Not receiving calls',
};

String agentStateWords(String? s) => switch (s) {
  'available' || 'idle' => 'Available',
  'away' => 'Away',
  'busy' || 'on_call' => 'On a call',
  'wrap_up' => 'Wrapping up',
  'logged_out' || null => 'Out of queues',
  _ => s[0].toUpperCase() + s.substring(1).replaceAll('_', ' '),
};

Color agentStateColor(String? s) => switch (s) {
  'available' || 'idle' => Zc.greenInk,
  'away' => Zc.violetInk,
  'busy' || 'on_call' || 'wrap_up' => Zc.redInk,
  _ => Zc.ink3,
};
