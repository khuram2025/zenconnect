import 'package:material_ui/material_ui.dart';

import '../../core/api.dart';
import '../../core/models.dart';
import '../../core/quality.dart';
import '../../phone/phone_engine.dart';
import '../../state/app_state.dart';
import '../../theme.dart';
import '../call/test_call.dart';
import '../setup/confirm.dart';
import '../setup/ready.dart';
import '../widgets.dart';

/// Queue status, whether this phone rings, the quality test and signing out.
class MeTab extends StatelessWidget {
  const MeTab({super.key});

  Future<void> _state(BuildContext context, String state, {String? reason}) async {
    try {
      await AppScope.read(context).setAgentState(state, reason: reason);
    } on ApiError catch (e) {
      if (context.mounted) showMessage(context, e.message);
    }
  }

  Future<void> _signOut(BuildContext context) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Sign out of this phone?'),
        content: const Text('Calls stop ringing here. To use the app again you need a new set-up code or your password.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('Sign out', style: TextStyle(color: Zc.redInk)),
          ),
        ],
      ),
    );
    if (ok == true && context.mounted) await AppScope.read(context).signOut();
  }

  @override
  Widget build(BuildContext context) {
    final s = AppScope.of(context);
    final a = s.account!;
    final agent = s.agent;
    final st = agent?.state;
    final away = st == 'away' ? agent?.reason : null;
    return SafeArea(
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Row(
              children: [
                const Expanded(child: Text('Me', style: Tx.title)),
                if (a.demo) const DemoBadge(),
              ],
            ),
          ),
          const SizedBox(height: 14),
          ZCard(
            child: Row(
              children: [
                Avatar(
                  a.displayName,
                  size: 56,
                  presence: s.engine.line == LineState.registered ? (st == 'away' ? Availability.away : Availability.available) : Availability.offline,
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(a.displayName, style: Tx.rowTitle.copyWith(fontSize: 18)),
                      const SizedBox(height: 3),
                      Text('Ext ${a.extension ?? '…'} · ${roleWords(a.roles)} · ${a.tenantName}', style: Tx.rowSub),
                    ],
                  ),
                ),
              ],
            ),
          ),
          if (agent?.eligible == true) ...[
            const SectionLabel('Queue status'),
            ZCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(child: Text(agent!.queues.isEmpty ? 'No queues yet' : agent.queues.join(', '), style: Tx.rowTitle)),
                      Text('Answered today: ${agent.answeredToday}', style: Tx.rowSub),
                    ],
                  ),
                  const SizedBox(height: 12),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      _stateChip(context, 'Available', st == 'available' || st == 'idle', () => _state(context, 'available')),
                      _stateChip(context, 'Break', away == 'break', () => _state(context, 'away', reason: 'break')),
                      _stateChip(context, 'Lunch', away == 'lunch', () => _state(context, 'away', reason: 'lunch')),
                      _stateChip(context, 'Out of queues', st == 'logged_out' || st == null, () => _state(context, 'logged_out')),
                    ],
                  ),
                ],
              ),
            ),
          ],
          const SectionLabel('This phone'),
          ZCard(
            padding: EdgeInsets.zero,
            child: Column(
              children: [
                SwitchListTile(
                  value: s.receiveCalls,
                  onChanged: (v) => AppScope.read(context).setReceiveCalls(v),
                  activeThumbColor: Colors.white,
                  activeTrackColor: Zc.green,
                  title: const Text('Receive calls on this phone', style: Tx.rowTitle),
                  subtitle: Text(
                    '${lineWords(s.engine.line)}${a.deviceName != null ? ' · ${a.deviceName}' : ''}',
                    style: Tx.rowSub.copyWith(color: lineColor(s.engine.line)),
                  ),
                ),
                const Divider(height: 1, color: Zc.lineSoft, indent: 16, endIndent: 16),
                ZRow(
                  leading: const Icon(Icons.graphic_eq_rounded, color: Zc.blueInk),
                  title: 'Call quality test',
                  subtitle: s.lastTestMos == null ? 'Calls the echo line 9196' : '${s.lastTestMos!.toStringAsFixed(1)} · ${scoreWords(s.lastTestMos!)}',
                  trailing: const Icon(Icons.chevron_right_rounded, color: Zc.ink3),
                  onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const TestCallScreen())),
                ),
                const Divider(height: 1, color: Zc.lineSoft, indent: 16, endIndent: 16),
                ZRow(
                  leading: const Icon(Icons.dns_rounded, color: Zc.ink3),
                  title: 'Server',
                  subtitle: '${a.server.authority} · ${a.caPem == null ? 'trusted certificate' : 'certificate pinned'}',
                ),
              ],
            ),
          ),
          const SizedBox(height: 20),
          OutlinedButton.icon(
            style: OutlinedButton.styleFrom(foregroundColor: Zc.redInk),
            onPressed: () => _signOut(context),
            icon: const Icon(Icons.logout_rounded),
            label: const Text('Sign out of this phone'),
          ),
        ],
      ),
    );
  }

  Widget _stateChip(BuildContext context, String label, bool on, VoidCallback onTap) => ChoiceChip(
    label: Text(label),
    selected: on,
    showCheckmark: false,
    onSelected: on ? null : (_) => onTap(),
    selectedColor: Zc.navy,
    backgroundColor: Colors.white,
    side: BorderSide(color: on ? Zc.navy : Zc.line),
    labelStyle: TextStyle(fontFamily: 'Inter', color: on ? Colors.white : Zc.ink2, fontWeight: FontWeight.w600, fontSize: 13),
    shape: const StadiumBorder(),
  );
}
